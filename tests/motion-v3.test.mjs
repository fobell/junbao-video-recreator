import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { prepareMotion } from '../skills/junbao-video-recreator/scripts/motion.mjs';

const execute = promisify(execFile);
const enabled = ['ffmpeg', 'ffprobe'].every(program => spawnSync(program, ['-version']).status === 0);
const ffmpeg = args => execute('ffmpeg', ['-nostdin', '-v', 'error', ...args]);

async function fixture(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'junbao-motion-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const source = path.join(folder, '源片 带声音.mp4');
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=d=3.2:s=128x72:r=25', '-f', 'lavfi', '-i',
    'sine=f=700:d=0.2:r=48000', '-filter_complex', '[1:a]adelay=1000,apad=whole_dur=3.2[a]',
    '-map', '0:v', '-map', '[a]', '-c:v', 'libx264', '-c:a', 'aac', source]);
  const segments = [
    { id: '001', startMs: 0, endMs: 1000 },
    { id: '002', startMs: 1000, endMs: 2000 },
    { id: '003', startMs: 2500, endMs: 3200 }
  ];
  const catalog = { durationMs: 3200, shots: segments };
  return { folder, input: source, runDir: path.join(folder, 'run'), catalog, segments };
}

test('storyboards and reviewed action timings exclude removed ranges and align to retained audio', { skip: !enabled }, async t => {
  const run = await fixture(t);
  const actionCues = [
    { atMs: 1200, endMs: 1400, zh: '她先伸手', en: 'She reaches first' },
    { atMs: 2550, endMs: 2850, zh: '他停顿后跟上', en: 'He pauses and follows' },
    { atMs: 2200, zh: '已删片段', en: 'Excluded source' }
  ];
  const report = await prepareMotion({ ...run, actionCues });
  assert.equal(report.mode, 'storyboard');
  assert.equal(report.transients.status, 'ready');
  assert.deepEqual(report.units.map(({ transition, outputStartMs, outputEndMs }) =>
    [transition, outputStartMs, outputEndMs]), [
    ['opening', 0, 1000], ['cut', 1000, 2000], ['gap', 2000, 2700]
  ]);
  const second = report.units[1];
  assert.ok(second.cues.some(cue => cue.kind === 'cut' && cue.sourceMs === 1000));
  assert.ok(second.cues.some(cue => cue.evidence === 'audio-onset' && Math.abs(cue.outputMs - 1000) < 45));
  assert.ok(second.keyframes.some(frame => frame.sourceMs === 1200));
  const last = report.units[2];
  const note = last.cues.find(cue => cue.evidence === 'reviewed');
  assert.deepEqual([note.sourceMs, note.outputMs, note.endOutputMs], [2550, 2050, 2350]);
  assert.equal(last.cues.some(cue => cue.sourceMs === 2200), false);
  assert.equal(report.units.every(unit => unit.depth.status === 'not-selected'), true);
  for (const { path: file } of report.artifacts) assert.ok((await stat(path.join(run.runDir, file))).size > 0);
  assert.deepEqual(JSON.parse(await readFile(path.join(run.runDir, 'motion.json'), 'utf8')), report);
  assert.deepEqual(await prepareMotion({ ...run, actionCues }), report);
});

test('supplied depth is clipped by source offset, silent, and explicit where requested', { skip: !enabled }, async t => {
  const run = await fixture(t);
  const depthFile = path.join(run.folder, '深度视频.mp4');
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=d=1.1:s=128x72:r=25', '-an', '-c:v', 'libx264', depthFile]);
  const selected = await prepareMotion({ ...run, motionMode: 'depth', depthFile, depthStartMs: 1000, depthShots: ['002'] });
  assert.deepEqual(selected.units.map(unit => [unit.mode, unit.depth.status]), [
    ['storyboard', 'not-selected'], ['depth', 'ready'], ['storyboard', 'not-selected']
  ]);
  const ready = selected.units[1].depth;
  assert.equal(ready.durationMs, 1000);
  assert.equal(ready.source, 'supplied-depth');
  const { stdout } = await execute('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type',
    '-of', 'csv=p=0', path.join(run.runDir, ready.path)]);
  assert.equal(stdout.trim(), 'video');
  const tooShort = await prepareMotion({ ...run, motionMode: 'depth', depthFile, depthStartMs: 1000 });
  assert.deepEqual(tooShort.units.map(({ mode, depth }) => [mode, depth.status]), [
    ['depth', 'failed'], ['depth', 'ready'], ['depth', 'failed']
  ]);
  assert.match(tooShort.units[2].depth.detail, /does not cover/);
  await assert.rejects(prepareMotion({ ...run, motionMode: 'depth', depthFile: run.input }), /must be silent/);
});

test('motion refuses a different source and malformed reviewed cue ranges', { skip: !enabled }, async t => {
  const run = await fixture(t);
  await assert.rejects(prepareMotion({ ...run, actionCues: [
    { atMs: 1200, endMs: 4000, zh: '她伸手', en: 'She reaches' }
  ] }), /valid source milliseconds/);
  await assert.rejects(prepareMotion({ ...run, depthShots: ['missing-unit'] }), /Unknown depth video unit/);
  await mkdir(run.runDir);
  await writeFile(path.join(run.runDir, 'video-state.json'), JSON.stringify({ sourceSha256: 'a'.repeat(64) }));
  await assert.rejects(prepareMotion(run), /differs from the source used to build/);
});
