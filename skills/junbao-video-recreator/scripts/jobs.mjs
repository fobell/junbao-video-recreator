import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { assetRequest, assertId, directories, localFile, readJson, readOptionalJson, roles, writeJson } from './core.mjs';

export const mcpTypes = ['higgsfield-mcp', 'libtv-mcp'];
const runningStates = ['submitting', 'submitted'];
const maxBytes = 32 * 1024 * 1024;
const ratio = { '16:9': [16, 9], '21:9': [7, 3], '1:1': [1, 1] };

const jobFile = (run, id) => path.join(run, 'jobs', assertId(id) + '.json');
export const readJob = (run, id) => readOptionalJson(jobFile(run, id));
async function saveJob(run, job) {
  await writeJson(jobFile(run, job.assetId), job);
  if (job.idempotencyKey && job.state !== 'retry') {
    await writeJson(path.join(run, 'production', 'attempts', 'images', assertId(job.idempotencyKey) + '.json'), job);
  }
}

export function requestHash(run, asset) {
  return createHash('sha256').update(JSON.stringify(assetRequest(run, asset))).digest('hex');
}

function jobMatchesRequest(run, asset, job) {
  return Boolean(job && (job.requestHash === requestHash(run, asset) ||
    (asset.styleFallback && job.requestHash === requestHash(run, { ...asset, style: undefined }))));
}

async function locked(run, id, action, scope = 'asset') {
  await mkdir(path.join(run, 'jobs'), { recursive: true });
  const lock = scope === 'asset' ? jobFile(run, id) + '.lock' : path.join(run, 'jobs', '.libtv-session.lock');
  let handle;
  try {
    handle = await open(lock, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(id + ' is already being processed. If the process was terminated, confirm it is stopped before removing its .lock file.');
    throw error;
  }
  try {
    return await action();
  } finally {
    await handle.close();
    await rm(lock, { force: true });
  }
}

function newJob(run, asset, provider, transport) {
  return { assetId: asset.id, requestHash: requestHash(run, asset), provider, transport,
    state: 'submitting', idempotencyKey: randomUUID(), updatedAt: new Date().toISOString() };
}

function ensureCurrent(run, asset, job) {
  if (!jobMatchesRequest(run, asset, job)) {
    throw new Error('Asset inputs changed for ' + asset.id + '. Use a new run for changed asset inputs.');
  }
}

async function update(run, job, changes) {
  const next = { ...job, ...changes, updatedAt: new Date().toISOString() };
  await saveJob(run, next);
  return next;
}

export async function reserveMcp(run, asset, provider, { authorize, observedJob } = {}) {
  if (!mcpTypes.includes(provider)) throw new Error('Choose higgsfield-mcp or libtv-mcp.');
  return locked(run, asset.id, async () => {
    let job = await readJob(run, asset.id);
    if (job && job.state !== 'retry') {
      ensureCurrent(run, asset, job);
      return { ...job, submit: false };
    }
    if (asset.selected === false) throw new Error('Select this asset before reserving a task.');
    if (asset.needsReview || asset.needsReference) throw new Error('Resolve the source evidence before reserving a task.');
    if (provider === 'libtv-mcp' && !authorize) throw new Error('Prepare and confirm a LibTV canvas plan first.');
    if (observedJob && provider !== 'libtv-mcp') throw new Error('Observed canvas jobs are supported for LibTV.');
    const binding = authorize ? await authorize(job) : null;
    job = { ...newJob(run, asset, provider, provider), ...(binding ? { binding } : {}),
      ...(observedJob ? { state: 'submitted', jobId: observedJob } : {}) };
    await saveJob(run, job);
    return { ...job, submit: !observedJob };
  });
}

function command(binary, args) {
  const result = spawnSync(binary, args, { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 30000 });
  if (result.error || result.status !== 0) throw new Error(binary + ' could not decode the candidate image.');
  return result.stdout;
}

async function imageDraft(run, asset, bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxBytes) throw new Error('Invalid or oversized image result.');
  const folder = path.join(run, 'drafts');
  await mkdir(folder, { recursive: true });
  const temp = path.join(folder, randomUUID() + '.input');
  try {
    await writeFile(temp, bytes, { mode: 0o600 });
    const probe = JSON.parse(command('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,codec_name', '-of', 'json', temp])).streams?.[0];
    if (!probe || !['png', 'mjpeg', 'webp', 'av1'].includes(probe.codec_name) ||
      probe.width < 64 || probe.height < 64 || probe.width * probe.height > 40000000) {
      throw new Error('Expected a readable PNG, JPEG, WebP or AVIF reference image.');
    }
    const [x, y] = ratio[asset.aspectRatio];
    if (Math.abs(probe.width * y / (probe.height * x) - 1) > 0.025) {
      throw new Error('Expected ' + asset.aspectRatio + ', provider submitted ' + probe.width + '×' + probe.height + '.');
    }
    const scale = Math.floor(Math.min(probe.width / x, probe.height / y));
    const width = x * scale;
    const height = y * scale;
    const draft = 'drafts/' + asset.id + '.png';
    command('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', temp, '-vf',
      'format=rgba,crop=' + width + ':' + height, '-frames:v', '1', '-threads', '1', localFile(run, draft)]);
    return { draft, width, height };
  } finally {
    await rm(temp, { force: true });
  }
}

