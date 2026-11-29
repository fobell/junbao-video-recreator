import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertId, loadCatalog, localFile, readJson, readOptionalJson, writeJson } from './core.mjs';

const exec = promisify(execFile);
const signature = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const version = 1;
const performanceFields = ['action', 'expression', 'gaze', 'mouth', 'emotion'];
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\p{S}\s]/gu, '');
const contact = (a, b) => Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs));

function language(code) {
  if (typeof code !== 'string' || !/^[a-z]{2,3}(?:-[A-Z]{2})?$/u.test(code)) {
    throw new Error('Use a language code such as zh, en, or en-US.');
  }
  return code;
}

function cueInSource(cue, length) {
  return Number.isSafeInteger(cue?.startMs) && Number.isSafeInteger(cue?.endMs) &&
    cue.startMs >= 0 && cue.endMs > cue.startMs && cue.endMs <= length;
}

function evidenceCue(cue, length, source) {
  if (!cueInSource(cue, length) || typeof cue.text !== 'string') return null;
  const text = cue.text.trim();
  if (!text || !normalize(text) || (source === 'ocr' && /^\p{N}+[\p{P}\s]*$/u.test(text))) return null;
  return { startMs: cue.startMs, endMs: cue.endMs, source, text };
}

function readClock(value) {
  const [hour, minute, second, fraction] = value.split(/[:,.]/u);
  return Number(hour) * 3600000 + Number(minute) * 60000 + Number(second) * 1000 +
    Number(fraction?.padEnd(3, '0') ?? 0);
}

function parseEmbedded(text, file) {
  if (path.extname(file).toLowerCase() === '.ass') {
    return text.match(/^Dialogue:.*$/gmu)?.flatMap(line => {
      const fields = line.slice(9).split(',');
      if (fields.length < 10) return [];
      return [{ startMs: readClock(fields[1]), endMs: readClock(fields[2]),
        text: fields.slice(9).join(',').replace(/\{[^}]*\}/gu, '').replace(/\\[nN]/gu, '\n') }];
    }) ?? [];
  }
  return text.trim().split(/\r?\n[ \t]*\r?\n/u).flatMap(block => {
    const lines = block.split(/\r?\n/u);
    const time = lines.findIndex(line => line.includes('-->'));
    const match = lines[time]?.match(/^(\d+:\d\d:\d\d[,.]\d{3})\s+-->\s+(\d+:\d\d:\d\d[,.]\d{3})/u);
    return match ? [{ startMs: readClock(match[1]), endMs: readClock(match[2]), text: lines.slice(time + 1).join('\n') }] : [];
  });
}

async function evidenceFromMedia(run, media, length) {
  const evidence = [];
  for (const [source, track] of [['ocr', media?.burnedSubtitles], ['asr', media?.transcript]]) {
    if (track?.status !== 'ready' || !track.json) continue;
    const { cues } = await readJson(localFile(run, track.json));
    for (const cue of cues ?? []) {
      const item = evidenceCue(cue, length, source);
      if (item) evidence.push(item);
    }
  }
  for (const track of media?.softSubtitles ?? []) {
    if (track.status !== 'ready' || !track.text || !track.path) continue;
    const contents = await readFile(localFile(run, track.path), 'utf8');
    for (const cue of parseEmbedded(contents, track.path)) {
      const item = evidenceCue(cue, length, 'embedded');
      if (item) evidence.push(item);
    }
  }
  return evidence;
}

function readBilingualCue(evidence) {
  const text = {};
  for (const line of evidence.text.split(/\r?\n/u)) {
    const fragment = line.trim();
    if (!fragment || !normalize(fragment)) continue;
    const code = /\p{Script=Han}/u.test(fragment) ? 'zh'
      : /[A-Za-z]/u.test(fragment) && !/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(fragment) ? 'en' : 'und';
    text[code] = [text[code], fragment].filter(Boolean).join(code === 'zh' ? '' : ' ');
  }
  return text;
}

function firstText(text) {
  return text.zh ?? text.en ?? Object.values(text)[0] ?? '';
}

