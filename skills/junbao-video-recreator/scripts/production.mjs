import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { assetRequest, assertId, loadCatalog, localFile, readJson, readOptionalJson, renderPrompt, timecode, writeJson } from './core.mjs';
import { approvedFiles, readJob } from './jobs.mjs';

const stages = ['images', 'videos', 'music'];
const stableHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const running = ['submitting', 'submitted'];
const base = run => path.join(run, 'production');
const planFolder = (run, stage) => path.join(base(run), stageName(stage), 'plans');
const activeFile = (run, stage) => path.join(base(run), stageName(stage), 'active.json');
const mediaJobFile = (run, stage, id) => path.join(base(run), stage === 'music' ? 'music-jobs' : 'video-jobs', assertId(id) + '.json');
const readVideoJob = (run, id) => readOptionalJson(mediaJobFile(run, 'videos', id));
export const readMusicJob = (run, id = 'bgm') => readOptionalJson(mediaJobFile(run, 'music', id));
const receiptFile = (run, digest) => path.join(base(run), 'approvals', assertId(digest) + '.json');
const awaitingAttempt = job => job?.state === 'retry' ? 'retry:' + job.idempotencyKey : 'initial';
const availableForPlan = job => !job || job.state === 'retry';

function stageName(stage) {
  if (!stages.includes(stage)) throw new Error('Choose images, videos or music for --stage.');
  return stage;
}

function providerId(value, label = 'Provider ID') {
  if (typeof value !== 'string' || !/^[\w.:-]{1,180}$/.test(value)) throw new Error('Invalid ' + label + '.');
  return value;
}

function modelId(value) {
  if (typeof value !== 'string' || !/^[\w./:-]{1,180}$/.test(value)) throw new Error('Invalid model ID.');
  return value;
}

function canonicalSettings(value) {
  if (Array.isArray(value)) return value.map(canonicalSettings);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalSettings(value[key])]));
}

export function credits(value) {
  if (typeof value === 'string' && !/^\d+(?:\.\d{1,6})?$/.test(value)) throw new Error('Expected nonnegative credits.');
  const n = Number(value);
  if ((typeof value !== 'number' && typeof value !== 'string') || !Number.isFinite(n) || n < 0 || n > 1e9 ||
    n !== Number(n.toFixed(6))) throw new Error('Expected nonnegative credits with at most six decimal places.');
  return n;
}

const sumCredits = values => Number(values.reduce((a, b) => a + b, 0).toFixed(6));
const quoteIsCurrent = quote => quote && (!quote.expiresAt || Date.parse(quote.expiresAt) > Date.now());

function quoteData(quote) {
  if (quote == null) return null;
  if (!['libtv-mcp', 'libtv-canvas'].includes(quote.source) ||
    typeof quote.reference !== 'string' || !quote.reference.trim() || quote.reference.length > 240) {
    throw new Error('Each quote must cite the current LibTV quote or canvas price.');
  }
  if (quote.expiresAt && !Number.isFinite(Date.parse(quote.expiresAt))) throw new Error('Invalid quote expiry.');
  return { credits: credits(quote.credits), unit: 'libtv_credits', source: quote.source,
    reference: quote.reference, ...(quote.expiresAt ? { expiresAt: quote.expiresAt } : {}) };
}

function aspect(width, height) {
  let a = width;
  let b = height;
  while (b) [a, b] = [b, a % b];
  return width / a + ':' + height / a;
}

function promptBody(catalog, segment, ready, language) {
  const contents = renderPrompt(catalog, segment, ready, language);
  const heading = language === 'zh' ? '## 生成提示词' : '## Generation prompt';
  const position = contents.indexOf(heading + '\n');
  return position === -1 ? contents : contents.slice(position + heading.length).trim();
}

async function referenceHashes(references, fingerprints) {
  const hashes = [];
  for (const reference of references) {
    if (!fingerprints.has(reference.file)) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(reference.file)) hash.update(chunk);
      fingerprints.set(reference.file, hash.digest('hex'));
    }
    hashes.push([reference.id, fingerprints.get(reference.file)]);
  }
  return hashes;
}

async function videoSequence(run) {
  const recreation = await readOptionalJson(path.join(run, 'recreation.json'));
  if (!recreation) return { ...(await readJson(path.join(run, 'segments.json'))), recreation: null };
  if (recreation.version !== 1 || !['ready', 'pending-music'].includes(recreation.status) ||
      !Array.isArray(recreation.units) || !recreation.units.length) {
    throw new Error('Invalid recreation manifest. Prepare the recreation before planning video.');
  }
  if (recreation.analysisHash) {
    const analysis = ['catalog.json', 'segments.json'].map(id => ({ id, file: path.join(run, id) }));
    const hashes = await referenceHashes(analysis, new Map());
    if (recreation.analysisHash !== stableHash(hashes.map(([, hash]) => hash))) {
      throw new Error('Source analysis changed. Prepare the recreation again before using its timeline.');
    }
  }
  const ids = new Set();
  let endMs = 0;
  for (const unit of recreation.units) {
    const id = assertId(unit.id);
    if (ids.has(id) || !Number.isSafeInteger(unit.startMs) || !Number.isSafeInteger(unit.endMs) ||
        unit.startMs < endMs || unit.endMs <= unit.startMs || !Array.isArray(unit.assets) ||
        !Array.isArray(unit.shots) || !unit.shots.length) {
      throw new Error('Recreation units must be unique, ordered source ranges with shot and asset lists.');
    }
    ids.add(id);
    endMs = unit.endMs;
  }
  return { segments: recreation.units, recreation };
}

