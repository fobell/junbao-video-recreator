import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as video from './video.mjs';
import { assetRequest, atomicWrite, buildRun, loadAsset, loadCatalog, localFile, readJson, readOptionalJson, renderPrompt } from './core.mjs';
import { approvedFiles, generateAsset, loadConfig, loadEnv, mcpTypes, readJob, recordMcp, reserveMcp, reviewAsset, retryAsset } from './jobs.mjs';
import { createProvider } from './providers.mjs';
import { zip } from './archive.mjs';
import { checkProfile, checkSetup, resolveConfigPath } from './onboarding.mjs';
import { assembleVideo, extractMedia, importTimelineVideo } from './media.mjs';
import {
  approveProduction, completedClips, credits, previewProduction, productionBinding, productionReport,
  recordUsage, recordVideo, reserveVideo, retryVideo, stageProduction,
  recordMusic, renderRecreationPrompt, reserveMusic, retryMusic
} from './production.mjs';
import { generationUnits, loadRecreation, prepareRecreation } from './recreation.mjs';

const usage = [
  'junbao-video-recreator',
  '  doctor [--config FILE]',
  '  setup [--init] [--config FILE]',
  '  prepare VIDEO --run DIR',
  '  capture --run DIR --at MILLISECONDS',
  '  build --run DIR [--segment 15|30] [--scene-aspect 16:9|21:9]',
  '        [--style auto|photographic|anime|cartoon3d] [--include-optional] [--select-asset ID,ID]',
  '  extract-media VIDEO --run DIR [--no-stems] [--no-asr] [--no-ocr] [--language LANG]',
  '  recreation-units --run DIR',
  '  prepare-recreation VIDEO --run DIR --audio original|vocals|custom|generated|none',
  '        [--motion storyboard|depth] [--audio-file FILE] [--reviewed-lyrics FILE] [--action-cues FILE]',
  '        [--depth FILE] [--depth-start MS] [--depth-units ID,ID] [--music-brief FILE]',
  '  requests --run DIR',
  '  generate --run DIR [--config FILE] [--asset ID]',
  '  plan --run DIR --stage images|videos|music',
  '  stage --run DIR --stage images|videos|music --draft FILE',
  '  approve --run DIR --stage images|videos|music --plan ID --credits N',
  '  reserve --run DIR --asset ID --provider higgsfield-mcp|libtv-mcp [--plan ID] [--observed --job ID]',
  '  record --run DIR --asset ID [--job ID] [--image FILE|--url URL|--failure REASON] [--model ID] [--actual-credits N]',
  '  review --run DIR --asset ID --pass|--fail REASON',
  '  retry --run DIR --asset ID',
  '  reserve-video --run DIR --segment ID --plan ID [--observed --job ID]',
  '  record-video --run DIR --segment ID --job ID [--file FILE|--failure REASON] [--actual-credits N]',
  '  retry-video --run DIR --segment ID',
  '  reserve-music --run DIR --plan ID [--observed --job ID]',
  '  record-music --run DIR --job ID [--file FILE|--failure REASON] [--actual-credits N]',
  '  retry-music --run DIR',
  '  assemble VIDEO --run DIR [--clips FILE] [--timeline-export MP4] [--out MP4]',
  '  usage --run DIR [--workbuddy-credits N] [--workbuddy-ms N] [--libtv-queue-ms N] [--libtv-generation-ms N]',
  '  package --run DIR [--out ZIP]'
].join('\n');

