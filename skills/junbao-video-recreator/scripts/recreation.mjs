import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadCatalog, localFile, readJson, readOptionalJson, writeJson } from './core.mjs';
import { prepareMotion } from './motion.mjs';
import { prepareSoundtrack, soundtrackModes } from './soundtrack.mjs';
import { readMusicJob } from './production.mjs';
import { buildPerformance, loadPerformance, performanceForUnit } from './performance.mjs';
import { prepareDialogueAudio, prepareSpeechReference } from './speech.mjs';

const exec = promisify(execFile);
const manifestFile = run => path.join(run, 'recreation.json');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clock = ms => (ms / 1000).toFixed(3);

export async function generationUnits(run) {
  const { segments } = await readJson(path.join(run, 'segments.json'));
  const units = [];
  let outputMs = 0;
  for (const segment of segments) {
    let shots = [];
    const flush = () => {
      if (!shots.length) return;
      const startMs = shots[0].startMs;
      const endMs = shots.at(-1).endMs;
      units.push({
        id: 'u' + String(units.length + 1).padStart(3, '0'), segmentId: segment.id,
        startMs, endMs, outputStartMs: outputMs, outputEndMs: outputMs + endMs - startMs,
        assets: [...new Set(shots.flatMap(shot => shot.assets))], shots
      });
      outputMs += endMs - startMs;
      shots = [];
    };
    for (const shot of segment.shots) {
      if (!shot.continuation) flush();
      shots.push(shot);
    }
    flush();
  }
  if (!units.length) throw new Error('Build the source analysis before preparing motion and audio.');
  return { units, durationMs: outputMs };
}

async function analysisHash(run) {
  return digest(await Promise.all(['catalog.json', 'segments.json'].map(
    async file => createHash('sha256').update(await readFile(path.join(run, file))).digest('hex')
  )));
}

export async function loadRecreation(run) {
  const report = await readOptionalJson(manifestFile(run));
  if (report && report.analysisHash !== await analysisHash(run)) {
    throw new Error('Source analysis changed. Prepare the recreation again before using its timeline.');
  }
  if (report?.inputs) {
    for (const [file, signature] of Object.entries(report.inputs)) {
      if (signature !== digest(await readJson(localFile(run, file)))) {
        throw new Error('Prepared recreation inputs changed. Finish preparation again before using the timeline.');
      }
    }
  }
  return report;
}

async function fileHash(input) {
  const sha = createHash('sha256');
  for await (const chunk of createReadStream(input)) sha.update(chunk);
  return sha.digest('hex');
}

async function verifySource(run, input) {
  const state = await readJson(path.join(run, 'video-state.json'));
  if (state.sourceSha256 !== await fileHash(input)) throw new Error('The input differs from the source used for this run.');
  return state.sourceSha256;
}

function parseMusicBrief(document) {
  const fallback = {
    zh: '创作可作为视频配乐的纯音乐。使用清晰节拍和自然段落起伏。提供完整覆盖时长的连续音乐。',
    en: 'Create instrumental background music with a clear rhythm and natural dynamics across the full requested duration.'
  };
  if (!document) return fallback;
  for (const language of ['zh', 'en']) {
    if (typeof document[language] !== 'string' || !document[language].trim()) {
      throw new Error('The music brief needs both zh and en text.');
    }
  }
  return { zh: document.zh.trim() + '\n' + fallback.zh, en: document.en.trim() + '\n' + fallback.en };
}

async function audioReference(run, unit, source) {
  const relative = 'recreation/audio/' + unit.id + '.m4a';
  const file = localFile(run, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await exec('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-ss', clock(unit.outputStartMs),
    '-i', localFile(run, source.path), '-t', clock(unit.outputEndMs - unit.outputStartMs),
    '-map', '0:a:0', '-vn', '-c:a', 'aac', '-b:a', '160k', file], { timeout: 120000 });
  return { id: unit.id + '-audio', path: relative };
}

