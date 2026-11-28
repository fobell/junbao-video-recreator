import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assetRequest, buildRun, loadAsset, loadCatalog, readJson, renderPrompt, writeJson }
  from '../skills/junbao-video-recreator/scripts/core.mjs';

const text = string => ({ zh: string, en: string });

const asset = (id, type, evidence, changes = {}) => ({
  id, type, evidence, name: text(id), appearance: text(id + ' appearance'), ...changes
});

const shot = (startMs, endMs, assets) => ({
  startMs, endMs, assets, visual: text('Composition'), action: text('Movement'), camera: text('Locked')
});

async function fixture(t, slices) {
  const run = await mkdtemp(path.join(tmpdir(), 'junbao-assets-test-'));
  t.after(() => rm(run, { recursive: true, force: true }));
  const video = { version: 1, width: 720, height: 1280, durationMs: 0, slices: [] };
  for (const [index, { durationMs, times, analysis }] of slices.entries()) {
    const id = 'slice-' + (index + 1);
    const startMs = video.durationMs;
    const evidence = [];
    for (const localTime of times) {
      const filename = id + '-' + localTime + '.png';
      await writeFile(path.join(run, filename), 'fixture evidence');
      evidence.push({ atMs: startMs + localTime, path: filename });
    }
    video.durationMs += durationMs;
    video.slices.push({ id, startMs, endMs: video.durationMs, durationMs, evidence });
    await writeJson(path.join(run, 'analysis', id + '.json'), analysis);
  }
  await writeJson(path.join(run, 'video.json'), video);
  return run;
}

test('canonical aliases merge across three slices while preserving an existing job ID and genuine variants', async t => {
  const place = { entityId: 'castle', variantId: 'day' };
  const run = await fixture(t, [
    {
      durationMs: 60_000,
      times: [1_000, 19_900],
      analysis: {
        style: 'anime',
        assets: [asset('castle-early', 'location', [{ atMs: 1_000, rank: 8 }, { atMs: 19_900, rank: 7 }], place)],
        shots: [shot(0, 60_000, ['castle-early', 'castle-later'])]
      }
    },
    {
      durationMs: 60_000,
      times: [1_000, 1_100, 2_000, 30_000],
      analysis: {
        assets: [
          asset('castle-later', 'location',
            [{ atMs: 1_000, rank: 1 }, { atMs: 1_100, rank: 2 }, { atMs: 2_000, rank: 3 }], place),
          asset('castle-night', 'location', [{ atMs: 30_000 }], { ...place, variantId: 'night' }),
          asset('maid-first-legacy', 'character', undefined, {
            entityId: 'maid', evidenceMs: [30_000]
          })
        ],
        shots: [shot(0, 30_000, ['castle-later']), shot(30_000, 60_000, ['castle-night', 'maid-first-legacy'])]
      }
    },
    {
      durationMs: 12_500,
      times: [50, 150],
      analysis: {
        assets: [
          asset('castle-reappears', 'location', [{ atMs: 50, rank: 4 }], place),
          asset('maid-second-legacy', 'character', undefined, {
            entityId: 'maid', evidenceMs: [150]
          })
        ],
        shots: [shot(0, 12_500, ['castle-reappears', 'maid-second-legacy'])]
      }
    }
  ]);
  await writeJson(path.join(run, 'jobs', 'castle-later.json'), { state: 'ready' });

  for (const segment of [15, 30]) {
    await buildRun(run, { segment });
    const catalog = await loadCatalog(run);
    assert.deepEqual(catalog.assets.map(({ id }) => id), [
      'castle-later', 'castle-night', 'maid-first-legacy', 'maid-second-legacy'
    ]);
    const castle = await loadAsset(run, 'castle-reappears');
    assert.equal(castle.id, 'castle-later');
    assert.equal(castle.variantId, 'day');
    assert.equal(castle.style, 'anime');
    assert.deepEqual(castle.aliases, ['castle-early', 'castle-reappears']);
    assert.equal(castle.evidence.length, 6);
    const request = assetRequest(run, castle);
    assert.deepEqual(request.references.map(filename => path.basename(filename)), [
      'slice-2-1000.png', 'slice-2-2000.png'
    ]);
    assert.match(request.prompt, /2D anime rendering/);
    assert.match(request.promptZh, /二维动画/);
    assert.deepEqual(catalog.shots[0].assets, ['castle-later']);
    assert.deepEqual(catalog.shots.at(-1).assets, ['castle-later', 'maid-second-legacy']);
    const { segments } = await readJson(path.join(run, 'segments.json'));
    assert.ok(segments.every(item => item.assets.every(id => !castle.aliases.includes(id))));
  }
  assert.deepEqual(await readJson(path.join(run, 'jobs', 'castle-later.json')), { state: 'ready' });
});

