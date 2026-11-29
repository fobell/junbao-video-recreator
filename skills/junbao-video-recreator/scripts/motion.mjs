import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rename, rm, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertId, readOptionalJson, writeJson } from './core.mjs';

const exec = promisify(execFile);
const ffmpeg = args => exec('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { windowsHide: true });
const clock = ms => (ms / 1000).toFixed(6);
const millis = value => Number.isFinite(Number(value)) ? Math.round(Number(value) * 1000) : null;
const sampleRate = 8000;
const windowMs = 20;
const maxKeyframes = 8;
const checkpoint = 'video_depth_anything_vits.pth';

async function mediaInfo(file) {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]);
  const { streams, format } = JSON.parse(stdout);
  const stream = streams.find(item => item.codec_type === 'video' && !item.disposition?.attached_pic);
  if (!stream || !(stream.width > 0 && stream.height > 0)) throw new Error('Expected a readable video stream for motion references.');
  const durationMs = millis(stream.duration) ?? millis(format?.duration);
  if (!(durationMs > 0)) throw new Error('Motion input needs a known, positive duration.');
  const audioTracks = streams.filter(item => item.codec_type === 'audio');
  const audio = audioTracks.find(item => item.disposition?.default) ?? audioTracks[0];
  const rotation = stream.side_data_list?.find(item => Number.isFinite(item.rotation))?.rotation ?? 0;
  const sideways = Math.abs(rotation % 180) === 90;
  const [frames, seconds] = stream.avg_frame_rate.split('/').map(Number);
  const frameMs = frames && seconds ? Math.ceil(seconds * 1000 / frames) : 42;
  return { durationMs, frameMs, videoIndex: stream.index,
    width: sideways ? stream.height : stream.width, height: sideways ? stream.width : stream.height,
    audio, audioOffsetMs: (millis(audio?.start_time) ?? 0) - (millis(stream.start_time) ?? 0) };
}

