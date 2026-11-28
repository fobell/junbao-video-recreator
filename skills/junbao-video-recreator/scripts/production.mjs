import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, open, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { assetRequest, assertId, loadCatalog, localFile, readJson, readOptionalJson, renderPrompt, writeJson } from './core.mjs';
import { approvedFiles, readJob } from './jobs.mjs';

const stages = ['images', 'videos'];
const stableHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const running = ['submitting', 'submitted'];
const base = run => path.join(run, 'production');
const planFolder = (run, stage) => path.join(base(run), stageName(stage), 'plans');
const activeFile = (run, stage) => path.join(base(run), stageName(stage), 'active.json');
const videoJobFile = (run, id) => path.join(base(run), 'video-jobs', assertId(id) + '.json');
const readVideoJob = (run, id) => readOptionalJson(videoJobFile(run, id));
const receiptFile = (run, digest) => path.join(base(run), 'approvals', assertId(digest) + '.json');
const awaitingAttempt = job => job?.state === 'retry' ? 'retry:' + job.idempotencyKey : 'initial';
const availableForPlan = job => !job || job.state === 'retry';

function stageName(stage) {
  if (!stages.includes(stage)) throw new Error('Choose images or videos for --stage.');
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
      fingerprints.set(reference.file, createHash('sha256').update(await readFile(reference.file)).digest('hex'));
    }
    hashes.push([reference.id, fingerprints.get(reference.file)]);
  }
  return hashes;
}

export async function previewProduction(run, stage) {
  stageName(stage);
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
    const { segments } = await readJson(path.join(run, 'segments.json'));
    const { ready } = await approvedFiles(run, catalog);
    const required = new Set(catalog.assets.filter(item => item.selected !== false).map(item => item.id));
    for (const segment of segments) {
      const job = await readVideoJob(run, segment.id);
      if (!availableForPlan(job)) {
        existing.push({ id: segment.id, state: job.state, nodeId: job.binding?.nodeId, jobId: job.jobId });
        continue;
      }
      const missing = segment.assets.filter(id => required.has(id) && !ready.has(id));
      if (missing.length) {
        blocked.push({ id: segment.id, missing, reason: 'Required reference images need approval.' });
        continue;
      }
      const sourceRange = { startMs: segment.startMs, endMs: segment.endMs };
      const prompt = { zh: promptBody(catalog, segment, ready, 'zh'),
        en: promptBody(catalog, segment, ready, 'en') };
      const references = segment.assets.filter(id => ready.has(id)).map(id => ({ id, file: localFile(run, ready.get(id)) }));
      const ratio = aspect(catalog.width, catalog.height);
      const hashes = await referenceHashes(references, fingerprints);
      const requestHash = stableHash({ sourceRange, prompt, hashes, ratio });
      items.push({ id: segment.id, type: 'video', preferredModel: 'MAGI-2', aspectRatio: ratio,
        durationMs: segment.endMs - segment.startMs, sourceRange, attempt: awaitingAttempt(job),
        requestHash, prompt, references });
    }
  }
  return { stage, items, existing, blocked, quoteUnit: 'libtv_credits' };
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
    if (input?.id !== reference.id) throw new Error(candidate.id + ' has different reference IDs or ordering.');
    return { id: reference.id, nodeId: providerId(input.nodeId, 'reference node ID') };
  });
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
    candidates.delete(candidate.id);
    const nodeId = providerId(entry.nodeId, 'canvas node ID');
    if (nodes.has(nodeId)) throw new Error('Each generation must have its own draft node.');
    nodes.add(nodeId);
    const model = modelId(entry.model);
    const aspectRatio = entry.aspectRatio;
    if (typeof aspectRatio !== 'string' || !/^[1-9]\d{0,4}:[1-9]\d{0,4}$/.test(aspectRatio) ||
      (stage === 'images' && candidate.aspectRatio !== aspectRatio)) {
      throw new Error('An image draft must match its required aspect ratio; video ratios must be valid.');
    }
    const durationMs = stage === 'videos' ? entry.durationMs : null;
    if (stage === 'videos' && (!Number.isSafeInteger(durationMs) || durationMs < candidate.durationMs || durationMs > 600000)) {
      throw new Error('Video draft duration must cover the source segment.');
    }
    const settings = canonicalSettings(entry.settings ?? {});
    if (typeof settings !== 'object' || Array.isArray(settings) || JSON.stringify(settings).length > 12000 ||
      (settings.count !== undefined && settings.count !== 1) || (entry.count !== undefined && entry.count !== 1)) {
      throw new Error('Use one result per node and bind only the effective model settings.');
    }
    const item = { id: candidate.id, nodeId, model, aspectRatio, durationMs,
      attempt: candidate.attempt, requestHash: candidate.requestHash,
      sourceRange: candidate.sourceRange ?? null, inputs: bindInputs(candidate, entry.inputs),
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
  if (!candidate || staged.requestHash !== candidate.requestHash || staged.attempt !== awaitingAttempt(previous)) {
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
    ...(staged.sourceRange ? { sourceRange: staged.sourceRange } : {}),
    inputs: staged.inputs, quotedCredits: staged.quote?.credits ?? null,
    approval: observedJob ? 'observed_canvas_run' : 'confirmed_quote' };
}

