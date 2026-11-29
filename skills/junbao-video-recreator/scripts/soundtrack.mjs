import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertId, atomicWrite, localFile, readJson, writeJson } from './core.mjs';

export const soundtrackModes = ['original', 'vocals', 'custom', 'generated', 'none'];
const lyricSources = new Set(['ocr', 'embedded', 'user']);
const exec = promisify(execFile);
const ffmpeg = args => exec('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args]);
const seconds = ms => (ms / 1000).toFixed(6);

function finiteMs(seconds) {
  const value = Number(seconds);
  return Number.isFinite(value) ? Math.round(value * 1000) : null;
}

export function soundtrackRanges(clips, durationMs) {
  if (!Array.isArray(clips) || clips.length === 0) throw new Error('No source ranges to soundtrack. Build the run first.');
  const ranges = [];
  for (const { startMs, endMs } of clips) {
    if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 ||
        endMs <= startMs || endMs > durationMs || startMs < (ranges.at(-1)?.endMs ?? 0)) {
      throw new Error('Soundtrack source ranges must be ordered and within the source duration.');
    }
    const last = ranges.at(-1);
    if (last?.endMs === startMs) last.endMs = endMs;
    else ranges.push({ startMs, endMs });
  }
  return ranges;
}

async function audioInfo(file) {
  if (!(await stat(file)).isFile()) throw new Error('Choose a local audio file.');
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_entries',
    'stream=index,codec_name,codec_type,channels,duration:stream_disposition=default,attached_pic:format=duration',
    '-of', 'json', file]);
  const { streams, format } = JSON.parse(stdout);
  const tracks = streams.filter(stream => stream.codec_type === 'audio');
  const audio = tracks.find(track => track.disposition?.default) ?? tracks[0];
  if (!audio) throw new Error('The supplied file has no decodable audio track.');
  const durationMs = finiteMs(audio.duration) ?? (streams.every(stream => stream === audio || stream.disposition?.attached_pic)
    ? finiteMs(format?.duration) : null);
  return { streamIndex: audio.index, codec: audio.codec_name, channels: audio.channels, durationMs };
}

async function fingerprint(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function alignedFilter(streamIndex, originMs, ranges, padding) {
  const alignment = originMs > 0 ? `,adelay=${originMs}:all=1`
    : originMs < 0 ? `,atrim=start=${seconds(-originMs)},asetpts=PTS-STARTPTS` : '';
  const input = `[0:${streamIndex}]aresample=48000,asetpts=PTS-STARTPTS${alignment}${padding ? ',apad' : ''}`;
  const select = ({ startMs, endMs }) => `atrim=start=${seconds(startMs)}:end=${seconds(endMs)},asetpts=PTS-STARTPTS`;
  if (ranges.length === 1) return `${input},${select(ranges[0])}[a]`;
  const split = ranges.map((_, i) => `[src${i}]`).join('');
  const sections = ranges.map((range, i) => `[src${i}]${select(range)}[range${i}]`);
  const output = ranges.map((_, i) => `[range${i}]`).join('');
  return [`${input},asplit=${ranges.length}${split}`, ...sections, `${output}concat=n=${ranges.length}:v=0:a=1[a]`].join(';');
}

async function trimAudio({ input, output, ranges, durationMs, originMs = 0, sourceBased }) {
  const track = await audioInfo(input);
  if (!sourceBased && track.durationMs < durationMs) {
    throw new Error(`Background music must be at least ${seconds(durationMs)} seconds. Received ${seconds(track.durationMs ?? 0)} seconds.`);
  }
  const codec = path.extname(output) === '.wav' ? ['-c:a', 'pcm_s16le'] : ['-c:a', 'aac', '-b:a', '192k'];
  await ffmpeg(['-i', input, '-filter_complex', alignedFilter(track.streamIndex, originMs, ranges, sourceBased),
    '-map', '[a]', ...codec, '-map_metadata', '-1', output]);
  const result = await audioInfo(output);
  if (!result.durationMs || Math.abs(result.durationMs - durationMs) > 2) {
    throw new Error('The cleaned soundtrack does not match the kept timeline. Check that uploaded audio decodes fully.');
  }
  return { status: 'ready', durationMs, codec: result.codec, channels: result.channels, sha256: await fingerprint(output) };
}

function srtTime(ms) {
  const time = [Math.floor(ms / 3_600_000), Math.floor(ms / 60_000) % 60, Math.floor(ms / 1000) % 60];
  return time.map(value => String(value).padStart(2, '0')).join(':') + ',' + String(ms % 1000).padStart(3, '0');
}

function parseCue(cue, durationMs) {
  const { startMs, endMs, text, source } = cue ?? {};
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 ||
      endMs <= startMs || endMs > durationMs || !lyricSources.has(source) ||
      typeof text !== 'string' || !text.trim() || text.length > 500 || text.includes('\0')) {
    throw new Error('Reviewed caption cues need in-bounds source startMs/endMs, text and source (ocr, embedded, or user).');
  }
  return { startMs, endMs, text: text.split(/\r\n?|\n/u).map(line => line.trim()).filter(Boolean).join('\n'), source };
}

