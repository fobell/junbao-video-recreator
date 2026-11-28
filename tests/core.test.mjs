import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { buildRun, loadAsset, loadCatalog, readJson, writeJson } from '../skills/junbao-video-recreator/scripts/core.mjs';
import { generateAsset, readJob, recordMcp, reserveMcp, retryAsset, reviewAsset } from '../skills/junbao-video-recreator/scripts/jobs.mjs';

const cli = fileURLToPath(new URL('../skills/junbao-video-recreator/scripts/cli.mjs', import.meta.url));

const character = {
  id: 'character-a', entityId: 'person-a', type: 'character',
  name: { zh: '旅行者', en: 'Traveller' },
  appearance: { zh: '蓝帽子和黄色夹克', en: 'A blue cap and yellow jacket' },
};
const prop = {
  id: 'prop-box', type: 'prop', name: { zh: '盒子', en: 'Box' },
  appearance: { zh: '棕色方盒', en: 'A square brown box' },
};
const location = {
  id: 'location-hall', type: 'location', name: { zh: '大厅', en: 'Hall' },
  appearance: { zh: '石墙和木地板', en: 'Stone walls and timber flooring' },
};

function shot(startMs, endMs, assets) {
  return {
    startMs, endMs, assets,
    visual: { zh: '旅行者在大厅', en: 'The traveller in the hall' },
    action: { zh: '向前走', en: 'Walks forwards' },
    camera: { zh: '固定镜头', en: 'Locked shot' },
  };
}

async function runFixture(t) {
  const run = await mkdtemp(join(tmpdir(), 'junbao-core-test-'));
  t.after(() => rm(run, { recursive: true, force: true }));
  const first = 'evidence-first.png';
  const second = 'evidence-second.png';
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'color=c=gray:s=320x180', '-frames:v', '1', '-threads', '1', join(run, first)]);
  await writeFile(join(run, second), await readFile(join(run, first)));

  await writeJson(join(run, 'video.json'), {
    version: 1, durationMs: 72_500, width: 720, height: 1280,
    slices: [
      { id: 'slice-01', startMs: 0, endMs: 60_000, durationMs: 60_000,
        path: 'unused-01.mp4', candidatesMs: [], evidence: [{ path: first, atMs: 1_000 }] },
      { id: 'slice-02', startMs: 60_000, endMs: 72_500, durationMs: 12_500,
        path: 'unused-02.mp4', candidatesMs: [], evidence: [{ path: second, atMs: 61_000 }] },
    ],
  });
  const visible = [character.id, location.id];
  await writeJson(join(run, 'analysis', 'slice-01.json'), {
    assets: [{ ...character, evidenceMs: [900], inferred: ['back'] }, { ...location, evidenceMs: [1_000] }],
    shots: [
      shot(0, 12_500, visible), shot(12_500, 27_000, visible), shot(27_000, 41_000, visible),
      shot(41_000, 54_500, visible), shot(54_500, 60_000, visible),
    ],
  });
  await writeJson(join(run, 'analysis', 'slice-02.json'), {
    continuesPrevious: true,
    assets: [{ ...character, evidenceMs: [1_100], inferred: ['back', 'wings'] }, { ...prop, evidenceMs: [900] }],
    shots: [
      shot(0, 6_500, visible), shot(6_500, 10_000, [...visible, prop.id]), shot(10_000, 12_500, visible),
    ],
  });
  return run;
}

function readZipEntries(bytes) {
  const entries = new Map();
  let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    const compressedSize = bytes.readUInt32LE(offset + 18);
    const nameSize = bytes.readUInt16LE(offset + 26);
    const extraSize = bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 30, offset + 30 + nameSize).toString('utf8');
    const body = offset + 30 + nameSize + extraSize;
    entries.set(name, inflateRawSync(bytes.subarray(body, body + compressedSize)));
    offset = body + compressedSize;
  }
  return entries;
}

test('build deduplicates shared assets and covers the source in natural 15s and 30s segments', async (t) => {
  const run = await runFixture(t);
  for (const segment of [15, 30]) {
    const summary = await buildRun(run, { segment, sceneAspect: '21:9' });
    assert.equal(summary.assetCount, 3);
    assert.equal(summary.shotCount, 8);
    const catalog = await loadCatalog(run);
    const repeated = catalog.assets.find((entry) => entry.id === character.id);
    assert.equal(repeated.entityId, 'person-a');
    assert.deepEqual(repeated.evidence.map(({ atMs }) => atMs), [1_000, 61_000]);
    assert.deepEqual(repeated.inferred, ['back', 'wings']);
    assert.equal(catalog.assets.find((entry) => entry.id === location.id).aspectRatio, '21:9');
    assert.equal(catalog.assets.find((entry) => entry.id === prop.id).aspectRatio, '1:1');

    const { segments } = await readJson(join(run, 'segments.json'));
    let nextStart = 0;
    for (const item of segments) {
      assert.equal(item.startMs, nextStart);
      assert.ok(item.endMs > item.startMs && item.endMs <= item.startMs + segment * 1_000);
      assert.notEqual(item.endMs, 60_000, 'a slicing seam inside a continued shot is not a cut');
      assert.equal(item.shots[0].startMs, item.startMs);
      assert.equal(item.shots.at(-1).endMs, item.endMs);
      nextStart = item.endMs;
    }
    assert.equal(nextStart, 72_500);
    assert.ok(segments.some(({ startMs, endMs }) => startMs < 60_000 && endMs > 60_000));
  }
});