test('optional assets remain in inventory but are selected only when requested', async t => {
  const run = await fixture(t, [{
    durationMs: 10_000,
    times: [10, 1_000, 2_000],
    analysis: {
      assets: [
        asset('dress', 'prop', [{ atMs: 10 }]),
        asset('basket', 'prop', [{ atMs: 1_000 }], { entityId: 'wicker', variantId: 'default', required: false }),
        asset('small-basket', 'prop', [{ atMs: 2_000 }], { entityId: 'wicker', variantId: 'default', required: false })
      ],
      shots: [shot(0, 10_000, ['dress', 'small-basket'])]
    }
  }]);

  const summary = await buildRun(run);
  assert.equal(summary.assetCount, 2);
  assert.equal(summary.selectedAssetCount, 1);
  const catalog = await loadCatalog(run);
  assert.equal(catalog.assets.find(item => item.id === 'basket').selected, false);
  const { segments } = await readJson(path.join(run, 'segments.json'));
  const draft = renderPrompt(catalog, segments[0], new Map(), 'en');
  assert.match(draft, /dress \(dress\)/);
  assert.doesNotMatch(draft, /basket \(basket\)/);
  assert.match(draft, /basket appearance/);

  for (const options of [{ selectAssets: ['small-basket'] }, { includeOptional: true }]) {
    assert.equal((await buildRun(run, options)).selectedAssetCount, 2);
    const basket = await loadAsset(run, 'basket');
    assert.equal(basket.required, false);
    assert.equal(basket.selected, true);
  }
  await assert.rejects(buildRun(run, { selectAssets: ['missing'] }), /Unknown or excluded asset selection/);
});

test('verified platform intervals keep original timestamps and do not enter prompts or asset requests', async t => {
  const run = await fixture(t, [{
    durationMs: 30_000,
    times: [1_000, 9_000, 12_000, 28_000],
    analysis: {
      assets: [
        asset('person', 'character', [{ atMs: 1_000 }, { atMs: 9_000 }, { atMs: 12_000 }], { style: 'cartoon3d' }),
        asset('platform-outro', 'prop', [{ atMs: 28_000 }])
      ],
      shots: [
        shot(0, 9_000, ['person']),
        { startMs: 9_000, endMs: 11_000, exclude: true },
        shot(11_000, 27_000, ['person']),
        { startMs: 27_000, endMs: 30_000, assets: ['platform-outro'], exclude: true }
      ]
    }
  }]);
  for (const segment of [15, 30]) {
    await buildRun(run, { segment });
    const catalog = await loadCatalog(run);
    assert.equal(catalog.durationMs, 30_000);
    const { segments, sourceRanges, excludedSourceRanges } = await readJson(path.join(run, 'segments.json'));
    assert.deepEqual(sourceRanges, [{ startMs: 0, endMs: 9_000 }, { startMs: 11_000, endMs: 27_000 }]);
    assert.deepEqual(excludedSourceRanges, [{ startMs: 9_000, endMs: 11_000 }, { startMs: 27_000, endMs: 30_000 }]);
    assert.deepEqual(catalog.excludedSourceRanges, excludedSourceRanges);
    assert.deepEqual(catalog.assets.map(item => item.id), ['person']);
    assert.deepEqual(catalog.assets[0].evidence.map(frame => frame.atMs), [1_000, 12_000]);
    assert.equal(segments[1].startMs, 11_000);
    assert.equal(segments.at(-1).endMs, 27_000);
    assert.ok(segments.every(item => item.startMs + segment * 1_000 >= item.endMs));
    const request = assetRequest(run, catalog.assets[0]);
    assert.match(request.prompt, /3D cartoon rendering/);
    assert.match(request.prompt, /the only visible face/);
    assert.doesNotMatch(request.prompt, /photographic panels/);
  }
  await buildRun(run, { style: 'photographic' });
  const overridden = await loadCatalog(run);
  assert.equal(overridden.assets[0].style, 'photographic');
  assert.match(assetRequest(run, overridden.assets[0]).prompt, /Use photographic rendering/);
  const { segments } = await readJson(path.join(run, 'segments.json'));
  assert.match(renderPrompt(overridden, segments[0], new Map(), 'zh'), /使用摄影级表现/);
});

test('a ranked asset reference does not silently use a frame from another instant', async t => {
  const run = await fixture(t, [{
    durationMs: 5_000,
    times: [10, 1_000],
    analysis: {
      assets: [asset('room', 'location', [{ atMs: 999, rank: 1 }])],
      shots: [shot(0, 5_000, ['room'])]
    }
  }]);
  await assert.rejects(buildRun(run), /Capture the frame and use its reported timestamp/);
});