export async function prepareRecreation(run, input, options) {
  if (!soundtrackModes.includes(options.audioMode)) throw new Error('Choose original, vocals, custom, generated, or none for --audio.');
  if (Boolean(options.audioFile) !== (options.audioMode === 'custom')) {
    throw new Error('Supply --audio-file for custom audio. Generated music uses the approved music job.');
  }
  if (options.musicBrief && options.audioMode !== 'generated') throw new Error('--music-brief needs --audio generated.');
  if (options.motionMode !== 'depth' && (options.depthFile || options.depthShots?.length || options.depthStartMs)) {
    throw new Error('Depth inputs need --motion depth.');
  }
  if (options.syncPolicy && !['driven', 'post', 'approximate'].includes(options.syncPolicy)) {
    throw new Error('Choose driven, post, or approximate lip sync.');
  }
  const sourceSha256 = await verifySource(run, input);
  const catalog = await loadCatalog(run);
  const { units, durationMs } = await generationUnits(run);
  const startHash = await analysisHash(run);
  const prior = await readOptionalJson(manifestFile(run));
  const briefSource = options.musicBrief ? await readJson(options.musicBrief) : prior?.musicBriefSource;
  const music = options.audioMode === 'generated'
    ? { id: 'bgm', durationMs, brief: parseMusicBrief(briefSource) }
    : null;
  const musicJob = music ? await readMusicJob(run, 'bgm') : null;
  if (musicJob && musicJob.state !== 'retry' &&
      musicJob.binding?.requestHash !== digest({ id: music.id, durationMs: music.durationMs, prompt: music.brief })) {
    throw new Error('An approved music task already owns this brief and duration. Reuse its soundtrack or switch to a local audio file.');
  }
  const musicFile = musicJob?.state === 'ready' ? localFile(run, musicJob.file) : undefined;
  const performance = options.lyricsOnly ? null : await loadPerformance(run) ?? await buildPerformance({ runDir: run });
  if (performance?.audioEdits?.length && !['original', 'vocals'].includes(options.audioMode)) {
    throw new Error('Choose original or vocals when the approved edited dialogue should be heard in the final video.');
  }
  const speech = await prepareDialogueAudio(run, performance, options.audioMode);
  const defaultCaptions = (performance?.lines ?? []).filter(line => line.captionVerified &&
      ['confirmed', 'edited'].includes(line.review))
    .map(line => ({ startMs: line.startMs, endMs: line.endMs,
      text: [line.text.zh, line.text.en].filter(Boolean).join('\n') || Object.values(line.text).filter(Boolean).join('\n'),
      source: 'user' }));
  const soundtrack = await prepareSoundtrack({
    runDir: run, mode: options.audioMode, audioFile: options.audioFile ?? musicFile, lyricsFile: options.lyricsFile,
    reviewedCues: performance?.audioEdits?.length || (!options.lyricsFile && defaultCaptions.length) ? defaultCaptions : undefined,
    editedSpeech: speech
  });
  if (soundtrack.sourceSha256 !== sourceSha256) throw new Error('Extract media from the source used by this run.');
  const actions = options.actionCues ? await readJson(options.actionCues) : [];
  const actionCues = Array.isArray(actions) ? actions : actions.cues;
  if (!Array.isArray(actionCues)) throw new Error('Action cues must be an array or a JSON object with a cues array.');
  const motion = await prepareMotion({
    runDir: run, input, catalog, segments: units, motionMode: options.motionMode,
    depthFile: options.depthFile, depthStartMs: options.depthStartMs, depthShots: options.depthShots, actionCues
  });
  const motionById = new Map(motion.units.map(unit => [unit.id, unit]));
  const artifacts = [];
  for (const unit of units) {
    const item = motionById.get(unit.id);
    if (!item) throw new Error('Missing motion result for ' + unit.id + '.');
    unit.transition = units[0] !== unit && unit.shots[0].continuation !== true ? 'cut' : item.transition;
    unit.motion = {
      mode: item.mode ?? (options.motionMode === 'depth' && (!options.depthShots?.length || options.depthShots.includes(unit.id))
        ? 'depth' : 'storyboard'),
      keyframes: item.keyframes.map(frame => ({ id: unit.id + '-' + frame.id, path: frame.path, atMs: frame.sourceMs })),
      board: { id: unit.id + '-board', path: item.storyboard },
      depth: item.depth?.path ? { ...item.depth, id: item.depth.id ?? unit.id + '-depth' } : item.depth,
      events: item.cues.map(cue => ({ ...cue, atMs: cue.sourceMs, endMs: cue.endSourceMs }))
    };
    unit.lyrics = (soundtrack.lyrics?.sourceCues ?? [])
      .filter(cue => cue.endMs > unit.startMs && cue.startMs < unit.endMs)
      .map(cue => ({ ...cue, startMs: Math.max(cue.startMs, unit.startMs), endMs: Math.min(cue.endMs, unit.endMs) }));
    unit.dialogue = performance ? performanceForUnit(performance, unit) : [];
    unit.assets = [...new Set([...unit.assets, ...unit.dialogue.map(line => line.speakerId).filter(Boolean)])];
    const speechReference = await prepareSpeechReference(run, unit, speech);
    if (speechReference) {
      unit.speechReference = speechReference;
      artifacts.push({ kind: 'dialogue-audio-reference', path: speechReference.path });
    }
    if (soundtrack.selectedAudio?.path) {
      unit.audioReference = await audioReference(run, unit, soundtrack.selectedAudio);
      artifacts.push({ kind: 'timing-audio', path: unit.audioReference.path });
    }
  }
  if (startHash !== await analysisHash(run)) throw new Error('The source analysis changed during preparation. Rerun preparation.');
  const status = music && !musicFile ? 'pending-music' : 'ready';
  const activeMedia = await Promise.all([soundtrack.selectedAudio?.path, soundtrack.lyrics?.path]
    .map(relative => relative ? fileHash(localFile(run, relative)) : null));
  const inputs = { 'soundtrack.json': digest(soundtrack), 'motion.json': digest(motion) };
  if (performance) inputs['performance.json'] = digest(performance);
  const syncPolicy = options.syncPolicy ?? 'driven';
  const revision = digest({ analysis: startHash, status, inputs, units, activeMedia, syncPolicy });
  const report = {
    version: 1, workflowVersion: 4, status, sourceSha256, durationMs, analysisHash: startHash, revision, inputs, units, syncPolicy,
    dialogueStatus: performance?.status ?? 'none',
    soundtrack: { mode: soundtrack.mode, lyrics: soundtrack.lyrics?.path ?? null, selectedAudio: soundtrack.selectedAudio?.path ?? null },
    ...(music ? { music } : {}), ...(music && briefSource ? { musicBriefSource: briefSource } : {}), artifacts
  };
  await writeJson(manifestFile(run), report);
  return report;
}
