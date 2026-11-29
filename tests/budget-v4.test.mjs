import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadAsset, writeJson } from '../skills/junbao-video-recreator/scripts/core.mjs';
import { recordMcp, readJob, reserveMcp } from '../skills/junbao-video-recreator/scripts/jobs.mjs';
import {
  approveProduction, previewProduction, productionBinding, productionReport,
  recordSettlement, stageProduction, withProductionBudgetLock
} from '../skills/junbao-video-recreator/scripts/production.mjs';

const text = value => ({ zh: value, en: value });
const live = { source: 'libtv-mcp', reference: 'estimate-result-id' };
const balance = (credits, date = Date.now() - 1000) => ({
  credits, source: 'libtv-canvas', reference: 'observed remaining credits', observedAt: new Date(date).toISOString()
});

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'junbao-budget-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'source.png'), 'source evidence');
  const rows = [['fairy', 'character'], ['bedchamber', 'location'], ['pop-up', 'prop']];
  await writeJson(path.join(root, 'catalog.json'), { version: 1, durationMs: 7_000, assets: rows.map(([id, type]) => ({
    id, type, name: text(id), appearance: text('match the reference'), style: 'auto',
    aspectRatio: type === 'prop' ? '1:1' : '16:9', evidence: [{ atMs: 0, path: 'source.png' }]
  })) });
  return root;
}

function draft(items, options = {}) {
  return {
    projectId: 'source-project',
    canvasUrl: 'https://www.liblib.tv/canvas/source-project',
    budget: { approval: 'chat', balance: balance(12), ...options },
    items: items.map(item => ({
      id: item.id, nodeId: 'node-' + item.id, aspectRatio: item.aspectRatio, requestHash: item.requestHash,
      model: 'live-image-model', inputs: item.references.map(({ id }) => ({ id, nodeId: 'ref-' + id })),
      quote: { credits: 5, ...live },
      modelSelection: { contractRef: 'get_model:live-image-model', reason: text('source image reference matches'),
        capabilities: ['reference-image'], alternatives: [{ model: 'alt-image', reason: text('different reference limit') }] }
    }))
  };
}

async function reserve(root, id, planId, observedJob) {
  const asset = await loadAsset(root, id);
  return withProductionBudgetLock(root, () => reserveMcp(root, asset, 'libtv-mcp', {
    observedJob,
    authorize: previous => productionBinding(root, 'images',
      { planId, id, observedJob, previous, requireBudget: true })
  }));
}

test('inventory shows all required image roles, and experiment approval cannot reserve an unstaged asset', async t => {
  const root = await fixture(t);
  const preview = await previewProduction(root, 'images');
  assert.deepEqual(preview.inventory.roles, { character: 1, location: 1, prop: 1 });
  assert.equal(preview.experiment.max, 3);
  assert.equal(preview.items[0].modelNeeds.priority, 'subject-consistency');
  assert.equal(preview.knownTotalCredits, null);
  const trial = draft(preview.items.slice(0, 1), { experiment: { ids: ['fairy'] } });
  const plan = await stageProduction(root, 'images', trial, { requireBudget: true });
  assert.deepEqual(plan.allocation.ids, ['fairy']);
  const current = await previewProduction(root, 'images');
  assert.equal(current.knownBalance, 12);
  assert.equal(current.knownTotalCredits, 5);
  assert.equal(current.budget.items[0].modelSelection.alternatives[0].quote, null);
  await assert.rejects(reserve(root, 'fairy', plan.id), /confirmation of a current quote/);
  await assert.rejects(approveProduction(root, 'images', plan.id, 6), /match the pending quoted credits of 5/);
  await approveProduction(root, 'images', plan.id, 5);
  await assert.rejects(reserve(root, 'pop-up', plan.id), /plan changed/);
  assert.equal((await reserve(root, 'fairy', plan.id)).submit, true);
  assert.equal((await reserve(root, 'fairy', plan.id)).submit, false);
  assert.equal(await readJob(root, 'pop-up'), null);
});