function sameFingerprint(a, b) {
  return a !== null && b !== null && !!normalize(a) && normalize(a) === normalize(b);
}

function strongerText(old, next) {
  const result = { ...old };
  for (const [code, value] of Object.entries(next)) {
    if (!result[code] || normalize(value).includes(normalize(result[code]))) result[code] = value;
  }
  return result;
}

function speakerAndAction(catalog, window, speakerId) {
  const shots = catalog.shots.filter(shot => contact(shot, window) > 0);
  const speakers = [...new Set(shots.flatMap(shot => shot.speakers ?? []))].filter(id =>
    catalog.assets.some(asset => asset.type === 'character' && (asset.id === id || asset.aliases?.includes(id))));
  const specified = speakerId ?? (speakers.length === 1 ? speakers[0] : null);
  const speaker = specified && catalog.assets.find(asset => asset.type === 'character' &&
    (asset.id === specified || asset.aliases?.includes(specified)));
  if (speakerId && !speaker) throw new Error('Unknown speaker character asset ' + speakerId + '.');
  const anchor = [...shots].sort((a, b) => contact(b, window) - contact(a, window))[0];
  return { speakerId: speaker?.id ?? null, shotStarts: shots.map(shot => shot.startMs),
    performance: anchor?.action ? { action: anchor.action } : {} };
}

function candidateLines(catalog, evidence) {
  const kept = evidence.filter(cue => catalog.sourceRanges.some(range => contact(cue, range) > 0));
  const captionTracks = kept.filter(cue => cue.source === 'ocr' || cue.source === 'embedded');
  const visual = captionTracks.filter(cue => cue.source === 'ocr');
  const embeddedOnly = captionTracks.filter(cue => cue.source === 'embedded' &&
    !visual.some(match => contact(cue, match) >= 0.5 * (cue.endMs - cue.startMs)));
  const captions = [...visual, ...embeddedOnly];
  const unmatched = kept.filter(cue => cue.source === 'asr' &&
    !captions.some(match => contact(cue, match) >= 0.5 * Math.min(cue.endMs - cue.startMs, match.endMs - match.startMs)));
  const primary = [...captions, ...unmatched].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const joined = [];
  for (const item of primary) {
    const text = readBilingualCue(item);
    const prior = joined.at(-1);
    if (prior && item.startMs >= prior.startMs && item.startMs <= prior.endMs + 250 &&
      prior.evidence[0].source === item.source && sameFingerprint(firstText(prior.text), firstText(text))) {
      prior.endMs = Math.max(prior.endMs, item.endMs);
      prior.text = strongerText(prior.text, text);
      prior.evidence.push(item);
    } else joined.push({ startMs: item.startMs, endMs: item.endMs, text, evidence: [item] });
  }
  return joined.map((line, index) => {
    const { speakerId, shotStarts, performance } = speakerAndAction(catalog, line);
    const support = kept.filter(cue => cue.source !== line.evidence[0].source &&
      contact(cue, line) >= 0.6 * Math.min(cue.endMs - cue.startMs, line.endMs - line.startMs));
    const suggestions = [];
    for (const cue of support) {
      const proposed = readBilingualCue(cue);
      for (const [language, text] of Object.entries(proposed)) {
        if (!line.text[language] || !sameFingerprint(line.text[language], text)) {
          suggestions.push({ language, text, source: cue.source, startMs: cue.startMs, endMs: cue.endMs });
        }
      }
    }
    return {
      id: 'line-' + String(index + 1).padStart(3, '0'), startMs: line.startMs, endMs: line.endMs,
      original: { text: line.text, evidence: [...line.evidence, ...support] }, text: line.text, speakerId,
      speakerStatus: speakerId ? 'suggested' : 'unknown', timing: line.evidence[0].source === 'asr' ? 'speech-estimate' : 'on-screen',
      speechVerified: false, performance, shotStarts, review: 'candidate',
      ...(suggestions.length ? { suggestions } : {})
    };
  });
}

function validText(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) {
    throw new Error(label + ' needs text by language.');
  }
  return Object.fromEntries(Object.entries(value).map(([code, text]) => {
    if (typeof text !== 'string' || !text.trim() || text.includes('\0')) throw new Error('Empty or invalid text for ' + label + '.');
    return [language(code), text.trim()];
  }));
}

