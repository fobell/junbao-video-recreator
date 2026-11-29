import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readJson, writeJson } from '../skills/junbao-video-recreator/scripts/core.mjs';
import {
  approveProduction, completedClips, previewProduction, productionReport, readMusicJob, recordMusic,
  recordVideo, renderRecreationPrompt, reserveMusic, reserveVideo, stageProduction
} from '../skills/junbao-video-recreator/scripts/production.mjs';

const bilingual = (zh, en = zh) => ({ zh, en });
const quote = { source: 'libtv-mcp', reference: 'account-quote', credits: 2 };
const catalog = { version: 1, width: 576, height: 768, durationMs: 9000, assets: [] };
const manifest = run => path.join(run, 'recreation.json');

async function runFixture(t, soundtrack = 'original') {
  const run = await mkdtemp(path.join(os.tmpdir(), 'junbao-production-v3-'));
  t.after(() => rm(run, { recursive: true, force: true }));
  await writeJson(path.join(run, 'catalog.json'), catalog);
  const assets = [];
  const unit = {
    id: 'u001', startMs: 2933, endMs: 9000, assets, transition: 'cut',
    shots: [{
      startMs: 2933, endMs: 9000, assets, visual: bilingual('暗红色布景', 'Dark red set'),
      action: bilingual('站在麦克风前', 'Stands at a microphone'), camera: bilingual('手持', 'Handheld'),
      audio: bilingual('原片响起掌声', 'Applause in the source audio')
    }],
    motion: {
      mode: 'storyboard', board: { id: 'board', path: 'board.png' },
      keyframes: [{ id: 'frame-a', path: 'frame-a.png', atMs: 2933 }, { id: 'frame-b', path: 'frame-b.png', atMs: 4000 }],
      events: [{ atMs: 4000, zh: '右手抬起触碰麦克风', en: 'Raises right hand to touch the microphone' },
        { atMs: 4500, evidence: 'audio-onset' }]
    },
    audioReference: { id: 'timing', path: 'timing.wav' },
    lyrics: [{ startMs: 2800, endMs: 5000, text: '测试歌词甲' }]
  };
  const recreation = { version: 1, status: 'ready', soundtrack: { mode: soundtrack }, units: [unit] };
  await Promise.all(['board.png', 'frame-a.png', 'frame-b.png', 'timing.wav', 'depth.mp4']
    .map(file => writeFile(path.join(run, file), file)));
  await writeJson(manifest(run), recreation);
  return { run, recreation, unit };
}

function canvas(item, variant) {
  const selected = item.variants?.find(recipe => recipe.id === variant) ?? item;
  return { projectId: 'workbench', items: [{
    id: item.id, nodeId: 'canvas-' + item.id, model: 'provider/selected-model', aspectRatio: item.aspectRatio,
    durationMs: item.durationMs, requestHash: selected.requestHash,
    ...(variant ? { referenceVariant: variant } : {}),
    inputs: selected.references.map(reference => ({ id: reference.id, kind: reference.kind, nodeId: 'asset-' + reference.id })),
    quote
  }] };
}

test('typed video variants bind the exact timing reference, ordered keyframes and bilingual cues', async t => {
  const { run, unit } = await runFixture(t);
  const preview = await previewProduction(run, 'videos');
  const item = preview.items[0];
  assert.equal(item.id, 'u001');
  assert.equal(item.aspectRatio, '3:4');
  assert.equal(item.audioSync, 'approximate');
  assert.deepEqual(item.variants.map(variant => variant.id), ['storyboard', 'storyboard-audio', 'keyframes', 'keyframes-audio']);
  const recipe = item.variants.at(-1);
  assert.deepEqual(recipe.references.map(reference => reference.kind), ['keyframe', 'keyframe', 'timing-audio']);
  assert.match(recipe.prompt.zh, /00:00:01\.067 · 右手抬起触碰麦克风/);
  assert.match(recipe.prompt.en, /00:00:00\.000–00:00:02\.067 · 测试歌词甲/);
  assert.match(recipe.prompt.en, /original performance/);
  assert.match(recipe.prompt.en, /Applause in the source audio/);
  assert.match(recipe.prompt.en, /00:00:01\.567 · Possible accent/);
  assert.match(recipe.prompt.en, /hard cut/);
  assert.match(renderRecreationPrompt(catalog, unit, new Map(), 'zh'), /测试歌词甲/);
  const draft = canvas(item, 'keyframes-audio');
  const inputs = draft.items[0].inputs;
  draft.items[0].inputs = [...inputs].reverse();
  await assert.rejects(stageProduction(run, 'videos', draft), /types or ordering/);
  draft.items[0].inputs = inputs;
  const plan = await stageProduction(run, 'videos', draft);
  await assert.rejects(reserveVideo(run, 'u001', { planId: plan.id }), /requires your confirmation/);
  await approveProduction(run, 'videos', plan.id, 2);
  const reserved = await reserveVideo(run, 'u001', { planId: plan.id });
  assert.equal(reserved.binding.audioSync, 'audio-reference');
  assert.equal(reserved.binding.referenceVariant, 'keyframes-audio');
  assert.equal(reserved.binding.requestHash, recipe.requestHash);
  assert.deepEqual(reserved.binding.inputs.map(input => input.kind), ['keyframe', 'keyframe', 'timing-audio']);
  assert.equal((await reserveVideo(run, 'u001', { planId: plan.id })).submit, false);
});

