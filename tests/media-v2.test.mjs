import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { assembleVideo, extractMedia, importTimelineVideo } from '../skills/junbao-video-recreator/scripts/media.mjs';

const execute = promisify(execFile);
const enabled = ['ffmpeg', 'ffprobe'].every(program => spawnSync(program, ['-version']).status === 0);
const ffmpeg = args => execute('ffmpeg', ['-nostdin', '-v', 'error', ...args]);

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'junbao-media-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, source: path.join(dir, '中文 源文件.mp4'), runDir: path.join(dir, 'run') };
}

async function soundFrequency(file, at) {
  const { stdout } = await execute('ffmpeg', ['-nostdin', '-v', 'error', '-ss', at, '-i', file, '-t', '0.1',
    '-map', '0:a:0', '-ac', '1', '-f', 's16le', '-'], { encoding: 'buffer' });
  let zeroCrossings = 0;
  for (let offset = 2; offset < stdout.length; offset += 2) {
    if (stdout.readInt16LE(offset - 2) <= 0 && stdout.readInt16LE(offset) > 0) zeroCrossings += 1;
  }
  return zeroCrossings * 10;
}

async function centerPixel(file, at) {
  const { stdout } = await execute('ffmpeg', ['-nostdin', '-v', 'error', '-ss', at, '-i', file, '-frames:v', '1',
    '-vf', 'crop=2:2:48:32,format=rgb24', '-f', 'rawvideo', '-'], { encoding: 'buffer' });
  return [...stdout.subarray(0, 3)];
}

test('extractMedia preserves the full original AAC stream and separately reads embedded subtitles', { skip: !enabled }, async (t) => {
  const { dir, source, runDir } = await fixture(t);
  const subtitle = path.join(dir, 'source.srt');
  await writeFile(subtitle, '1\n00:00:02,000 --> 00:00:03,000\n保留原字幕\n');
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=d=4:s=96x64:r=12', '-f', 'lavfi', '-i', 'sine=d=4:r=44100', '-i', subtitle,
    '-map', '1:a', '-map', '0:v', '-map', '2:s', '-c:v', 'libx264', '-c:a', 'aac', '-c:s', 'mov_text', source]);
  const report = await extractMedia({ input: source, runDir, stems: false, asr: false, ocr: false });
  assert.equal(report.durationMs, 4000);
  assert.equal(report.audio.streamIndex, 0);
  assert.equal(report.audio.durationMs, 4000);
  assert.equal(report.stems.status, 'disabled');
  assert.equal(report.transcript.status, 'disabled');
  assert.equal(report.burnedSubtitles.status, 'disabled');
  assert.equal(report.softSubtitles[0].text, true);
  assert.match(await readFile(path.join(runDir, report.softSubtitles[0].path), 'utf8'), /00:00:02,000 --> 00:00:03,000\n保留原字幕/u);
  const hash = async file => (await ffmpeg(['-i', file, '-map', '0:a:0', '-c:a', 'copy', '-f', 'hash', '-'])).stdout;
  assert.equal(await hash(source), await hash(path.join(runDir, report.audio.path)));
  assert.deepEqual(JSON.parse(await readFile(path.join(runDir, 'media.json'), 'utf8')), report);
});

test('missing audio and optional engines do not block local media inventory', { skip: !enabled }, async (t) => {
  const { dir, source, runDir } = await fixture(t);
  await ffmpeg(['-f', 'lavfi', '-i', 'color=d=1:s=96x64:r=12', '-c:v', 'libx264', source]);
  const report = await extractMedia({ input: source, runDir, python: path.join(dir, 'no-python') });
  assert.deepEqual(report.audio, { status: 'not-found' });
  assert.deepEqual(report.stems, { status: 'not-found' });
  assert.deepEqual(report.transcript, { status: 'not-found' });
  assert.equal(report.burnedSubtitles.status, 'unavailable');
  assert.deepEqual(report.artifacts, []);
});

