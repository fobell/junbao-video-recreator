import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { writeJson } from '../skills/junbao-video-recreator/scripts/core.mjs';
import { assembleVideo, extractMedia } from '../skills/junbao-video-recreator/scripts/media.mjs';
import { prepareSoundtrack } from '../skills/junbao-video-recreator/scripts/soundtrack.mjs';

const execute = promisify(execFile);
const enabled = ['ffmpeg', 'ffprobe'].every(program => spawnSync(program, ['-version']).status === 0);
const ffmpeg = args => execute('ffmpeg', ['-nostdin', '-v', 'error', ...args]);
const kept = [{ startMs: 0, endMs: 800 }, { startMs: 1200, endMs: 2000 }];

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'junbao-score-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, '原片.mp4');
  const runDir = path.join(directory, 'run');
  await ffmpeg(['-f', 'lavfi', '-i', 'color=d=3:s=128x96:r=24',
    '-f', 'lavfi', '-i', 'sine=f=400:d=1:r=48000', '-f', 'lavfi', '-i', 'sine=f=700:d=1:r=48000',
    '-f', 'lavfi', '-i', 'sine=f=1800:d=1:r=48000', '-filter_complex', '[1:a][2:a][3:a]concat=n=3:v=0:a=1[mix]',
    '-map', '0:v', '-map', '[mix]', '-c:v', 'libx264', '-c:a', 'aac', source]);
  const report = await extractMedia({ input: source, runDir, stems: false, asr: false, ocr: false });
  const stem = 'media/vocals.wav';
  await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=300:d=3:r=48000', path.join(runDir, stem)]);
  await writeJson(path.join(runDir, 'media.json'), { ...report, stems: { status: 'ready', vocals: stem } });
  await writeJson(path.join(runDir, 'catalog.json'), { durationMs: 3000, sourceRanges: kept });
  return { directory, runDir, source, report };
}

