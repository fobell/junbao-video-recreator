import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assetRequest, buildRun, loadCatalog, readJson, renderPrompt, writeJson } from '../skills/junbao-video-recreator/scripts/core.mjs';
import { previewProduction } from '../skills/junbao-video-recreator/scripts/production.mjs';

const bilingual = (zh, en = zh) => ({ zh, en });
const start = 100;
const open = 2300;
const fullyOpen = 2500;
const later = 3700;

async function localFixture(t) {
  const run = await mkdtemp(path.join(tmpdir(), 'junbao-visual-v4-'));
  t.after(() => rm(run, { recursive: true, force: true }));
  const identity = bilingual('棕色卷发、半扎辫和浅色瞳孔。', 'Brown wavy hair in a half-up braid and light eyes.');
  const assets = [
    { id: 'fairy', type: 'character', required: false, evidenceMs: [start], name: bilingual('妮娅', 'Nia'),
      identity: bilingual('金发、粉色翅膀。', 'Golden hair and pink wings.'), appearance: bilingual('粉裙。', 'Pink dress.') },
    { id: 'helena', type: 'character', required: false, evidenceMs: [start], name: bilingual('海伦娜', 'Helena'),
      appearance: bilingual('米白制服。', 'Cream uniform.') },
    { id: 'princess-day', entityId: 'princess', variantId: 'day', type: 'character', evidenceMs: [start],
      name: bilingual('公主日装', 'Princess day outfit'), identity, appearance: bilingual('白蕾丝睡裙。', 'White lace nightgown.') },
    { id: 'princess-night', entityId: 'princess', variantId: 'night', type: 'character', evidenceMs: [later],
      name: bilingual('公主夜装', 'Princess night outfit'), appearance: bilingual('红斗篷。', 'Red cloak.') },
    { id: 'castle-card', type: 'prop', required: false, evidence: [{ atMs: start, rank: 0 }],
      name: bilingual('立体城堡折页', 'Pop-up castle card'), appearance: bilingual('纸质折页，带蓝白蕾丝边。', 'Paper foldout with a blue-white lace border.') },
    { id: 'instant-camera', type: 'prop', required: false, evidenceMs: [open], name: bilingual('拍立得', 'Instant camera'),
      appearance: bilingual('米白相机。', 'An ivory camera.') }
  ];
  const shot = (startMs, endMs, assets) => ({
    startMs, endMs, assets, visual: bilingual('粉金宫殿。', 'Pink-and-gold palace.'),
    action: bilingual('先递上折页，公主展开。', 'Hand over the card, then unfold it.'),
    camera: bilingual('固定中近景。', 'Locked medium close-up.')
  });
  const analysis = { style: 'cinematic-cg', assets, shots: [
    { ...shot(0, 2000, ['princess-day', 'fairy']), speakers: ['helena'] },
    { ...shot(2000, 3500, ['princess-day', 'instant-camera']),
      focus: [{ assetId: 'castle-card', kind: 'transformation',
        state: bilingual('纸页打开时三维塔楼升起。', 'Three-dimensional paper towers rise as the card opens.'),
        evidenceMs: [fullyOpen, open] }],
      cinematography: {
        environment: bilingual('洛可可床头与浅金雕花。', 'Rococo headboard and pale gold ornament.'),
        composition: bilingual('浅景深，道具占中央。', 'Shallow focus, with the prop centered.'),
        lighting: bilingual('暖窗光从右侧勾边。', 'Warm window light rims the subject from the right.'),
        performance: bilingual('双手朝外打开；眼睛亮起。', 'Open outward with both hands; eyes brighten.'),
        style: bilingual('柔和粉金，纸张纤维清晰。', 'Soft pink and gold, with visible paper fibers.'),
        constraints: bilingual('三个纸塔固定在折页内。', 'Three paper towers stay attached inside the foldout.')
      }
    },
    shot(3500, 5000, ['princess-night', 'instant-camera'])
  ] };
  const times = [start, open, fullyOpen, later];
  for (const time of times) await writeFile(path.join(run, `evidence-${time}.png`), 'fixture frame');
  await writeJson(path.join(run, 'video.json'), { width: 576, height: 1024, frameRate: 30, durationMs: 5000, slices: [
    { id: '001', startMs: 0, endMs: 5000, durationMs: 5000,
      evidence: times.map(atMs => ({ atMs, path: `evidence-${atMs}.png` })) }
  ] });
  const analysisFile = path.join(run, 'analysis', '001.json');
  await writeJson(analysisFile, analysis);
  return { run, analysis, analysisFile };
}