test('assembleVideo matches noncontiguous source material and normalizes different generated clips', { skip: !enabled }, async (t) => {
  const { dir, source, runDir } = await fixture(t);
  const first = path.join(dir, 'first clip.mp4');
  const second = path.join(dir, 'second clip.mp4');
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=d=3:s=96x64:r=12',
    '-f', 'lavfi', '-i', 'sine=f=400:d=1:r=48000', '-f', 'lavfi', '-i', 'sine=f=700:d=1:r=48000',
    '-f', 'lavfi', '-i', 'sine=f=1000:d=1:r=48000', '-filter_complex', '[1:a][2:a][3:a]concat=n=3:v=0:a=1[a]',
    '-map', '0:v', '-map', '[a]', '-c:v', 'libx264', '-c:a', 'aac', source]);
  await ffmpeg(['-f', 'lavfi', '-i', 'color=c=red:d=1.1:s=48x72:r=20', '-f', 'lavfi', '-i', 'color=c=green:d=0.4:s=48x72:r=20',
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-c:v', 'libx264', first]);
  await ffmpeg(['-f', 'lavfi', '-i', 'color=c=blue:d=0.75:s=80x80:r=12', '-f', 'lavfi', '-i', 'sine=f=2000:d=0.75',
    '-c:v', 'libx264', '-c:a', 'aac', second]);
  const clips = [{ path: first, startMs: 0, endMs: 1000 }, { path: second, startMs: 2000, endMs: 3000 }];
  const report = await assembleVideo({ input: source, runDir, clips });
  assert.deepEqual(report.codecs, { video: 'h264', audio: 'aac' });
  assert.deepEqual([report.width, report.height, report.durationMs], [96, 64, 2000]);
  assert.equal(report.audio.outputDurationMs, 2000);
  assert.deepEqual(report.clips.map(({ startMs, endMs }) => [startMs, endMs]), [[0, 1000], [2000, 3000]]);
  const firstPixel = await centerPixel(report.output, '0.9');
  assert.ok(firstPixel[0] > 240 && firstPixel[1] < 15, 'long video clips must trim the tail instead of accelerating');
  const secondPixel = await centerPixel(report.output, '1.25');
  assert.ok(secondPixel[2] > 240 && secondPixel[0] < 15, 'the second clip must render blue');
  const frequency = await soundFrequency(report.output, '1.25');
  assert.ok(Math.abs(frequency - 1000) <= 10, `expected the third source tone, attained ${frequency} Hz`);
  await assert.rejects(assembleVideo({ input: source, runDir, clips: clips.toReversed() }), /ordered/u);
  await assert.rejects(assembleVideo({ input: source, runDir, clips, output: source }), /overwrite/u);
});

test('importTimelineVideo preserves LibTV picture packets and restores the original range audio', { skip: !enabled }, async (t) => {
  const { dir, source, runDir } = await fixture(t);
  const clip = path.join(dir, 'generated clip.mp4');
  const exportFile = path.join(dir, 'libtv export.mp4');
  await ffmpeg(['-f', 'lavfi', '-i', 'color=d=3:s=96x64:r=24', '-f', 'lavfi', '-i', 'sine=f=700:d=3:r=48000',
    '-c:v', 'libx264', '-c:a', 'aac', source]);
  await ffmpeg(['-f', 'lavfi', '-i', 'color=c=blue:d=1:s=96x64:r=24', '-c:v', 'libx264', clip]);
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=d=2:s=96x64:r=24', '-f', 'lavfi', '-i', 'sine=f=1400:d=2:r=48000',
    '-c:v', 'libx264', '-c:a', 'aac', exportFile]);
  const clips = [{ path: clip, startMs: 0, endMs: 1000 }, { path: clip, startMs: 2000, endMs: 3000 }];
  const report = await importTimelineVideo({ input: source, runDir, clips, exportFile });
  assert.equal(report.method, 'libtv-timeline');
  assert.deepEqual(report.timeline, { durationMs: 2000, videoStreamCopied: true });
  assert.deepEqual(report.clips.map(({ startMs, endMs }) => [startMs, endMs]), [[0, 1000], [2000, 3000]]);
  const videoHash = async file => (await ffmpeg(['-i', file, '-map', '0:v:0', '-c:v', 'copy', '-f', 'hash', '-'])).stdout;
  assert.equal(await videoHash(report.output), await videoHash(exportFile));
  const frequency = await soundFrequency(report.output, '1.25');
  assert.ok(Math.abs(frequency - 700) <= 10, `expected original source audio, attained ${frequency} Hz`);
  await assert.rejects(importTimelineVideo({ input: source, runDir, clips, exportFile: clip }), /export duration/u);
});
