import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadAsset, writeJson } from '../skills/junbao-video-recreator/scripts/core.mjs';
import { readJob, recordMcp, reserveMcp } from '../skills/junbao-video-recreator/scripts/jobs.mjs';
import {
  approveProduction, previewProduction, productionBinding, productionReport, recordUsage,
  recordVideo, reserveVideo, retryVideo, stageProduction
} from '../skills/junbao-video-recreator/scripts/production.mjs';

const bilingual = text => ({ zh: text, en: text });

function asset(id, type, options = {}) {
  return {
    id, type, selected: true, style: 'auto',
    aspectRatio: type === 'prop' ? '1:1' : '16:9',
    name: bilingual(id), appearance: bilingual(id + ' appearance'),
    evidence: [{ atMs: 1_000, path: 'evidence.png' }], ...options
  };
}

async function workspace(t, assets = [], segmentAssets = []) {
  const run = await mkdtemp(path.join(tmpdir(), 'junbao-production-test-'));
  t.after(() => rm(run, { recursive: true, force: true }));
  await writeFile(path.join(run, 'evidence.png'), 'fixture source bytes');
  await writeJson(path.join(run, 'catalog.json'), {
    version: 1, durationMs: 12_000, width: 720, height: 1280, assets
  });
  await writeJson(path.join(run, 'segments.json'), {
    version: 1, segmentSeconds: 15,
    segments: [{
      id: '001', startMs: 0, endMs: 12_000, assets: segmentAssets,
      shots: [{
        startMs: 0, endMs: 12_000,
        visual: bilingual('Hallway'), action: bilingual('Approaches'), camera: bilingual('Locked'),
        assets: segmentAssets
      }]
    }]
  });
  return run;
}

const quote = (credits, reference = 'canvas-receipt') => ({ source: 'libtv-canvas', credits, reference });

function draft(items, quotes) {
  return {
    projectId: 'test-project',
    canvasUrl: 'https://www.liblib.tv/canvas/test-project',
    items: items.map(item => ({
      id: item.id, nodeId: 'draft-' + item.id,
      model: item.type === 'video' ? 'magi-2' : 'source-image-model',
      aspectRatio: item.aspectRatio, durationMs: item.durationMs,
      inputs: item.references.map(reference => ({ id: reference.id, nodeId: 'reference-' + reference.id })),
      quote: quotes[item.id] ?? null
    }))
  };
}

function imageOptions(run, planId, id, observedJob) {
  return {
    observedJob,
    authorize: previous => productionBinding(run, 'images', { planId, id, observedJob, previous })
  };
}

test('unknown or expired quotes leave drafts visible while preventing agent submission', async t => {
  const run = await workspace(t, [
    asset('coat', 'prop'), asset('hall', 'location'), asset('vase', 'prop', { selected: false })
  ]);
  const preview = await previewProduction(run, 'images');
  assert.deepEqual(preview.items.map(item => item.id), ['coat', 'hall']);
  assert.equal(preview.quoteUnit, 'libtv_credits');
  const prepared = draft(preview.items, {
    coat: { ...quote(1.25), expiresAt: '2000-01-01T00:00:00Z' }
  });
  const plan = await stageProduction(run, 'images', prepared);
  assert.deepEqual(plan.unknown, ['coat', 'hall']);
  assert.equal(plan.totalCredits, null);
  assert.equal(plan.items[0].nodeId, 'draft-coat');
  await assert.rejects(approveProduction(run, 'images', plan.id, 1.25), /unavailable or expired LibTV quote/);
  const coat = await loadAsset(run, 'coat');
  await assert.rejects(reserveMcp(run, coat, 'libtv-mcp', imageOptions(run, plan.id, coat.id)),
    /confirmation of a current quote/);
  assert.equal(await readJob(run, coat.id), null);
  assert.deepEqual((await productionReport(run)).attempts, []);
});

test('approval binds exact draft terms and only changed items need another approval', async t => {
  const run = await workspace(t, [asset('coat', 'prop'), asset('hall', 'location')]);
  const preview = await previewProduction(run, 'images');
  const prepared = draft(preview.items, { coat: quote(1.125, 'coat-price'), hall: quote(2.375, 'hall-price') });
  const plan = await stageProduction(run, 'images', prepared);
  assert.deepEqual(plan.unknown, []);
  assert.equal(plan.totalCredits, 3.5);
  await assert.rejects(approveProduction(run, 'images', plan.id, '3.500001'),
    /pending quoted credits of 3.5/);
  const approval = await approveProduction(run, 'images', plan.id, '3.500000');
  assert.deepEqual(approval.newlyApproved, ['coat', 'hall']);
  assert.equal(approval.approvedCredits, 3.5);
  assert.equal((await productionBinding(run, 'images', { planId: plan.id, id: 'coat' })).approval, 'confirmed_quote');

  prepared.items[0].model = 'replacement-image-model';
  prepared.items[0].quote = quote(1.75, 'updated-coat-price');
  const replacement = await stageProduction(run, 'images', prepared);
  assert.notEqual(replacement.id, plan.id);
  assert.notEqual(replacement.items[0].digest, plan.items[0].digest);
  assert.equal(replacement.items[1].digest, plan.items[1].digest);
  await assert.rejects(approveProduction(run, 'images', plan.id, 0), /latest draft/);
  await assert.rejects(productionBinding(run, 'images', { planId: plan.id, id: 'coat' }),
    /current canvas plan changed/);
  await assert.rejects(productionBinding(run, 'images', { planId: replacement.id, id: 'coat' }),
    /confirmation of a current quote/);
  assert.equal((await productionBinding(run, 'images', { planId: plan.id, id: 'hall' })).quotedCredits, 2.375);
  await assert.rejects(approveProduction(run, 'images', replacement.id, replacement.totalCredits),
    /pending quoted credits of 1.75/);
  assert.deepEqual((await approveProduction(run, 'images', replacement.id, 1.75)).newlyApproved, ['coat']);
  assert.equal((await productionBinding(run, 'images', { planId: replacement.id, id: 'coat' })).model,
    'replacement-image-model');
});