function withinUnit(unit, atMs) {
  return Number.isSafeInteger(atMs) && atMs >= unit.startMs && atMs < unit.endMs;
}

function typedReference(run, reference, kind) {
  return { id: assertId(reference.id), file: localFile(run, reference.path), kind,
    ...(Number.isSafeInteger(reference.atMs) ? { atMs: reference.atMs } : {}) };
}

function depthAnchorFrames(unit, frames) {
  if (frames.length <= 3) return frames;
  const middle = (unit.startMs + unit.endMs) / 2;
  const reviewed = (unit.motion.events ?? [])
    .filter(event => event.evidence === 'reviewed' && event.kind === 'action' && withinUnit(unit, event.atMs))
    .toSorted((a, b) => Math.abs(a.atMs - middle) - Math.abs(b.atMs - middle));
  const anchorTime = reviewed[0]?.atMs ?? middle;
  const [first] = frames;
  const last = frames.at(-1);
  const anchor = frames.slice(1, -1)
    .toSorted((a, b) => Math.abs(a.atMs - anchorTime) - Math.abs(b.atMs - anchorTime))[0];
  return [first, anchor, last];
}

function motionChoices(run, unit) {
  const frames = (unit.motion?.keyframes ?? []).filter(frame => withinUnit(unit, frame.atMs))
    .toSorted((a, b) => a.atMs - b.atMs);
  if (unit.motion?.mode === 'depth') {
    const reference = unit.motion.depth;
    if (!reference || (reference.status && reference.status !== 'ready')) return [];
    const depth = typedReference(run, reference, 'depth-video');
    const choices = [{ id: 'depth', references: [depth] }];
    if (frames.length) {
      choices.push({ id: 'depth-keyframes', references: [depth,
        ...depthAnchorFrames(unit, frames).map(frame => typedReference(run, frame, 'keyframe'))] });
    }
    return choices;
  }
  if (unit.motion?.mode !== 'storyboard') return [];
  const choices = [];
  if (unit.motion.board) choices.push({ id: 'storyboard', references: [typedReference(run, unit.motion.board, 'storyboard')] });
  if (frames.length) {
    choices.push({ id: 'keyframes', references: frames.map(frame => typedReference(run, frame, 'keyframe')) });
  }
  return choices;
}