async function reviewedLyrics({ mode, lyricsFile, reviewedCues, sourceRanges, sourceDuration, staging }) {
  if (!['original', 'vocals'].includes(mode)) return { status: 'disabled', sourceCues: [], cues: [] };
  const input = reviewedCues ?? (lyricsFile ? (await readJson(path.resolve(lyricsFile)))?.cues : undefined);
  if (!lyricsFile && input === undefined) return { status: 'unreviewed', sourceCues: [], cues: [] };
  if (!Array.isArray(input)) throw new Error('Reviewed lyrics JSON needs a cues array.');
  const sourceCues = input.map(cue => parseCue(cue, sourceDuration)).sort((a, b) => a.startMs - b.startMs);
  const keptCues = new Set();
  const cues = [];
  let offset = 0;
  for (const { startMs, endMs } of sourceRanges) {
    for (const cue of sourceCues) {
      if (cue.startMs >= endMs) break;
      const start = Math.max(cue.startMs, startMs);
      const end = Math.min(cue.endMs, endMs);
      if (start >= end) continue;
      keptCues.add(cue);
      cues.push({ startMs: offset + start - startMs, endMs: offset + end - startMs, text: cue.text, source: cue.source });
    }
    offset += endMs - startMs;
  }
  if (!cues.length) return { status: 'none', sourceCues: [], cues: [] };
  const filename = 'lyrics.srt';
  const srt = cues.map((cue, i) => `${i + 1}\n${srtTime(cue.startMs)} --> ${srtTime(cue.endMs)}\n${cue.text}\n`).join('\n');
  await writeFile(path.join(staging, filename), srt, { mode: 0o600 });
  return { status: 'ready', sourceCues: [...keptCues], cues, sha256: await fingerprint(path.join(staging, filename)), filename };
}

export async function loadSoundtrackForAssembly(run, soundtrack, sourceSha256, sourceRanges, durationMs) {
  if (soundtrack.status !== 'ready' || !soundtrackModes.includes(soundtrack.mode) || soundtrack.sourceSha256 !== sourceSha256 ||
      soundtrack.durationMs !== durationMs || JSON.stringify(soundtrack.sourceRanges) !== JSON.stringify(sourceRanges)) {
    throw new Error('Prepare a complete soundtrack for the current kept source timeline before assembling.');
  }
  if (soundtrack.lyrics?.status === 'ready' && !['original', 'vocals'].includes(soundtrack.mode)) {
    throw new Error('Only the original soundtrack and vocals modes can use source lyrics.');
  }
  const checked = async artifact => {
    if (!artifact?.path || !artifact.sha256) throw new Error('A prepared audio or caption artifact is missing.');
    const file = localFile(run, artifact.path);
    if (await fingerprint(file) !== artifact.sha256) throw new Error('A prepared audio or caption artifact changed. Prepare the soundtrack again.');
    return file;
  };
  return { audioFile: soundtrack.mode === 'none' ? null : await checked(soundtrack.selectedAudio),
    captionFile: soundtrack.lyrics?.status === 'ready' ? await checked(soundtrack.lyrics) : null };
}