function readPerformance(value, prior, label) {
  const result = { ...prior };
  if (value === undefined) return result;
  if (!value || Array.isArray(value) || typeof value !== 'object' ||
      Object.keys(value).some(key => !performanceFields.includes(key))) {
    throw new Error('Invalid linked performance for ' + label + '. Use action, expression, gaze, mouth, or emotion.');
  }
  for (const [field, detail] of Object.entries(value)) {
    const text = validText(detail, label + ' ' + field);
    if (!text.zh || !text.en) throw new Error(label + ' ' + field + ' needs zh and en text.');
    result[field] = text;
  }
  return result;
}

async function prepareVoice(file, staging, id, windowMs) {
  if ((await stat(file)).isFile() !== true) throw new Error('Choose a local recording for ' + id + '.');
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_type:stream_disposition=attached_pic', '-of', 'json', file], { timeout: 30000 });
  const { streams } = JSON.parse(stdout);
  if (streams.filter(stream => stream.codec_type === 'audio').length !== 1 ||
      streams.some(stream => stream.codec_type !== 'audio' && !stream.disposition?.attached_pic)) {
    throw new Error('Supply a file with one audio track for ' + id + '.');
  }
  const staged = path.join(staging, id + '.wav');
  // Decode once to check the actual media rather than trusting the container duration.
  await exec('ffmpeg', ['-nostdin', '-v', 'error', '-i', file, '-map', '0:a:0', '-t', ((windowMs + 50) / 1000).toFixed(3),
    '-vn', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '1', '-map_metadata', '-1', staged], { timeout: 120000 });
  const raw = await exec('ffmpeg', ['-nostdin', '-v', 'error', '-i', staged, '-map', '0:a:0', '-f', 's16le', '-'],
    { encoding: 'buffer', maxBuffer: 96 * (windowMs + 100), timeout: 120000 });
  const length = raw.stdout.length / 96;
  if (length <= 0 || length > windowMs) {
    throw new Error('The recording for ' + id + ' must fit its confirmed ' + windowMs + ' ms speech window.');
  }
  if (!raw.stdout.some(sample => sample !== 0)) throw new Error('The recording for ' + id + ' is silent.');
  const sha256 = createHash('sha256').update(await readFile(staged)).digest('hex');
  return { path: 'performance/voices/' + id + '-' + sha256.slice(0, 20) + '.wav', durationMs: Math.ceil(length), sha256 };
}