function unitPrompt(catalog, unit, ready, language, soundtrack, motion, audio) {
  const zh = language === 'zh';
  const motionGuides = {
    storyboard: zh
      ? '按分镜图从左到右、从上到下读取同一镜头内的动作变化。分镜图只约束构图、动作与节奏，输出连贯的单幅画面。'
      : 'Read the storyboard left to right, then top to bottom. Follow it for framing, action and rhythm. Render continuous single-frame video.',
    keyframes: zh
      ? '将按时间排序的关键帧用于起姿、接触、反应和收尾。严格保持动作先后与双方的主动、被动关系。'
      : 'Use the timestamped keyframes for the initial pose, contact, reaction and finish. Retain the order of the action and who initiates or reacts.',
    depth: zh
      ? '将灰度深度视频用于人物姿势、相对位置变化和运镜，从素材图还原身份、环境、服装与道具。'
      : 'Follow the grayscale depth video for poses, relative positions and camera movement. Use the asset images for appearance.',
    'depth-keyframes': zh
      ? '将灰度深度视频用于连续的动作、相对位置和运镜。按关键帧补足同一时刻手与道具的接触、布料受力及姿势细节。从素材图还原人物和环境的外观。'
      : 'Use the grayscale depth video for continuous motion, relative positions and camera movement. Use the timestamped keyframes for hand and prop contact, fabric tension and pose details. Use the asset images for appearance.'
  };
  const originalPerformance = ['original', 'vocals'].includes(soundtrack?.mode);
  const visualUnit = soundtrack && !originalPerformance
    ? { ...unit, shots: unit.shots.map(({ audio: sourceAudio, ...shot }) => shot) }
    : unit;
  const lines = [promptBody(catalog, visualUnit, ready, language), ''];
  if (unit.transition === 'cut') {
    lines.push(zh ? '从原片硬切后的新场景直接开始，首帧即进入该场景。'
      : 'Begin directly in the new scene immediately after the source hard cut.');
  }
  if (motionGuides[motion.id]) lines.push(motionGuides[motion.id]);
  for (const reference of motion.references) {
    lines.push((zh ? '动作参考' : 'Motion reference') + ' ' + reference.id +
      (reference.atMs === undefined ? '' : ' @ ' + timecode(reference.atMs - unit.startMs)));
  }
  for (const event of unit.motion?.events ?? []) {
    if (!withinUnit(unit, event.atMs)) continue;
    const at = timecode(event.atMs - unit.startMs);
    const end = Number.isSafeInteger(event.endMs) && event.endMs > event.atMs
      ? '–' + timecode(Math.min(unit.endMs, event.endMs) - unit.startMs) : '';
    if (typeof event[language] === 'string' && event[language].trim()) {
      lines.push(at + end + ' · ' + event[language].trim());
    } else if (event.evidence === 'audio-onset' && soundtrack?.mode === 'original') {
      lines.push(at + ' · ' + (zh ? '原声重音候选，可参考此处动作节奏。'
        : 'Possible accent in the original mix. Use as a cue for the action rhythm.'));
    }
  }
  if (audio) {
    lines.push(zh
      ? '根据音频参考 ' + audio.id + ' 对齐节拍和乐句。' +
        (originalPerformance ? '可辨认的人声口型沿用原片时序。' : '') + '成片声音来自选定的音轨。'
      : 'Use audio reference ' + audio.id + ' for beats and phrasing. ' +
        (originalPerformance ? 'Keep discernible vocal mouth movements timed to the original performance. ' : '') +
        'The selected soundtrack supplies the final audio.');
  } else if (soundtrack && soundtrack.mode !== 'none') {
    lines.push(zh
      ? '按已标注的时间提示安排表演与节奏。成片声音在剪辑时与所选音轨对齐。'
      : 'Time the performance to the annotated cues. The selected soundtrack is synchronized during editing.');
  }
  for (const cue of unit.lyrics ?? []) {
    if (!Number.isSafeInteger(cue.startMs) || !Number.isSafeInteger(cue.endMs) || cue.endMs <= cue.startMs ||
        cue.endMs <= unit.startMs || cue.startMs >= unit.endMs || typeof cue.text !== 'string' || !cue.text.trim()) continue;
    const begin = timecode(Math.max(unit.startMs, cue.startMs) - unit.startMs);
    const end = timecode(Math.min(unit.endMs, cue.endMs) - unit.startMs);
    lines.push((zh ? '歌词提示' : 'Lyric cue') + ' ' + begin + '–' + end + ' · ' + cue.text.trim());
  }
  lines.push(zh ? '输出干净画面，字幕区域留空。' : 'Render a clean frame with the caption area clear.');
  if (unit.lyrics?.length) lines.push(zh ? '准确歌词字幕在剪辑时叠加。'
    : 'Matching lyric captions are added during editing.');
  return lines.join('\n');
}

export function renderRecreationPrompt(catalog, unit, ready, language, { soundtrack, outputAspect } = {}) {
  const mode = unit.motion?.mode;
  const reference = mode === 'depth' ? unit.motion.depth : unit.motion?.board;
  const frames = unit.motion?.keyframes ?? [];
  const motion = { id: reference?.path ? mode : frames.length ? 'keyframes' : null,
    references: reference?.path ? [reference] : frames };
  const [width, height] = outputAspect?.split(':').map(Number) ?? [];
  const outputCatalog = width && height ? { ...catalog, width, height } : catalog;
  return unitPrompt(outputCatalog, unit, ready, language, soundtrack, motion, null);
}

