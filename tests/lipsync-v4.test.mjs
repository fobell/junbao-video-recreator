import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeJson } from '../skills/junbao-video-recreator/scripts/core.mjs';
import {
  approveProduction, completedClips, previewProduction, productionReport,
  recordLipSync, recordVideo, reserveLipSync, reserveVideo, stageProduction
} from '../skills/junbao-video-recreator/scripts/production.mjs';

const zhEn = (zh, en = zh) => ({ zh, en });
const source = { source: 'libtv-mcp', reference: 'live-quote-test' };
const stageOptions = { requireBudget: true };

function unit(id, startMs, dialogue) {
  const endMs = startMs + 1000;
  return { id, startMs, endMs, transition: 'cut', assets: [],
    shots: [{ startMs, endMs, assets: [], visual: zhEn('room'), action: zhEn('opens a card'), camera: zhEn('static') }],
    motion: { mode: 'storyboard', board: { id: id + '-board', path: 'board.jpg' }, keyframes: [], events: [] },
    audioReference: { id: id + '-mix', path: 'mix.wav' },
    speechReference: { id: id + '-voice', path: 'voice.wav', kind: 'edited-vocals' },
    dialogue: dialogue ? [{ id: 'line-' + id, startMs: startMs + 120, endMs: startMs + 760, speakerId: 'princess',
      speakerStatus: 'confirmed', speechVerified: true, spokenLanguage: 'en', review: dialogue,
      text: zhEn('看这里。', 'Look over here.'), performance: { expression: zhEn('微笑。', 'Smiles.') } }] : [] };
}

async function fixture(t, syncPolicy) {
  const root = await mkdtemp(path.join(tmpdir(), 'junbao-speech-jobs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const file of ['board.jpg', 'mix.wav', 'voice.wav']) await writeFile(path.join(root, file), file);
  await writeJson(path.join(root, 'catalog.json'), { version: 1, workflowVersion: 4, width: 60, height: 80, durationMs: 3000, assets: [] });
  const units = [unit('u001', 0, 'edited'), unit('u002', 1000, 'candidate'), unit('u003', 2000)];
  await writeJson(path.join(root, 'recreation.json'), { version: 1, workflowVersion: 4,
    status: 'ready', dialogueStatus: 'needs-review', syncPolicy, soundtrack: { mode: 'original' }, units });
  return root;
}

function draft(item, amount, caps = item.modelNeeds.required) {
  return { projectId: 'demo-dialogue',
    budget: { approval: 'chat', balance: { credits: 120, observedAt: new Date(Date.now() - 1000).toISOString(), ...source } },
    items: [{ id: item.id, nodeId: 'draft-' + item.type + '-' + item.id, model: 'live-speech-model',
      aspectRatio: item.aspectRatio, durationMs: item.durationMs, requestHash: item.requestHash,
      ...(item.referenceVariant ? { referenceVariant: item.referenceVariant } : {}),
      inputs: item.references.map(({ id, kind }) => ({ id, kind, nodeId: 'asset-' + id })),
      quote: { ...source, credits: amount },
      modelSelection: { reason: zhEn('Supports the verified reference media'), contractRef: 'get_model:live-speech', capabilities: caps } }] };
}

function clip(root, filename, { duration = '1', size = '60x80' } = {}) {
  const output = path.join(root, filename);
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=' + size + ':r=30',
    '-f', 'lavfi', '-i', 'sine=f=220:r=48000', '-t', duration,
    '-c:v', 'libx264', '-c:a', 'aac', output]);
  return output;
}

