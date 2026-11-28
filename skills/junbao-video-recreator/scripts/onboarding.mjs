import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readJson, roles } from './core.mjs';
import { credentialsPath, defaultConfigPath, loadConfig, loadEnv, mcpTypes } from './jobs.mjs';
import { createProvider, providerKeyVariable } from './providers.mjs';

export function resolveConfigPath(file) {
  return file ? path.resolve(file) : defaultConfigPath;
}

async function initializeConfig(file) {
  const example = await readJson(new URL('../references/config.example.json', import.meta.url));
  await mkdir(path.dirname(file), { mode: 0o700, recursive: true });
  try {
    await writeFile(file, JSON.stringify({ ...example, roles: {} }, null, 2) + '\n', {
      mode: 0o600, flag: 'wx'
    });
    return 'created';
  } catch (error) {
    if (error.code === 'EEXIST') return 'exists';
    throw error;
  }
}

export function checkProfile(profile, env, envError) {
  if (!profile || typeof profile !== 'object' || typeof profile.type !== 'string') {
    return { status: 'invalid', detail: 'Choose a supported provider type.' };
  }
  const { type, model } = profile;
  const isMcp = mcpTypes.includes(type);
  if (!isMcp && !['higgsfield-api', 'libtv-api', 'images-edits'].includes(type)) {
    return { status: 'invalid', detail: 'Choose a supported provider type.' };
  }
  if (typeof model !== 'string' || !model.trim() || /^your-/i.test(model.trim())
      || (type === 'images-edits' && /^https?:\/\/[^/]+\.invalid(?:\/|$)/i.test(profile.baseUrl ?? ''))) {
    return { type, status: 'needs_configuration', detail: 'Replace the example model and endpoint with your selected provider settings.' };
  }
  if (isMcp) {
    return { type, status: 'needs_host_check', detail: 'Verify the connector, account authorization, and model in your agent host.' };
  }
  let keyEnv;
  try {
    keyEnv = providerKeyVariable(profile);
    if (envError) return { type, keyEnv, status: 'invalid', detail: envError };
    createProvider(profile, { env });
    return { type, keyEnv, status: 'configured_unverified' };
  } catch (error) {
    return { type, keyEnv, status: error.code === 'MISSING_PROVIDER_KEY' ? 'missing_key' : 'invalid', detail: error.message };
  }
}

function guidance(localAnalysis, configStatus, imageGeneration, selections) {
  const nextSteps = { zh: [], en: [] };
  const add = (zh, en) => {
    nextSteps.zh.push(zh);
    nextSteps.en.push(en);
  };
  if (localAnalysis === 'blocked') {
    add('先补齐 Node.js 22.20+、FFmpeg 和 FFprobe，再重跑 doctor。',
      'Install any missing Node.js 22.20+, FFmpeg, and FFprobe dependencies, then run doctor again.');
  }
  if (configStatus === 'missing') {
    add('要生成正式图片，先运行 setup --init 创建配置模板，再在 roles 里为人物、场景和道具选择 profile。',
      'To generate image assets, run setup --init, then assign a profile to each desired role in the config.');
  } else if (configStatus === 'invalid') {
    add('修正现有配置，或用 --config 指向另一份配置文件。修正前可以先做本地拆解。',
      'Fix the existing config or pass another file with --config. You can still analyze locally.');
  } else if (imageGeneration !== 'needs_provider_check') {
    add('根据 roles 和 profiles 的结果，补齐要用的角色映射、实际模型及接口配置，再运行 doctor。',
      'Use the roles and profiles statuses to finish assigning providers and configuring model IDs and endpoints.');
  }

  if (imageGeneration === 'needs_configuration' || selections.some(item => item.status === 'needs_host_check')) {
    add('MCP 路线：在 WorkBuddy「专家·技能·连接器」或其他宿主连接 Higgsfield／LibTV，完成账号授权，再让 Junbao 核验模型是否支持参考图和目标画幅。',
      'MCP route: connect Higgsfield or LibTV in the host, authorize the account, then have Junbao verify the model supports references and the required ratios.');
  }
  if (imageGeneration === 'needs_configuration' || selections.some(item => item.status === 'missing_key')) {
    add('API 路线：在配置文件填服务和模型，用环境变量或 credentialsPath 对应的私有文件提供 Key。不要把 Key 发到对话里。',
      'API route: configure the service and model, and supply the key via an environment variable or the private file at credentialsPath. Keep key values out of chat.');
  }
  if (selections.some(item => item.status === 'configured_unverified')) {
    add('API 参数和 Key 已能在本地读取。当前检查未联网，下次生成前仍需确认账号、模型和参考图规格。',
      'The API configuration and key are available locally. This check made no network calls; confirm account access and the selected model before generating.');
  }
  add('只想拆解视频和生成中英提示词，可以直接告诉 Junbao「只做本地拆解」，无需配置生图。',
    'For bilingual prompts and local analysis alone, ask Junbao to analyze locally; no image provider is required.');
  return nextSteps;
}

export async function checkSetup({ config: override, init = false } = {}) {
  const configPath = resolveConfigPath(override);
  const initResult = init ? await initializeConfig(configPath) : undefined;
  const [major, minor] = process.versions.node.split('.').map(Number);
  const dependencies = ['ffmpeg', 'ffprobe'].map(binary => ({
    binary, available: spawnSync(binary, ['-version'], { stdio: 'ignore', timeout: 5000 }).status === 0
  }));
  const localAnalysis = (major > 22 || (major === 22 && minor >= 20)) &&
    dependencies.every(dependency => dependency.available) ? 'ready' : 'blocked';

  let config;
  let configStatus = 'loaded';
  let configError;
  try {
    config = await loadConfig(configPath);
  } catch (error) {
    configStatus = error.code === 'ENOENT' ? 'missing' : 'invalid';
    if (configStatus === 'invalid') configError = error.message;
  }

  let env = {};
  let envError;
  if (config) {
    try {
      env = await loadEnv();
    } catch {
      envError = 'The private credentials file could not be read. On POSIX, make sure its permissions are 0600.';
    }
  }
  const profiles = Object.fromEntries(Object.entries(config?.profiles ?? {}).map(([name, profile]) =>
    [name, checkProfile(profile, env, envError)]));
  const selections = Object.fromEntries(roles.map(role => {
    const profile = config?.roles[role];
    return [role, profile ? { profile, ...profiles[profile] } : { status: 'needs_configuration' }];
  }));
  const selected = Object.values(selections);
  const imageGeneration = selected.every(item => !item.profile) ? 'needs_configuration'
    : selected.every(item => ['needs_host_check', 'configured_unverified'].includes(item.status))
      ? 'needs_provider_check'
      : 'incomplete';

  return { node: process.version, dependencies, localAnalysis, configPath, credentialsPath, configStatus,
    ...(configError ? { configError } : {}), ...(initResult ? { init: initResult } : {}),
    imageGeneration, profiles, roles: selections,
    nextSteps: guidance(localAnalysis, configStatus, imageGeneration, selected) };
}