async function videoItem(run, catalog, segment, recreation, ready, fingerprints) {
  const sourceRange = { startMs: segment.startMs, endMs: segment.endMs };
  const references = segment.assets.filter(id => ready.has(id)).map(id => ({ id, file: localFile(run, ready.get(id)) }));
  const sourceRatio = aspect(catalog.width, catalog.height);
  const ratio = recreation?.outputAspect ?? recreation?.aspectRatio ?? sourceRatio;
  if (typeof ratio !== 'string' || !/^[1-9]\d{0,4}:[1-9]\d{0,4}$/.test(ratio)) {
    throw new Error('The recreation requires a valid output aspect ratio.');
  }
  const item = { id: segment.id, type: 'video', preferredModel: 'MAGI-2', aspectRatio: ratio,
    durationMs: sourceRange.endMs - sourceRange.startMs, sourceRange };
  if (!recreation) {
    const prompt = { zh: promptBody(catalog, segment, ready, 'zh'), en: promptBody(catalog, segment, ready, 'en') };
    const hashes = await referenceHashes(references, fingerprints);
    return { ...item, requestHash: stableHash({ sourceRange, prompt, hashes, ratio }), prompt, references };
  }
  const [width, height] = ratio.split(':').map(Number);
  const outputCatalog = ratio === sourceRatio ? catalog : { ...catalog, width, height };
  const assets = references.map(reference => ({ ...reference, kind: 'asset-image' }));
  const timingAudio = segment.audioReference && recreation.soundtrack?.mode !== 'none'
    ? typedReference(run, segment.audioReference, 'timing-audio') : null;
  const variants = [];
  for (const motion of motionChoices(run, segment)) {
    for (const audio of timingAudio ? [null, timingAudio] : [null]) {
      const id = motion.id + (audio ? '-audio' : '');
      const variantReferences = [...assets, ...motion.references, ...(audio ? [audio] : [])];
      if (new Set(variantReferences.map(reference => reference.id)).size !== variantReferences.length) {
        throw new Error('Reference IDs must be unique within a video item.');
      }
      const prompt = {
        zh: unitPrompt(outputCatalog, segment, ready, 'zh', recreation.soundtrack, motion, audio),
        en: unitPrompt(outputCatalog, segment, ready, 'en', recreation.soundtrack, motion, audio)
      };
      const hashes = await referenceHashes(variantReferences, fingerprints);
      const types = variantReferences.map(({ kind, atMs }) => [kind, atMs ?? null]);
      const audioSync = audio ? 'audio-reference' : recreation.soundtrack?.mode === 'none' ? 'silent' : 'approximate';
      const requestHash = stableHash({ id, sourceRange, prompt, hashes, ratio, types, audioSync,
        soundtrackMode: recreation.soundtrack?.mode ?? null });
      variants.push({ id, prompt, references: variantReferences, audioSync, requestHash });
    }
  }
  if (!variants.length) return null;
  const { id: referenceVariant, ...recipe } = variants[0];
  return { ...item, ...recipe, referenceVariant, variants };
}

export async function previewProduction(run, stage) {
  stageName(stage);
  if (stage === 'music') return previewMusic(run);
  const catalog = await loadCatalog(run);
  const items = [];
  const existing = [];
  const blocked = [];
  const fingerprints = new Map();
  if (stage === 'images') {
    for (const asset of catalog.assets.filter(candidate => candidate.selected !== false)) {
      const job = await readJob(run, asset.id);
      if (!availableForPlan(job)) {
        existing.push({ id: asset.id, state: job.state, nodeId: job.binding?.nodeId, jobId: job.jobId });
        continue;
      }
      const request = assetRequest(run, asset);
      if (asset.needsReview === true || asset.needsReference === true || !request.references.length) {
        blocked.push({ id: asset.id, reason: 'Source evidence needs review.' });
        continue;
      }
      const references = request.references.map((file, index) => ({ id: 'source-' + (index + 1), file }));
      const hashes = await referenceHashes(references, fingerprints);
      const prompt = { zh: request.promptZh, en: request.prompt };
      items.push({ id: asset.id, type: asset.type, name: asset.name, aspectRatio: request.aspectRatio,
        attempt: awaitingAttempt(job), requestHash: stableHash({ prompt, ratio: request.aspectRatio, hashes }),
        prompt, references });
    }
  } else {
    const { segments, recreation } = await videoSequence(run);
    const { ready } = await approvedFiles(run, catalog);
    const required = new Set(catalog.assets.filter(item => item.selected !== false).map(item => item.id));
    for (const segment of segments) {
      const job = await readVideoJob(run, segment.id);
      if (!availableForPlan(job)) {
        existing.push({ id: segment.id, state: job.state, nodeId: job.binding?.nodeId, jobId: job.jobId });
        continue;
      }
      if (recreation?.status === 'pending-music') {
        blocked.push({ id: segment.id, reason: 'Prepare and confirm the chosen music before pricing video.' });
        continue;
      }
      const missing = segment.assets.filter(id => required.has(id) && !ready.has(id));
      if (missing.length) {
        blocked.push({ id: segment.id, missing, reason: 'Required reference images need approval.' });
        continue;
      }
      const candidate = await videoItem(run, catalog, segment, recreation, ready, fingerprints);
      if (!candidate) {
        blocked.push({ id: segment.id, reason: 'Prepare the selected motion reference before pricing video.' });
        continue;
      }
      items.push({ ...candidate, attempt: awaitingAttempt(job) });
    }
  }
  return { stage, items, existing, blocked, quoteUnit: 'libtv_credits' };
}