const definitions = {
  doctor: ['config'], setup: ['config', 'init'], prepare: ['run'], capture: ['run', 'at'],
  build: ['run', 'segment', 'scene-aspect', 'style', 'include-optional', 'select-asset'],
  'extract-media': ['run', 'no-stems', 'no-asr', 'no-ocr', 'language'],
  'recreation-units': ['run'],
  'prepare-recreation': ['run', 'motion', 'audio', 'audio-file', 'reviewed-lyrics', 'action-cues',
    'depth', 'depth-start', 'depth-units', 'music-brief'],
  requests: ['run'], generate: ['run', 'config', 'asset'],
  plan: ['run', 'stage'], stage: ['run', 'stage', 'draft'], approve: ['run', 'stage', 'plan', 'credits'],
  reserve: ['run', 'asset', 'provider', 'plan', 'observed', 'job'],
  record: ['run', 'asset', 'job', 'image', 'url', 'failure', 'model', 'actual-credits'],
  review: ['run', 'asset', 'pass', 'fail'], retry: ['run', 'asset'],
  'reserve-video': ['run', 'segment', 'plan', 'observed', 'job'],
  'record-video': ['run', 'segment', 'job', 'file', 'failure', 'actual-credits'],
  'retry-video': ['run', 'segment'],
  'reserve-music': ['run', 'plan', 'observed', 'job'],
  'record-music': ['run', 'job', 'file', 'failure', 'actual-credits'], 'retry-music': ['run'],
  assemble: ['run', 'out', 'timeline-export', 'clips'],
  usage: ['run', 'workbuddy-credits', 'workbuddy-ms', 'libtv-queue-ms', 'libtv-generation-ms'],
  package: ['run', 'out']
};
const flags = new Set(['init', 'pass', 'include-optional', 'no-stems', 'no-asr', 'no-ocr', 'observed']);
const sourceCommands = new Set(['prepare', 'extract-media', 'prepare-recreation', 'assemble']);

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
    if (flags.has(option)) options[option] = true;
    else {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error('Missing value for ' + arg + '.');
      options[option] = value;
    }
  }
  if (positional.length !== (sourceCommands.has(command) ? 1 : 0)) throw new Error('Unexpected positional arguments.');
  return { options, positional };
}

function option(options, key) {
  if (typeof options[key] !== 'string' || !options[key]) throw new Error('Provide --' + key + '.');
  return options[key];
}

function observedJob(options) {
  if (Boolean(options.observed) !== Boolean(options.job)) {
    throw new Error('Use --observed --job ID together for an already-submitted canvas job.');
  }
  return options.job;
}

function usageFields(options) {
  const fields = {};
  if (options['workbuddy-credits'] !== undefined) fields.workbuddyCredits = credits(options['workbuddy-credits']);
  for (const [flag, key] of Object.entries({
    'workbuddy-ms': 'workbuddyMs', 'libtv-queue-ms': 'libtvQueueMs', 'libtv-generation-ms': 'libtvGenerationMs'
  })) {
    if (options[flag] === undefined) continue;
    const amount = Number(options[flag]);
    if (!/^\d+$/.test(options[flag]) || !Number.isSafeInteger(amount)) throw new Error('Invalid --' + flag + '.');
    fields[key] = amount;
  }
  return fields;
}