test('single-use transformed prop, speaking actor, and recurring prop become required with scoped evidence', async t => {
  const { run } = await localFixture(t);
  await buildRun(run);
  const catalog = await loadCatalog(run);
  const assets = new Map(catalog.assets.map(asset => [asset.id, asset]));
  assert.deepEqual(assets.get('castle-card').requiredReasons, ['narrative-focus']);
  assert.deepEqual(assets.get('helena').requiredReasons, ['speaking-character']);
  assert.deepEqual(assets.get('instant-camera').requiredReasons, ['recurring-asset']);
  assert.equal(assets.get('fairy').required, false);
  assert.equal(assets.get('castle-card').selected, true);
  assert.equal(assets.get('princess-day').identity.en, assets.get('princess-night').identity.en);
  assert.equal(catalog.shots[0].assets.includes('castle-card'), false);
  assert.equal(catalog.shots[0].assets.includes('helena'), true);
  assert.equal(catalog.shots[1].assets.includes('castle-card'), true);
  assert.equal(catalog.shots[2].assets.includes('castle-card'), false);
  const request = assetRequest(run, assets.get('castle-card'));
  assert.deepEqual(request.references.map(value => path.basename(value)), ['evidence-2500.png', 'evidence-2300.png']);
  assert.match(request.prompt, /Three-dimensional paper towers rise/);
  assert.match(request.promptZh, /三维塔楼升起/);
});

test('focal prop proof requires an exact captured source frame inside its own shot', async t => {
  const { run, analysis, analysisFile } = await localFixture(t);
  analysis.shots[1].focus[0].evidenceMs = [later];
  await writeJson(analysisFile, analysis);
  await assert.rejects(buildRun(run), /inside this shot/);
  analysis.shots[1].focus[0].evidenceMs = [fullyOpen + 10];
  await writeJson(analysisFile, analysis);
  await assert.rejects(buildRun(run), /Capture the frame and use its reported timestamp/);
});

test('professional bilingual prompts retain cinematic fields and include only reviewed timed dialogue', async t => {
  const { run } = await localFixture(t);
  await buildRun(run);
  const catalog = await loadCatalog(run);
  const { segments: [segment] } = await readJson(path.join(run, 'segments.json'));
  const ready = new Map([['princess-day', 'approved.png'], ['castle-card', 'castle.png']]);
  segment.dialogue = [
    { id: 'line-001', startMs: 2150, endMs: 2640, review: 'edited', speakerId: 'princess-day',
      spokenLanguage: 'en', speechVerified: true, text: bilingual('去北境看雪！', 'Let us go north to see snow!'),
      performance: { gaze: bilingual('看向折页。', 'Look at the foldout.'), expression: bilingual('眉毛抬起。', 'Eyebrows rise.') } },
    { id: 'line-002', startMs: 3000, endMs: 3200, review: 'candidate', text: bilingual('未核验字幕', 'Unverified line') }
  ];
  const en = renderPrompt(catalog, segment, ready, 'en');
  for (const phrase of [/Output specification.*9:16.*576×1024.*30 fps/, /cinematic CG/, /visual and environment/i,
    /Lighting.*Warm window light/, /Camera and composition.*Shallow focus/, /Action and performance.*Eyes brighten/i,
    /Shot focus.*Pop-up castle card @Image2/, /Subjects and continuity/, /Visual constraints/,
    /00:00:02\.150–00:00:02\.640 · Princess day outfit/, /Spoken line \(en\) "Let us go north to see snow!"/,
    /Gaze — Look at the foldout/, /Brown wavy hair in a half-up braid/]) assert.match(en, phrase);
  assert.doesNotMatch(en, /Unverified line/);
  const zh = renderPrompt(catalog, segment, ready, 'zh');
  for (const phrase of [/渲染风格/, /暖窗光从右侧勾边/, /动作与表演/, /镜头焦点.*立体城堡折页 @图片2/,
    /实说台词 \(en\)/, /对照译文 — "去北境看雪！"/, /说话人待核对|公主日装/]) assert.match(zh, phrase);
});

test('v4 exposes separate source start-frame binding without duplicating keyframes', async t => {
  const { run } = await localFixture(t);
  await buildRun(run);
  const { segments: [segment] } = await readJson(path.join(run, 'segments.json'));
  const motion = { mode: 'storyboard', board: { id: 'board', path: 'evidence-2500.png' },
    keyframes: [{ id: 'first', path: 'evidence-100.png', atMs: 0 },
      { id: 'last', path: 'evidence-3700.png', atMs: 3700 }] };
  const shots = segment.shots.map(shot => ({ ...shot, assets: [] }));
  await writeJson(path.join(run, 'recreation.json'), { version: 1, workflowVersion: 4, status: 'ready',
    units: [{ ...segment, id: 'u001', assets: [], shots, motion }] });
  const { items: [item] } = await previewProduction(run, 'videos');
  const startFrame = item.variants.find(variant => variant.id === 'storyboard-start');
  const onlyBoard = item.variants.find(variant => variant.id === 'storyboard');
  const frames = item.variants.find(variant => variant.id === 'keyframes');
  assert.deepEqual(startFrame.references.map(({ id }) => id), ['first', 'board']);
  assert.deepEqual(onlyBoard.references.map(({ id }) => id), ['board']);
  assert.deepEqual(frames.references.map(({ id }) => id), ['first', 'last']);
  assert.equal(startFrame.references[0].role, 'start-frame');
  assert.match(startFrame.prompt.zh, /首帧构图锁定 first/);
  assert.notEqual(startFrame.requestHash, onlyBoard.requestHash);
});