async function withVideoLock(run, id, action) {
  const file = videoJobFile(run, id);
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

async function saveVideoJob(run, job) {
  await writeJson(videoJobFile(run, job.id), job);
  if (job.state !== 'retry') {
    await writeJson(path.join(base(run), 'attempts', 'videos', assertId(job.idempotencyKey) + '.json'), job);
  }
  return job;
}

export async function reserveVideo(run, id, { planId, observedJob } = {}) {
  return withVideoLock(run, id, async () => {
    const previous = await readVideoJob(run, id);
    if (!availableForPlan(previous)) return { ...previous, submit: false };
    const binding = await productionBinding(run, 'videos', { planId, id, observedJob, previous });
    const job = { id, transport: 'libtv-mcp', binding, idempotencyKey: randomUUID(),
      state: observedJob ? 'submitted' : 'submitting', jobId: observedJob ?? null, startedAt: new Date().toISOString() };
    await saveVideoJob(run, job);
    return { ...job, submit: !observedJob };
  });
}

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

export async function recordVideo(run, id, options) {
  return withVideoLock(run, id, async () => {
    let job = await readVideoJob(run, id);
    if (!job || !running.includes(job.state)) throw new Error('Reserve an active video item before recording a job.');
    if (options.jobId) {
      providerId(options.jobId, 'video job ID');
      if (job.jobId && job.jobId !== options.jobId) throw new Error('This item already has a different job ID.');
      job = await saveVideoJob(run, { ...job, jobId: options.jobId, state: 'submitted' });
    }
    if (options.actualCredits !== undefined) job.actualCredits = credits(options.actualCredits);
    if (options.failure) {
      return saveVideoJob(run, { ...job, state: 'failed', detail: options.failure });
    }
    if (options.file) {
      if (!job.jobId) throw new Error('Record the completed external job ID before importing its video.');
      const source = await realpath(options.file);
      const info = probeVideo(source);
      const sourceDuration = job.binding.sourceRange.endMs - job.binding.sourceRange.startMs;
      const [x, y] = job.binding.aspectRatio.split(':').map(Number);
      if (info.durationMs + 60 < sourceDuration || Math.abs(info.width * y / (info.height * x) - 1) > 0.025) {
        throw new Error('The video does not meet the approved framing and source duration.');
      }
      const file = 'production/clips/' + id + '.mp4';
      const destination = localFile(run, file);
      await mkdir(path.dirname(destination), { recursive: true });
      if (source !== destination) {
        const temp = destination + '.' + randomUUID() + '.tmp';
        await copyFile(source, temp);
        await rename(temp, destination);
      }
      return saveVideoJob(run, { ...job, state: 'ready', file, ...info });
    }
    if (!options.jobId && options.actualCredits === undefined) throw new Error('Provide a job ID, a finished file, or a confirmed failure.');
    return saveVideoJob(run, job);
  });
}

export async function retryVideo(run, id) {
  return withVideoLock(run, id, async () => {
    const job = await readVideoJob(run, id);
    if (job?.state !== 'failed') throw new Error('Only a confirmed terminal failure can be retried.');
    return saveVideoJob(run, { ...job, state: 'retry' });
  });
}

export async function completedClips(run) {
  const { segments } = await readJson(path.join(run, 'segments.json'));
  const clips = [];
  for (const segment of segments) {
    const job = await readVideoJob(run, segment.id);
    if (job?.state !== 'ready' || job.binding.sourceRange.startMs !== segment.startMs ||
        job.binding.sourceRange.endMs !== segment.endMs || !(await stat(localFile(run, job.file))).isFile()) {
      throw new Error('Segment ' + segment.id + ' needs an approved video result before assembly.');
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