async function applyReview(original, edit, context) {
  const { catalog, staging, reviewDir } = context;
  const id = original.id;
  if (edit.confirm !== true) throw new Error('Explicitly confirm ' + id + ' before applying its review.');
  if (edit.visible !== undefined && typeof edit.visible !== 'boolean') {
    throw new Error('The reviewed speaker visibility for ' + id + ' must be true or false.');
  }
  if (edit.discard === true) {
    if (edit.add || typeof edit.evidenceNote !== 'string' || !edit.evidenceNote.trim()) {
      throw new Error('Describe why the detected line ' + id + ' is not dialogue before discarding it.');
    }
    return { ...original, review: 'discarded', evidenceNote: edit.evidenceNote.trim() };
  }
  const startMs = edit.startMs ?? original.startMs;
  const endMs = edit.endMs ?? original.endMs;
  if (!cueInSource({ startMs, endMs }, catalog.durationMs) ||
      !catalog.sourceRanges.some(range => contact(range, { startMs, endMs }) > 0)) {
    throw new Error('Reviewed time for ' + id + ' must overlap the retained source timeline.');
  }
  const text = edit.text ? { ...original.text, ...validText(edit.text, id) } : original.text;
  const spokenLanguage = edit.spokenLanguage === undefined ? original.spokenLanguage : language(edit.spokenLanguage);
  const target = spokenLanguage?.split('-')[0];
  if (spokenLanguage && !text[spokenLanguage] && !text[target]) throw new Error('Add text in the spoken language for ' + id + '.');
  const utteranceChanged = Object.keys(text).some(code => text[code] !== original.text[code] &&
    (!original.spokenLanguage || code === spokenLanguage || code === target)) ||
    (original.spokenLanguage !== undefined && spokenLanguage !== original.spokenLanguage);
  const evidenceVerified = edit.evidenceVerified === true;
  const evidenceNote = typeof edit.evidenceNote === 'string' ? edit.evidenceNote.trim() : '';
  if (evidenceVerified && !evidenceNote) throw new Error('Describe the checked source evidence for ' + id + '.');
  if (edit.speechVerified === true && (!evidenceVerified || !spokenLanguage)) {
    throw new Error('Mark audible evidence and the spoken language to verify delivery for ' + id + '.');
  }
  const replacement = Boolean(edit.audioFile) || (utteranceChanged && !evidenceVerified);
  if (replacement && (!spokenLanguage || typeof edit.audioFile !== 'string' || !edit.audioFile.trim() ||
      !edit.performance?.action)) {
    throw new Error('Changing spoken words for ' + id + ' needs linked action, spoken language, and a local replacement audio file.');
  }
  if (replacement && (!catalog.sourceRanges.some(range => range.startMs <= startMs && range.endMs >= endMs))) {
    throw new Error('An edited voice cannot cross a removed range for ' + id + '.');
  }
  const { speakerId, shotStarts, performance } = speakerAndAction(catalog, { startMs, endMs }, edit.speakerId);
  if (replacement && !edit.speakerId) throw new Error('Confirm a character speaker for the edited line ' + id + '.');
  const reviewed = readPerformance(edit.performance, performance, id);
  const audio = replacement ? await prepareVoice(path.resolve(reviewDir, edit.audioFile), staging, id, endMs - startMs) : null;
  return {
    ...original, startMs, endMs, text, speakerId, shotStarts, performance: reviewed,
    timing: edit.startMs !== undefined || edit.endMs !== undefined ? 'reviewed' : original.timing,
    speakerStatus: edit.speakerId ? 'confirmed' : speakerId ? 'suggested' : 'unknown',
    captionVerified: Boolean(audio || evidenceVerified),
    speechVerified: Boolean(audio || edit.speechVerified === true),
    review: audio ? 'edited' : 'confirmed',
    ...(edit.visible !== undefined ? { visible: edit.visible } : {}),
    ...(spokenLanguage ? { spokenLanguage } : {}), ...(evidenceNote ? { evidenceNote } : {}),
    ...(audio ? { audio } : {})
  };
}

function catalogSignature(catalog) {
  return signature({
    durationMs: catalog.durationMs, sourceRanges: catalog.sourceRanges,
    shots: catalog.shots.map(({ startMs, endMs, speakers, action }) => ({ startMs, endMs, speakers, action })),
    characters: catalog.assets.filter(asset => asset.type === 'character').map(({ id, aliases }) => ({ id, aliases }))
  });
}

export async function loadPerformance(run) {
  const report = await readOptionalJson(path.join(run, 'performance.json'));
  if (!report) return null;
  const catalog = await loadCatalog(run);
  const state = await readOptionalJson(path.join(run, 'video-state.json'));
  if (report.version !== version || report.catalogSignature !== catalogSignature(catalog) ||
      (state?.sourceSha256 && state.sourceSha256 !== report.sourceSha256)) {
    throw new Error('Performance review belongs to a different source timeline. Build the review again.');
  }
  for (const audio of report.audioEdits ?? []) {
    const bytes = await readFile(localFile(run, audio.path));
    if (createHash('sha256').update(bytes).digest('hex') !== audio.sha256) {
      throw new Error('Edited voice changed after review. Rebuild the approved dialogue before use.');
    }
  }
  return report;
}

