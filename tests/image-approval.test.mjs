import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeJson } from '../skills/junbao-video-recreator/scripts/core.mjs';
import { authorizeImage, imageApprovalProfile } from '../skills/junbao-video-recreator/scripts/image-approval.mjs';
import { generateAsset, readJob, requestHash } from '../skills/junbao-video-recreator/scripts/jobs.mjs';

test('a fresh non-canvas image has no submit or job until the exact approved provider receipt matches', async t => {
  const run = await mkdtemp(path.join(os.tmpdir(), 'junbao-external-approval-'));
  t.after(() => rm(run, { recursive: true, force: true }));
  const file = path.join(run, 'quote.json');
  const asset = { id: 'letter', type: 'prop', aspectRatio: '1:1',
    name: { zh: '信', en: 'Letter' }, appearance: { zh: '蓝纸', en: 'Blue paper' }, evidence: [] };
  const profile = { type: 'images-edits', model: 'test-image', size: '1024x1024' };
  const input = { run, asset, provider: profile.type, model: profile.model, profile };
  let submits = 0;
  const provider = { submit: async () => { submits++; return { jobId: 'sample-job' }; } };
  await assert.rejects(generateAsset(run, asset, 'test', profile, provider, { authorize: authorizeImage(input) }),
    /user-approved provider quote/);
  assert.equal(submits, 0);
  assert.equal(await readJob(run, asset.id), null);
  const receipt = { assetId: asset.id, requestHash: requestHash(run, asset), provider: profile.type, profileHash: imageApprovalProfile(profile),
    model: profile.model, modelReason: 'Uses the reference evidence', confirmed: true,
    confirmedAt: new Date().toISOString(), quote: { amount: 1.5, balance: 0.5, unit: 'USD',
      expiresAt: new Date(Date.now() + 60_000).toISOString(), reference: 'verified-by-test' } };
  await writeJson(file, receipt);
  const submit = () => generateAsset(run, asset, 'test', profile, provider, { authorize: authorizeImage({ ...input, file }) });
  await assert.rejects(submit(), /balance is below/);
  receipt.quote.balance = 3;
  await writeJson(file, receipt);
  const job = await submit();
  assert.equal(job.jobId, 'sample-job');
  assert.equal(job.binding.externalQuote.cost, 1.5);
  assert.equal(submits, 1);
});