async function previewMusic(run) {
  const { recreation } = await videoSequence(run);
  const items = [];
  const existing = [];
  const blocked = [];
  const request = recreation?.music;
  if (request) {
    const id = assertId(request.id);
    const job = await readMusicJob(run, id);
    if (!availableForPlan(job)) {
      existing.push({ id, state: job.state, nodeId: job.binding?.nodeId, jobId: job.jobId });
    } else if (recreation.status === 'pending-music') {
      const { durationMs, brief } = request;
      if (!Number.isSafeInteger(durationMs) || durationMs <= 0 ||
          typeof brief?.zh !== 'string' || !brief.zh.trim() || typeof brief?.en !== 'string' || !brief.en.trim()) {
        throw new Error('The music plan needs a positive duration and a bilingual brief.');
      }
      const prompt = { zh: brief.zh.trim(), en: brief.en.trim() };
      items.push({ id, type: 'music', durationMs, prompt, references: [],
        attempt: awaitingAttempt(job), requestHash: stableHash({ id, durationMs, prompt }) });
    }
  }
  return { stage: 'music', items, existing, blocked, quoteUnit: 'libtv_credits' };
}

function validatedCanvasUrl(value) {
  if (value == null) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password ||
    !['www.liblib.tv', 'liblib.tv'].includes(url.hostname)) throw new Error('Use a LibTV HTTPS canvas URL.');
  return url.href;
}

function bindInputs(candidate, inputs) {
  if (!Array.isArray(inputs) || inputs.length !== candidate.references.length) {
    throw new Error(candidate.id + ' must bind every planned reference to a canvas node.');
  }
  return candidate.references.map((reference, index) => {
    const input = inputs[index];
    if (input?.id !== reference.id || (input.kind !== undefined && input.kind !== reference.kind)) {
      throw new Error(candidate.id + ' has different reference IDs, types or ordering.');
    }
    return { id: reference.id, nodeId: providerId(input.nodeId, 'reference node ID'),
      ...(reference.kind ? { kind: reference.kind } : {}) };
  });
}

function selectedRecipe(candidate, referenceVariant) {
  if (!candidate?.variants) return referenceVariant === undefined ? candidate : null;
  return candidate.variants.find(variant => variant.id === (referenceVariant ?? candidate.referenceVariant));
}

async function planFor(run, stage, id) {
  assertId(id);
  return readJson(path.join(planFolder(run, stage), id + '.json'));
}

export async function stageProduction(run, stage, draft) {
  const preview = await previewProduction(run, stage);
  const projectId = providerId(draft?.projectId, 'project ID');
  const canvasUrl = validatedCanvasUrl(draft.canvasUrl);
  if (!Array.isArray(draft.items) || !draft.items.length) throw new Error('Provide at least one prepared canvas item.');
  const candidates = new Map(preview.items.map(item => [item.id, item]));
  const nodes = new Set();
  const items = [];
  for (const entry of draft.items) {
    const candidate = candidates.get(entry?.id);
    if (!candidate) throw new Error('An item is duplicated, already started, blocked, or missing from the local plan.');
    const recipe = selectedRecipe(candidate, entry.referenceVariant);
    if (!recipe || ((candidate.variants || stage === 'music') && entry.requestHash !== recipe.requestHash)) {
      throw new Error('The selected reference variant or request hash changed. Reopen the current preview.');
    }
    candidates.delete(candidate.id);
    const nodeId = providerId(entry.nodeId, 'canvas node ID');
    if (nodes.has(nodeId)) throw new Error('Each generation must have its own draft node.');
    nodes.add(nodeId);
    const model = modelId(entry.model);
    const aspectRatio = stage === 'music' ? null : entry.aspectRatio;
    if (stage !== 'music' && (typeof aspectRatio !== 'string' || !/^[1-9]\d{0,4}:[1-9]\d{0,4}$/.test(aspectRatio) ||
      (stage === 'images' && candidate.aspectRatio !== aspectRatio))) {
      throw new Error('An image draft must match its required aspect ratio; video ratios must be valid.');
    }
    const durationMs = stage === 'images' ? null : entry.durationMs;
    if (stage !== 'images' && (!Number.isSafeInteger(durationMs) || durationMs < candidate.durationMs ||
        (stage === 'videos' && durationMs > 600000))) {
      throw new Error('The draft duration must cover its planned output.');
    }
    const settings = canonicalSettings(entry.settings ?? {});
    if (typeof settings !== 'object' || Array.isArray(settings) || JSON.stringify(settings).length > 12000 ||
      (settings.count !== undefined && settings.count !== 1) || (entry.count !== undefined && entry.count !== 1)) {
      throw new Error('Use one result per node and bind only the effective model settings.');
    }
    const item = { id: candidate.id, nodeId, model, aspectRatio, durationMs,
      attempt: candidate.attempt, requestHash: recipe.requestHash,
      ...(candidate.variants ? { referenceVariant: recipe.id, audioSync: recipe.audioSync } : {}),
      ...(stage === 'music' ? { minimumDurationMs: candidate.durationMs } : {}),
      sourceRange: candidate.sourceRange ?? null, inputs: bindInputs({ ...candidate, references: recipe.references }, entry.inputs),
      count: 1, settings, quote: quoteData(entry.quote) };
    items.push({ ...item, digest: stableHash({ projectId, stage, item }) });
  }
  const spec = { version: 1, stage, projectId, canvasUrl, items };
  const id = stableHash(spec);
  const plan = { ...spec, id };
  await writeJson(path.join(planFolder(run, stage), id + '.json'), plan);
  await writeJson(activeFile(run, stage), { id });
  const unknown = items.filter(item => !quoteIsCurrent(item.quote)).map(item => item.id);
  const receipts = await Promise.all(items.map(item => readOptionalJson(receiptFile(run, item.digest))));
  const pending = items.filter((_, index) => !receipts[index]);
  return { ...plan, unknown, totalCredits: unknown.length ? null : sumCredits(items.map(item => item.quote.credits)),
    previouslyApproved: items.filter((item, index) => receipts[index] && quoteIsCurrent(item.quote)).map(item => item.id),
    pendingCredits: pending.some(item => !quoteIsCurrent(item.quote)) ? null : sumCredits(pending.map(item => item.quote.credits)) };
}