async function fileHash(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

function noteCues(cues, durationMs) {
  if (!Array.isArray(cues)) throw new Error('Action cues must be a JSON array.');
  return cues.map(cue => {
    const { atMs, endMs, zh, en, kind = 'action' } = cue ?? {};
    if (!Number.isInteger(atMs) || atMs < 0 || atMs >= durationMs ||
        (endMs !== undefined && (!Number.isInteger(endMs) || endMs <= atMs || endMs > durationMs)) ||
        !['action', 'accent', 'cut'].includes(kind) || [zh, en].some(text => typeof text !== 'string' || !text.trim())) {
      throw new Error('Each action cue needs valid source milliseconds and nonempty zh and en descriptions.');
    }
    return { kind, sourceMs: atMs, ...(endMs === undefined ? {} : { endSourceMs: endMs }),
      zh: zh.trim(), en: en.trim(), evidence: 'reviewed' };
  });
}

function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/** Cheap transient detection. Peaks are possible accents, not a beat grid or BPM estimate. */
async function sourceAccents(file, info) {
  if (!info.audio) return [];
  const process = spawn('ffmpeg', ['-nostdin', '-v', 'error', '-i', file, '-map', '0:' + info.audio.index,
    '-ac', '1', '-ar', String(sampleRate), '-c:a', 'pcm_s16le', '-f', 's16le', '-'],
  { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  process.stderr.resume();
  const completed = new Promise((resolve, reject) => {
    process.once('error', reject);
    process.once('close', code => code === 0 ? resolve() : reject(new Error('Could not read source audio for transient cues.')));
  });
  // Attach handlers before reading so an early process failure cannot go unhandled.
  const result = (async () => {
    const novelty = [];
    const samplesPerWindow = sampleRate * windowMs / 1000;
    let previous = 0;
    let count = 0;
    let sum = 0;
    let derivative = 0;
    let priorEnergy = 0;
    let priorHigh = 0;
    let pending = Buffer.alloc(0);
    for await (const bytes of process.stdout) {
      const chunk = pending.length ? Buffer.concat([pending, bytes]) : bytes;
      for (let i = 0; i + 1 < chunk.length; i += 2) {
        const sample = chunk.readInt16LE(i) / 32768;
        sum += sample ** 2;
        derivative += (sample - previous) ** 2;
        previous = sample;
        if (++count !== samplesPerWindow) continue;
        const energy = Math.log1p(100 * Math.sqrt(sum / count));
        const high = Math.log1p(100 * Math.sqrt(derivative / count));
        novelty.push(Math.max(0, energy - priorEnergy) + Math.max(0, high - priorHigh));
        priorEnergy = energy;
        priorHigh = high;
        count = 0;
        sum = 0;
        derivative = 0;
      }
      pending = chunk.subarray(chunk.length - chunk.length % 2);
    }
    if (novelty.length < 3) return [];
    const baseline = median(novelty);
    const floor = Math.max(0.35, baseline + 5 * median(novelty.map(value => Math.abs(value - baseline))));
    return novelty.flatMap((strength, index) => {
      if (index === 0 || strength < floor ||
          novelty.slice(Math.max(0, index - 4), index + 5).some(value => value > strength)) return [];
      return [{ kind: 'accent', sourceMs: index * windowMs + info.audioOffsetMs, evidence: 'audio-onset', strength }];
    });
  })();
  const [accents] = await Promise.all([result, completed]);
  return accents;
}

function planUnits(segments, catalog, mode, selection, cues, accents) {
  if (!Array.isArray(segments) || !segments.length) throw new Error('Build video units before preparing motion.');
  const requested = new Set(selection.map(assertId));
  const cuts = new Set((catalog.shots ?? []).filter(shot => !shot.continuation && shot.startMs > 0).map(shot => shot.startMs));
  const used = new Set();
  let previousEnd = null;
  let outputStartMs = 0;
  const units = segments.map(segment => {
    const { id, startMs, endMs } = segment;
    if (used.has(assertId(id)) || !Number.isInteger(startMs) || !Number.isInteger(endMs) ||
        startMs < (previousEnd ?? 0) || endMs <= startMs || endMs > catalog.durationMs) {
      throw new Error('Motion units must have unique IDs and ordered source ranges.');
    }
    const useDepth = selection.length ? requested.delete(id) : mode === 'depth';
    const transition = previousEnd === null ? 'opening'
      : previousEnd < startMs ? 'gap'
        : cuts.has(startMs) ? 'cut' : 'continuous';
    const boundaries = [...cuts].filter(time => time >= startMs && time < endMs)
      .map(sourceMs => ({ sourceMs, kind: 'cut', evidence: 'shot-boundary' }));
    const notes = cues.filter(cue => cue.endSourceMs ? cue.endSourceMs > startMs && cue.sourceMs < endMs
      : cue.sourceMs >= startMs && cue.sourceMs < endMs);
    const pulses = accents.filter(cue => cue.sourceMs >= startMs && cue.sourceMs < endMs)
      .toSorted((a, b) => b.strength - a.strength).slice(0, 12).map(({ strength, ...cue }) => cue);
    const mapTime = value => outputStartMs + value - startMs;
    const selected = [...boundaries, ...notes, ...pulses].map(cue => {
      const sourceMs = Math.max(startMs, cue.sourceMs);
      const timing = { sourceMs, outputMs: mapTime(sourceMs) };
      if (cue.endSourceMs !== undefined) {
        timing.endSourceMs = Math.min(endMs, cue.endSourceMs);
        timing.endOutputMs = mapTime(timing.endSourceMs);
      }
      return { ...cue, ...timing };
    }).sort((a, b) => a.sourceMs - b.sourceMs);
    const unit = { id, startMs, endMs, outputStartMs, outputEndMs: mapTime(endMs), transition,
      mode: useDepth ? 'depth' : 'storyboard', cues: selected };
    used.add(id);
    previousEnd = endMs;
    outputStartMs = unit.outputEndMs;
    return unit;
  });
  if (requested.size) throw new Error('Unknown depth video unit: ' + [...requested].join(', '));
  return units;
}

function storyboardTimes(unit, frameMs) {
  const { startMs, endMs, cues } = unit;
  const lastMs = Math.max(startMs, endMs - frameMs);
  const span = lastMs - startMs;
  const times = [];
  const add = value => {
    const atMs = Math.max(startMs, Math.min(lastMs, value));
    if (!times.includes(atMs) && times.length < maxKeyframes) times.push(atMs);
  };
  add(startMs);
  add(lastMs);
  for (const cue of cues.filter(cue => cue.kind === 'cut')) {
    add(cue.sourceMs - frameMs);
    add(cue.sourceMs);
  }
  for (const cue of cues.filter(cue => cue.evidence === 'reviewed' && cue.kind !== 'cut')) {
    add(cue.sourceMs);
    if (cue.endSourceMs) add(cue.endSourceMs - frameMs);
  }
  if (span > 800 && times.length < 4) {
    add(Math.round(startMs + span / 3));
    add(Math.round(startMs + span * 2 / 3));
  }
  return times.sort((a, b) => a - b);
}

async function storyboard(file, info, staging, folder, unit, relative) {
  const tiles = path.join(staging, unit.id + '-tiles');
  await mkdir(tiles);
  await mkdir(folder, { recursive: true });
  const keyframes = [];
  for (const [index, wantedMs] of storyboardTimes(unit, info.frameMs).entries()) {
    const id = 'keyframe-' + String(index + 1).padStart(2, '0');
    const image = path.join(tiles, String(index + 1).padStart(2, '0') + '.jpg');
    const capture = atMs => ffmpeg(['-ss', clock(atMs), '-i', file, '-map', '0:' + info.videoIndex,
      '-an', '-frames:v', '1', '-vf', 'scale=min(iw\\,960):min(ih\\,960):force_original_aspect_ratio=decrease,setsar=1',
      '-q:v', '3', '-threads', '1', image]);
    let sourceMs = wantedMs;
    await capture(sourceMs);
    try {
      await stat(image);
    } catch (error) {
      if (error.code !== 'ENOENT' || sourceMs === unit.startMs) throw error;
      sourceMs = Math.max(unit.startMs, sourceMs - 2 * info.frameMs);
      await capture(sourceMs);
    }
    keyframes.push({ id, sourceMs, outputMs: unit.outputStartMs + sourceMs - unit.startMs, path: relative + '/' + id + '.jpg', image });
  }
  keyframes.sort((a, b) => a.sourceMs - b.sourceMs);
  // Sequence numbers for the contact sheet follow the same order as the delivered images.
  const tilesOrdered = path.join(tiles, 'ordered');
  await mkdir(tilesOrdered);
  for (const [index, frame] of keyframes.entries()) {
    const number = String(index + 1).padStart(2, '0');
    frame.id = 'keyframe-' + number;
    frame.path = relative + '/' + frame.id + '.jpg';
    await copyFile(frame.image, path.join(tilesOrdered, number + '.jpg'));
    await copyFile(frame.image, path.join(folder, frame.id + '.jpg'));
  }
  const cols = Math.min(4, keyframes.length);
  const rows = Math.ceil(keyframes.length / cols);
  await ffmpeg(['-start_number', '1', '-i', path.join(tilesOrdered, '%02d.jpg'), '-vf',
    'scale=300:190:force_original_aspect_ratio=decrease,pad=300:190:(ow-iw)/2:(oh-ih)/2:white,setsar=1,tile=' +
      cols + 'x' + rows + ':padding=8:margin=8:color=white', '-frames:v', '1', '-q:v', '3', '-threads', '1',
    path.join(folder, 'storyboard.jpg')]);
  return { keyframes: keyframes.map(({ image, ...frame }) => frame), storyboard: relative + '/storyboard.jpg' };
}

function matchesAspect(reference, source) {
  return Math.abs(reference.width * source.height / (reference.height * source.width) - 1) <= 0.02;
}

async function clipDepth(input, videoIndex, startMs, durationMs, destination, grayscale = true) {
  const filter = grayscale ? 'hue=s=0,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1'
    : 'scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1';
  await ffmpeg(['-ss', clock(startMs), '-i', input, '-t', clock(durationMs), '-map', '0:' + videoIndex,
    '-vf', filter, '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', destination]);
}

async function configuredDepth() {
  const location = process.env.JUNBAO_DEPTH_REPO;
  if (!location) return null;
  const repository = path.resolve(location);
  const runner = path.join(repository, 'run.py');
  const weights = path.resolve(process.env.JUNBAO_DEPTH_WEIGHTS ?? path.join(repository, 'checkpoints', checkpoint));
  for (const file of [runner, weights]) if (!(await stat(file).catch(() => null))?.isFile()) {
    throw new Error('Video Depth Anything Small needs a local run.py and its vits checkpoint.');
  }
  return { runner, weights, python: process.env.JUNBAO_DEPTH_PYTHON ?? process.env.JUNBAO_MEDIA_PYTHON ?? 'python3' };
}

async function estimateDepth(config, file, info, unit, scratch) {
  const checkpoints = path.join(scratch, 'checkpoints');
  const output = path.join(scratch, 'output');
  await mkdir(checkpoints, { recursive: true });
  const checkpointFile = path.join(checkpoints, checkpoint);
  await symlink(config.weights, checkpointFile, 'file').catch(async error => {
    if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
    await copyFile(config.weights, checkpointFile);
  });
  const trimmed = path.join(scratch, 'shot.mp4');
  await clipDepth(file, info.videoIndex, unit.startMs, unit.endMs - unit.startMs, trimmed, false);
  await exec(config.python, [config.runner, '--input_video', trimmed, '--output_dir', output,
    '--encoder', 'vits', '--grayscale', '--fp32', '--max_res', '960'],
  { cwd: scratch, timeout: 20 * 60_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
  return path.join(output, 'shot_vis.mp4');
}

async function depthForUnit({ file, sourceInfo, unit, scratch, destination, relative, depth, depthStartMs, backend }) {
  if (unit.mode === 'storyboard') return { status: 'not-selected' };
  if (backend?.error) return { status: 'unavailable', detail: backend.error };
  if (!depth && !backend) {
    return { status: 'unavailable', detail: 'Provide an aligned depth MP4 or configure local Video Depth Anything Small.' };
  }
  const durationMs = unit.endMs - unit.startMs;
  try {
    const estimated = !depth;
    const input = depth?.file ?? await estimateDepth(backend, file, sourceInfo, unit, scratch);
    const reference = depth?.info ?? await mediaInfo(input);
    const offset = estimated ? 0 : unit.startMs - depthStartMs;
    if (!matchesAspect(reference, sourceInfo)) throw new Error('Depth reference aspect ratio does not match the source.');
    const tolerance = Math.max(sourceInfo.frameMs, reference.frameMs);
    if (offset < 0 || offset + durationMs - reference.durationMs > tolerance) {
      throw new Error('Depth reference does not cover this source range.');
    }
    await clipDepth(input, reference.videoIndex, offset, durationMs, destination);
    const clipped = await mediaInfo(destination);
    if (clipped.audio || Math.abs(clipped.durationMs - durationMs) > Math.max(tolerance, clipped.frameMs)) {
      throw new Error('The silent depth clip does not align with this source range.');
    }
    return { status: 'ready', path: relative, source: estimated ? 'video-depth-anything-small' : 'supplied-depth',
      width: clipped.width, height: clipped.height, durationMs: clipped.durationMs };
  } catch (error) {
    await rm(destination, { force: true });
    const detail = String(error.stderr?.trim() || error.message).split('\n').at(-1).slice(0, 400);
    return { status: 'failed', detail };
  }
}

export async function prepareMotion({ runDir, input, catalog, segments, motionMode = 'storyboard',
  depthFile, depthStartMs = 0, depthShots = [], actionCues = [] }) {
  if (!['storyboard', 'depth'].includes(motionMode)) throw new Error('Choose storyboard or depth motion mode.');
  if (!Number.isInteger(depthStartMs) || depthStartMs < 0 || !Array.isArray(depthShots)) {
    throw new Error('Depth input requires a nonnegative source offset and a list of unit IDs.');
  }
  const run = path.resolve(runDir);
  const file = path.resolve(input);
  const [sourceSha256, sourceInfo, sourceState] = await Promise.all([
    fileHash(file), mediaInfo(file), readOptionalJson(path.join(run, 'video-state.json'))
  ]);
  if (sourceState?.sourceSha256 && sourceState.sourceSha256 !== sourceSha256) {
    throw new Error('This motion input differs from the source used to build the run.');
  }
  if (!Number.isInteger(catalog.durationMs) || catalog.durationMs <= 0 ||
      Math.abs(catalog.durationMs - sourceInfo.durationMs) > sourceInfo.frameMs) {
    throw new Error('Motion needs the original source for the current catalog.');
  }
  const notes = noteCues(actionCues, catalog.durationMs);
  const units = planUnits(segments, catalog, motionMode, depthShots, notes, []);
  const depthRequested = units.some(unit => unit.mode === 'depth');
  let depth;
  let backend;
  if (depthRequested && depthFile) {
    const reference = path.resolve(depthFile);
    if (path.extname(reference).toLowerCase() !== '.mp4') throw new Error('The supplied depth reference must be an MP4.');
    const [info, hash] = await Promise.all([mediaInfo(reference), fileHash(reference)]);
    if (info.audio) throw new Error('The supplied depth reference must be silent.');
    if (!matchesAspect(info, sourceInfo)) throw new Error('Depth reference aspect ratio does not match the source.');
    depth = { file: reference, info, hash };
  } else if (depthRequested) {
    backend = await configuredDepth().catch(error => ({ error: error.message }));
  }
  const profileHash = createHash('sha256').update(JSON.stringify({
    sourceSha256, motionMode, units, depthHash: depth?.hash, depthStartMs, backend
  })).digest('hex').slice(0, 20);
  const artifacts = [];
  const accentResult = await sourceAccents(file, sourceInfo).then(
    items => ({ status: sourceInfo.audio ? 'ready' : 'not-found', items }),
    error => ({ status: 'failed', items: [], detail: error.message }));
  const planned = planUnits(segments, catalog, motionMode, depthShots, notes, accentResult.items);
  await mkdir(run, { recursive: true });
  const staging = await mkdtemp(path.join(run, '.motion-'));
  const prefix = 'motion/' + profileHash;
  try {
    await mkdir(path.join(run, 'motion'), { recursive: true });
    for (const unit of planned) {
      const folder = path.join(staging, 'files', unit.id);
      const relative = prefix + '/' + unit.id;
      Object.assign(unit, await storyboard(file, sourceInfo, staging, folder, unit, relative));
      artifacts.push({ kind: 'storyboard', path: unit.storyboard },
        ...unit.keyframes.map(frame => ({ kind: 'motion-keyframe', path: frame.path })));
      const name = 'motion-depth.mp4';
      unit.depth = await depthForUnit({ file, sourceInfo, unit, scratch: path.join(staging, unit.id + '-depth'),
        destination: path.join(folder, name), relative: relative + '/' + name, depth, depthStartMs, backend });
      if (unit.depth.status === 'ready') artifacts.push({ kind: 'motion-depth', path: unit.depth.path });
    }
    // Publish file contents atomically and leave older references available to existing task records.
    for (const artifact of artifacts) {
      const filename = artifact.path.slice(prefix.length + 1);
      const destination = path.join(run, artifact.path);
      await mkdir(path.dirname(destination), { recursive: true });
      await rename(path.join(staging, 'files', filename), destination);
    }
    const { items, ...transients } = accentResult;
    const report = { version: 1, mode: motionMode, sourceSha256, units: planned, transients, artifacts };
    await writeJson(path.join(run, 'motion.json'), report);
    return report;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
