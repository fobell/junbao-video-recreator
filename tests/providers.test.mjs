import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createProvider } from '../skills/junbao-video-recreator/scripts/providers.mjs';

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJmQAAAAASUVORK5CYII=', 'base64');

async function makeRequest(t, overrides = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'junbao-provider-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(join(folder, 'reference.png'), image);
  return {
    assetId: 'character-01',
    prompt: 'Use the original outfit in three views.',
    aspectRatio: '16:9',
    references: [join(folder, 'reference.png')],
    idempotencyKey: 'run-a-character-01',
    ...overrides,
  };
}

const higgsfieldProfile = {
  type: 'higgsfield-api',
  model: 'vendor/model/edit',
  referenceField: 'image_urls',
  aspectField: 'aspect_ratio',
  supportedAspectRatios: ['16:9', '1:1'],
  maxReferences: 2,
};

const editsProfile = {
  type: 'images-edits',
  model: 'custom-model',
  baseUrl: 'https://images.example/v1',
  sizes: { '16:9': '1920x1080', '1:1': '1024x1024' },
};

test('Higgsfield uploads all references, submits the selected model and resumes by ID', async (t) => {
  const request = await makeRequest(t);
  request.references.push(request.references[0]);
  const calls = [];
  let statusCalls = 0;
  const fetchImpl = async (target, options) => {
    const address = String(target);
    const headers = new Headers(options.headers);
    calls.push(address);
    if (address === 'https://api.higgsfield.ai/files/generate-upload-url') {
      assert.equal(headers.get('authorization'), 'Key fixture-key');
      assert.deepEqual(JSON.parse(options.body), { content_type: 'image/png' });
      return Response.json({
        upload_url: 'https://storage.example/upload?signed=do-not-log',
        public_url: 'https://storage.example/reference.png',
        upload_headers: { 'x-upload-contract': 'expected' },
      });
    }
    if (address.startsWith('https://storage.example/upload')) {
      assert.equal(options.method, 'PUT');
      assert.equal(headers.get('authorization'), null);
      assert.equal(headers.get('x-upload-contract'), 'expected');
      assert.deepEqual(options.body, image);
      return new Response(null, { status: 204 });
    }
    if (address === 'https://api.higgsfield.ai/vendor/model/edit') {
      assert.equal(headers.get('idempotency-key'), request.idempotencyKey);
      assert.deepEqual(JSON.parse(options.body), {
        prompt: request.prompt,
        image_urls: ['https://storage.example/reference.png', 'https://storage.example/reference.png'],
        aspect_ratio: '16:9',
      });
      return Response.json({ request_id: 'image-job' });
    }
    if (address === 'https://api.higgsfield.ai/requests/image-job/status') {
      statusCalls++;
      if (statusCalls === 1) return Response.json({ status: 'in_progress' });
      return Response.json({ status: 'completed', images: [{ url: 'https://cdn.example/generated.png' }] });
    }
    assert.equal(address, 'https://cdn.example/generated.png');
    assert.equal(headers.get('authorization'), null);
    return new Response(image);
  };
  const options = { env: { HF_API_KEY: 'fixture-key' }, fetchImpl };
  const provider = createProvider(higgsfieldProfile, options);
  await provider.preflight(request);
  assert.equal(calls.length, 0);
  const submitted = await provider.submit(request);
  assert.equal(submitted.jobId, 'image-job');
  assert.equal((await provider.poll(submitted.jobId)).state, 'running');

  const restarted = createProvider(higgsfieldProfile, options);
  assert.deepEqual(await restarted.poll(submitted.jobId), {
    state: 'completed', image, model: higgsfieldProfile.model,
  });
  assert.equal(calls.filter((url) => url.endsWith('/vendor/model/edit')).length, 1);
});

test('Higgsfield preflight rejects unsupported ratios without using the service', async (t) => {
  const request = await makeRequest(t, { aspectRatio: '21:9' });
  const provider = createProvider(higgsfieldProfile, {
    env: { HF_API_KEY: 'fixture-key' },
    fetchImpl: () => assert.fail('preflight must not send references or submit generation'),
  });
  await assert.rejects(provider.preflight(request), { definitive: true, message: /aspect ratio/ });
});

test('LibTV saves a correlated session before sending the paid creation message', async (t) => {
  const request = await makeRequest(t);
  let sentMessage;
  let persistedJob;
  let statusCalls = 0;
  const fetchImpl = async (target, options) => {
    const address = String(target);
    const headers = new Headers(options.headers);
    if (address === 'https://im.liblib.tv/openapi/session' && options.method === 'POST') {
      assert.equal(headers.get('authorization'), 'Bearer fixture-key');
      const submitted = JSON.parse(options.body);
      if (submitted.message) {
        assert.equal(persistedJob, 'fixture-session:' + request.idempotencyKey);
        assert.equal(submitted.sessionId, 'fixture-session');
        assert.match(submitted.message, /Requested model: model-name/);
        assert.match(submitted.message, /https:\/\/libtv-res\.liblib\.art\/reference\.png/);
        sentMessage = submitted.message;
      }
      return Response.json({ data: { sessionId: 'fixture-session' } });
    }
    if (address === 'https://im.liblib.tv/openapi/upload') {
      assert.equal(options.body.get('accessKey'), 'fixture-key');
      assert.deepEqual(Buffer.from(await options.body.get('file').arrayBuffer()), image);
      return Response.json({ data: { url: 'https://libtv-res.liblib.art/reference.png' } });
    }
    if (address === 'https://im.liblib.tv/openapi/session/fixture-session') {
      statusCalls++;
      const messages = [
        { role: 'user', content: 'Earlier request' },
        { role: 'assistant', content: 'https://libtv-res.liblib.art/previous.png' },
        { role: 'user', content: sentMessage },
        { role: 'assistant', content: 'I used https://libtv-res.liblib.art/reference.png' },
      ];
      if (statusCalls > 1) messages.push({ role: 'tool', content: JSON.stringify({
        task_result: { model: 'actual-model', images: [{ previewPath: 'https://libtv-res.liblib.art/new.png' }] },
      }) });
      return Response.json({ data: { messages } });
    }
    assert.equal(address, 'https://libtv-res.liblib.art/new.png');
    assert.equal(headers.get('authorization'), null);
    return new Response(image);
  };
  const profile = { type: 'libtv-api', model: 'model-name' };
  const options = { env: { LIBTV_ACCESS_KEY: 'fixture-key' }, fetchImpl };
  const adapter = createProvider(profile, options);
  const submitted = await adapter.submit(request, { onJob: (id) => { persistedJob = id; } });
  assert.equal(submitted.jobId, persistedJob);
  const restarted = createProvider(profile, options);
  assert.deepEqual(await restarted.poll(persistedJob), { state: 'running' });
  assert.deepEqual(await restarted.poll(persistedJob), { state: 'completed', image, model: 'actual-model' });
});

