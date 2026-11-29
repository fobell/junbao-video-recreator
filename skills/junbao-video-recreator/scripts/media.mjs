import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { localFile, readOptionalJson, writeJson } from './core.mjs';
import { loadSoundtrackForAssembly, soundtrackRanges } from './soundtrack.mjs';

const exec = promisify(execFile);
const helper = fileURLToPath(new URL('./media-local.py', import.meta.url));
const subtitleHelper = fileURLToPath(new URL('./subtitle-overlay.py', import.meta.url));
const videoRate = 24;
const sampleRate = 48_000;
const textSubtitleCodecs = new Set(['ass', 'ssa', 'mov_text', 'subrip', 'text', 'webvtt', 'sami', 'microdvd', 'jacosub', 'mpl2', 'pjs', 'realtext', 'stl', 'subviewer', 'subviewer1', 'vplayer']);
const ffmpeg = (args, options) => exec('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], options);
const clock = ms => (ms / 1_000).toFixed(6);
const millis = seconds => Number.isFinite(Number(seconds)) ? Math.round(Number(seconds) * 1000) : null;
const workDir = async run => {
  await mkdir(run, { recursive: true });
  return mkdtemp(path.join(run, '.media-'));
};

async function probe(file) {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]);
  const { streams, format } = JSON.parse(stdout);
  const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  if (!video) throw new Error('Input requires a video stream.');
  const durationMs = millis(video.duration) ?? millis(format.duration);
  if (!(durationMs > 0)) throw new Error('Input requires a known, positive video duration.');
  const audioTracks = streams.filter(stream => stream.codec_type === 'audio');
  const audio = audioTracks.find(stream => stream.disposition?.default) ?? audioTracks[0];
  const subtitles = streams.filter(stream => stream.codec_type === 'subtitle');
  const rotation = video.side_data_list?.find(({ rotation }) => Number.isFinite(rotation))?.rotation ?? 0;
  const rotated = Math.abs(rotation % 180) === 90;
  const width = rotated ? video.height : video.width;
  const height = rotated ? video.width : video.height;
  return { video, audio, subtitles, width, height, durationMs, timelineStartMs: millis(video.start_time) ?? 0, format };
}

function trackDetails(stream, timelineStartMs) {
  return {
    streamIndex: stream.index,
    codec: stream.codec_name,
    language: stream.tags?.language ?? null,
    startMs: (millis(stream.start_time) ?? timelineStartMs) - timelineStartMs,
    durationMs: millis(stream.duration),
  };
}

function failure(error) {
  return String(error.stderr?.trim() || error.message).split('\n').at(-1).slice(0, 750);
}

