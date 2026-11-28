import { readFile, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { extname, isAbsolute } from 'node:path';

const imageLimit = 32 * 1024 * 1024;
const jsonLimit = 48 * 1024 * 1024;
const ratios = new Set(['1:1', '16:9', '21:9']);
const imageTypes = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
]);
const rejectedSubmissionStatuses = new Set([400, 401, 402, 403, 404, 405, 413, 415, 422, 429]);
const terminalFailures = new Set(['failed', 'error', 'nsfw', 'canceled', 'cancelled', 'rejected']);
const defaults = {
  'higgsfield-api': ['https://api.higgsfield.ai', 'HF_API_KEY', 'Key'],
  'libtv-api': ['https://im.liblib.tv', 'LIBTV_ACCESS_KEY', 'Bearer'],
  'images-edits': [undefined, 'IMAGE_API_KEY', 'Bearer'],
};

function providerError(message, definitive = false) {
  return Object.assign(new Error(message), { definitive });
}

function cleanName(value) {
  return typeof value === 'string' && /^[\w.\-:[\]]{1,128}$/.test(value);
}

function getBase(value, allowLocal) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw providerError('Set a valid provider baseUrl.', true);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(allowLocal && local && url.protocol === 'http:'))
      || url.username || url.password || url.search || url.hash) {
    throw providerError('Provider baseUrl must be HTTPS, or a loopback HTTP address for Images Edits.', true);
  }
  return url.href.replace(/\/$/, '');
}

function mediaUrl(value, base) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw providerError('Provider returned an invalid media address.');
  }
  const ownOrigin = url.origin === new URL(base).origin;
  const local = url.hostname === 'localhost' || url.hostname.endsWith('.local')
    || Boolean(isIP(url.hostname.replace(/^\[|\]$/g, '')));
  if (url.username || url.password
      || (!ownOrigin && (url.protocol !== 'https:' || local))
      || (ownOrigin && !['http:', 'https:'].includes(url.protocol))) {
    throw providerError('Provider returned an unsafe media address.');
  }
  return url;
}