async function tone(file, at, frequency) {
  const { stdout } = await execute('ffmpeg', ['-nostdin', '-v', 'error', '-ss', String(at), '-i', file, '-t', '0.1',
    '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { encoding: 'buffer' });
  let rising = 0;
  for (let i = 2; i < stdout.length; i += 2) {
    if (stdout.readInt16LE(i - 2) <= 0 && stdout.readInt16LE(i) > 0) rising++;
  }
  assert.ok(Math.abs(rising * 10 - frequency) <= 15, `wanted ${frequency}Hz, got ${rising * 10}Hz at ${at}s`);
}

test('cleans both original and vocals, removes excluded-platform cues, and retimes verified text', { skip: !enabled }, async t => {
  const { directory, runDir, report } = await fixture(t);
  const lyricsFile = path.join(directory, '审过的歌词.json');
  await writeJson(lyricsFile, { cues: [
    { startMs: 500, endMs: 900, text: '第一句', source: 'ocr' },
    { startMs: 1500, endMs: 1800, text: 'Next line', source: 'embedded' },
    { startMs: 2000, endMs: 2400, text: 'Platform tail', source: 'ocr' }
  ] });
  const soundtrack = await prepareSoundtrack({ runDir, mode: 'original', lyricsFile });
  assert.equal(soundtrack.durationMs, 1600);
  assert.deepEqual(soundtrack.selectedAudio, soundtrack.original);
  assert.deepEqual(soundtrack.lyrics.cues.map(({ startMs, endMs }) => [startMs, endMs]), [[500, 800], [1100, 1400]]);
  assert.deepEqual(soundtrack.lyrics.sourceCues.map(cue => cue.startMs), [500, 1500]);
  assert.match(await readFile(path.join(runDir, soundtrack.lyrics.path), 'utf8'), /00:00:01,100 --> 00:00:01,400\nNext line/u);
  assert.equal((await readFile(path.join(runDir, soundtrack.lyrics.path), 'utf8')).includes('Platform tail'), false);
  assert.ok(soundtrack.artifacts.every(artifact => artifact.path.startsWith('soundtrack/')));
  await tone(path.join(runDir, soundtrack.original.path), 1.4, 700);
  await tone(path.join(runDir, soundtrack.vocals.path), 1.4, 300);
  await tone(path.join(runDir, report.audio.path), 2.4, 1800);
});

test('music modes check available decoded duration and keep caption selection coherent', { skip: !enabled }, async t => {
  const { directory, runDir } = await fixture(t);
  const short = path.join(directory, 'too short.wav');
  const exact = path.join(directory, 'my music.wav');
  const longer = path.join(directory, 'long BGM.wav');
  await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=500:d=1.59:r=48000', short]);
  await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=600:d=1.60:r=48000', exact]);
  await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=950:d=2:r=48000', longer]);
  const custom = await prepareSoundtrack({ runDir, mode: 'custom', audioFile: exact, lyricsFile: 'does not exist' });
  assert.equal(custom.selectedAudio.durationMs, 1600);
  assert.equal(custom.lyrics.status, 'disabled');
  await tone(path.join(runDir, custom.selectedAudio.path), 1.35, 600);
  await assert.rejects(prepareSoundtrack({ runDir, mode: 'custom', audioFile: short }), /at least 1.600000 seconds/u);
  assert.equal(JSON.parse(await readFile(path.join(runDir, 'soundtrack.json'), 'utf8')).selectedAudio.sha256, custom.selectedAudio.sha256);
  const pending = await prepareSoundtrack({ runDir, mode: 'generated' });
  assert.equal(pending.status, 'pending-music');
  assert.equal(pending.selectedAudio, null);
  const generated = await prepareSoundtrack({ runDir, mode: 'generated', audioFile: longer });
  assert.equal(generated.selectedAudio.durationMs, 1600);
  await tone(path.join(runDir, generated.selectedAudio.path), 1.4, 950);
  assert.equal((await prepareSoundtrack({ runDir, mode: 'none' })).selectedAudio, null);
});

test('final mux overrides generated audio and shows reviewed captions while keeping silent mode silent', { skip: !enabled }, async t => {
  const { source, directory, runDir } = await fixture(t);
  const generated = path.join(directory, 'generated with model audio.mp4');
  await ffmpeg(['-f', 'lavfi', '-i', 'color=c=red:d=1:s=128x96:r=24', '-f', 'lavfi', '-i', 'sine=f=1200:d=1:r=48000',
    '-c:v', 'libx264', '-c:a', 'aac', generated]);
  const clips = kept.map(range => ({ path: generated, ...range }));
  const lyricsFile = path.join(directory, 'verified.json');
  await writeJson(lyricsFile, { cues: [{ startMs: 200, endMs: 600, text: 'Line one', source: 'user' }] });
  const soundtrack = await prepareSoundtrack({ runDir, mode: 'vocals', lyricsFile });
  const assembled = await assembleVideo({ input: source, runDir, clips, soundtrack });
  assert.equal(assembled.audio.mode, 'vocals');
  assert.match(assembled.subtitles.mode, /^(burned|soft)$/u);
  await tone(assembled.output, 1.2, 300);
  if (assembled.subtitles.mode === 'burned') {
    const brightPixels = async at => {
      const { stdout } = await execute('ffmpeg', ['-nostdin', '-v', 'error', '-ss', String(at), '-i', assembled.output, '-frames:v', '1',
        '-vf', 'format=gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' });
      return stdout.filter(value => value > 200).length;
    };
    assert.ok(await brightPixels(0.3) > 0, `reviewed words must appear in frames rendered by ${assembled.subtitles.engine}`);
    assert.equal(await brightPixels(0.1), 0, 'pre-roll frame stays clean');
    assert.equal(await brightPixels(0.7), 0, 'words do not persist beyond their end');
  } else {
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-select_streams', 's', '-show_entries', 'stream=codec_name',
      '-of', 'csv=p=0', assembled.output]);
    assert.match(stdout, /mov_text/u);
  }
  await appendFile(path.join(runDir, soundtrack.selectedAudio.path), 'changed');
  await assert.rejects(assembleVideo({ input: source, runDir, clips, soundtrack }), /artifact changed/u);
  const silent = await prepareSoundtrack({ runDir, mode: 'none' });
  const silentVideo = await assembleVideo({ input: source, runDir, clips, soundtrack: silent });
  assert.equal(silentVideo.codecs.audio, null);
  assert.equal(silentVideo.subtitles.mode, 'none');
});