async function pythonChoices(explicit, action) {
  const override = explicit ?? process.env[`JUNBAO_${action.toUpperCase()}_PYTHON`] ?? process.env.JUNBAO_MEDIA_PYTHON;
  if (override) return [override];
  const paths = process.platform === 'win32' ? ['python', 'python3'] : ['python3'];
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    try {
      const installed = await realpath(path.join(directory, 'rea-video'));
      const python = path.join(path.dirname(installed), 'python');
      if ((await stat(python)).isFile()) paths.push(python);
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
  return [...new Set(paths)];
}

async function localStep(action, input, directory, { python, language }) {
  let unavailable;
  let failed;
  for (const executable of await pythonChoices(python, action)) {
    try {
      const args = [helper, action, input, directory, ...(language ? ['--language', language] : [])];
      const { stdout } = await exec(executable, args, { maxBuffer: 8 * 1024 * 1024, windowsHide: true });
      const result = JSON.parse(stdout.trim().split('\n').at(-1));
      if (result.status === 'unavailable') unavailable = result;
      else if (result.status === 'failed') failed = result;
      else return result;
    } catch (error) {
      if (error.code === 'ENOENT') unavailable = { status: 'unavailable', detail: `Python executable not available: ${executable}` };
      else failed = { status: 'failed', detail: failure(error) };
    }
  }
  return failed ?? unavailable ?? { status: 'unavailable', detail: 'Local media engine unavailable.' };
}

function formatSrtTime(ms) {
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor(ms / 60_000) % 60;
  const seconds = Math.floor(ms / 1000) % 60;
  return [hours, minutes, seconds].map(value => String(value).padStart(2, '0')).join(':') + ',' + String(ms % 1000).padStart(3, '0');
}

async function writeCues({ directory, kind, result, originMs, durationMs, publish }) {
  if (result.status !== 'ready') return result;
  const cues = result.cues.flatMap(cue => {
    if (typeof cue.text !== 'string' || !cue.text.trim()) return [];
    const startMs = Math.max(0, Math.round(cue.startMs) + originMs);
    const endMs = Math.min(durationMs, Math.round(cue.endMs) + originMs);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return [];
    return [{ startMs, endMs, text: cue.text.trim() }];
  }).sort((a, b) => a.startMs - b.startMs);
  const { cues: ignored, ...summary } = result;
  if (!cues.length) return { ...summary, status: 'not-found', cueCount: 0 };
  const json = `${kind}.json`;
  const srt = `${kind}.srt`;
  await writeJson(path.join(directory, json), { timebase: 'source-ms', ...summary, cues });
  await writeFile(path.join(directory, srt), cues.map(({ startMs, endMs, text }, index) =>
    `${index + 1}\n${formatSrtTime(startMs)} --> ${formatSrtTime(endMs)}\n${text}\n`).join('\n'));
  return { ...summary, cueCount: cues.length,
    json: await publish(kind, json), path: await publish(kind, srt) };
}

async function validateInput(input) {
  const target = path.resolve(input);
  if (!(await stat(target)).isFile()) throw new Error('Input must be a local file.');
  return target;
}

async function checkRunSource(source, run) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(source)) hash.update(chunk);
  const sourceSha256 = hash.digest('hex');
  for (const filename of ['video-state.json', 'media.json', 'assembly.json']) {
    const previous = await readOptionalJson(path.join(run, filename));
    if (previous?.sourceSha256 && previous.sourceSha256 !== sourceSha256) {
      throw new Error('This run directory belongs to a different source video. Use a new run directory.');
    }
  }
  return sourceSha256;
}