export async function buildPerformance({ runDir, reviewFile, keepOriginal = false }) {
  const run = path.resolve(runDir);
  const [catalog, media, state] = await Promise.all([loadCatalog(run), readOptionalJson(path.join(run, 'media.json')),
    readOptionalJson(path.join(run, 'video-state.json'))]);
  if (!Array.isArray(catalog.sourceRanges) || !catalog.sourceRanges.length || !Array.isArray(catalog.shots) ||
      !Array.isArray(catalog.assets)) throw new Error('Build the timeline before preparing dialogue.');
  if (media?.sourceSha256 && state?.sourceSha256 && media.sourceSha256 !== state.sourceSha256) {
    throw new Error('The dialogue evidence belongs to another source.');
  }
  const sourceSha256 = state?.sourceSha256 ?? media?.sourceSha256 ?? null;
  const evidence = await evidenceFromMedia(run, media, catalog.durationMs);
  const candidates = candidateLines(catalog, evidence);
  const evidenceSignature = signature({ sourceSha256, evidence, catalog: catalogSignature(catalog) });
  const edits = reviewFile ? await readJson(path.resolve(reviewFile)) : { lines: [] };
  if (!Array.isArray(edits?.lines) || (edits.sourceSha256 && edits.sourceSha256 !== sourceSha256) ||
      (edits.evidenceSignature && edits.evidenceSignature !== evidenceSignature)) {
    throw new Error('Dialogue review does not match this run or its current evidence.');
  }
  const reviewMap = new Map();
  for (const row of edits.lines) {
    const id = assertId(row?.id);
    if (reviewMap.has(id)) throw new Error('Each dialogue line may be reviewed only once.');
    reviewMap.set(id, row);
  }
  const staging = reviewFile ? await mkdtemp(path.join(run, '.performance-')) : null;
  try {
    const lines = [];
    const context = { catalog, staging, reviewDir: reviewFile ? path.dirname(path.resolve(reviewFile)) : null };
    for (const line of candidates) {
      const row = reviewMap.get(line.id);
      if (row) {
        reviewMap.delete(line.id);
        if (row.add) throw new Error('Cannot add a line with existing ID ' + line.id + '.');
        lines.push(await applyReview(line, row, context));
      } else lines.push(keepOriginal ? { ...line, review: 'kept' } : line);
    }
    for (const [id, row] of reviewMap) {
      if (!row.add) throw new Error('Unknown dialogue line ' + id + '.');
      if (!row.text) throw new Error('Provide text for added line ' + id + '.');
      lines.push(await applyReview({
        id, startMs: row.startMs, endMs: row.endMs, text: {}, original: { text: {}, evidence: [] }, timing: 'manual'
      }, row, context));
    }
    lines.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    const active = lines.filter(line => line.review !== 'discarded');
    const audioEdits = active.filter(line => line.audio).map(line => {
      if (active.some(other => other.id !== line.id && contact(other, line) > 0)) {
        throw new Error('Edited dialogue ' + line.id + ' overlaps another line. Confirm separate speech windows first.');
      }
      return { id: line.id, startMs: line.startMs, endMs: line.endMs, ...line.audio };
    });
    for (const audio of audioEdits) {
      const destination = localFile(run, audio.path);
      await mkdir(path.dirname(destination), { recursive: true });
      await rename(path.join(staging, audio.id + '.wav'), destination);
    }
    const report = {
      version, sourceSha256, evidenceSignature, catalogSignature: catalogSignature(catalog),
      status: !active.length ? 'none' : active.some(line => line.review === 'candidate') ? 'needs-review' : 'ready',
      lines, edited: Boolean(audioEdits.length), audioEdits, artifacts: audioEdits.map(({ path }) => ({ kind: 'edited-dialogue', path }))
    };
    await writeJson(path.join(run, 'performance.json'), report);
    return report;
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
  }
}

export function performanceForUnit(report, unit) {
  return (report?.lines ?? []).flatMap(line => {
    if (line.review === 'discarded') return [];
    const startMs = Math.max(line.startMs, unit.startMs);
    const endMs = Math.min(line.endMs, unit.endMs);
    if (endMs <= startMs) return [];
    const { id, text, speakerId, speakerStatus, spokenLanguage, performance, review, timing, speechVerified, visible } = line;
    return [{ id, startMs, endMs, text, speakerId, speakerStatus, spokenLanguage, performance, review, timing,
      speechVerified, ...(visible !== undefined ? { visible } : {}), ...(startMs > line.startMs ? { continuing: true } : {}) }];
  });
}