test('verified dialogue selects isolated audio with explicit mouth drive and does not block unrelated scenes', async t => {
  const root = await fixture(t, 'driven');
  const output = await previewProduction(root, 'videos');
  assert.deepEqual(output.items.map(item => item.id), ['u001', 'u003']);
  assert.equal(output.blocked[0].id, 'u002');
  assert.match(output.blocked[0].reason, /Review the dialogue/);
  const item = output.items[0];
  assert.equal(item.audioSync, 'dialogue-driven');
  assert.ok(item.variants.every(recipe => recipe.references.some(ref => ref.kind === 'dialogue-audio') &&
    recipe.references.every(ref => ref.kind !== 'timing-audio')));
  assert.match(item.prompt.zh, /00:00:00\.120–00:00:00\.760 · 说话人待核对 · 实说台词 \(en\) "Look over here\."/);
  assert.match(item.prompt.en, /Expression — Smiles/);
  await assert.rejects(stageProduction(root, 'videos', draft(item, 3, ['reference-image', 'reference-audio']), stageOptions),
    /lacks verified capabilities/);
  const staged = await stageProduction(root, 'videos', draft(item, 3), stageOptions);
  await assert.rejects(reserveVideo(root, 'u001', { planId: staged.id, ...stageOptions }), /your confirmation/);
  await approveProduction(root, 'videos', staged.id, 3, stageOptions);
  const reserved = await reserveVideo(root, 'u001', { planId: staged.id, ...stageOptions });
  assert.equal(reserved.binding.audioSync, 'dialogue-driven');
  assert.equal(reserved.binding.inputs.at(-1).kind, 'dialogue-audio');
  assert.equal((await previewProduction(root, 'lipsync')).items.length, 0);
});

test('separate postprocessing trims silent base, checks geometry, and gates completion and partial assembly', async t => {
  const root = await fixture(t, 'post');
  const item = (await previewProduction(root, 'videos')).items[0];
  assert.equal(item.audioSync, 'post-required');
  assert.ok(item.references.every(reference => !reference.kind.endsWith('-audio')));
  assert.match(item.prompt.en, /silent performance base/);
  const pending = await previewProduction(root, 'lipsync');
  assert.equal(pending.items.length, 0);
  assert.equal(pending.blocked[0].id, 'u001');
  const videoPlan = await stageProduction(root, 'videos', draft(item, 3), stageOptions);
  await approveProduction(root, 'videos', videoPlan.id, 3, stageOptions);
  await reserveVideo(root, 'u001', { planId: videoPlan.id, ...stageOptions });
  const base = await recordVideo(root, 'u001', { jobId: 'base-job', file: clip(root, 'base.mp4', { duration: '2' }) });
  assert.equal(base.lipSyncBase.durationMs, 1000);
  assert.equal(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0',
    path.join(root, base.lipSyncBase.file)], { encoding: 'utf8' }).trim(), '');
  await assert.rejects(completedClips(root, { ids: ['u001'] }), /approved lip-sync result/);
  assert.deepEqual(await completedClips(root, { allowIncomplete: true }), []);
  const sync = (await previewProduction(root, 'lipsync')).items[0];
  assert.deepEqual(sync.references.map(reference => reference.kind), ['sync-video', 'dialogue-audio']);
  const plan = await stageProduction(root, 'lipsync', draft(sync, 4), stageOptions);
  await assert.rejects(reserveLipSync(root, 'u001', { planId: plan.id, ...stageOptions }), /your confirmation/);
  await approveProduction(root, 'lipsync', plan.id, 4, stageOptions);
  assert.equal((await reserveLipSync(root, 'u001', { planId: plan.id, ...stageOptions })).submit, true);
  await assert.rejects(recordLipSync(root, 'u001', { jobId: 'sync-job', file: clip(root, 'wrong.mp4', { size: '90x120' }) }),
    /preserve base clip resolution/);
  await recordLipSync(root, 'u001', { jobId: 'sync-job', file: clip(root, 'valid.mp4') });
  assert.deepEqual(await completedClips(root, { ids: ['u001'] }),
    [{ path: 'production/lipsync-clips/u001.mp4', startMs: 0, endMs: 1000 }]);
  assert.deepEqual(await completedClips(root, { allowIncomplete: true }), await completedClips(root, { ids: ['u001'] }));
  await assert.rejects(completedClips(root), /u002 needs an approved video/);
  assert.deepEqual((await productionReport(root)).attempts.map(attempt => attempt.stage), ['videos', 'lipsync']);
  await writeFile(path.join(root, 'voice.wav'), 'changed recording');
  await assert.rejects(completedClips(root, { ids: ['u001'] }), /approved lip-sync result/);
});

test('explicit approximate mode is visible and cannot route as audio-driven sync', async t => {
  const root = await fixture(t, 'approximate');
  const first = (await previewProduction(root, 'videos')).items[0];
  assert.equal(first.audioSync, 'approximate');
  assert.ok(first.variants.every(recipe => recipe.references.every(ref => !ref.kind.endsWith('-audio'))));
  assert.match(first.prompt.zh, /口型仅作近似表演/);
});