/** Work on the full source timeline. This does not read the visual trim or generation state. */
export async function extractMedia({ input, runDir, stems = true, asr = true, ocr = true, language, python } = {}) {
  const source = await validateInput(input);
  const run = path.resolve(runDir);
  const sourceSha256 = await checkRunSource(source, run);
  const info = await probe(source);
  const staging = await workDir(run);
  const artifacts = [];
  async function publish(kind, filename) {
    const relative = `media/${filename}`;
    const destination = localFile(run, relative);
    const temporary = localFile(staging, filename);
    if (!(await stat(temporary)).size) throw new Error(`Empty ${kind} artifact.`);
    await mkdir(path.dirname(destination), { recursive: true });
    await rename(temporary, destination);
    artifacts.push({ kind, path: relative });
    return relative;
  }
  try {
    let audio = { status: 'not-found' };
    let separated = { status: stems ? 'not-found' : 'disabled' };
    let transcript = { status: asr ? 'not-found' : 'disabled' };
    if (info.audio) {
      const track = trackDetails(info.audio, info.timelineStartMs);
      const original = track.codec === 'aac' ? 'original.m4a' : 'original.mka';
      await ffmpeg(['-i', source, '-map', `0:${track.streamIndex}`, '-c:a', 'copy', path.join(staging, original)]);
      audio = { status: 'ready', ...track, channels: info.audio.channels, sampleRate: Number(info.audio.sample_rate),
        path: await publish('original-audio', original) };
      const audioPath = localFile(run, audio.path);
      let speechPath = audioPath;
      if (stems) {
        separated = await localStep('stems', audioPath, staging, { python });
        if (separated.status === 'ready') {
          separated = { ...separated, vocals: await publish('vocals', 'vocals.wav'),
            accompaniment: await publish('accompaniment', 'accompaniment.wav') };
          speechPath = localFile(run, separated.vocals);
        }
      }
      if (asr) {
        const transcribed = await localStep('asr', speechPath, staging, { python, language });
        transcript = await writeCues({ directory: staging, kind: 'transcript', result: transcribed,
          originMs: audio.startMs, durationMs: info.durationMs, publish });
      }
    }
    const softSubtitles = [];
    for (const stream of info.subtitles) {
      const track = trackDetails(stream, info.timelineStartMs);
      try {
        const text = textSubtitleCodecs.has(track.codec);
        const extension = ['ass', 'ssa'].includes(track.codec) ? 'ass' : text ? 'srt' : 'mks';
        const file = `embedded-${track.streamIndex}.${extension}`;
        await ffmpeg(['-copyts', '-itsoffset', clock(-info.timelineStartMs), '-i', source, '-map', `0:${track.streamIndex}`,
          '-c:s', extension === 'srt' ? 'srt' : 'copy', path.join(staging, file)]);
        softSubtitles.push({ ...track, status: 'ready', text, path: await publish('embedded-subtitle', file) });
      } catch (error) {
        softSubtitles.push({ ...track, status: 'failed', detail: failure(error) });
      }
    }
    const recognized = ocr ? await localStep('ocr', source, staging, { python, language }) : { status: 'disabled' };
    const burnedSubtitles = await writeCues({ directory: staging, kind: 'burned-subtitles', result: recognized,
      originMs: 0, durationMs: info.durationMs, publish });
    const report = { version: 1, sourceSha256, durationMs: info.durationMs,
      audio, stems: separated, transcript, softSubtitles, burnedSubtitles, artifacts };
    await writeJson(path.join(run, 'media.json'), report);
    return report;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function audioFilter(info, clips) {
  const delayMs = (millis(info.audio.start_time) ?? info.timelineStartMs) - info.timelineStartMs;
  const alignment = delayMs > 0 ? `,adelay=${delayMs}:all=1` : delayMs < 0 ? `,atrim=start=${clock(-delayMs)},asetpts=PTS-STARTPTS` : '';
  const input = `[1:${info.audio.index}]aresample=${sampleRate},asetpts=PTS-STARTPTS${alignment},apad`;
  if (clips.length === 1) return `${input},atrim=start=${clock(clips[0].startMs)}:end=${clock(clips[0].endMs)},asetpts=PTS-STARTPTS[a]`;
  const sources = clips.map((_, index) => `[audio${index}]`).join('');
  const selections = clips.map(({ startMs, endMs }, index) =>
    `[audio${index}]atrim=start=${clock(startMs)}:end=${clock(endMs)},asetpts=PTS-STARTPTS[part${index}]`);
  const concat = clips.map((_, index) => `[part${index}]`).join('');
  return [`${input},asplit=${clips.length}${sources}`, ...selections, `${concat}concat=n=${clips.length}:v=0:a=1[a]`].join(';');
}

async function normalizeVideo(file, streamIndex, width, height, frameCount, speedFactor, output, fps) {
  const filters = [`setpts=${speedFactor.toFixed(8)}*(PTS-STARTPTS)`, `fps=${fps}`,
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`, 'setsar=1', 'format=yuv420p', 'tpad=stop_mode=clone:stop=2'];
  await ffmpeg(['-i', file, '-map', `0:${streamIndex}`, '-an', '-vf', filters.join(','),
    '-frames:v', String(frameCount), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', output]);
}

async function normalizeClips(ordered, width, height, staging, fps) {
  const entries = [];
  for (const [index, clip] of ordered.entries()) {
    const name = `clip-${index + 1}.mp4`;
    const targetMs = clip.frames * 1_000 / fps;
    const speedFactor = Math.max(1, targetMs / clip.generatedMs);
    await normalizeVideo(clip.file, clip.generatedVideoIndex, width, height, clip.frames, speedFactor, path.join(staging, name), fps);
    entries.push(`file '${name}'`);
  }
  const list = path.join(staging, 'clips.ffconcat');
  await writeFile(list, `ffconcat version 1.0\n${entries.join('\n')}\n`);
  return ['-f', 'concat', '-safe', '1', '-i', list];
}

async function planCaptionMux({ captionFile, durationMs, width, height, staging, nextInput, videoMap, python }) {
  if (!captionFile) return { mode: 'none', input: [], video: ['-map', videoMap, '-c:v', 'copy'], output: [] };
  await copyFile(captionFile, path.join(staging, 'reviewed-captions.srt'));
  // A run-local constant filename avoids escaping localized paths inside FFmpeg's filter syntax.
  const encode = ['-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'];
  const { stdout: filters } = await exec('ffmpeg', ['-hide_banner', '-filters']);
  if (/^\s*[.A-Z]{2,3}\s+subtitles\s+V->V/m.test(filters)) {
    // The SRT decoder defaults to a 384 × 288 design grid. A frame-sized grid keeps
    // the font and outline in output pixels, even on small previews.
    const fontSize = Math.max(13, Math.round(height * 0.035));
    const style = [`PlayResX=${width}`, `PlayResY=${height}`, `FontSize=${fontSize}`, 'Alignment=2',
      `MarginV=${Math.round(height * 0.08)}`, `Outline=${Math.max(1, Math.round(fontSize * 0.08))}`, 'Shadow=0'];
    return { mode: 'burned', engine: 'libass', input: [], output: [], video: ['-map', videoMap, '-vf',
      `subtitles=filename=reviewed-captions.srt:force_style='${style.join(',')}'`, ...encode] };
  }
  let detail;
  for (const executable of await pythonChoices(python, 'subtitles')) {
    try {
      await exec(executable, [subtitleHelper, captionFile, staging, String(width), String(height), String(durationMs)], { windowsHide: true });
      const y = Math.round(height * 0.08);
      return { mode: 'burned', engine: 'pillow', output: [], input: ['-f', 'concat', '-safe', '0', '-i', path.join(staging, 'caption-overlay.ffconcat')],
        video: ['-filter_complex_threads', '1', '-filter_complex',
          `[${videoMap}][${nextInput}:v:0]overlay=x=0:y=H-h-${y}:eof_action=pass:format=auto[captioned]`, '-map', '[captioned]', ...encode] };
    } catch (error) {
      detail = failure(error);
    }
  }
  return { mode: 'soft', engine: 'mov_text', detail, input: ['-i', captionFile], video: ['-map', videoMap, '-c:v', 'copy'],
    output: ['-map', `${nextInput}:s:0`, '-c:s', 'mov_text', '-disposition:s:0', 'default'] };
}

/** Join generated shots and place the corresponding ranges of the original soundtrack underneath. */
export function assembleVideo(options) {
  return composeVideo(options);
}

/** Preserve an exported LibTV timeline's picture order while restoring the kept source mix. */
export async function importTimelineVideo(options) {
  if (typeof options?.exportFile !== 'string' || !options.exportFile.trim()) throw new Error('Provide a local LibTV timeline export.');
  return composeVideo(options);
}

function streamRate(stream) {
  const [numerator, denominator] = String(stream.avg_frame_rate).split('/').map(Number);
  const rate = numerator / denominator;
  return rate >= 12 && rate <= 120 ? Math.round(rate * 1000) / 1000 : null;
}

async function composeVideo({ input, runDir, clips, output, exportFile, soundtrack, python,
  preserveSourceRate = false, reportPath = 'assembly.json' } = {}) {
  const source = await validateInput(input);
  const run = path.resolve(runDir);
  const destination = path.resolve(output ?? path.join(run, 'video', 'recreated.mp4'));
  if (path.extname(destination).toLowerCase() !== '.mp4') throw new Error('The assembled output must be an MP4.');
  if (!Array.isArray(clips) || !clips.length) throw new Error('Provide generated clips with source ranges.');
  const sourceSha256 = await checkRunSource(source, run);
  const info = await probe(source);
  if (!(info.width >= 2 && info.height >= 2)) throw new Error('The video does not have valid canvas dimensions.');
  const width = info.width - info.width % 2;
  const height = info.height - info.height % 2;
  const fps = (preserveSourceRate ? streamRate(info.video) : null) ?? videoRate;
  const assemblyToleranceMs = Math.ceil(1_000 / fps) + 4;
  const ordered = [];
  const original = await realpath(source);
  const outputFile = await realpath(destination).catch(error => {
    if (error.code === 'ENOENT') return destination;
    throw error;
  });
  if (original === outputFile) throw new Error('The output must not overwrite the source.');
  let wantedMs = 0;
  let totalFrames = 0;
  let previousEnd = 0;
  for (const entry of clips) {
    const { startMs, endMs, path: clipPath } = entry ?? {};
    if (!Number.isInteger(startMs) || !Number.isInteger(endMs) || startMs < previousEnd || endMs <= startMs || endMs > info.durationMs) {
      throw new Error('Clip source ranges must be positive, in bounds, ordered, and non-overlapping.');
    }
    if (typeof clipPath !== 'string' || !clipPath) throw new Error('Each clip needs a path to a locally available video.');
    const file = await validateInput(path.isAbsolute(clipPath) ? clipPath : localFile(run, clipPath));
    if (await realpath(file) === outputFile) throw new Error('The output must not overwrite a generated clip.');
    const generated = await probe(file);
    const durationMs = endMs - startMs;
    wantedMs += durationMs;
    const cumulativeFrames = Math.round(wantedMs * fps / 1_000);
    const frames = cumulativeFrames - totalFrames;
    if (frames < 1) throw new Error('Each kept source range needs at least one output frame.');
    ordered.push({ path: clipPath, startMs, endMs, file, generatedMs: generated.durationMs, frames,
      generatedVideoIndex: generated.video.index });
    totalFrames = cumulativeFrames;
    previousEnd = endMs;
  }
  const timeline = exportFile ? await validateInput(exportFile) : null;
  if (timeline) {
    const timelinePath = await realpath(timeline);
    if (timelinePath === original || timelinePath === outputFile) {
      throw new Error('Use a separate LibTV export file and a separate final output.');
    }
  }
  const timelineInfo = timeline ? await probe(timeline) : null;
  if (timelineInfo && Math.abs(timelineInfo.durationMs - wantedMs) > assemblyToleranceMs) {
    throw new Error('The LibTV export duration does not match the total kept source ranges.');
  }
  const prepared = soundtrack ? await loadSoundtrackForAssembly(run, soundtrack, sourceSha256,
    soundtrackRanges(ordered, info.durationMs), wantedMs) : null;
  const hasAudio = prepared ? Boolean(prepared.audioFile) : Boolean(info.audio);
  const staging = await workDir(run);
  await mkdir(path.dirname(destination), { recursive: true });
  const outputStaging = await mkdtemp(path.join(path.dirname(destination), '.junbao-output-'));
  try {
    let videoInput;
    let videoMap = '0:v:0';
    let copiedTimelineVideo = false;
    if (timelineInfo) {
      const stream = timelineInfo.video;
      copiedTimelineVideo = timelineInfo.timelineStartMs === 0 && millis(timelineInfo.format.start_time) === 0 &&
        stream.width === width && stream.height === height && stream.codec_name === 'h264' && stream.pix_fmt === 'yuv420p' &&
        (stream.sample_aspect_ratio === '1:1' || !stream.sample_aspect_ratio) &&
        !stream.side_data_list?.some(({ rotation }) => rotation) &&
        (!preserveSourceRate || streamRate(stream) === fps);
      if (copiedTimelineVideo) {
        videoInput = ['-i', timeline];
        videoMap = `0:${stream.index}`;
      } else {
        const normalized = path.join(staging, 'timeline.mp4');
        await normalizeVideo(timeline, stream.index, width, height, totalFrames, 1, normalized, fps);
        videoInput = ['-i', normalized];
      }
    } else {
      videoInput = await normalizeClips(ordered, width, height, staging, fps);
    }
    const caption = await planCaptionMux({ captionFile: prepared?.captionFile, durationMs: wantedMs,
      width, height, staging, nextInput: hasAudio ? 2 : 1, videoMap, python });
    let audioInput = [];
    let audioOutput = ['-an'];
    if (prepared?.audioFile) {
      audioInput = ['-i', prepared.audioFile];
      audioOutput = ['-map', '1:a:0', ...(soundtrack.selectedAudio.codec === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'])];
    } else if (!prepared && info.audio) {
      audioInput = ['-i', source];
      audioOutput = ['-filter_complex', audioFilter(info, ordered), '-map', '[a]', '-c:a', 'aac', '-b:a', '192k'];
    }
    const temporary = path.join(outputStaging, 'recreated.mp4');
    await ffmpeg([...videoInput, ...audioInput, ...caption.input, ...caption.video, ...audioOutput, ...caption.output,
      '-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart', temporary], { cwd: staging });
    const verified = await probe(temporary);
    const finalAudio = millis(verified.audio?.duration);
    const formatMs = millis(verified.format.duration);
    const validVideo = verified.video.codec_name === 'h264' && verified.width === width && verified.height === height &&
      Math.abs(verified.durationMs - wantedMs) <= assemblyToleranceMs && formatMs !== null &&
      Math.abs(formatMs - wantedMs) <= assemblyToleranceMs;
    const validAudio = hasAudio
      ? verified.audio?.codec_name === 'aac' && finalAudio !== null && Math.abs(finalAudio - wantedMs) <= assemblyToleranceMs
      : !verified.audio;
    const validCaptions = caption.mode !== 'soft' || verified.subtitles.some(track => track.codec_name === 'mov_text');
    if (!validVideo || !validAudio || !validCaptions) {
      throw new Error('Assembled video failed playback metadata and timing verification.');
    }
    await rename(temporary, destination);
    const relative = path.relative(run, destination);
    const packaged = !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
    let audio = { status: 'not-found' };
    if (prepared) {
      audio = hasAudio ? { mode: soundtrack.mode, source: soundtrack.selectedAudio.path, outputDurationMs: finalAudio }
        : { mode: soundtrack.mode, status: 'silent' };
    } else if (info.audio) {
      audio = { ...trackDetails(info.audio, info.timelineStartMs), source: 'original-mix', outputDurationMs: finalAudio };
    }
    const report = { version: 1, sourceSha256, method: timeline ? 'libtv-timeline' : 'local-ffmpeg',
      ...(timelineInfo ? { timeline: { durationMs: timelineInfo.durationMs, videoStreamCopied: copiedTimelineVideo && caption.mode !== 'burned' } } : {}),
      path: packaged ? relative.split(path.sep).join('/') : null, output: destination,
      durationMs: formatMs, targetDurationMs: wantedMs, width, height, frameRate: streamRate(verified.video),
      codecs: { video: verified.video.codec_name, audio: verified.audio?.codec_name ?? null },
      audio,
      ...(prepared ? { subtitles: { mode: caption.mode, engine: caption.engine, detail: caption.detail, source: soundtrack.lyrics?.path } } : {}),
      clips: ordered.map(({ path, startMs, endMs, generatedMs }) => ({ path, startMs, endMs, generatedMs })),
      artifacts: packaged ? [{ kind: 'assembled-video', path: relative.split(path.sep).join('/') }] : [] };
    await writeJson(localFile(run, reportPath), report);
    return report;
  } finally {
    await Promise.all([rm(staging, { recursive: true, force: true }), rm(outputStaging, { recursive: true, force: true })]);
  }
}