test('unknown, insufficient, expired and canvas-only funding keep paid submission disabled', async t => {
  const root = await fixture(t);
  const { items } = await previewProduction(root, 'images');
  const first = items.slice(0, 1);
  const legacy = draft(first);
  delete legacy.budget;
  await assert.rejects(stageProduction(root, 'images', legacy, { requireBudget: true }), /budget.approval/);
  const oldPlan = await stageProduction(root, 'images', legacy);
  await approveProduction(root, 'images', oldPlan.id, 5);
  await assert.rejects(reserve(root, 'fairy', oldPlan.id), /Legacy tasks can be recovered/);
  for (const [input, message] of [
    [draft(first, { balance: null }), /current verified LibTV quote and account balance/],
    [draft(first, { balance: balance(100, Date.now() - 3_600_000) }), /current verified LibTV quote and account balance/],
    [draft(first, { balance: balance(1) }), /Insufficient LibTV credits/]
  ]) {
    const plan = await stageProduction(root, 'images', input, { requireBudget: true });
    await assert.rejects(approveProduction(root, 'images', plan.id, 5), message);
    await assert.rejects(reserve(root, 'fairy', plan.id), message);
  }
  const manual = draft(first, { approval: 'canvas', balance: null });
  manual.items[0].quote = null;
  const canvas = await stageProduction(root, 'images', manual, { requireBudget: true });
  await assert.rejects(approveProduction(root, 'images', canvas.id, 0), /canvas-only/);
  await assert.rejects(reserve(root, 'fairy', canvas.id), /canvas-only/);
  const adopted = await reserve(root, 'fairy', canvas.id, 'actual-canvas-job');
  assert.equal(adopted.submit, false);
  assert.equal(adopted.jobId, 'actual-canvas-job');
  assert.equal(adopted.binding.approval, 'observed_canvas_run');
});

test('model input capabilities, exact recipe, and experiment allocation are checked before staging', async t => {
  const root = await fixture(t);
  const first = (await previewProduction(root, 'images')).items.slice(0, 1);
  const allocation = draft(first, { experiment: { ids: ['pop-up'] } });
  await assert.rejects(stageProduction(root, 'images', allocation, { requireBudget: true }), /experiment image IDs/);
  const inputs = draft(first);
  inputs.items[0].modelSelection.capabilities = ['unrelated-edit'];
  await assert.rejects(stageProduction(root, 'images', inputs, { requireBudget: true }), /lacks verified capabilities/);
  const stale = draft(first);
  await writeFile(path.join(root, 'source.png'), 'replacement attachment');
  await assert.rejects(stageProduction(root, 'images', stale, { requireBudget: true }), /request hash changed/);
});

test('recent reservations reduce available balance and reviewed refund evidence determines net spend', async t => {
  const root = await fixture(t);
  const { items } = await previewProduction(root, 'images');
  const wallet = balance(7);
  const first = await stageProduction(root, 'images', draft(items.slice(0, 1), { balance: wallet }), { requireBudget: true });
  await approveProduction(root, 'images', first.id, 5);
  await reserve(root, 'fairy', first.id);
  await recordMcp(root, await loadAsset(root, 'fairy'), { jobId: 'case-refund', failure: 'review blocked' });
  const second = await stageProduction(root, 'images', draft(items.slice(1, 2), { balance: wallet }), { requireBudget: true });
  assert.equal(second.funding.availableCredits, 2);
  await assert.rejects(approveProduction(root, 'images', second.id, 5), /Insufficient LibTV credits/);
  await assert.rejects(recordSettlement(root, { stage: 'images', jobId: 'unrelated', chargedCredits: 5, ...live }), /recorded LibTV job/);
  await recordSettlement(root, { stage: 'images', jobId: 'case-refund', chargedCredits: 5, outcome: 'review-blocked', ...live });
  assert.equal((await productionReport(root)).actualLibTVCredits, null);
  await recordSettlement(root, { stage: 'images', jobId: 'case-refund', chargedCredits: 5, refundCredits: 5,
    outcome: 'review-blocked', ...live });
  const report = await productionReport(root);
  assert.equal(report.actualLibTVCredits, 0);
  assert.equal(report.knownGrossLibTVCredits, 5);
  assert.equal(report.knownRefundLibTVCredits, 5);
  assert.equal(report.attempts[0].varianceCredits, -5);
});