async function readImage(file) {
  if ((await stat(file)).size > maxBytes) throw new Error('Image exceeds the 32 MiB limit.');
  return readFile(file);
}

export async function downloadImage(url) {
  if (new URL(url).protocol !== 'https:') throw new Error('Use an HTTPS image result URL.');
  const response = await fetch(url, { signal: AbortSignal.timeout(45000) });
  if (!response.ok) throw new Error('Provider image download failed with HTTP ' + response.status + '.');
  const chunks = [];
  let size = 0;
  for await (const bytes of response.body) {
    size += bytes.length;
    if (size > maxBytes) throw new Error('Image exceeds the 32 MiB limit.');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

async function acceptImage(run, asset, job, image, model) {
  let output;
  try {
    output = await imageDraft(run, asset, image);
  } catch (error) {
    return update(run, job, { state: 'failed', detail: error.message, model: model ?? job.model });
  }
  return update(run, job, { ...output, state: 'review', model: model ?? job.model, detail: null });
}

export async function recordMcp(run, asset, { jobId, imageFile, url, failure, model, actualCredits }) {
  return locked(run, asset.id, async () => {
    let job = await readJob(run, asset.id);
    if (!job || !mcpTypes.includes(job.transport) || !runningStates.includes(job.state)) {
      throw new Error('Reserve an active MCP asset before recording a result.');
    }
    ensureCurrent(run, asset, job);
    if (job.binding && model && job.binding.model !== model) throw new Error('The result reports a model different from the confirmed item.');
    if (jobId && job.jobId && job.jobId !== jobId) throw new Error('This asset already has a different external job ID.');
    if (actualCredits !== undefined) {
      if (!Number.isFinite(actualCredits) || actualCredits < 0 || job.transport !== 'libtv-mcp') {
        throw new Error('Record only confirmed nonnegative LibTV credits on LibTV jobs.');
      }
      job = await update(run, job, { actualCredits });
    }
    if (jobId) {
      job = await update(run, job, { jobId, model: model ?? job.model, state: 'submitted' });
    }
    if (failure) return update(run, job, { state: 'failed', detail: failure });
    if (imageFile || url) {
      if (job.binding && !job.jobId) throw new Error('Record the completed external task ID before importing an image.');
      return acceptImage(run, asset, job, imageFile ? await readImage(imageFile) : await downloadImage(url), model);
    }
    if (!jobId && actualCredits === undefined) throw new Error('Provide a job ID, an image, a confirmed failure, or known credits.');
    return job;
  });
}

export async function reviewAsset(run, asset, { pass, failure }) {
  return locked(run, asset.id, async () => {
    const job = await readJob(run, asset.id);
    if (job?.state !== 'review') throw new Error('A provider draft must be ready for review.');
    ensureCurrent(run, asset, job);
    if (!pass) return update(run, job, { state: 'failed', detail: failure });
    const file = 'assets/' + directories[asset.type] + '/' + asset.id + '.png';
    await mkdir(path.dirname(localFile(run, file)), { recursive: true });
    await copyFile(localFile(run, job.draft), localFile(run, file));
    return update(run, job, { state: 'ready', file });
  });
}

export async function retryAsset(run, asset) {
  return locked(run, asset.id, async () => {
    const job = await readJob(run, asset.id);
    if (job?.state !== 'failed') throw new Error('Only a confirmed failure can be retried. Reconcile uncertain submissions with the provider first.');
    ensureCurrent(run, asset, job);
    return update(run, job, { state: 'retry', previousJobId: job.jobId ?? null, jobId: null });
  });
}

export const userConfigDir = path.join(homedir(), '.config', 'junbao-video-recreator');
export const defaultConfigPath = path.join(userConfigDir, 'config.json');
export const credentialsPath = path.join(userConfigDir, 'credentials.env');

export async function loadConfig(file = defaultConfigPath) {
  const config = await readJson(path.resolve(file));
  const isMap = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!isMap(config?.profiles) || !isMap(config?.roles)) {
    throw new Error('Configuration requires profiles and roles maps.');
  }
  for (const [role, name] of Object.entries(config.roles)) {
    if (!roles.includes(role)) throw new Error('A configured role must be character, location, or prop.');
    if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(name) ||
      !Object.hasOwn(config.profiles, name)) throw new Error('A role names an invalid or unknown profile.');
  }
  return config;
}