async function packageRun(run, destination) {
  const catalog = await loadCatalog(run);
  const { segments, segmentSeconds } = await readJson(path.join(run, 'segments.json'));
  const { ready, missing } = await approvedFiles(run, catalog);
  const recreation = await loadRecreation(run);
  const shots = recreation?.units ?? segments;
  const assets = catalog.assets.map(asset => {
    const { evidence, ...fields } = asset;
    return { ...fields, evidence: evidence.map(({ atMs }) => atMs), file: ready.get(asset.id) ?? null };
  });
  const reports = {};
  for (const name of ['media', 'assembly', ...(recreation ? ['motion', 'soundtrack'] : [])]) {
    const report = await readOptionalJson(path.join(run, name + '.json'));
    if (report) reports[name] = report;
  }
  if (recreation) {
    reports.recreation = recreation;
    if (reports.assembly && reports.assembly.recreationRevision !== recreation.revision) delete reports.assembly;
    // The raw mix and unsliced stems belong to source evidence. The soundtrack report supplies
    // the delivered, aligned versions.
    if (reports.media) {
      reports.media = { ...reports.media,
        audio: { ...reports.media.audio, path: undefined },
        stems: { ...reports.media.stems, vocals: undefined, accompaniment: undefined },
        artifacts: reports.media.artifacts.filter(a => !['original-audio', 'vocals', 'accompaniment'].includes(a.kind)) };
    }
  }
  const manifest = { version: recreation ? 3 : 2, complete: !missing.length, videoComplete: Boolean(reports.assembly),
    durationMs: catalog.durationMs, segmentSeconds,
    sourceRanges: catalog.sourceRanges, excludedSourceRanges: catalog.excludedSourceRanges,
    production: 'production.json', ...(reports.media ? { media: 'media.json' } : {}),
    ...(reports.assembly ? { assembly: 'assembly.json' } : {}),
    ...(recreation ? { recreation: 'recreation.json', motion: 'motion.json', soundtrack: 'soundtrack.json' } : {}),
    assets, segments: shots.map(({ id, startMs, endMs, assets: ids }) => ({
      id, startMs, endMs, assets: ids,
      upload: ids.filter(assetId => ready.has(assetId)).map(assetId => ({ id: assetId, file: ready.get(assetId) }))
    })) };
  const entries = [['manifest.json', JSON.stringify(manifest, null, 2) + '\n'],
    ['missing.json', JSON.stringify(missing, null, 2) + '\n'],
    ['production.json', JSON.stringify(await productionReport(run), null, 2) + '\n']];
  const bundled = new Set();
  for (const [name, report] of Object.entries(reports)) {
    entries.push([name + '.json', JSON.stringify(report, null, 2) + '\n']);
    for (const artifact of report.artifacts ?? []) {
      if (bundled.has(artifact.path)) continue;
      bundled.add(artifact.path);
      entries.push([artifact.path, await readFile(localFile(run, artifact.path))]);
    }
  }
  for (const segment of shots) {
    for (const language of ['zh', 'en']) {
      const prompt = recreation
        ? renderRecreationPrompt(catalog, segment, ready, language, { soundtrack: recreation.soundtrack })
        : renderPrompt(catalog, segment, ready, language);
      entries.push(['prompts/' + segment.id + '.' + language + '.md', prompt]);
    }
  }
  for (const filename of ready.values()) entries.push([filename, await readFile(localFile(run, filename))]);
  const output = destination ? path.resolve(destination) : path.join(run, 'junbao-delivery.zip');
  if (path.extname(output).toLowerCase() !== '.zip') throw new Error('The delivery output must end in .zip.');
  await atomicWrite(output, zip(entries));
  return { path: output, ready: ready.size, missing: missing.length, segments: shots.length,
    videoComplete: manifest.videoComplete };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || ['help', '--help', '-h'].includes(command)) {
    console.log(usage);
    return;
  }
  if (!Object.hasOwn(definitions, command)) throw new Error('Unknown command. Run with --help.');
  const { options, positional } = argsFor(command, rest);
  if (command === 'doctor' || command === 'setup') {
    const report = await checkSetup(options);
    if (report.localAnalysis === 'blocked') process.exitCode = 1;
    return report;
  }
  const run = path.resolve(option(options, 'run'));
  if (command === 'prepare') {
    const start = Date.now();
    const prepared = await video.prepareVideo({ input: positional[0], runDir: run });
    await recordUsage(run, { localPrepareMs: Date.now() - start });
    return prepared;
  }
  if (command === 'extract-media') {
    const start = Date.now();
    const result = await extractMedia({ input: positional[0], runDir: run, stems: !options['no-stems'],
      asr: !options['no-asr'], ocr: !options['no-ocr'], language: options.language });
    await recordUsage(run, { localMediaMs: Date.now() - start });
    return result;
  }
  if (command === 'capture') return video.captureEvidence({ runDir: run, atMs: Number(option(options, 'at')) });
  if (command === 'build') return buildRun(run, {
    segment: options.segment ? Number(options.segment) : 15, sceneAspect: options['scene-aspect'],
    style: options.style, includeOptional: options['include-optional'],
    selectAssets: options['select-asset']?.split(',')
  });
  if (command === 'recreation-units') {
    const { durationMs, units } = await generationUnits(run);
    return { durationMs, units: units.map(({ shots, ...unit }) => ({ ...unit, visual: shots[0].visual })) };
  }
  if (command === 'prepare-recreation') {
    const motionMode = options.motion ?? 'storyboard';
    if (!['storyboard', 'depth'].includes(motionMode)) throw new Error('Choose storyboard or depth motion.');
    const depthStartMs = options['depth-start'] === undefined ? 0 : Number(options['depth-start']);
    if (!Number.isSafeInteger(depthStartMs) || depthStartMs < 0) throw new Error('Depth start must be nonnegative milliseconds.');
    return prepareRecreation(run, positional[0], { motionMode, depthStartMs, depthFile: options.depth,
      depthShots: options['depth-units']?.split(','), actionCues: options['action-cues'], audioMode: option(options, 'audio'),
      audioFile: options['audio-file'], lyricsFile: options['reviewed-lyrics'], musicBrief: options['music-brief'] });
  }
  if (command === 'package') return packageRun(run, options.out);
  if ((['plan', 'stage', 'approve'].includes(command) && options.stage !== 'images') ||
      ['reserve-video', 'reserve-music'].includes(command)) await loadRecreation(run);
  if (command === 'plan') return previewProduction(run, option(options, 'stage'));
  if (command === 'stage') return stageProduction(run, option(options, 'stage'), await readJson(option(options, 'draft')));
  if (command === 'approve') return approveProduction(run, option(options, 'stage'), option(options, 'plan'), option(options, 'credits'));
  if (command === 'reserve-video') return reserveVideo(run, option(options, 'segment'), {
    planId: option(options, 'plan'), observedJob: observedJob(options)
  });
  if (command === 'record-video') {
    if (options.file && options.failure) throw new Error('Choose a video file or a failure.');
    return recordVideo(run, option(options, 'segment'), { jobId: option(options, 'job'), file: options.file,
      failure: options.failure, actualCredits: options['actual-credits'] });
  }
  if (command === 'retry-video') return retryVideo(run, option(options, 'segment'));
  if (command === 'reserve-music') return reserveMusic(run, 'bgm', {
    planId: option(options, 'plan'), observedJob: observedJob(options)
  });
  if (command === 'record-music') {
    if (options.file && options.failure) throw new Error('Choose an audio file or a failure.');
    return recordMusic(run, 'bgm', { jobId: option(options, 'job'), file: options.file,
      failure: options.failure, actualCredits: options['actual-credits'] });
  }
  if (command === 'retry-music') return retryMusic(run, 'bgm');
  if (command === 'assemble') {
    const recreation = await loadRecreation(run);
    if (recreation?.status === 'pending-music') throw new Error('The chosen music is still pending.');
    const clips = options.clips ? await readJson(options.clips) : await completedClips(run);
    const expected = recreation?.units ?? (await readJson(path.join(run, 'segments.json'))).segments;
    if (!Array.isArray(clips) || clips.length !== expected.length || clips.some((clip, index) =>
      clip?.startMs !== expected[index].startMs || clip?.endMs !== expected[index].endMs)) {
      throw new Error('The local clips must exactly match the prepared timeline in order.');
    }
    const soundtrack = recreation ? await readJson(path.join(run, 'soundtrack.json')) : undefined;
    const assembly = { input: positional[0], runDir: run, clips, output: options.out, soundtrack };
    const result = await (options['timeline-export']
      ? importTimelineVideo({ ...assembly, exportFile: options['timeline-export'] })
      : assembleVideo(assembly));
    if (recreation) {
      result.recreationRevision = recreation.revision;
      await atomicWrite(path.join(run, 'assembly.json'), JSON.stringify(result, null, 2) + '\n');
    }
    return result;
  }
  if (command === 'usage') return recordUsage(run, usageFields(options));
  if (command === 'requests') {
    const catalog = await loadCatalog(run);
    return Promise.all(catalog.assets.map(async asset => ({
      ...assetRequest(run, asset), job: await readJob(run, asset.id)
    })));
  }
  if (command === 'generate') {
    const file = resolveConfigPath(options.config);
    const config = await loadConfig(file).catch(error => {
      if (error.code === 'ENOENT') {
        throw new Error('No provider config at ' + file + '. Run setup --init, or pass --config FILE.');
      }
      throw error;
    });
    const env = await loadEnv();
    const assets = options.asset ? [await loadAsset(run, options.asset)] :
      (await loadCatalog(run)).assets.filter(asset => asset.selected !== false && !asset.needsReference);
    const results = [];
    for (const asset of assets) {
      const name = config.roles[asset.type];
      if (!name) {
        results.push({ assetId: asset.id, state: 'provider-not-configured' });
        continue;
      }
      const profile = config.profiles[name];
      const readiness = checkProfile(profile, env);
      if (readiness.status !== 'configured_unverified') {
        const hostMcp = readiness.status === 'needs_host_check' && mcpTypes.includes(profile?.type);
        results.push({ assetId: asset.id, profile: name,
          state: hostMcp ? 'use-host-mcp' : readiness.status, detail: readiness.detail });
        if (!hostMcp) process.exitCode = 1;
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
  if (command === 'reserve') {
    const provider = option(options, 'provider');
    const observed = observedJob(options);
    if (observed && provider !== 'libtv-mcp') throw new Error('Canvas job adoption requires libtv-mcp.');
    return reserveMcp(run, asset, provider, {
      observedJob: observed,
      authorize: options.plan ? previous => productionBinding(run, 'images', {
        id: asset.id, planId: options.plan, observedJob: observed, previous
      }) : undefined
    });
  }
  if (command === 'record') {
    if ([options.image, options.url, options.failure].filter(Boolean).length > 1) {
      throw new Error('Choose an image, URL, or failure.');
    }
    return recordMcp(run, asset, { imageFile: options.image, url: options.url,
      failure: options.failure, jobId: options.job, model: options.model,
      actualCredits: options['actual-credits'] === undefined ? undefined : credits(options['actual-credits']) });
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