test('MCP reservation and review avoid double submission and ZIP identifies missing assets', async (t) => {
  const run = await runFixture(t);
  await buildRun(run, { segment: 30 });
  const asset = await loadAsset(run, character.id);
  const first = await reserveMcp(run, asset, 'higgsfield-mcp');
  assert.equal(first.submit, true);
  const second = await reserveMcp(run, asset, 'higgsfield-mcp');
  assert.equal(second.submit, false);
  assert.equal(second.idempotencyKey, first.idempotencyKey);

  const submitted = await recordMcp(run, asset, { jobId: 'remote-image', model: 'fixture-model' });
  assert.equal(submitted.state, 'submitted');
  assert.equal((await reserveMcp(run, asset, 'higgsfield-mcp')).jobId, 'remote-image');
  await assert.rejects(recordMcp(run, asset, { jobId: 'duplicate-image' }), /different external job ID/);
  const draft = await recordMcp(run, asset, { jobId: 'remote-image', imageFile: join(run, 'evidence-first.png') });
  assert.equal(draft.state, 'review');
  assert.equal((await reviewAsset(run, asset, { pass: true })).state, 'ready');

  const output = JSON.parse(execFileSync(process.execPath, [cli, 'package', '--run', run], { encoding: 'utf8' }));
  assert.equal(output.ready, 1);
  assert.equal(output.missing, 2);
  const entries = readZipEntries(await readFile(output.path));
  const manifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
  assert.equal(manifest.complete, false);
  const readyPath = 'assets/characters/character-a.png';
  assert.ok(entries.has(readyPath));
  assert.ok(!entries.has('evidence-first.png'));
  const missing = JSON.parse(entries.get('missing.json').toString('utf8'));
  assert.deepEqual(missing.map(({ id }) => id), ['location-hall', 'prop-box']);
  for (const segment of manifest.segments) {
    assert.deepEqual(segment.upload, [{ id: 'character-a', file: readyPath }]);
    assert.match(entries.get('prompts/' + segment.id + '.zh.md').toString('utf8'), /character-a\.png/);
    assert.match(entries.get('prompts/' + segment.id + '.en.md').toString('utf8'), /character-a\.png/);
  }
});

test('Key generation resumes a saved provider task and keeps an ambiguous submit unresolved', async (t) => {
  const run = await runFixture(t);
  await buildRun(run);
  const asset = await loadAsset(run, character.id);
  const profile = { type: 'higgsfield-api', model: 'fixture/model' };
  let submissions = 0;
  let polls = 0;
  let remoteIdempotency;
  const provider = {
    async submit(request) {
      submissions++;
      remoteIdempotency = request.idempotencyKey;
      return { jobId: 'fixture-job' };
    },
    async poll(jobId, request) {
      assert.equal(jobId, 'fixture-job');
      assert.equal(request.idempotencyKey, remoteIdempotency);
      polls++;
      if (polls === 1) return { state: 'running' };
      return { state: 'completed', image: await readFile(join(run, 'evidence-first.png')) };
    },
  };
  assert.equal((await generateAsset(run, asset, 'fixture', profile, provider)).state, 'submitted');
  assert.equal((await generateAsset(run, asset, 'fixture', profile, provider)).state, 'submitted');
  assert.equal((await generateAsset(run, asset, 'fixture', profile, provider)).state, 'review');
  assert.equal(submissions, 1);
  assert.equal(polls, 2);

  const unknown = await loadAsset(run, prop.id);
  const ambiguous = {
    async submit() {
      submissions++;
      throw new Error('Disconnected before provider acknowledged the submission.');
    },
    async poll() {
      assert.fail('there is no known job ID to poll');
    },
  };
  const unresolved = await generateAsset(run, unknown, 'fixture', profile, ambiguous);
  assert.equal(unresolved.state, 'submitting');
  assert.equal((await readJob(run, unknown.id)).idempotencyKey, unresolved.idempotencyKey);
  assert.equal((await generateAsset(run, unknown, 'fixture', profile, ambiguous)).state, 'submitting');
  await assert.rejects(retryAsset(run, unknown), /confirmed failure/);
  assert.equal(submissions, 2);
});
