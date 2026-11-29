import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { localFile, readOptionalJson } from './core.mjs';

const exec = promisify(execFile);
const seconds = ms => (ms / 1000).toFixed(6);
const ffmpeg = args => exec('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { timeout: 120000 });

async function verify(file, expected) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  if (hash.digest('hex') !== expected) throw new Error('A confirmed replacement recording changed. Review the line again.');
}

function audioInput(input, originMs = 0) {
  const alignment = originMs > 0 ? `adelay=${originMs}:all=1,`
    : originMs < 0 ? `atrim=start=${seconds(-originMs)},asetpts=PTS-STARTPTS,` : '';
  return `[${input}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS,${alignment}apad`;
}

function cut(startMs, endMs) {
  return `atrim=start=${seconds(startMs)}:end=${seconds(endMs)},asetpts=PTS-STARTPTS`;
}

async function renderEdit({ base, accompaniment, edits, originMs, sourceDuration, output }) {
  const inputs = ['-i', base];
  if (accompaniment) inputs.push('-i', accompaniment);
  const filters = [];
  const sections = [];
  const append = filter => {
    const label = 'cut' + sections.length;
    filters.push(filter + '[' + label + ']');
    sections.push('[' + label + ']');
  };
  let startMs = 0;
  for (const [index, edit] of edits.entries()) {
    if (edit.startMs > startMs) append(audioInput(0, originMs) + ',' + cut(startMs, edit.startMs));
    const input = index + (accompaniment ? 2 : 1);
    inputs.push('-i', edit.file);
    const voice = audioInput(input) + ',' + cut(0, edit.endMs - edit.startMs);
    if (accompaniment) {
      filters.push(voice + '[voice' + index + ']', audioInput(1, originMs) + ',' +
        cut(edit.startMs, edit.endMs) + '[bed' + index + ']');
      append('[voice' + index + '][bed' + index + ']amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.98:latency=1');
    } else append(voice);
    startMs = edit.endMs;
  }
  if (sourceDuration > startMs) append(audioInput(0, originMs) + ',' + cut(startMs, sourceDuration));
  filters.push(sections.join('') + 'concat=n=' + sections.length + ':v=0:a=1[a]');
  await ffmpeg([...inputs, '-filter_complex', filters.join(';'), '-map', '[a]', '-c:a', 'pcm_s16le', '-map_metadata', '-1', output]);
}

export async function prepareDialogueAudio(run, performance, mode) {
  if (!performance?.lines?.length) return null;
  const media = await readOptionalJson(path.join(run, 'media.json'));
  if (!media || media.sourceSha256 !== performance.sourceSha256) {
    throw new Error('Extract dialogue audio from this source before preparing the recreation.');
  }
  const raw = media.stems?.status === 'ready' ? media.stems.vocals : null;
  const edits = [...(performance.audioEdits ?? [])].sort((a, b) => a.startMs - b.startMs);
  if (!edits.length) return raw ? { source: raw, originMs: media.audio.startMs ?? 0, kind: 'separated-vocals' } : null;
  if (!raw) throw new Error('Changing spoken audio needs a prepared vocal stem.');
  let previousEnd = 0;
  for (const edit of edits) {
    if (edit.startMs < previousEnd || edit.endMs > media.durationMs || edit.endMs <= edit.startMs) {
      throw new Error('Confirmed replacement recordings must occupy separate source intervals.');
    }
    previousEnd = edit.endMs;
    edit.file = localFile(run, edit.path);
    await verify(edit.file, edit.sha256);
  }
  const directory = path.join(run, 'speech');
  await mkdir(directory, { recursive: true });
  const staging = await mkdtemp(path.join(directory, '.edit-'));
  try {
    const shared = { edits, originMs: media.audio.startMs ?? 0, sourceDuration: media.durationMs };
    const vocalPath = 'speech/edited-vocals.wav';
    const vocals = path.join(staging, 'vocals.wav');
    await renderEdit({ ...shared, base: localFile(run, raw), output: vocals });
    let mixPath;
    if (mode === 'original') {
      if (!media.stems.accompaniment || !media.audio.path) {
        throw new Error('Keeping the original mix around an edited line needs the original audio and accompaniment stem.');
      }
      const mix = path.join(staging, 'mix.wav');
      await renderEdit({ ...shared, base: localFile(run, media.audio.path),
        accompaniment: localFile(run, media.stems.accompaniment), output: mix });
      mixPath = 'speech/edited-mix.wav';
      await rename(mix, localFile(run, mixPath));
    }
    await rename(vocals, localFile(run, vocalPath));
    return { source: vocalPath, originMs: 0, kind: 'edited-vocals', vocals: vocalPath, ...(mixPath ? { mix: mixPath } : {}) };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function prepareSpeechReference(run, unit, speech) {
  if (!speech || !unit.dialogue?.length) return null;
  const id = unit.id + '-dialogue';
  const relative = 'recreation/audio/' + id + '.wav';
  const output = localFile(run, relative);
  await mkdir(path.dirname(output), { recursive: true });
  await ffmpeg(['-i', localFile(run, speech.source), '-filter_complex',
    audioInput(0, speech.originMs) + ',' + cut(unit.startMs, unit.endMs) + '[a]',
    '-map', '[a]', '-ac', '1', '-c:a', 'pcm_s16le', '-map_metadata', '-1', output]);
  return { id, path: relative, kind: speech.kind };
}
