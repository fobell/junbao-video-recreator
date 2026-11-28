import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../skills/junbao-video-recreator/scripts/cli.mjs', import.meta.url));

async function workspace(t) {
  const folder = await mkdtemp(path.join(tmpdir(), 'junbao-onboarding-'));
  t.after(() => rm(folder, { force: true, recursive: true }));
  return folder;
}

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    ...options
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function nextSteps(result) {
  for (const language of ['zh', 'en']) {
    assert.ok(result.nextSteps[language].length > 0);
    assert.ok(result.nextSteps[language].every(step => typeof step === 'string' && step.trim()));
  }
}

test('help and setup work without a video, and missing provider configuration leaves local analysis available', async t => {
  const cwd = await workspace(t);
  const config = path.join(cwd, 'config.json');
  const help = run(['--help'], { cwd }).stdout;
  assert.match(help, /\bsetup\b/);
  for (const command of ['doctor', 'setup']) {
    const { stdout } = run([command, '--config', config], { cwd });
    const result = JSON.parse(stdout);
    assert.equal(result.configPath, config);
    assert.equal(result.localAnalysis, 'ready');
    assert.equal(result.configStatus, 'missing');
    assert.equal(result.imageGeneration, 'needs_configuration');
    for (const name of ['character', 'location', 'prop']) {
      assert.equal(result.roles[name].status, 'needs_configuration');
    }
    nextSteps(result);
  }
  await assert.rejects(readFile(config), { code: 'ENOENT' });
});

test('setup --init creates a nonsecret template without assigning or overwriting a profile', async t => {
  const cwd = await workspace(t);
  const config = path.join(cwd, 'config.json');
  const options = { cwd };
  const created = JSON.parse(run(['setup', '--init', '--config', config], options).stdout);
  assert.equal(created.init, 'created');
  assert.equal(created.configStatus, 'loaded');
  assert.equal(created.imageGeneration, 'needs_configuration');
  const template = JSON.parse(await readFile(config, 'utf8'));
  assert.deepEqual(template.roles, {});
  const types = Object.values(template.profiles).map(profile => profile.type);
  assert.deepEqual(new Set(types), new Set([
    'higgsfield-api', 'higgsfield-mcp', 'libtv-api', 'libtv-mcp', 'images-edits'
  ]));
  for (const profile of Object.values(template.profiles)) {
    assert.ok(!Object.hasOwn(profile, 'apiKey') && !Object.hasOwn(profile, 'token'));
  }

  const personalConfig = '{ "profiles": { "studio": { "type": "higgsfield-mcp", "model": "selected-model" } }, "roles": { "character": "studio" } }\n';
  await writeFile(config, personalConfig);
  const repeated = JSON.parse(run(['setup', '--init', '--config', config], options).stdout);
  assert.equal(repeated.init, 'exists');
  assert.equal(await readFile(config, 'utf8'), personalConfig);
  assert.equal(repeated.profiles.studio.status, 'needs_host_check');
});

test('selecting an untouched sample provider does not make it ready to use', async t => {
  const cwd = await workspace(t);
  const config = path.join(cwd, 'config.json');
  run(['setup', '--init', '--config', config], { cwd });
  const template = JSON.parse(await readFile(config, 'utf8'));
  template.roles = { character: 'compatible', location: 'higgsfieldMcp' };
  await writeFile(config, JSON.stringify(template));

  const result = JSON.parse(run(['doctor', '--config', config], { cwd }).stdout);
  assert.equal(result.profiles.compatible.status, 'needs_configuration');
  assert.equal(result.profiles.higgsfieldMcp.status, 'needs_configuration');
  assert.equal(result.roles.character.status, 'needs_configuration');
  assert.equal(result.roles.location.status, 'needs_configuration');
  nextSteps(result);
});

test('doctor separates an MCP host check, a missing Key and an unverified API configuration', async t => {
  const cwd = await workspace(t);
  const config = path.join(cwd, 'config.json');
  const presentEnv = 'JUNBAO_TEST_IMAGE_KEY_' + randomUUID().replaceAll('-', '');
  const missingEnv = 'JUNBAO_TEST_MISSING_KEY_' + randomUUID().replaceAll('-', '');
  const sentinel = 'test-only-secret-' + randomUUID();
  const api = {
    type: 'images-edits',
    baseUrl: 'https://studio.example.com/v1',
    model: 'example-model',
    sizes: { '1:1': '1024x1024', '16:9': '1920x1080' }
  };
  await writeFile(config, JSON.stringify({
    profiles: {
      host: { type: 'libtv-mcp', model: 'selected-model' },
      keyMissing: { ...api, keyEnv: missingEnv },
      keyConfigured: { ...api, keyEnv: presentEnv }
    },
    roles: { character: 'host', location: 'keyMissing', prop: 'keyConfigured' }
  }));

  const { stdout, stderr } = run(['doctor', '--config', config], {
    cwd,
    env: { ...process.env, [presentEnv]: sentinel }
  });
  const result = JSON.parse(stdout);
  assert.equal(result.localAnalysis, 'ready');
  assert.equal(result.configStatus, 'loaded');
  assert.equal(result.imageGeneration, 'incomplete');
  assert.equal(result.profiles.host.status, 'needs_host_check');
  assert.equal(result.profiles.keyMissing.status, 'missing_key');
  assert.equal(result.profiles.keyMissing.keyEnv, missingEnv);
  assert.equal(result.profiles.keyConfigured.status, 'configured_unverified');
  assert.equal(result.roles.character.status, 'needs_host_check');
  assert.equal(result.roles.location.status, 'missing_key');
  assert.equal(result.roles.prop.status, 'configured_unverified');
  nextSteps(result);
  assert.equal((stdout + stderr).includes(sentinel), false, 'diagnostics must not print credential values');
});

test('malformed user configuration leaves setup guidance available', async t => {
  const cwd = await workspace(t);
  const config = path.join(cwd, 'config.json');
  const content = '{ "private": "wrong-file-test-marker",';
  await writeFile(config, content);
  const { stdout, stderr } = run(['setup', '--config', config], { cwd });
  const result = JSON.parse(stdout);
  assert.equal(result.configStatus, 'invalid');
  assert.equal(result.localAnalysis, 'ready');
  nextSteps(result);
  assert.equal((stdout + stderr).includes('wrong-file-test-marker'), false);
  assert.equal(await readFile(config, 'utf8'), content);
});