export async function approveProduction(run, stage, id, total) {
  const active = await readJson(activeFile(run, stage));
  if (id !== active.id) throw new Error('Approve the latest draft for this stage.');
  const plan = await planFor(run, stage, id);
  const existing = await Promise.all(plan.items.map(item => readOptionalJson(receiptFile(run, item.digest))));
  const pending = plan.items.filter((_, index) => !existing[index]);
  if (pending.some(item => !quoteIsCurrent(item.quote))) {
    throw new Error('An item has an unavailable or expired LibTV quote. Confirm directly in LibTV or refresh the draft.');
  }
  const expected = sumCredits(pending.map(item => item.quote.credits));
  if (credits(total) !== expected) throw new Error('Approval must match the pending quoted credits of ' + expected + '.');
  const freshItems = pending.filter(item => item.referenceVariant || stage === 'music');
  if (freshItems.length) {
    const preview = await previewProduction(run, stage);
    const candidates = new Map(preview.items.map(item => [item.id, item]));
    for (const item of freshItems) {
      const recipe = selectedRecipe(candidates.get(item.id), item.referenceVariant);
      if (!recipe || recipe.requestHash !== item.requestHash) {
        throw new Error('Draft inputs changed. Reopen and confirm pricing for the current preview.');
      }
    }
  }
  const approvedAt = new Date().toISOString();
  for (const item of pending) {
    await writeJson(receiptFile(run, item.digest), { planId: id, digest: item.digest,
      id: item.id, model: item.model, nodeId: item.nodeId, count: item.count, aspectRatio: item.aspectRatio,
      durationMs: item.durationMs, credits: item.quote.credits, approvedAt, stage });
  }
  return { planId: id, stage, approvedAt, newlyApproved: pending.map(item => item.id), approvedCredits: expected };
}

export async function productionBinding(run, stage, { planId, id, observedJob, previous }) {
  const active = await readJson(activeFile(run, stage));
  const plan = await planFor(run, stage, planId);
  const staged = plan.items.find(item => item.id === id);
  const current = active.id === plan.id ? plan : await planFor(run, stage, active.id);
  if (!staged || !current.items.some(item => item.digest === staged.digest)) {
    throw new Error('The current canvas plan changed for this item. Confirm the updated item.');
  }
  const preview = await previewProduction(run, stage);
  const candidate = preview.items.find(item => item.id === id);
  const recipe = selectedRecipe(candidate, staged.referenceVariant);
  if (!recipe || staged.requestHash !== recipe.requestHash || staged.attempt !== awaitingAttempt(previous)) {
    throw new Error('Inputs or attempt changed. Prepare and confirm a fresh canvas item.');
  }
  if (observedJob) {
    providerId(observedJob, 'observed job ID');
  } else {
    const receipt = await readOptionalJson(receiptFile(run, staged.digest));
    if (!receipt || !quoteIsCurrent(staged.quote)) {
      throw new Error('This LibTV item requires your confirmation of a current quote before submission.');
    }
  }
  return { planId, digest: staged.digest, projectId: plan.projectId, nodeId: staged.nodeId,
    model: staged.model, aspectRatio: staged.aspectRatio, durationMs: staged.durationMs,
    count: staged.count ?? 1, settings: staged.settings ?? {},
    ...(staged.referenceVariant ? { referenceVariant: staged.referenceVariant, audioSync: staged.audioSync } : {}),
    ...(staged.referenceVariant || stage === 'music' ? { requestHash: staged.requestHash } : {}),
    ...(stage === 'music' ? { minimumDurationMs: staged.minimumDurationMs } : {}),
    ...(staged.sourceRange ? { sourceRange: staged.sourceRange } : {}),
    inputs: staged.inputs, quotedCredits: staged.quote?.credits ?? null,
    approval: observedJob ? 'observed_canvas_run' : 'confirmed_quote' };
}

