import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { writeJson } from '../skills/junbao-video-recreator/scripts/core.mjs';
import { prepareDialogueAudio, prepareSpeechReference } from '../skills/junbao-video-recreator/scripts/speech.mjs';

const exec = promisify(execFile);
const available = !spawnSync('ffmpeg', ['-version']).error;

test('an edited recording replaces only its approved window and keeps the original music bed', { skip: !available }, async t => {
  const run = await mkdtemp(path.join(os.tmpdir(), 'junbao-speech-'));
  t.after(() => rm(run, { recursive: true, force: true }));
  const files = await Promise.all([['mix.wav', 310, 3], ['voice.wav', 420, 3], ['music.wav', 260, 3], ['edited.wav', 920, 1]]
    .map(async ([name, frequency, duration]) => {
      await exec('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
        `sine=f=${frequency}:d=${duration}:r=48000`, path.join(run, name)]);
      return name;
    }));
  const hash = createHash('sha256').update(await readFile(path.join(run, files[3]))).digest('hex');
  await writeJson(path.join(run, 'media.json'), { sourceSha256: 'test-source', durationMs: 3000,
    audio: { path: files[0], startMs: 0 }, stems: { status: 'ready', vocals: files[1], accompaniment: files[2] } });
  const performance = { sourceSha256: 'test-source', lines: [{ id: 'line' }],
    audioEdits: [{ id: 'line', startMs: 1000, endMs: 2000, path: files[3], sha256: hash }] };
  const speech = await prepareDialogueAudio(run, performance, 'original');
  const reference = await prepareSpeechReference(run, { id: 'u002', startMs: 1000, endMs: 2000, dialogue: performance.lines }, speech);
  const response = async (file, start, frequencies) => {
    const { stdout } = await exec('ffmpeg', ['-nostdin', '-v', 'error', '-ss', String(start), '-i', path.join(run, file),
      '-t', '0.1', '-ac', '1', '-ar', '4800', '-f', 's16le', '-'], { encoding: 'buffer' });
    return frequencies.map(frequency => {
      let sum = 0;
      for (let index = 0; index < stdout.length / 2; index++) {
        sum += stdout.readInt16LE(index * 2) * Math.sin(index * frequency * Math.PI / 2400);
      }
      return Math.abs(sum);
    });
  };
  const outside = await response(speech.mix, 0.3, [310, 920]);
  const inside = await response(speech.mix, 1.3, [260, 920, 310]);
  const dry = await response(reference.path, 0.3, [920, 260]);
  assert.ok(outside[0] > 50000 && outside[1] < 10000);
  assert.ok(inside[0] > 50000 && inside[1] > 50000 && inside[2] < 10000);
  assert.ok(dry[0] > 50000 && dry[1] < 10000);
});