test('stale media bytes invalidate stage and approval, with no silent fallback for depth mode', async t => {
  const { run, recreation, unit } = await runFixture(t);
  unit.motion.mode = 'depth';
  unit.motion.depth = { status: 'unavailable' };
  await writeJson(manifest(run), recreation);
  assert.match((await previewProduction(run, 'videos')).blocked[0].reason, /motion reference/);
  unit.motion.depth = { status: 'ready', id: 'depth', path: 'depth.mp4' };
  unit.motion.keyframes.push(
    { id: 'frame-c', path: 'frame-a.png', atMs: 6000 },
    { id: 'frame-d', path: 'frame-b.png', atMs: 7000 },
    { id: 'frame-e', path: 'frame-a.png', atMs: 8500 }
  );
  unit.motion.events[0] = { ...unit.motion.events[0], atMs: 6900, kind: 'action', evidence: 'reviewed' };
  await writeJson(manifest(run), recreation);
  const item = (await previewProduction(run, 'videos')).items[0];
  assert.deepEqual(item.variants.map(variant => variant.id), ['depth', 'depth-audio', 'depth-keyframes', 'depth-keyframes-audio']);
  assert.equal(item.references[0].kind, 'depth-video');
  const combined = item.variants.find(variant => variant.id === 'depth-keyframes');
  assert.deepEqual(combined.references.map(reference => [reference.id, reference.kind]),
    [['depth', 'depth-video'], ['frame-a', 'keyframe'], ['frame-d', 'keyframe'], ['frame-e', 'keyframe']]);
  assert.match(combined.prompt.en, /hand and prop contact, fabric tension/);
  const draft = canvas(item, 'depth');
  const staged = await stageProduction(run, 'videos', draft);
  await writeFile(path.join(run, 'depth.mp4'), 'updated depth');
  await assert.rejects(stageProduction(run, 'videos', draft), /request hash changed/);
  await assert.rejects(approveProduction(run, 'videos', staged.id, 2), /Draft inputs changed/);
  await assert.rejects(reserveVideo(run, 'u001', { planId: staged.id }), /Inputs or attempt changed/);
});

test('a ready recreation unit is assembled only on its approved visual reference version', async t => {
  const { run, recreation, unit } = await runFixture(t, 'none');
  unit.lyrics = [];
  await writeJson(manifest(run), recreation);
  const item = (await previewProduction(run, 'videos')).items[0];
  assert.equal(item.audioSync, 'silent');
  assert.equal(item.variants.length, 2);
  assert.doesNotMatch(item.prompt.en, /Possible accent|selected soundtrack|Applause in the source audio|captions are added/);
  assert.match(item.prompt.en, /Render a clean frame with the caption area clear/);
  const plan = await stageProduction(run, 'videos', canvas(item));
  await approveProduction(run, 'videos', plan.id, 2);
  await reserveVideo(run, 'u001', { planId: plan.id });
  const result = path.join(run, 'provider.mp4');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=60x80:r=30',
    '-t', '6.1', '-c:v', 'libx264', result]);
  await recordVideo(run, 'u001', { jobId: 'prov-1', file: result });
  assert.deepEqual(await completedClips(run), [{ path: 'production/clips/u001.mp4', startMs: 2933, endMs: 9000 }]);
  unit.motion.events[0].zh = '不同的动作时序';
  await writeJson(manifest(run), recreation);
  await assert.rejects(completedClips(run), /different recreation plan/);
  assert.equal((await previewProduction(run, 'videos')).existing[0].jobId, 'prov-1');
});

test('AI music needs a separate quote and minimum duration before video planning can continue', async t => {
  const { run, recreation } = await runFixture(t, 'generated');
  recreation.status = 'pending-music';
  recreation.music = { id: 'bgm', durationMs: 6067, brief: bilingual('纯器乐、按标记切场', 'Instrumental score with marked scene change') };
  await writeJson(manifest(run), recreation);
  const videoPlan = await previewProduction(run, 'videos');
  assert.deepEqual(videoPlan.items, []);
  assert.match(videoPlan.blocked[0].reason, /chosen music/);
  const [item] = (await previewProduction(run, 'music')).items;
  const request = canvas(item);
  request.items[0].durationMs = 8000;
  const plan = await stageProduction(run, 'music', request);
  await assert.rejects(reserveMusic(run, 'bgm', { planId: plan.id }), /requires your confirmation/);
  await approveProduction(run, 'music', plan.id, 2);
  const reserved = await reserveMusic(run, 'bgm', { planId: plan.id });
  assert.equal(reserved.binding.minimumDurationMs, 6067);
  assert.equal(reserved.binding.durationMs, 8000);
  const short = path.join(run, 'short.wav');
  const full = path.join(run, 'full.wav');
  for (const [file, duration] of [[short, 1], [full, 7]]) {
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000',
      '-t', String(duration), file]);
  }
  await assert.rejects(recordMusic(run, 'bgm', { jobId: 'audio-1', file: short }), /at least the confirmed duration/);
  assert.equal((await reserveMusic(run, 'bgm', { planId: plan.id })).submit, false);
  await recordMusic(run, 'bgm', { jobId: 'audio-1', file: full, actualCredits: 2 });
  const ready = await readMusicJob(run);
  assert.equal(ready.file, 'production/music/bgm.wav');
  assert.equal(ready.durationMs, 7000);
  assert.equal(ready.state, 'ready');
  assert.equal((await productionReport(run)).actualLibTVCredits, 2);
  const saved = await readJson(manifest(run));
  saved.status = 'ready';
  saved.units[0].lyrics = [];
  await writeJson(manifest(run), saved);
  const [video] = (await previewProduction(run, 'videos')).items;
  assert.doesNotMatch(video.prompt.en, /Applause in the source audio|captions are added/);
  assert.match(video.prompt.en, /Render a clean frame with the caption area clear/);
});