async function withMediaLock(run, stage, id, action) {
  const file = mediaJobFile(run, stage, id);
  await mkdir(path.dirname(file), { recursive: true });
  const lock = file + '.lock';
  let handle;
  try {
    handle = await open(lock, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(id + ' already has an active local operation.');
    throw error;
  }
  try {
    return await action();
  } finally {
    await handle.close();
    await rm(lock, { force: true });
  }
}

async function saveMediaJob(run, stage, job) {
  await writeJson(mediaJobFile(run, stage, job.id), job);
  if (job.state !== 'retry') {
    await writeJson(path.join(base(run), 'attempts', stage, assertId(job.idempotencyKey) + '.json'), job);
  }
  return job;
}

function reserveMedia(run, stage, id, { planId, observedJob } = {}) {
  return withMediaLock(run, stage, id, async () => {
    const previous = await readOptionalJson(mediaJobFile(run, stage, id));
    if (!availableForPlan(previous)) return { ...previous, submit: false };
    const binding = await productionBinding(run, stage, { planId, id, observedJob, previous });
    const job = { id, transport: 'libtv-mcp', binding, idempotencyKey: randomUUID(),
      state: observedJob ? 'submitted' : 'submitting', jobId: observedJob ?? null, startedAt: new Date().toISOString() };
    await saveMediaJob(run, stage, job);
    return { ...job, submit: !observedJob };
  });
}

export const reserveVideo = (run, id, options) => reserveMedia(run, 'videos', id, options);
export const reserveMusic = (run, id, options) => reserveMedia(run, 'music', id, options);

function probeVideo(file) {
  const result = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'V:0', '-show_entries',
    'stream=width,height,duration:format=duration,format_name', '-of', 'json', file],
  { encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error('Could not read the generated video.');
  const data = JSON.parse(result.stdout);
  const stream = data.streams?.[0];
  const durationMs = Math.round(Number(stream?.duration ?? data.format?.duration) * 1000);
  if (!stream?.width || !stream.height || !Number.isFinite(durationMs) ||
      !data.format?.format_name?.split(',').includes('mp4')) {
    throw new Error('Use a generated MP4 with readable duration and dimensions.');
  }
  return { durationMs, width: stream.width, height: stream.height };
}

function importVideo(id, source, binding) {
  const info = probeVideo(source);
  const sourceDuration = binding.sourceRange.endMs - binding.sourceRange.startMs;
  const [x, y] = binding.aspectRatio.split(':').map(Number);
  if (info.durationMs + 60 < sourceDuration || Math.abs(info.width * y / (info.height * x) - 1) > 0.025) {
    throw new Error('The video does not meet the approved framing and source duration.');
  }
  return { file: 'production/clips/' + id + '.mp4', ...info };
}

function importMusic(id, source, binding) {
  const result = spawnSync('ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_type,duration:format=duration', '-of', 'json', source],
  { encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error('Could not read the generated music.');
  const data = JSON.parse(result.stdout);
  const stream = data.streams?.find(item => item.codec_type === 'audio');
  const actualDuration = Number(stream?.duration);
  const durationMs = Math.floor(1000 * (Number.isFinite(actualDuration) ? actualDuration : Number(data.format?.duration)));
  const extension = path.extname(source).toLowerCase();
  if (!stream || !Number.isSafeInteger(durationMs) || durationMs < binding.minimumDurationMs ||
      !['.aac', '.flac', '.m4a', '.mka', '.mp3', '.mp4', '.ogg', '.opus', '.wav', '.webm'].includes(extension)) {
    throw new Error('The generated soundtrack must be a supported audio file of at least the confirmed duration.');
  }
  return { file: 'production/music/' + id + extension, durationMs };
}

function recordMedia(run, stage, id, options, importFile) {
  return withMediaLock(run, stage, id, async () => {
    let job = await readOptionalJson(mediaJobFile(run, stage, id));
    const mediaType = stage === 'music' ? 'music' : 'video';
    if (!job || !running.includes(job.state)) throw new Error('Reserve an active ' + mediaType + ' item before recording a job.');
    if (options.jobId) {
      providerId(options.jobId, 'provider job ID');
      if (job.jobId && job.jobId !== options.jobId) throw new Error('This item already has a different job ID.');
      job = await saveMediaJob(run, stage, { ...job, jobId: options.jobId, state: 'submitted' });
    }
    if (options.actualCredits !== undefined) job.actualCredits = credits(options.actualCredits);
    if (options.failure) {
      return saveMediaJob(run, stage, { ...job, state: 'failed', detail: options.failure });
    }
    if (options.file) {
      if (!job.jobId) throw new Error('Record the completed external job ID before importing its ' + mediaType + '.');
      const source = await realpath(options.file);
      const info = importFile(id, source, job.binding);
      const destination = localFile(run, info.file);
      await mkdir(path.dirname(destination), { recursive: true });
      if (source !== destination) {
        const temp = destination + '.' + randomUUID() + '.tmp';
        await copyFile(source, temp);
        await rename(temp, destination);
      }
      return saveMediaJob(run, stage, { ...job, state: 'ready', ...info });
    }
    if (!options.jobId && options.actualCredits === undefined) throw new Error('Provide a job ID, a finished file, or a confirmed failure.');
    return saveMediaJob(run, stage, job);
  });
}

export const recordVideo = (run, id, options) => recordMedia(run, 'videos', id, options, importVideo);
export const recordMusic = (run, id, options) => recordMedia(run, 'music', id, options, importMusic);

function retryMedia(run, stage, id) {
  return withMediaLock(run, stage, id, async () => {
    const job = await readOptionalJson(mediaJobFile(run, stage, id));
    if (job?.state !== 'failed') throw new Error('Only a confirmed terminal failure can be retried.');
    return saveMediaJob(run, stage, { ...job, state: 'retry' });
  });
}

export const retryVideo = (run, id) => retryMedia(run, 'videos', id);
export const retryMusic = (run, id) => retryMedia(run, 'music', id);

export async function completedClips(run) {
  const { segments, recreation } = await videoSequence(run);
  if (recreation?.status === 'pending-music') throw new Error('Prepare the chosen soundtrack before assembly.');
  const catalog = recreation ? await loadCatalog(run) : null;
  const ready = catalog ? (await approvedFiles(run, catalog)).ready : null;
  const fingerprints = new Map();
  const clips = [];
  for (const segment of segments) {
    const job = await readVideoJob(run, segment.id);
    if (job?.state !== 'ready' || job.binding.sourceRange.startMs !== segment.startMs ||
        job.binding.sourceRange.endMs !== segment.endMs || !(await stat(localFile(run, job.file))).isFile()) {
      throw new Error('Segment ' + segment.id + ' needs an approved video result before assembly.');
    }
    if (recreation) {
      const candidate = await videoItem(run, catalog, segment, recreation, ready, fingerprints);
      const recipe = selectedRecipe(candidate, job.binding.referenceVariant);
      if (!recipe || recipe.requestHash !== job.binding.requestHash) {
        throw new Error('The approved video for ' + segment.id + ' uses a different recreation plan.');
      }
    }
    clips.push({ path: job.file, startMs: segment.startMs, endMs: segment.endMs });
  }
  return clips;
}

export async function recordUsage(run, fields) {
  const file = path.join(base(run), 'usage.json');
  const prior = await readOptionalJson(file) ?? {};
  const usage = { ...prior, ...fields };
  await writeJson(file, usage);
  return usage;
}

async function readRecords(folder) {
  const files = await readdir(folder).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return Promise.all(files.filter(name => name.endsWith('.json')).map(name => readJson(path.join(folder, name))));
}

export async function productionReport(run) {
  const stagesWithAttempts = await Promise.all(stages.map(stage => readRecords(path.join(base(run), 'attempts', stage))));
  const usage = await readOptionalJson(path.join(base(run), 'usage.json'));
  const attempts = stagesWithAttempts.flatMap((jobs, index) => jobs.map(job => ({
    stage: stages[index], id: job.assetId ?? job.id, state: job.state, provider: job.transport,
    jobId: job.jobId ?? null, planId: job.binding?.planId ?? null,
    quotedLibTVCredits: job.binding?.quotedCredits ?? null, actualLibTVCredits: job.actualCredits ?? null,
    ...(job.detail ? { detail: job.detail } : {})
  })));
  const libtv = attempts.filter(attempt => attempt.provider === 'libtv-mcp');
  const confirmed = await Promise.all(stages.map(async stage => {
    const active = await readOptionalJson(activeFile(run, stage));
    if (!active) return [];
    const plan = await planFor(run, stage, active.id);
    const receipts = await Promise.all(plan.items.map(item => readOptionalJson(receiptFile(run, item.digest))));
    return plan.items.filter((_, index) => receipts[index]).map(item => ({ stage, id: item.id, credits: item.quote.credits }));
  }));
  return {
    version: 1,
    confirmedQuotes: confirmed.flat(),
    approvalHistory: await readRecords(path.join(base(run), 'approvals')),
    verifiedLibTVCredits: sumCredits(libtv.flatMap(attempt => attempt.actualLibTVCredits ?? [])),
    actualLibTVCredits: libtv.length && libtv.every(attempt => attempt.actualLibTVCredits !== null)
      ? sumCredits(libtv.map(attempt => attempt.actualLibTVCredits)) : null,
    observedWorkBuddyCredits: usage?.workbuddyCredits ?? null,
    timings: {
      localPrepareMs: usage?.localPrepareMs ?? null, localMediaMs: usage?.localMediaMs ?? null,
      workbuddyMs: usage?.workbuddyMs ?? null, libtvQueueMs: usage?.libtvQueueMs ?? null,
      libtvGenerationMs: usage?.libtvGenerationMs ?? null
    },
    attempts
  };
}