test('a user-launched canvas image is adopted by ID without starting a second job', async t => {
  const run = await workspace(t, [asset('coat', 'prop')], ['coat']);
  const coat = await loadAsset(run, 'coat');
  const { items } = await previewProduction(run, 'images');
  const plan = await stageProduction(run, 'images', draft(items, {}));
  assert.equal(plan.totalCredits, null);
  const launched = imageOptions(run, plan.id, coat.id, 'actual-canvas-image-job');
  const adopted = await reserveMcp(run, coat, 'libtv-mcp', launched);
  assert.equal(adopted.submit, false);
  assert.equal(adopted.state, 'submitted');
  assert.equal(adopted.jobId, 'actual-canvas-image-job');
  assert.equal(adopted.binding.approval, 'observed_canvas_run');
  assert.equal(adopted.binding.quotedCredits, null);

  const repeated = await reserveMcp(run, coat, 'libtv-mcp', launched);
  assert.equal(repeated.submit, false);
  assert.equal(repeated.idempotencyKey, adopted.idempotencyKey);
  const nextVideo = await previewProduction(run, 'videos');
  assert.deepEqual(nextVideo.items, []);
  assert.deepEqual(nextVideo.blocked[0].missing, ['coat']);
  assert.deepEqual((await productionReport(run)).confirmedQuotes, []);
});

test('video retries require a new approved attempt and preserve previous credit receipts', async t => {
  const run = await workspace(t);
  const { items } = await previewProduction(run, 'videos');
  assert.equal(items[0].preferredModel, 'MAGI-2');
  assert.deepEqual(items[0].sourceRange, { startMs: 0, endMs: 12_000 });
  const prepared = draft(items, { '001': quote(3) });
  const plan = await stageProduction(run, 'videos', prepared);
  await approveProduction(run, 'videos', plan.id, 3);
  const started = await reserveVideo(run, '001', { planId: plan.id });
  assert.equal(started.submit, true);
  await recordVideo(run, '001', { jobId: 'first-video', failure: 'Terminal rendering failure', actualCredits: 1.25 });
  await retryVideo(run, '001');

  const retry = await stageProduction(run, 'videos', draft((await previewProduction(run, 'videos')).items,
    { '001': quote(3) }));
  assert.notEqual(retry.items[0].digest, plan.items[0].digest);
  await assert.rejects(reserveVideo(run, '001', { planId: retry.id }), /confirmation of a current quote/);
  await approveProduction(run, 'videos', retry.id, 3);
  const second = await reserveVideo(run, '001', { planId: retry.id });
  assert.equal(second.submit, true);
  assert.notEqual(second.idempotencyKey, started.idempotencyKey);

  const usage = await productionReport(run);
  assert.equal(usage.actualLibTVCredits, null);
  assert.equal(usage.attempts.length, 2);
  const failed = usage.attempts.find(item => item.state === 'failed');
  assert.equal(failed?.actualLibTVCredits, 1.25);
  assert.equal(failed?.quotedLibTVCredits, 3);
});

test('reported WorkBuddy credits and timing stay separate from unknown and measured LibTV credits', async t => {
  const run = await workspace(t, [asset('coat', 'prop')]);
  const imagePlan = await stageProduction(run, 'images',
    draft((await previewProduction(run, 'images')).items, { coat: quote(0.75) }));
  await approveProduction(run, 'images', imagePlan.id, 0.75);
  const coat = await loadAsset(run, 'coat');
  await reserveMcp(run, coat, 'libtv-mcp', imageOptions(run, imagePlan.id, coat.id));
  await recordMcp(run, coat, { jobId: 'actual-image-job', actualCredits: 0.5 });

  const videoPlan = await stageProduction(run, 'videos', draft((await previewProduction(run, 'videos')).items, {}));
  const video = await reserveVideo(run, '001', { planId: videoPlan.id, observedJob: 'actual-video-job' });
  assert.equal(video.submit, false);
  assert.equal(video.binding.approval, 'observed_canvas_run');
  await recordUsage(run, { workbuddyCredits: 11, localPrepareMs: 50, workbuddyMs: 800, libtvQueueMs: 30 });
  await recordUsage(run, { libtvGenerationMs: 120 });

  const incomplete = await productionReport(run);
  assert.equal(incomplete.actualLibTVCredits, null);
  assert.equal(incomplete.observedWorkBuddyCredits, 11);
  assert.deepEqual(incomplete.confirmedQuotes, [{ stage: 'images', id: 'coat', credits: 0.75 }]);
  assert.deepEqual(incomplete.timings, {
    localPrepareMs: 50, localMediaMs: null, workbuddyMs: 800, libtvQueueMs: 30, libtvGenerationMs: 120
  });
  assert.equal(incomplete.attempts.find(item => item.stage === 'videos').actualLibTVCredits, null);

  await recordVideo(run, '001', { actualCredits: 1.25 });
  const complete = await productionReport(run);
  assert.equal(complete.actualLibTVCredits, 1.75);
  assert.equal(complete.observedWorkBuddyCredits, 11);
  assert.equal(complete.attempts.find(item => item.stage === 'videos').quotedLibTVCredits, null);
});
