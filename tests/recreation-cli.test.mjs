import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { writeJson } from '../skills/junbao-video-recreator/scripts/core.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../skills/junbao-video-recreator/scripts/cli.mjs', import.meta.url));
const available = ['ffmpeg', 'ffprobe', 'unzip'].every(program => !spawnSync(program, ['-version']).error);
const ffmpeg = args => run('ffmpeg', ['-nostdin', '-loglevel', 'error', ...args]);
const text = (zh, en) => ({ zh, en });

test('CLI rebuild keeps separate visual cuts, packages aligned audio, and resumes confirmed music', { skip: !available }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'junbao-cli-v3-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runDir = path.join(directory, '处理');
  const source = path.join(directory, '两个镜头.mp4');
  const generated = path.join(directory, '替代画面.mp4');
  const approvedMusic = path.join(directory, '已确认配乐.wav');
  const execute = (command, ...args) => run(process.execPath, [cli, command, ...args, '--run', runDir]);
  const json = async (command, ...args) => JSON.parse((await execute(command, ...args)).stdout);

  await ffmpeg(['-f', 'lavfi', '-i', 'color=c=blue:d=2:s=120x90:r=24',
    '-f', 'lavfi', '-i', 'color=c=red:d=3:s=120x90:r=24', '-f', 'lavfi', '-i', 'color=c=black:d=1:s=120x90:r=24',
    '-f', 'lavfi', '-i', 'sine=f=500:d=6:r=48000', '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[picture]',
    '-map', '[picture]', '-map', '3:a', '-c:v', 'libx264', '-c:a', 'aac', source]);
  const prepared = await json('prepare', source);
  assert.equal(prepared.durationMs, 6000);
  await json('extract-media', source, '--no-stems', '--no-asr', '--no-ocr');
  const shot = (startMs, endMs, visual) => ({ startMs, endMs, visual, assets: [],
    action: text('静止', 'Steady'), camera: text('定机位', 'Locked camera') });
  await writeJson(path.join(runDir, 'analysis', `${prepared.slices[0].id}.json`), { assets: [], shots: [
    shot(0, 2000, text('蓝幕', 'Blue field')),
    shot(2000, 5000, text('红幕', 'Red field')),
    { startMs: 5000, endMs: 6000, exclude: true }
  ] });
  const built = await json('build');
  assert.equal(built.segmentCount, 1, 'the legacy prompt window contains both hard cuts');
  const requested = await json('recreation-units');
  assert.deepEqual(requested.units.map(({ id, startMs, endMs }) => [id, startMs, endMs]), [
    ['u001', 0, 2000], ['u002', 2000, 5000]
  ]);

  const silent = await json('prepare-recreation', source, '--audio', 'none');
  assert.equal(silent.durationMs, 5000);
  assert.equal(silent.status, 'ready');
  assert.ok(silent.units.every(unit => !unit.audioReference));

  await ffmpeg(['-f', 'lavfi', '-i', 'color=c=green:d=3:s=120x90:r=24',
    '-f', 'lavfi', '-i', 'sine=f=1300:d=3:r=48000', '-c:v', 'libx264', '-c:a', 'aac', generated]);
  const clipFile = path.join(directory, 'clips.json');
  await writeJson(clipFile, silent.units.map(({ startMs, endMs }) => ({ path: generated, startMs, endMs })));
  const assembly = await json('assemble', source, '--clips', clipFile);
  assert.equal(assembly.durationMs, 5000);
  assert.equal(assembly.audio.mode, 'none');
  assert.equal(assembly.codecs.audio, null);
  const archive = await json('package');
  assert.equal(archive.segments, 2);
  assert.equal(archive.videoComplete, true);
  const { stdout: inventory } = await run('unzip', ['-Z1', archive.path]);
  assert.match(inventory, /^soundtrack\/original\.m4a$/mu);
  assert.doesNotMatch(inventory, /^media\/(original\.|vocals\.wav|accompaniment\.wav)/mu);
  assert.match(inventory, /^prompts\/u001\.zh\.md$/mu);
  assert.match(inventory, /^prompts\/u002\.en\.md$/mu);

  const pending = await json('prepare-recreation', source, '--audio', 'generated');
  assert.equal(pending.status, 'pending-music');
  const blocked = await json('plan', '--stage', 'videos');
  assert.deepEqual(blocked.items, []);
  assert.equal(blocked.blocked.length, 2);
  assert.equal((await json('package')).videoComplete, false, 'an older silent assembly cannot ship after the music choice changes');

  const { items: [item] } = await json('plan', '--stage', 'music');
  const draft = path.join(directory, 'quote.json');
  await writeJson(draft, { projectId: 'mock-project',
    budget: { approval: 'chat', balance: { credits: 5, source: 'libtv-mcp', reference: 'synthetic-balance',
      observedAt: new Date().toISOString() } },
    items: [{ id: item.id, nodeId: 'mock-bgm', model: 'music-model',
    durationMs: item.durationMs, requestHash: item.requestHash, inputs: [],
    modelSelection: { reason: text('覆盖完整测试时长', 'Covers the planned test duration'), contractRef: 'synthetic-contract',
      capabilities: [] },
    quote: { source: 'libtv-mcp', reference: 'synthetic-quote', credits: 1.25 } }] });
  const stage = await json('stage', '--stage', 'music', '--draft', draft);
  await assert.rejects(execute('reserve-music', '--plan', stage.id), error => /requires your confirmation/u.test(error.stderr));
  await json('approve', '--stage', 'music', '--plan', stage.id, '--credits', '1.25');
  assert.equal((await json('reserve-music', '--plan', stage.id)).submit, true);
  assert.equal((await json('reserve-music', '--plan', stage.id)).submit, false);
  await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=950:d=6:r=48000', approvedMusic]);
  await json('record-music', '--job', 'synthetic-task', '--file', approvedMusic, '--actual-credits', '1.25');
  const ready = await json('prepare-recreation', source, '--audio', 'generated');
  assert.equal(ready.status, 'ready');
  assert.equal(ready.durationMs, 5000);
  assert.ok(ready.units.every(unit => unit.audioReference));
  const videos = await json('plan', '--stage', 'videos');
  assert.deepEqual(videos.items.map(it => it.id), ['u001', 'u002']);
  assert.ok(videos.items.every(it => it.variants.some(variant => variant.audioSync === 'audio-reference')));
  const scored = await json('assemble', source, '--clips', clipFile);
  assert.equal(scored.audio.mode, 'generated');
  assert.equal(scored.audio.outputDurationMs, 5000);
  assert.equal(scored.frameRate, 24);
  const oneClip = path.join(directory, '第二段.json');
  await writeJson(oneClip, [{ path: generated, startMs: 2000, endMs: 5000 }]);
  const section = await json('assemble', source, '--segment', 'u002', '--clips', oneClip);
  assert.equal(section.audio.mode, 'generated');
  assert.equal(section.audio.outputDurationMs, 3000);
  assert.equal(section.frameRate, 24);
  assert.equal(section.section, 'u002');
  const finalBundle = await json('package');
  assert.equal(finalBundle.videoComplete, true, 'assembling one unit preserves the complete export');
  const { stdout: manifest } = await run('unzip', ['-p', finalBundle.path, 'manifest.json']);
  assert.deepEqual(JSON.parse(manifest).sections, ['assembly-sections/u002.json']);

  await writeJson(draft, { projectId: 'mock-project',
    budget: { approval: 'chat', balance: { credits: 10, source: 'libtv-mcp', reference: 'video-balance',
      observedAt: new Date().toISOString() } },
    items: videos.items.map(entry => ({
      id: entry.id, nodeId: 'mock-' + entry.id, model: 'video-model', aspectRatio: entry.aspectRatio,
      referenceVariant: entry.referenceVariant, requestHash: entry.requestHash, durationMs: entry.durationMs,
      inputs: entry.references.map(reference => ({ id: reference.id, nodeId: 'node-' + reference.id })),
      modelSelection: { reason: text('支持分镜参考', 'Supports storyboard input'), contractRef: 'synthetic-video-contract',
        capabilities: entry.modelNeeds.required },
      quote: { source: 'libtv-mcp', reference: 'synthetic-' + entry.id, credits: 1 }
    })) });
  const stagedVideo = await json('stage', '--stage', 'videos', '--draft', draft);
  await json('approve', '--stage', 'videos', '--plan', stagedVideo.id, '--credits', '2');
  for (const entry of videos.items) {
    assert.equal((await json('reserve-video', '--segment', entry.id, '--plan', stagedVideo.id)).submit, true);
    const recorded = await json('record-video', '--segment', entry.id, '--job', 'task-' + entry.id, '--file', generated, '--source', source);
    if (entry.id === 'u001') {
      assert.equal(recorded.completedUnits, 1);
      assert.equal(recorded.assembly, undefined);
    } else {
      assert.equal(recorded.assemblyError, undefined);
      assert.equal(recorded.assembly.durationMs, 5000);
      assert.equal(recorded.assembly.audio.mode, 'generated');
    }
  }
});