export async function loadEnv() {
  const file = credentialsPath;
  const env = { ...process.env };
  try {
    const metadata = await stat(file);
    if (process.platform !== 'win32' && (metadata.mode & 0o077)) {
      throw new Error('Set credentials.env permissions to 0600.');
    }
    const saved = (await readFile(file, 'utf8')).split(/\r?\n/);
    for (const line of saved) {
      const pair = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (pair && !Object.hasOwn(env, pair[1])) env[pair[1]] = pair[2].trim();
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return env;
}

async function generateOne(run, asset, name, profile, provider, authorize) {
  return locked(run, asset.id, async () => {
    let job = await readJob(run, asset.id);
    const request = assetRequest(run, asset);
    if (job && job.state !== 'retry') {
      ensureCurrent(run, asset, job);
      if (job.state !== 'submitted') return job;
      if (job.provider !== name || job.transport !== profile.type ||
        (job.configuredModel && job.configuredModel !== profile.model)) {
        throw new Error('Poll the task with its original configured profile and model.');
      }
      const result = await provider.poll(job.jobId, { ...request, idempotencyKey: job.idempotencyKey });
      if (result.state === 'completed') return acceptImage(run, asset, job, result.image, result.model);
      if (result.state === 'failed') return update(run, job, { state: 'failed', detail: result.detail ?? 'Provider job failed.' });
      return job;
    }

    const binding = authorize ? await authorize(job) : null;
    const submission = { ...newJob(run, asset, name, profile.type), configuredModel: profile.model,
      ...(binding ? { binding } : {}) };
    const remoteRequest = { ...request, idempotencyKey: submission.idempotencyKey };
    await provider.preflight?.(remoteRequest);
    job = submission;
    await saveJob(run, job);
    let result;
    try {
      result = await provider.submit(remoteRequest, {
        onJob: async jobId => { job = await update(run, job, { state: 'submitted', jobId }); }
      });
    } catch (error) {
      const changes = { detail: error.message };
      if (error.definitive === true) changes.state = 'failed';
      if (error.uncertainWithJob && job.jobId) changes.state = 'submitted';
      return update(run, job, changes);
    }
    if (result.image) return acceptImage(run, asset, job, result.image, result.model);
    if (!result.jobId) return update(run, job, { detail: 'Submission returned no job ID. Reconcile with the provider before retrying.' });
    return update(run, job, { state: 'submitted', jobId: result.jobId, model: result.model });
  });
}

export async function generateAsset(run, asset, name, profile, provider, { authorize } = {}) {
  if (asset.selected === false || asset.needsReview || asset.needsReference) {
    throw new Error('Select the asset and resolve its source evidence before generation.');
  }
  if (profile.type !== 'libtv-api') return generateOne(run, asset, name, profile, provider, authorize);
  return locked(run, 'libtv-session', async () => {
    const files = await readdir(path.join(run, 'jobs'));
    for (const file of files.filter(value => value.endsWith('.json'))) {
      const job = await readJson(path.join(run, 'jobs', file));
      if (job.assetId !== asset.id && job.transport === 'libtv-api' && runningStates.includes(job.state)) {
        return { assetId: asset.id, state: 'waiting-for-libtv-session', blockedBy: job.assetId };
      }
    }
    return generateOne(run, asset, name, profile, provider, authorize);
  }, 'transport');
}

export async function approvedFiles(run, catalog) {
  const ready = new Map();
  const missing = [];
  for (const asset of catalog.assets) {
    const job = await readJob(run, asset.id);
    const current = jobMatchesRequest(run, asset, job);
    const expected = 'assets/' + directories[asset.type] + '/' + asset.id + '.png';
    if (current && job.state === 'ready' && job.file === expected) {
      const info = await stat(localFile(run, expected)).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (info?.isFile()) {
        ready.set(asset.id, expected);
        continue;
      }
    }
    if (asset.selected !== false) missing.push({ id: asset.id, state: current ? job.state : job ? 'stale' : 'pending' });
  }
  return { ready, missing };
}
