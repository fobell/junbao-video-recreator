import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as video from './video.mjs';
import { assetRequest, atomicWrite, buildRun, loadAsset, loadCatalog, localFile, readJson, renderPrompt } from './core.mjs';
import { approvedFiles, generateAsset, loadConfig, loadEnv, mcpTypes, readJob, recordMcp, reserveMcp, reviewAsset, retryAsset } from './jobs.mjs';
import { createProvider } from './providers.mjs';
import { zip } from './archive.mjs';

const usage = [
  'junbao-video-recreator',
  '  doctor [--config FILE]',
  '  prepare VIDEO --run DIR',
  '  capture --run DIR --at MILLISECONDS',
  '  build --run DIR [--segment 15|30] [--scene-aspect 16:9|21:9]',
  '  requests --run DIR',
  '  generate --run DIR --config FILE [--asset ID]',
  '  reserve --run DIR --asset ID --provider higgsfield-mcp|libtv-mcp',
  '  record --run DIR --asset ID [--job ID] [--image FILE|--url URL] [--failure REASON] [--model ID]',
  '  review --run DIR --asset ID --pass|--fail REASON',
  '  retry --run DIR --asset ID',
  '  package --run DIR [--out ZIP]'
].join('\n');

const definitions = {
  doctor: ['config'], prepare: ['run'], capture: ['run', 'at'], build: ['run', 'segment', 'scene-aspect'],
  requests: ['run'], generate: ['run', 'config', 'asset'],
  reserve: ['run', 'asset', 'provider'], record: ['run', 'asset', 'job', 'image', 'url', 'failure', 'model'],
  review: ['run', 'asset', 'pass', 'fail'], retry: ['run', 'asset'], package: ['run', 'out']
};

function argsFor(command, args) {
  const options = {};
  const positional = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const option = arg.slice(2);
    if (!definitions[command].includes(option) || Object.hasOwn(options, option)) {
      throw new Error('Unexpected or duplicate option ' + arg + '.');
    }
    if (option === 'pass') options[option] = true;
    else {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error('Missing value for ' + arg + '.');
      options[option] = value;
    }
  }
  if (positional.length !== (command === 'prepare' ? 1 : 0)) throw new Error('Unexpected positional arguments.');
  return { options, positional };
}

function option(options, key) {
  if (typeof options[key] !== 'string' || !options[key]) throw new Error('Provide --' + key + '.');
  return options[key];
}

async function doctor(options) {
  const dependencies = ['ffmpeg', 'ffprobe'].map(binary => ({
    binary, available: spawnSync(binary, ['-version'], { stdio: 'ignore' }).status === 0
  }));
  const profileResults = {};
  if (options.config) {
    const config = await loadConfig(options.config);
    const env = await loadEnv();
    for (const [name, profile] of Object.entries(config.profiles)) {
      if (mcpTypes.includes(profile.type)) profileResults[name] = 'connect in host and verify chosen model';
      else {
        try {
          createProvider(profile, { env });
          profileResults[name] = 'configuration available; connection unverified';
        } catch (error) {
          profileResults[name] = error.message;
        }
      }
    }
  }
  if (dependencies.some(dependency => !dependency.available)) process.exitCode = 1;
  return { node: process.version, dependencies, profiles: profileResults };
}

async function packageRun(run, destination) {
  const catalog = await loadCatalog(run);
  const { segments, segmentSeconds } = await readJson(path.join(run, 'segments.json'));
  const { ready, missing } = await approvedFiles(run, catalog);
  const assets = catalog.assets.map(asset => {
    const { evidence, ...fields } = asset;
    return { ...fields, evidence: evidence.map(({ atMs }) => atMs), file: ready.get(asset.id) ?? null };
  });
  const manifest = { version: 1, complete: !missing.length, durationMs: catalog.durationMs, segmentSeconds,
    assets, segments: segments.map(({ id, startMs, endMs, assets: ids }) => ({
      id, startMs, endMs, assets: ids,
      upload: ids.filter(assetId => ready.has(assetId)).map(assetId => ({ id: assetId, file: ready.get(assetId) }))
    })) };
  const entries = [['manifest.json', JSON.stringify(manifest, null, 2) + '\n'],
    ['missing.json', JSON.stringify(missing, null, 2) + '\n']];
  for (const segment of segments) {
    for (const language of ['zh', 'en']) {
      entries.push(['prompts/' + segment.id + '.' + language + '.md', renderPrompt(catalog, segment, ready, language)]);
    }
  }
  for (const filename of ready.values()) entries.push([filename, await readFile(localFile(run, filename))]);
  const output = destination ? path.resolve(destination) : path.join(run, 'junbao-delivery.zip');
  if (path.extname(output).toLowerCase() !== '.zip') throw new Error('The delivery output must end in .zip.');
  await atomicWrite(output, zip(entries));
  return { path: output, ready: ready.size, missing: missing.length, segments: segments.length };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || ['help', '--help', '-h'].includes(command)) {
    console.log(usage);
    return;
  }
  if (!Object.hasOwn(definitions, command)) throw new Error('Unknown command. Run with --help.');
  const { options, positional } = argsFor(command, rest);
  if (command === 'doctor') return doctor(options);
  const run = path.resolve(option(options, 'run'));
  if (command === 'prepare') return video.prepareVideo({ input: positional[0], runDir: run });
  if (command === 'capture') return video.captureEvidence({ runDir: run, atMs: Number(option(options, 'at')) });
  if (command === 'build') return buildRun(run, {
    segment: options.segment ? Number(options.segment) : 15, sceneAspect: options['scene-aspect']
  });
  if (command === 'package') return packageRun(run, options.out);
  if (command === 'requests') {
    const catalog = await loadCatalog(run);
    return Promise.all(catalog.assets.map(async asset => ({
      ...assetRequest(run, asset), job: await readJob(run, asset.id)
    })));
  }
  if (command === 'generate') {
    const config = await loadConfig(option(options, 'config'));
    const env = await loadEnv();
    const assets = options.asset ? [await loadAsset(run, options.asset)] : (await loadCatalog(run)).assets;
    const results = [];
    for (const asset of assets) {
      const name = config.roles[asset.type];
      const profile = config.profiles[name];
      if (!profile || mcpTypes.includes(profile.type)) {
        results.push({ assetId: asset.id, state: profile ? 'use-host-mcp' : 'provider-not-configured', profile: name });
        continue;
      }
      try {
        results.push(await generateAsset(run, asset, name, profile, createProvider(profile, { env })));
      } catch (error) {
        results.push({ assetId: asset.id, state: 'error', detail: error.message });
        process.exitCode = 1;
      }
    }
    return results;
  }
  const asset = await loadAsset(run, option(options, 'asset'));
  if (command === 'reserve') return reserveMcp(run, asset, option(options, 'provider'));
  if (command === 'record') {
    if ([options.image, options.url, options.failure].filter(Boolean).length > 1) {
      throw new Error('Choose an image, URL, or failure.');
    }
    return recordMcp(run, asset, { imageFile: options.image, url: options.url,
      failure: options.failure, jobId: options.job, model: options.model });
  }
  if (command === 'review') {
    if (Boolean(options.pass) === Boolean(options.fail)) throw new Error('Choose --pass or --fail REASON.');
    return reviewAsset(run, asset, { pass: options.pass, failure: options.fail });
  }
  if (command === 'retry') return retryAsset(run, asset);
}

try {
  const result = await main();
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