test('LibTV Key refuses strict model selection before network access', () => {
  assert.throws(() => createProvider({ type: 'libtv-api', model: 'fixed', strictModel: true }, {
    env: { LIBTV_ACCESS_KEY: 'fixture-key' },
    fetchImpl: () => assert.fail('strict model selection is unavailable on this Key API'),
  }), { definitive: true, message: /cannot lock/ });
});

test('Images Edits sends a multipart reference and reads returned base64 without logging keys', async (t) => {
  const request = await makeRequest(t);
  const provider = createProvider(editsProfile, {
    env: { IMAGE_API_KEY: 'fixture-key' },
    async fetchImpl(url, options) {
      assert.equal(url, 'https://images.example/v1/images/edits');
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fixture-key');
      assert.equal(options.body.get('prompt'), request.prompt);
      assert.equal(options.body.get('size'), '1920x1080');
      assert.equal(options.body.get('model'), editsProfile.model);
      assert.equal(options.body.get('n'), '1');
      assert.deepEqual(Buffer.from(await options.body.get('image[]').arrayBuffer()), image);
      return Response.json({ data: [{ b64_json: image.toString('base64') }] });
    },
  });
  assert.deepEqual(await provider.submit(request), { image, model: editsProfile.model });
});

test('failed and ambiguous submits have distinct retry classifications and safe errors', async (t) => {
  const request = await makeRequest(t);
  const env = { IMAGE_API_KEY: 'fixture-key' };
  let reply = 422;
  const provider = createProvider(editsProfile, {
    env,
    async fetchImpl() {
      if (!reply) throw new Error('remote secret fixture-key');
      return Response.json({ error: { text: 'remote secret fixture-key' } }, { status: reply });
    },
  });
  await assert.rejects(provider.submit(request), { definitive: true, message: /^Provider POST returned HTTP 422\.$/ });
  reply = 503;
  await assert.rejects(provider.submit(request), { definitive: false, message: /^Provider POST returned HTTP 503\.$/ });
  reply = 0;
  await assert.rejects(provider.submit(request), { definitive: false, message: /^Provider POST failed or timed out\.$/ });
});

test('oversized downloads are rejected before reading the result body', async (t) => {
  const request = await makeRequest(t);
  const provider = createProvider(editsProfile, {
    env: { IMAGE_API_KEY: 'fixture-key' },
    async fetchImpl(url) {
      if (String(url).endsWith('/edits')) return Response.json({ data: [{ url: 'https://cdn.example/huge.png' }] });
      return new Response(image, { headers: { 'content-length': '100000000' } });
    },
  });
  await assert.rejects(provider.submit(request), /size limit/);
});

test('Higgsfield can send a scalar field for model contracts with one reference', async (t) => {
  const request = await makeRequest(t);
  const profile = {
    ...higgsfieldProfile, model: 'ideogram/v4.0', maxReferences: 1,
    referenceField: 'image_url', referenceMode: 'single',
  };
  const provider = createProvider(profile, {
    env: { HF_API_KEY: 'fixture-key' },
    async fetchImpl(url, options) {
      if (String(url).endsWith('generate-upload-url')) return Response.json({
        upload_url: 'https://storage.example/input', public_url: 'https://cdn.example/reference.png',
      });
      if (options.method === 'PUT') return new Response(null, { status: 204 });
      assert.equal(url, 'https://api.higgsfield.ai/ideogram/v4.0');
      assert.equal(JSON.parse(options.body).image_url, 'https://cdn.example/reference.png');
      return Response.json({ request_id: 'single-reference-job' });
    },
  });
  assert.equal((await provider.submit(request)).jobId, 'single-reference-job');
});

test('a failed download after paid Images Edits submission does not make the request retryable', async (t) => {
  const request = await makeRequest(t);
  const provider = createProvider(editsProfile, {
    env: { IMAGE_API_KEY: 'fixture-key' },
    async fetchImpl(url) {
      if (String(url).endsWith('/edits')) return Response.json({ data: [{ url: 'https://cdn.example/expired.png' }] });
      return new Response(null, { status: 403 });
    },
  });
  await assert.rejects(provider.submit(request), {
    definitive: false, message: /^Result download returned HTTP 403\.$/,
  });
});