/** Create copies aligned to the kept edit without publishing the raw extraction. */
export async function prepareSoundtrack({ runDir, mode, audioFile, lyricsFile, reviewedCues, editedSpeech } = {}) {
  if (!soundtrackModes.includes(mode)) throw new Error('Choose original, vocals, custom, generated, or none.');
  const externalMusic = mode === 'custom' || mode === 'generated';
  if ((mode === 'custom' && !audioFile) || (!externalMusic && audioFile)) {
    throw new Error('Supply a local music file for the custom mode; generated mode accepts its approved output file.');
  }
  const run = path.resolve(runDir);
  const [catalog, media] = await Promise.all(['catalog.json', 'media.json'].map(file => readJson(path.join(run, file))));
  if (catalog.durationMs !== media.durationMs) throw new Error('The media extraction does not match the current source duration.');
  const sourceRanges = soundtrackRanges(catalog.sourceRanges, catalog.durationMs);
  const durationMs = sourceRanges.reduce((sum, { startMs, endMs }) => sum + endMs - startMs, 0);
  if (mode === 'original' && media.audio.status !== 'ready') throw new Error('No original audio is available. Choose music or silence.');
  if (mode === 'vocals' && media.stems.status !== 'ready') throw new Error('No vocal stem is available. Extract the vocal stem first or choose a different sound mode.');
  const directory = path.join(run, 'soundtrack');
  await mkdir(directory, { recursive: true });
  const lock = path.join(directory, '.prepare.lock');
  const handle = await open(lock, 'wx', 0o600).catch(error => {
    if (error.code === 'EEXIST') throw new Error('Another soundtrack preparation is in progress. Wait before trying again.');
    throw error;
  });
  let staging;
  try {
    staging = await mkdtemp(path.join(directory, '.prepare-'));
    const origin = Number.isSafeInteger(media.audio.startMs) ? media.audio.startMs : 0;
    const artifacts = [];
    const preparing = [];
    const stageArtifact = (kind, filename) => {
      preparing.push(filename);
      const path = `soundtrack/${filename}`;
      artifacts.push({ kind, path });
      return path;
    };
    const clean = async (kind, raw, name, originMs = origin) => {
      const result = await trimAudio({ input: localFile(run, raw), output: path.join(staging, name),
        ranges: sourceRanges, durationMs, originMs, sourceBased: true });
      return { ...result, path: stageArtifact(kind, name) };
    };
    let selectedAudio = null;
    if (externalMusic && audioFile) {
      const name = 'selected-music.m4a';
      selectedAudio = await trimAudio({ input: path.resolve(audioFile), output: path.join(staging, name),
        ranges: [{ startMs: 0, endMs: durationMs }], durationMs, sourceBased: false });
      selectedAudio.path = stageArtifact('selected-music', name);
    }
    const original = media.audio.status === 'ready'
      ? await clean('clean-original-audio', media.audio.path, 'original.m4a') : { status: media.audio.status };
    const vocals = media.stems.status === 'ready'
      ? await clean('clean-vocals', media.stems.vocals, 'vocals.wav') : { status: media.stems.status };
    if (mode === 'original') selectedAudio = original;
    if (mode === 'vocals') selectedAudio = vocals;
    if (mode === 'original' && editedSpeech?.mix) selectedAudio = await clean('edited-mix', editedSpeech.mix, 'edited-mix.m4a', 0);
    if (mode === 'vocals' && editedSpeech?.vocals) selectedAudio = await clean('edited-vocals', editedSpeech.vocals, 'edited-vocals.wav', 0);
    const { filename, ...review } = await reviewedLyrics({ mode, lyricsFile, reviewedCues,
      sourceRanges, sourceDuration: catalog.durationMs, staging });
    const lyrics = filename ? { ...review, path: stageArtifact('reviewed-lyrics', filename) } : review;
    const report = { version: 1, status: mode === 'generated' && !audioFile ? 'pending-music' : 'ready',
      mode, sourceSha256: media.sourceSha256, sourceRanges, durationMs, original, vocals, selectedAudio, lyrics, artifacts };
    for (const name of preparing) await rename(path.join(staging, name), path.join(directory, name));
    await writeJson(path.join(run, 'soundtrack.json'), report);
    return report;
  } finally {
    await handle.close();
    await rm(lock, { force: true });
    if (staging) await rm(staging, { recursive: true, force: true });
  }
}

/** Reuse the exact selected mix for a locally assembled subsection, including edited dialogue. */
export async function sliceSoundtrack(run, soundtrack, clips, id, sourceDuration) {
  const sourceRanges = soundtrackRanges(clips, sourceDuration);
  const durationMs = sourceRanges.reduce((sum, range) => sum + range.endMs - range.startMs, 0);
  const master = await loadSoundtrackForAssembly(run, soundtrack, soundtrack.sourceSha256,
    soundtrack.sourceRanges, soundtrack.durationMs);
  const byOutput = [];
  let offset = 0;
  for (const range of soundtrack.sourceRanges) {
    for (const part of sourceRanges) {
      const start = Math.max(range.startMs, part.startMs);
      const end = Math.min(range.endMs, part.endMs);
      if (end > start) byOutput.push({ startMs: offset + start - range.startMs, endMs: offset + end - range.startMs });
    }
    offset += range.endMs - range.startMs;
  }
  if (byOutput.reduce((sum, range) => sum + range.endMs - range.startMs, 0) !== durationMs) {
    throw new Error('The section extends outside the prepared soundtrack.');
  }
  const prefix = 'soundtrack/sections/' + assertId(id);
  const staging = await mkdtemp(path.join(run, '.soundtrack-section-'));
  const artifacts = [];
  try {
    const publish = async (kind, name) => {
      const relative = prefix + '/' + name;
      await atomicWrite(localFile(run, relative), await readFile(path.join(staging, name)));
      artifacts.push({ kind, path: relative });
      return relative;
    };
    let selectedAudio = null;
    if (master.audioFile) {
      const name = 'mix.m4a';
      selectedAudio = await trimAudio({ input: master.audioFile, output: path.join(staging, name),
        ranges: byOutput, durationMs, sourceBased: false });
      selectedAudio.path = await publish('section-soundtrack', name);
    }
    const { filename, ...review } = await reviewedLyrics({ mode: soundtrack.mode, reviewedCues: soundtrack.lyrics?.sourceCues,
      sourceRanges, sourceDuration, staging });
    const lyrics = filename ? { ...review, path: await publish('section-subtitles', filename) } : review;
    return { ...soundtrack, durationMs, sourceRanges, selectedAudio, lyrics, artifacts };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