async function fetchWithTimeout(fetchImpl, target, options, timeoutMs, operation,
  { beforeSubmission = false, generationSubmission = false } = {}) {
  let response;
  try {
    response = await fetchImpl(target, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw providerError(operation + ' failed or timed out.', beforeSubmission);
  }
  if (!response.ok) {
    throw providerError(operation + ' returned HTTP ' + response.status + '.',
      beforeSubmission || (generationSubmission && rejectedSubmissionStatuses.has(response.status)));
  }
  return response;
}

async function readResponse(response, limit, operation, definitive = false) {
  if (Number(response.headers.get('content-length')) > limit || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw providerError(operation + ' was empty or exceeded the size limit.', definitive);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        throw providerError(operation + ' exceeded the size limit.', definitive);
      }
      chunks.push(value);
    }
  } catch {
    throw providerError(operation + ' could not be fully read within the size limit.', definitive);
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

async function providerJson(response, definitive) {
  const bytes = await readResponse(response, jsonLimit, 'Provider response', definitive);
  try {
    const data = JSON.parse(bytes.toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new TypeError();
    }
    return data;
  } catch {
    throw providerError('Provider returned an invalid JSON response.', definitive);
  }
}

function detectImageType(bytes) {
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return 'image/png';
  }
  if (bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    return 'image/jpeg';
  }
  if (bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

function checkedImage(bytes, definitive = false) {
  if (bytes.length > imageLimit || !detectImageType(bytes)) {
    throw providerError('Expected a PNG, JPEG or WebP image within the size limit.', definitive);
  }
  return bytes;
}

async function referenceInfo(path) {
  const type = typeof path === 'string' && imageTypes.get(extname(path).toLowerCase());
  if (!type || !isAbsolute(path)) {
    throw providerError('References must be absolute paths to PNG, JPEG or WebP files.', true);
  }
  const details = await stat(path).catch(() => null);
  if (!details?.isFile() || details.size <= 0 || details.size > imageLimit) {
    throw providerError('A reference image was unavailable or exceeded the size limit.', true);
  }
  return type;
}

async function loadReference(path) {
  await referenceInfo(path);
  const bytes = checkedImage(await readFile(path).catch(() => Buffer.alloc(0)), true);
  const type = detectImageType(bytes);
  const extension = type === 'image/jpeg' ? 'jpg' : type.slice('image/'.length);
  return { blob: new Blob([bytes], { type }), bytes, type, name: 'reference.' + extension };
}

export function providerKeyVariable(profile) {
  const keyEnv = profile.keyEnv ?? defaults[profile.type]?.[1];
  if (typeof keyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) {
    throw providerError('keyEnv must be an environment variable name.', true);
  }
  return keyEnv;
}

function makeClient(profile, options) {
  const [defaultBase, , scheme] = defaults[profile.type];
  const base = getBase(profile.baseUrl ?? defaultBase, profile.type === 'images-edits');
  const keyEnv = providerKeyVariable(profile);
  const key = options.env[keyEnv]?.trim();
  if (!key || /[\r\n]/.test(key)) {
    throw Object.assign(providerError('Set the provider credential in the ' + keyEnv + ' environment variable.', true), {
      code: 'MISSING_PROVIDER_KEY'
    });
  }
  const timeoutMs = profile.timeoutMs ?? 60_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3_600_000) {
    throw providerError('timeoutMs must be a positive integer up to 3600000.', true);
  }

  async function json(path, { method = 'GET', body, beforeSubmission = false, idempotencyKey } = {}) {
    const headers = { authorization: scheme + ' ' + key };
    let requestBody = body;
    if (body && !(body instanceof FormData)) {
      headers['content-type'] = 'application/json';
      requestBody = JSON.stringify(body);
    }
    if (idempotencyKey) {
      headers['idempotency-key'] = idempotencyKey;
    }
    const response = await fetchWithTimeout(options.fetchImpl, base + path,
      { method, headers, body: requestBody }, timeoutMs, 'Provider ' + method,
      { beforeSubmission, generationSubmission: method === 'POST' && !beforeSubmission });
    return providerJson(response, beforeSubmission);
  }

  async function put(url, uploadHeaders, bytes) {
    const target = mediaUrl(url, base);
    try {
      const headers = new Headers(uploadHeaders ?? {});
      headers.delete('authorization');
      headers.delete('cookie');
      await fetchWithTimeout(options.fetchImpl, target, {
        method: 'PUT', headers, body: bytes,
      }, timeoutMs, 'Reference upload', { beforeSubmission: true });
    } catch {
      throw providerError('The signed reference upload failed.', true);
    }
  }

  async function download(url) {
    const target = mediaUrl(url, base);
    const response = await fetchWithTimeout(options.fetchImpl, target,
      { method: 'GET' }, timeoutMs, 'Result download');
    return checkedImage(await readResponse(response, imageLimit, 'Image result'));
  }
  return { json, put, download, key, base };
}

function checkProfile(profile) {
  if (!profile || !Object.hasOwn(defaults, profile.type)) {
    throw providerError('Select a supported Key API provider.', true);
  }
  if (typeof profile.model !== 'string' || !profile.model.trim() || /[\r\n]/.test(profile.model)) {
    throw providerError('Set the provider model or use auto for LibTV Agent-IM.', true);
  }
  if (profile.maxReferences !== undefined
      && (!Number.isInteger(profile.maxReferences) || profile.maxReferences < 1)) {
    throw providerError('maxReferences must be a positive integer.', true);
  }
  if (profile.extraParams !== undefined && (
    !profile.extraParams || typeof profile.extraParams !== 'object' || Array.isArray(profile.extraParams))) {
    throw providerError('extraParams must be an object.', true);
  }
}

function checkProviderFields(fields, reserved = []) {
  if (fields.some((field) => !cleanName(field) || reserved.includes(field))
      || new Set(fields).size !== fields.length) {
    throw providerError('Provider field names must be valid and distinct.', true);
  }
}

async function preflight(request, maxReferences) {
  if (!ratios.has(request?.aspectRatio) || typeof request.prompt !== 'string' || !request.prompt.trim()
      || typeof request.idempotencyKey !== 'string' || !/^[\w.-]{1,128}$/.test(request.idempotencyKey)) {
    throw providerError('Provide a prompt, a valid aspect ratio and a stable request key.', true);
  }
  if (!Array.isArray(request.references) || request.references.length === 0) {
    throw providerError('At least one source reference image is required.', true);
  }
  if (maxReferences !== undefined && request.references.length > maxReferences) {
    throw providerError('The selected model does not support this many reference images.', true);
  }
  await Promise.all(request.references.map(referenceInfo));
}

function resultStatus(value) {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

function higgsfield(profile, client) {
  if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(profile.model)
      || profile.model.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw providerError('Use the relative Higgsfield API model path from its model documentation.', true);
  }
  checkProviderFields([profile.referenceField, profile.aspectField], ['prompt', 'model']);
  const referenceMode = profile.referenceMode ?? 'array';
  if (!['array', 'single'].includes(referenceMode)
      || (referenceMode === 'single' && profile.maxReferences !== 1)) {
    throw providerError('Use referenceMode array or single. Single requires maxReferences of 1.', true);
  }
  if (!Number.isInteger(profile.maxReferences) || !Array.isArray(profile.supportedAspectRatios)
      || !profile.supportedAspectRatios.length || profile.supportedAspectRatios.some((ratio) => !ratios.has(ratio))) {
    throw providerError('Declare supportedAspectRatios and maxReferences for the selected Higgsfield API model.', true);
  }

  async function check(request) {
    await preflight(request, profile.maxReferences);
    if (!profile.supportedAspectRatios.includes(request.aspectRatio)) {
      throw providerError('The Higgsfield model does not support the requested aspect ratio.', true);
    }
  }

  return {
    preflight: check,
    async submit(request) {
      await check(request);
      const references = [];
      for (const path of request.references) {
        const reference = await loadReference(path);
        const signed = await client.json('/files/generate-upload-url', {
          method: 'POST', body: { content_type: reference.type }, beforeSubmission: true,
        });
        try {
          mediaUrl(signed.public_url, client.base);
          await client.put(signed.upload_url, signed.upload_headers, reference.bytes);
        } catch {
          throw providerError('Higgsfield did not return a usable reference upload.', true);
        }
        references.push(signed.public_url);
      }
      const created = await client.json('/' + profile.model, {
        method: 'POST',
        idempotencyKey: request.idempotencyKey,
        body: {
          ...profile.extraParams,
          prompt: request.prompt,
          [profile.referenceField]: referenceMode === 'single' ? references[0] : references,
          [profile.aspectField]: request.aspectRatio,
        },
      });
      if (typeof created.request_id !== 'string' || !/^[\w.-]{1,128}$/.test(created.request_id)) {
        throw providerError('Higgsfield did not return a usable request ID.');
      }
      return { jobId: created.request_id, model: profile.model };
    },
    async poll(jobId) {
      const response = await client.json('/requests/' + encodeURIComponent(jobId) + '/status');
      const status = resultStatus(response.status);
      if (terminalFailures.has(status)) {
        return { state: 'failed', detail: 'Higgsfield generation ended with status ' + status + '.' };
      }
      if (status !== 'completed') {
        return { state: 'running' };
      }
      const url = response.images?.[0]?.url;
      if (!url) {
        return { state: 'failed', detail: 'Higgsfield completed without an image.' };
      }
      return { state: 'completed', image: await client.download(url), model: profile.model };
    },
  };
}

function messagesFrom(response) {
  return Array.isArray(response.data?.messages) ? response.data.messages : [];
}

function messageUrls(content) {
  if (typeof content !== 'string') {
    return [];
  }
  return content.match(/https:\/\/[^\s"'<>\][()]+/g) ?? [];
}

function mediaIdentity(url) {
  try {
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname;
  } catch {
    return undefined;
  }
}

function libtvResult(messages, marker) {
  const start = messages.findIndex(({ role, content }) =>
    role === 'user' && typeof content === 'string' && content.includes(marker));
  if (start < 0) {
    return { state: 'running' };
  }
  const references = new Set(messageUrls(messages[start].content).map(mediaIdentity));
  for (const message of messages.slice(start + 1)) {
    if (message.role === 'user') {
      break;
    }
    if (message.role === 'tool' && typeof message.content === 'string') {
      let output;
      try {
        output = JSON.parse(message.content);
      } catch {
        continue;
      }
      const result = output?.task_result;
      const url = result?.images?.[0]?.previewPath ?? result?.images?.[0]?.url;
      if (url && !references.has(mediaIdentity(url))) {
        const model = typeof result?.model === 'string' ? result.model : undefined;
        return { state: 'completed', url, model };
      }
      if (terminalFailures.has(resultStatus(result?.status ?? output?.status))) {
        return { state: 'failed', detail: 'LibTV reported generation failure.' };
      }
    }
    if (message.role === 'assistant') {
      const url = messageUrls(message.content).find((candidate) => {
        const id = mediaIdentity(candidate);
        return id?.startsWith('https://libtv-res.liblib.art/') && /\.(?:png|jpe?g|webp)$/i.test(id)
          && !references.has(id);
      });
      if (url) {
        return { state: 'completed', url };
      }
    }
  }
  return { state: 'running' };
}

function libtv(profile, client) {
  if (profile.strictModel) {
    throw providerError('LibTV Key cannot lock a specific model. Use LibTV MCP for strict selection.', true);
  }
  return {
    preflight: (request) => preflight(request, profile.maxReferences),
    async submit(request, { onJob } = {}) {
      await preflight(request, profile.maxReferences);
      const session = await client.json('/openapi/session', {
        method: 'POST', body: {}, beforeSubmission: true,
      });
      const sessionId = session.data?.sessionId;
      if (typeof sessionId !== 'string' || !/^[\w.-]{1,128}$/.test(sessionId)) {
        throw providerError('LibTV did not return a session ID before generation.', true);
      }
      const references = [];
      for (const path of request.references) {
        const reference = await loadReference(path);
        const form = new FormData();
        form.append('accessKey', client.key);
        form.append('file', reference.blob, reference.name);
        const uploaded = await client.json('/openapi/upload', {
          method: 'POST', body: form, beforeSubmission: true,
        });
        try {
          references.push(mediaUrl(uploaded.data?.url, client.base).href);
        } catch {
          throw providerError('LibTV did not return a usable reference upload.', true);
        }
      }
      const marker = '[junbao:' + request.idempotencyKey + ']';
      const jobId = sessionId + ':' + request.idempotencyKey;
      const message = [
        marker,
        request.prompt,
        'Generate exactly one still image with aspect ratio ' + request.aspectRatio + '.',
        profile.model === 'auto' ? '' : 'Requested model: ' + profile.model + '.',
        'Use all these images as visual references: ' + references.join(' '),
      ].filter(Boolean).join('\n');
      // The session already exists, so save it before sending the chargeable message.
      await onJob?.(jobId);
      await client.json('/openapi/session', { method: 'POST', body: { sessionId, message } });
      return { jobId };
    },
    async poll(jobId) {
      const [sessionId, key, leftover] = String(jobId).split(':');
      if (!sessionId || !key || leftover !== undefined || !/^[\w.-]{1,128}$/.test(key)) {
        throw providerError('Invalid LibTV job ID.');
      }
      const response = await client.json('/openapi/session/' + encodeURIComponent(sessionId));
      const result = libtvResult(messagesFrom(response), '[junbao:' + key + ']');
      if (result.state !== 'completed') {
        return result;
      }
      return { state: 'completed', image: await client.download(result.url), model: result.model };
    },
  };
}

function edits(profile, client) {
  const referenceField = profile.referenceField ?? 'image[]';
  const sizeField = profile.sizeField ?? 'size';
  checkProviderFields([referenceField, sizeField], ['prompt', 'model', 'n']);
  if (!profile.sizes || typeof profile.sizes !== 'object' || Array.isArray(profile.sizes)) {
    throw providerError('Map requested aspect ratios to accepted Images Edits sizes in sizes.', true);
  }

  async function check(request) {
    await preflight(request, profile.maxReferences ?? 1);
    const size = profile.sizes[request.aspectRatio];
    if (typeof size !== 'string' || !size.trim() || /[\r\n]/.test(size)) {
      throw providerError('The Images Edits profile has no size for the requested aspect ratio.', true);
    }
  }

  return {
    preflight: check,
    async submit(request) {
      await check(request);
      const form = new FormData();
      for (const [field, value] of Object.entries(profile.extraParams ?? {})) {
        if ([referenceField, sizeField, 'model', 'prompt', 'n'].includes(field)) {
          continue;
        }
        if (!cleanName(field) || !['boolean', 'string', 'number'].includes(typeof value)) {
          throw providerError('Images Edits extraParams must be documented scalar fields.', true);
        }
        form.append(field, String(value));
      }
      form.set('model', profile.model);
      form.set('prompt', request.prompt);
      form.set(sizeField, profile.sizes[request.aspectRatio]);
      form.set('n', '1');
      for (const path of request.references) {
        const image = await loadReference(path);
        form.append(referenceField, image.blob, image.name);
      }
      const response = await client.json('/images/edits', {
        method: 'POST', body: form, idempotencyKey: request.idempotencyKey,
      });
      const result = response.data?.[0];
      if (typeof result?.b64_json === 'string') {
        if (result.b64_json.length > Math.ceil(imageLimit / 3) * 4) {
          throw providerError('Images Edits result exceeded the size limit.');
        }
        return { image: checkedImage(Buffer.from(result.b64_json, 'base64')), model: profile.model };
      }
      if (result?.url) {
        return { image: await client.download(result.url), model: profile.model };
      }
      throw providerError('Images Edits returned no downloadable image.');
    },
    async poll() {
      throw providerError('This Images Edits contract returns the image during submission.');
    },
  };
}

export function createProvider(profile, { env = process.env, fetchImpl = fetch } = {}) {
  checkProfile(profile);
  const client = makeClient(profile, { env, fetchImpl });
  switch (profile.type) {
    case 'higgsfield-api':
      return higgsfield(profile, client);
    case 'libtv-api':
      return libtv(profile, client);
    case 'images-edits':
      return edits(profile, client);
  }
}
