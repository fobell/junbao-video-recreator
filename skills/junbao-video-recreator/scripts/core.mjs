import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const roles = ['character', 'location', 'prop'];
export const directories = { character: 'characters', location: 'locations', prop: 'props' };
const styles = {
  auto: {
    zh: '沿用原画的媒介、笔触、材质、造型和色彩。',
    en: 'Keep the visual medium, texture, stylization and palette of the source references.'
  },
  photographic: {
    zh: '使用摄影级表现和自然纹理，保留参考画面的色彩和光线。',
    en: 'Use photographic rendering and natural textures while preserving the reference color and lighting.'
  },
  anime: {
    zh: '使用二维动画表现，保留参考画面的设计与配色，有原画线条和上色依据时沿用。',
    en: 'Use 2D anime rendering. Keep the reference design and colors, and follow any visible linework and shading.'
  },
  cartoon3d: {
    zh: '使用三维卡通渲染，保留参考画面的比例、颜色和材质特征。',
    en: 'Use stylized 3D cartoon rendering with the reference proportions, colors and materials.'
  },
  'cinematic-cg': {
    zh: '保留原片的写实电影级 CG、人物比例、细腻材质、柔和景深和调色。保留原片实有的幻想元素与布景。',
    en: 'Match the source’s cinematic CG, realistic proportions, fine materials, soft depth of field, and color grade. Preserve the fantasy elements and set design visible in the reference.'
  }
};
const referenceLimits = { character: 3, location: 2, prop: 2 };
const focusKinds = new Set(['subject', 'detail', 'transformation', 'interaction']);
const cinemaFields = ['environment', 'composition', 'lighting', 'performance', 'style', 'constraints'];

export function assertId(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(value)) {
    throw new Error('IDs must contain 1–100 lowercase letters, digits or hyphens.');
  }
  return value;
}

export function localFile(root, relative) {
  if (typeof relative !== 'string' || path.isAbsolute(relative)) {
    throw new Error('Expected a run-relative file path.');
  }
  const target = path.resolve(root, relative);
  const within = path.relative(path.resolve(root), target);
  if (!within || within.startsWith('..' + path.sep) || within === '..' || path.isAbsolute(within)) {
    throw new Error('A run file path escapes its directory.');
  }
  return target;
}

export async function readJson(file) {
  const raw = await readFile(file, 'utf8');
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON file: ' + file);
  }
}

export async function readOptionalJson(file) {
  try {
    return await readJson(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function atomicWrite(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = file + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, value, { mode: 0o600 });
  await rename(temporary, file);
}

export const writeJson = (file, value) => atomicWrite(file, JSON.stringify(value, null, 2) + '\n');

function bilingual(value, label) {
  for (const language of ['zh', 'en']) {
    if (typeof value?.[language] !== 'string' || !value[language].trim()) {
      throw new Error(label + ' requires nonempty zh and en text.');
    }
  }
  return { zh: value.zh.trim(), en: value.en.trim() };
}

function sourceTime(value, durationMs, label) {
  if (!Number.isInteger(value) || value < 0 || value > durationMs) {
    throw new Error(label + ' has an invalid slice-local timestamp.');
  }
  return value;
}

function cinematographyFor(entry) {
  if (entry === undefined) return {};
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
      Object.keys(entry).some(key => !cinemaFields.includes(key))) {
    throw new Error('Shot cinematography accepts environment, composition, lighting, performance, style and constraints.');
  }
  return Object.fromEntries(cinemaFields.filter(field => Object.hasOwn(entry, field))
    .map(field => [field, bilingual(entry[field], 'Shot cinematography ' + field)]));
}

function appearanceLine(asset, language) {
  const text = asset.appearance[language];
  switch (asset.type) {
    case 'character':
      return language === 'zh'
        ? '生成同一角色与同一套服装的一张横向三视图，浅灰背景，三栏等宽。左栏正脸特写，是唯一露脸的栏。中栏仅从颈根到鞋底的正面身体，完整头部和下巴必须在画面外。右栏从后脑到鞋底的完整纯背面，禁止回头或露脸。保持发型、体型、服装和辨识特征一致。无文字。角色参考：' + text
        : 'Create one landscape character reference with three equal ' + (asset.style ? '' : 'photographic ') + 'panels on plain light gray. Left: frontal face close-up, the only visible face. Center: frontal body from base of neck to soles, with the entire head and chin outside the panel. Right: full back view from back of head to soles, no turn or visible face. Preserve the same identity, hair, build, outfit and distinguishing features. No text. Character reference: ' + text;
    case 'location':
      if (asset.style) {
        return language === 'zh'
          ? '生成无人场景图，保持原镜头的视角、透视、景深和主体空间比例。保留可见建筑、地形、固定陈设、材质、时间和光线。补画限于匹配画幅所需的周边，沿用已有空间线索。场景参考：' + text
          : 'Create an empty location plate from the source camera viewpoint. Preserve its perspective, depth, layout, fixtures, materials, time and lighting. Extend only the edges required by the requested frame using visible spatial cues. Location reference: ' + text;
      }
      return language === 'zh'
        ? '生成无人场景图。保留来源的建筑、地形、固定陈设、材质、时间与光线。必要时合理补画画外空间。无文字。场景参考：' + text
        : 'Create an empty environment plate preserving the source layout, architecture, terrain, fixtures, materials, time and light. Extend only the missing surroundings when needed. No text. Location reference: ' + text;
    case 'prop':
      return language === 'zh'
        ? '生成正方形单品图，整件道具居中、轮廓完整、背景简洁中性。保留原片形状、颜色、材质和关键结构。无手、无杂物、无新增文字。道具参考：' + text
        : 'Create a square, centered, isolated prop on a plain neutral background. Keep its full silhouette, shape, color, material and distinctive construction. No hands, clutter or invented text. Prop reference: ' + text;
  }
}

async function evidenceFor(runDir, slice, entry) {
  const ranked = entry.evidence !== undefined;
  const references = ranked ? entry.evidence : entry.evidenceMs;
  if (!Array.isArray(references) || !references.length) {
    throw new Error(entry.id + ' needs at least one source timestamp.');
  }
  const evidence = [];
  for (const reference of references) {
    const atMs = sourceTime(ranked ? reference?.atMs : reference, slice.durationMs, entry.id) + slice.startMs;
    const rank = ranked ? reference.rank : undefined;
    if (rank !== undefined && (!Number.isSafeInteger(rank) || rank < 0)) {
      throw new Error(entry.id + ' has an invalid evidence rank.');
    }
    const frame = ranked ? slice.evidence.find(item => item.atMs === atMs)
      : slice.evidence.reduce((nearest, next) =>
        !nearest || Math.abs(next.atMs - atMs) < Math.abs(nearest.atMs - atMs) ? next : nearest, null);
    if (!frame) {
      throw new Error('No extracted frame for ' + entry.id + ' in slice ' + slice.id +
        '. Capture the frame and use its reported timestamp.');
    }
    if (!(await stat(localFile(runDir, frame.path))).isFile()) throw new Error('Evidence must be a file.');
    addEvidence(evidence, { atMs: frame.atMs, path: frame.path, requestedMs: atMs, rank });
  }
  return evidence;
}

function addEvidence(evidence, frame) {
  const previous = evidence.find(item => item.path === frame.path);
  if (!previous) evidence.push(frame);
  else if (frame.rank !== undefined && frame.rank < (previous.rank ?? Infinity)) previous.rank = frame.rank;
}

async function shotFocus(runDir, slice, entry, startMs, endMs) {
  if (entry === undefined) return [];
  if (!Array.isArray(entry)) throw new Error('Shot focus must be an array.');
  return Promise.all(entry.map(async observation => {
    const id = assertId(observation?.assetId);
    if (!focusKinds.has(observation.kind)) throw new Error('Choose subject, detail, transformation or interaction for shot focus.');
    if (!Array.isArray(observation.evidenceMs) || !observation.evidenceMs.length) {
      throw new Error('Capture at least one exact in-shot frame for focal asset ' + id + '.');
    }
    const times = [...new Set(observation.evidenceMs)];
    const evidence = await evidenceFor(runDir, slice, {
      id,
      evidence: times.map(atMs => ({ atMs }))
    });
    if (evidence.some(frame => frame.atMs < startMs || frame.atMs >= endMs)) {
      throw new Error('Evidence for focal asset ' + id + ' must be inside this shot.');
    }
    return { assetId: id, kind: observation.kind, state: bilingual(observation.state, 'Focal asset ' + id + ' state'),
      evidenceMs: evidence.map(frame => frame.atMs), evidence };
  }));
}

function sameBilingual(first, second) {
  return first?.zh === second?.zh && first?.en === second?.en;
}

function combineAsset(target, source) {
  if (target.type !== source.type || target.entityId !== source.entityId ||
      (target.variantId && source.variantId && target.variantId !== source.variantId)) {
    throw new Error(source.id + ' has conflicting identity, type or appearance variant.');
  }
  if (target.style !== 'auto' && source.style !== 'auto' && target.style !== source.style) {
    throw new Error(source.id + ' has conflicting styles. Use different appearance variants for different renderings.');
  }
  if (target.style === 'auto') target.style = source.style;
  if (target.identity && source.identity && !sameBilingual(target.identity, source.identity)) {
    throw new Error(source.id + ' needs the same identity lock wherever that character appears.');
  }
  target.identity ??= source.identity;
  target.variantId ??= source.variantId;
  target.required ||= source.required;
  target.needsReview &&= source.needsReview;
  for (const frame of source.evidence) addEvidence(target.evidence, frame);
  target.inferred = [...new Set([...target.inferred, ...source.inferred])];
}

const jobPriority = { ready: 5, review: 4, submitted: 3, submitting: 2, retry: 1, failed: 1 };

async function canonicalAssets(runDir, assets) {
  const groups = new Map();
  for (const asset of assets.values()) {
    const variant = asset.variantId ?? (asset.type === 'character' ? asset.id : 'default');
    const key = [asset.type, asset.entityId, variant].join(':');
    const group = groups.get(key) ?? [];
    group.push(asset);
    groups.set(key, group);
  }
  const canonical = [];
  const aliases = new Map();
  for (const group of groups.values()) {
    let asset = group[0];
    if (group.length > 1) {
      const jobs = await Promise.all(group.map(item => readOptionalJson(path.join(runDir, 'jobs', item.id + '.json'))));
      let priority = 0;
      for (const [index, job] of jobs.entries()) {
        const rank = jobPriority[job?.state] ?? (job ? 1 : 0);
        if (rank > priority) {
          asset = group[index];
          priority = rank;
        }
      }
    }
    asset.aliases = [];
    for (const item of group) {
      aliases.set(item.id, asset.id);
      if (item !== asset) {
        asset.aliases.push(item.id);
        combineAsset(asset, item);
      }
    }
    canonical.push(asset);
  }
  return { canonical, aliases };
}

function sourceRanges(shots) {
  const ranges = [];
  for (const { startMs, endMs } of shots) {
    const prior = ranges.at(-1);
    if (prior?.endMs === startMs) prior.endMs = endMs;
    else ranges.push({ startMs, endMs });
  }
  return ranges;
}

function addReason(asset, reason) {
  asset.required = true;
  asset.requiredReasons = [...new Set([...(asset.requiredReasons ?? []), reason])];
}

function lockIdentities(assets) {
  const identities = new Map();
  for (const asset of assets.filter(asset => asset.type === 'character' && asset.identity)) {
    const existing = identities.get(asset.entityId);
    if (existing && !sameBilingual(existing, asset.identity)) {
      throw new Error(asset.id + ' needs the same identity lock across costume variants.');
    }
    identities.set(asset.entityId, asset.identity);
  }
  for (const asset of assets.filter(asset => asset.type === 'character')) {
    if (identities.has(asset.entityId)) asset.identity = identities.get(asset.entityId);
  }
}

function resolveShotAssets(shots, canonical, aliases) {
  const byId = new Map(canonical.map(asset => [asset.id, asset]));
  const seen = new Set();
  const counts = new Map();
  const resolve = id => {
    const asset = byId.get(aliases.get(id));
    if (!asset) throw new Error('A shot references an unknown asset: ' + id);
    return asset;
  };
  let previous = new Set();
  for (const shot of shots) {
    const speakers = shot.speakers?.map(id => {
      const asset = resolve(id);
      if (asset.type !== 'character') throw new Error('A shot speaker must reference a character: ' + id);
      addReason(asset, 'speaking-character');
      return asset.id;
    });
    if (speakers) shot.speakers = [...new Set(speakers)];
    if (shot.focus) {
      shot.focus = shot.focus.map(({ evidence, ...focus }) => {
        const asset = resolve(focus.assetId);
        addReason(asset, 'narrative-focus');
        asset.focusStates ??= [];
        if (!asset.focusStates.some(state => sameBilingual(state, focus.state))) asset.focusStates.push(focus.state);
        asset.focusEvidence ??= [];
        for (const frame of evidence) {
          addEvidence(asset.focusEvidence, frame);
          addEvidence(asset.evidence, frame);
        }
        return { ...focus, assetId: asset.id };
      });
    }
    shot.assets = [...new Set([
      ...shot.assets.map(id => resolve(id).id), ...(speakers ?? []), ...(shot.focus ?? []).map(item => item.assetId)
    ])];
    if (!shot.continuation) previous = new Set();
    for (const id of shot.assets) {
      seen.add(id);
      if (!previous.has(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
      previous.add(id);
    }
  }
  for (const asset of canonical) {
    if (['character', 'prop'].includes(asset.type) && counts.get(asset.id) >= 2) addReason(asset, 'recurring-asset');
  }
  return seen;
}

export async function buildRun(runDir, { segment = 15, sceneAspect = '16:9',
  includeOptional = false, selectAssets = [], style: styleOverride = 'auto' } = {}) {
  if (![15, 30].includes(segment)) throw new Error('Choose 15 or 30 seconds for prompt segments.');
  if (!['16:9', '21:9'].includes(sceneAspect)) throw new Error('Choose 16:9 or 21:9 scenes.');
  if (!Object.hasOwn(styles, styleOverride)) throw new Error('Choose auto, photographic, anime, cartoon3d, or cinematic-cg style.');
  if (typeof includeOptional !== 'boolean' || !Array.isArray(selectAssets)) throw new Error('Invalid asset selection.');
  selectAssets.forEach(assertId);
  const video = await readJson(path.join(runDir, 'video.json'));
  const assets = new Map();
  const shots = [];
  const excluded = [];
  let endMs = 0;
  for (const slice of video.slices) {
    assertId(slice.id);
    if (slice.startMs !== endMs || slice.endMs <= slice.startMs || slice.durationMs !== slice.endMs - slice.startMs) {
      throw new Error('Video slices must cover the source in order.');
    }
    const analysis = await readJson(path.join(runDir, 'analysis', slice.id + '.json'));
    if (!Array.isArray(analysis.assets) || !Array.isArray(analysis.shots) || !analysis.shots.length) {
      throw new Error('Analysis ' + slice.id + ' requires assets and at least one shot.');
    }
    for (const entry of analysis.assets) {
      const id = assertId(entry.id);
      const entityId = assertId(entry.entityId ?? entry.id);
      if (!roles.includes(entry.type)) throw new Error(id + ' has an invalid asset type.');
      if (entry.identity !== undefined && entry.type !== 'character') throw new Error('Identity locks apply to characters.');
      const style = styleOverride === 'auto' ? entry.style ?? analysis.style ?? 'auto' : styleOverride;
      if (typeof style !== 'string' || !Object.hasOwn(styles, style)) throw new Error(id + ' has an invalid rendering style.');
      for (const field of ['required', 'needsReview']) {
        if (entry[field] !== undefined && typeof entry[field] !== 'boolean') {
          throw new Error(id + ' requires a boolean ' + field + ' flag.');
        }
      }
      const item = {
        id, entityId, type: entry.type, style,
        ...(entry.variantId === undefined ? {} : { variantId: assertId(entry.variantId) }),
        required: entry.required ?? true, needsReview: entry.needsReview ?? false,
        name: bilingual(entry.name, id + ' name'),
        appearance: bilingual(entry.appearance, id + ' appearance'),
        ...(entry.identity === undefined ? {} : { identity: bilingual(entry.identity, id + ' identity') }),
        aspectRatio: entry.type === 'location' ? sceneAspect : entry.type === 'prop' ? '1:1' : '16:9',
        evidence: await evidenceFor(runDir, slice, entry),
        inferred: Array.isArray(entry.inferred) ? entry.inferred.filter(value => typeof value === 'string') : []
      };
      const previous = assets.get(id);
      if (previous) combineAsset(previous, item);
      else assets.set(id, item);
    }

    let localEnd = 0;
    for (const [index, entry] of analysis.shots.entries()) {
      const start = sourceTime(entry.startMs, slice.durationMs, 'Shot start');
      const end = sourceTime(entry.endMs, slice.durationMs, 'Shot end');
      if (start !== localEnd || end <= start) throw new Error('Shots must cover slice ' + slice.id + ' without gaps or overlaps.');
      localEnd = end;
      if (entry.exclude !== undefined && typeof entry.exclude !== 'boolean') {
        throw new Error('Shot exclude must be a boolean.');
      }
      const startMs = slice.startMs + start;
      const endMs = slice.startMs + end;
      const assetIds = [...new Set(entry.assets ?? [])].map(assertId);
      if (entry.exclude) {
        excluded.push({ startMs, endMs, assets: assetIds });
        continue;
      }
      if (entry.speakers !== undefined && !Array.isArray(entry.speakers)) throw new Error('Shot speakers must be an array of character IDs.');
      const focus = await shotFocus(runDir, slice, entry.focus, startMs, endMs);
      const cinematography = cinematographyFor(entry.cinematography);
      shots.push({
        startMs, endMs,
        visual: bilingual(entry.visual, 'Shot visual'),
        action: bilingual(entry.action, 'Shot action'),
        camera: bilingual(entry.camera, 'Shot camera'),
        audio: entry.audio ? bilingual(entry.audio, 'Shot audio') : null,
        assets: assetIds,
        ...(entry.speakers === undefined ? {} : { speakers: [...new Set(entry.speakers)].map(assertId) }),
        ...(focus.length ? { focus } : {}),
        ...(Object.keys(cinematography).length ? { cinematography } : {}),
        continuation: Boolean(index === 0 && shots.at(-1)?.endMs === startMs && analysis.continuesPrevious === true)
      });
    }
    if (localEnd !== slice.durationMs) throw new Error('Analysis does not reach the end of slice ' + slice.id + '.');
    endMs = slice.endMs;
  }
  if (endMs !== video.durationMs) throw new Error('Analysis does not cover the full video.');
  if (!shots.length) throw new Error('No source shots remain after exclusions.');
  const { canonical, aliases } = await canonicalAssets(runDir, assets);
  lockIdentities(canonical);
  const shotAssets = resolveShotAssets(shots, canonical, aliases);
  const excludedIds = new Set(excluded.flatMap(shot => shot.assets).map(id => aliases.get(id)));
  const excludedSourceRanges = sourceRanges(excluded);
  const assetList = canonical.filter(asset => {
    asset.evidence = asset.evidence.filter(frame => !excludedSourceRanges.some(range =>
      frame.atMs >= range.startMs && frame.atMs < range.endMs));
    if (!shotAssets.has(asset.id)) return asset.evidence.length && !excludedIds.has(asset.id);
    if (!asset.evidence.length) throw new Error(asset.id + ' needs source evidence outside the excluded shots.');
    return true;
  });
  const retainedIds = new Set(assetList.map(asset => asset.id));
  const selected = new Set(selectAssets.map(id => {
    const canonicalId = aliases.get(id);
    if (!retainedIds.has(canonicalId)) throw new Error('Unknown or excluded asset selection: ' + id);
    return canonicalId;
  }));
  for (const asset of assetList) {
    asset.selected = asset.required || includeOptional || selected.has(asset.id);
    if (asset.style === 'auto') {
      asset.style = 'photographic';
      asset.styleFallback = true;
    }
  }
  const retainedStyles = new Set(assetList.map(asset => asset.style));
  const ranges = sourceRanges(shots);
  const catalog = {
    version: 1, workflowVersion: 4, durationMs: video.durationMs, width: video.width, height: video.height,
    ...(Number.isFinite(video.frameRate) && video.frameRate > 0 ? { frameRate: video.frameRate } : {}),
    sliceCount: video.slices.length,
    style: styleOverride === 'auto' && retainedStyles.size === 1 ? [...retainedStyles][0] : styleOverride,
    sourceRanges: ranges, excludedSourceRanges, assets: assetList, shots
  };
  const segments = segmentShots(shots, video.durationMs, segment * 1000);
  await writeJson(path.join(runDir, 'catalog.json'), catalog);
  await writeJson(path.join(runDir, 'segments.json'), { version: 1, segmentSeconds: segment,
    sourceRanges: ranges, excludedSourceRanges, segments });
  return { assetCount: assetList.length, selectedAssetCount: assetList.filter(asset => asset.selected).length,
    shotCount: shots.length, segmentCount: segments.length };
}

export function segmentShots(shots, durationMs, limitMs) {
  const segments = [];
  let position = 0;
  for (const range of sourceRanges(shots)) {
    let startMs = range.startMs;
    const rangeEnd = Math.min(range.endMs, durationMs);
    while (startMs < rangeEnd) {
      while (position < shots.length && shots[position].endMs <= startMs) position++;
      const limit = Math.min(startMs + limitMs, rangeEnd);
      let scan = position;
      let cut = startMs;
      while (scan < shots.length && shots[scan].endMs <= limit) {
        if (!shots[scan + 1]?.continuation) cut = shots[scan].endMs;
        scan++;
      }
      const endMs = cut > startMs ? cut : limit;
      const section = [];
      for (let index = position; index < shots.length && shots[index].startMs < endMs; index++) {
        const shot = shots[index];
        section.push({
          ...shot, startMs: Math.max(startMs, shot.startMs), endMs: Math.min(endMs, shot.endMs)
        });
      }
      segments.push({ id: String(segments.length + 1).padStart(3, '0'), startMs, endMs, shots: section,
        assets: [...new Set(section.flatMap(shot => shot.assets))] });
      startMs = endMs;
    }
  }
  return segments;
}

export async function loadCatalog(runDir) {
  return readJson(path.join(runDir, 'catalog.json'));
}

export async function loadAsset(runDir, id) {
  assertId(id);
  const catalog = await loadCatalog(runDir);
  const asset = catalog.assets.find(candidate => candidate.id === id || candidate.aliases?.includes(id));
  if (!asset) throw new Error('Unknown asset: ' + id);
  return asset;
}

function bestEvidence(asset) {
  // Older catalogs retain their original request so jobs logged before a rebuild can resume.
  if (!asset.style) return asset.evidence.slice(0, 4);
  const focal = new Set((asset.focusEvidence ?? []).map(frame => frame.path));
  const sorted = [...asset.evidence].sort((first, second) =>
    Number(focal.has(second.path)) - Number(focal.has(first.path)) ||
    (first.rank ?? Infinity) - (second.rank ?? Infinity));
  const selected = [];
  for (const frame of sorted) {
    if (selected.some(item => item.path === frame.path ||
      (!focal.has(frame.path) && Math.abs(item.atMs - frame.atMs) < 500))) continue;
    selected.push(frame);
    if (selected.length === referenceLimits[asset.type]) break;
  }
  return selected;
}

export function assetRequest(runDir, asset) {
  const style = Object.hasOwn(styles, asset.style) ? styles[asset.style] : null;
  const emphasis = language => {
    const zh = language === 'zh';
    const identity = asset.identity?.[language];
    const states = asset.type === 'prop' ? (asset.focusStates ?? []).map(state => state[language]) : [];
    return (identity ? (zh ? ' 固定身份。' : ' Identity lock. ') + identity : '') +
      (states.length ? (zh ? ' 保留故事焦点中已观察到的道具结构。' : ' Preserve the mechanism visible at the story beat. ') +
        states.join(' / ') : '');
  };
  return {
    assetId: asset.id,
    type: asset.type,
    aspectRatio: asset.aspectRatio,
    prompt: appearanceLine(asset, 'en') + emphasis('en') + (style ? ' ' + style.en : '') +
      ' Deliver a full-bleed ' + asset.aspectRatio + ' image.',
    promptZh: appearanceLine(asset, 'zh') + emphasis('zh') + (style ? ' ' + style.zh : '') + ' 画幅为 ' + asset.aspectRatio + '。',
    references: bestEvidence(asset).map(frame => localFile(runDir, frame.path))
  };
}

export function timecode(ms) {
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor(ms / 60000) % 60;
  const seconds = Math.floor(ms / 1000) % 60;
  return [hours, minutes, seconds].map(value => String(value).padStart(2, '0')).join(':') +
    '.' + String(ms % 1000).padStart(3, '0');
}

function sceneSpecs(catalog, segment, language) {
  const zh = language === 'zh';
  let a = catalog.width;
  let b = catalog.height;
  while (b) [a, b] = [b, a % b];
  const aspect = catalog.width / a + ':' + catalog.height / a;
  const size = (catalog.width > 30 && catalog.height > 30) ? ' · ' + catalog.width + '×' + catalog.height : '';
  const rate = Number.isFinite(catalog.frameRate) ? Number(catalog.frameRate.toFixed(3)) + ' fps' :
    (zh ? '按源镜头帧率' : 'match the source frame cadence');
  return aspect + size + ' · ' + timecode(segment.endMs - segment.startMs) + ' · ' + rate;
}

function performanceLines(segment, assetMap, language) {
  const zh = language === 'zh';
  const labels = zh
    ? { action: '动作', expression: '表情', gaze: '视线', mouth: '口型', emotion: '情绪' }
    : { action: 'Action', expression: 'Expression', gaze: 'Gaze', mouth: 'Mouth', emotion: 'Emotion' };
  const lines = [];
  for (const cue of segment.dialogue ?? []) {
    if (!['confirmed', 'edited', 'kept'].includes(cue.review) || !Number.isSafeInteger(cue.startMs) ||
        !Number.isSafeInteger(cue.endMs) || cue.endMs <= segment.startMs || cue.startMs >= segment.endMs) continue;
    const start = timecode(Math.max(segment.startMs, cue.startMs) - segment.startMs);
    const end = timecode(Math.min(segment.endMs, cue.endMs) - segment.startMs);
    const speaker = assetMap.get(cue.speakerId)?.name?.[language] ?? (zh ? '说话人待核对' : 'Speaker to verify');
    const details = Object.entries(labels).flatMap(([key, label]) => {
      const text = cue.performance?.[key]?.[language];
      return typeof text === 'string' && text.trim() ? [label + ' — ' + text.trim()] : [];
    });
    const exact = cue.speechVerified === true && cue.spokenLanguage
      ? cue.text?.[cue.spokenLanguage] ?? cue.text?.[cue.spokenLanguage.split('-')[0]] : undefined;
    const rendering = cue.text?.[language];
    const utterance = exact ? (zh ? '实说台词' : 'Spoken line') + ' (' + cue.spokenLanguage + ') ' + JSON.stringify(exact)
      : rendering ? (zh ? '台词证据' : 'Dialogue evidence') + ' ' + JSON.stringify(rendering) : '';
    lines.push('- ' + start + '–' + end + ' · ' + speaker + (utterance ? ' · ' + utterance : ''));
    if (exact && rendering && rendering !== exact) {
      lines.push('  ' + (zh ? '对照译文' : 'Translation for review') + ' — ' + JSON.stringify(rendering));
    }
    lines.push(...details.map(value => '  ' + value));
  }
  return lines;
}

function professionalBody(catalog, segment, order, assetMap, language, style) {
  const zh = language === 'zh';
  const lines = [
    (zh ? '输出规格' : 'Output specification') + ' — ' + sceneSpecs(catalog, segment, language),
    (zh ? '渲染风格' : 'Rendering style') + ' — ' +
      (style ?? (zh ? '延续原片的渲染、材质、色彩与景深。' : 'Match the source rendering, materials, color and depth of field.')),
    '',
    (zh ? '主体与一致性' : 'Subjects and continuity') + ' — ' +
      (zh ? '相同角色跨镜头沿用已验收的同一外观参考。锁定发色、五官、体型、服装和配饰；按源帧保持空间、材质和道具结构。'
        : 'Reuse the same approved appearance sheets across shots. Lock hair color, face, proportions, wardrobe and accessories. Match source geometry, materials and prop construction.')
  ];
  for (const id of segment.assets) {
    const asset = assetMap.get(id);
    if (!asset || (asset.selected === false && !order.has(id))) continue;
    const token = order.has(id) ? ' @' + (zh ? '图片' : 'Image') + order.get(id) : '';
    const identity = asset.identity?.[language];
    lines.push('- ' + asset.name[language] + token + ' — ' + (identity ? identity + ' ' : '') + asset.appearance[language]);
  }
  for (const shot of segment.shots) {
    const evidence = shot.cinematography ?? {};
    const localTime = timecode(shot.startMs - segment.startMs) + '–' + timecode(shot.endMs - segment.startMs);
    const optionalAppearance = shot.assets.filter(id => assetMap.get(id)?.selected === false && !order.has(id))
      .map(id => assetMap.get(id).appearance[language]);
    lines.push('', '**' + localTime + '**',
      (zh ? '画面与环境' : 'Visual and environment') + ' — ' + [
        shot.visual[language], evidence.environment?.[language], ...optionalAppearance
      ].filter(Boolean).join(' '),
      (zh ? '镜头语言与构图' : 'Camera and composition') + ' — ' +
        [shot.camera[language], evidence.composition?.[language]].filter(Boolean).join(' '),
      (zh ? '光影' : 'Lighting') + ' — ' +
        (evidence.lighting?.[language] ?? (zh ? '沿用原镜头可见的光向、明暗关系和色温。'
          : 'Match the direction, contrast and color temperature visible in the source.')),
      (zh ? '动作与表演' : 'Action and performance') + ' — ' +
        [shot.action[language], evidence.performance?.[language]].filter(Boolean).join(' '));
    if (evidence.style) lines.push((zh ? '镜头质感' : 'Shot texture') + ' — ' + evidence.style[language]);
    for (const focus of shot.focus ?? []) {
      const asset = assetMap.get(focus.assetId);
      if (!asset) continue;
      const token = order.has(asset.id) ? ' @' + (zh ? '图片' : 'Image') + order.get(asset.id) : '';
      lines.push((zh ? '镜头焦点' : 'Shot focus') + ' — ' + asset.name[language] + token + ' · ' + focus.state[language]);
    }
    if (shot.audio) lines.push((zh ? '原片同期声' : 'Source sound') + ' — ' + shot.audio[language]);
    if (evidence.constraints) lines.push((zh ? '镜头约束' : 'Shot constraints') + ' — ' + evidence.constraints[language]);
  }
  const timed = performanceLines(segment, assetMap, language);
  if (timed.length) lines.push('', zh ? '逐句台词与表演' : 'Timed dialogue and performance', ...timed);
  lines.push('', (zh ? '画面限制' : 'Visual constraints') + ' — ' + (zh
    ? '按已验收参考保持脸、手、道具连接、材质与布景稳定。保持源画面的景别、切点与相对尺度。排除额外人物、额外肢体、生成文字、水印和新增切点。'
    : 'Keep faces, hands, prop contact, materials and the set consistent with approved references. Preserve framing, cuts and relative scale. Exclude extra subjects, extra limbs, generated text, watermarks and new cuts.'));
  return lines.join('\n');
}

export function renderPrompt(catalog, segment, ready, language, { professional } = {}) {
  const zh = language === 'zh';
  const assetMap = new Map(catalog.assets.map(asset => [asset.id, asset]));
  const section = {
    references: zh ? '参考图上传顺序' : 'Reference upload order',
    missing: zh ? '当前缺失的参考图' : 'Missing reference images',
    instructions: zh ? '生成提示词' : 'Generation prompt',
    aspect: zh ? '原片画幅' : 'Source aspect',
    reference: zh ? '参考' : 'Reference',
    scene: zh ? '画面' : 'Visual',
    action: zh ? '动作' : 'Action',
    camera: zh ? '运镜' : 'Camera',
    audio: zh ? '声音' : 'Audio'
  };
  const assets = segment.assets.filter(id => ready.has(id));
  const order = new Map(assets.map((id, index) => [id, index + 1]));
  const style = Object.hasOwn(styles, catalog.style) ? styles[catalog.style][language] : null;
  const lines = ['# ' + segment.id + ' · ' + timecode(segment.startMs) + '–' + timecode(segment.endMs), '',
    '## ' + section.references, '',
    ...assets.map(id => order.get(id) + '. ' + ready.get(id) + ' · ' + assetMap.get(id).name[language] + ' (' + id + ')'),
    '', '## ' + section.missing, '',
    ...segment.assets.filter(id => !ready.has(id) && assetMap.get(id).selected !== false)
      .map(id => '- ' + assetMap.get(id).name[language] + ' (' + id + ')'),
    '', '## ' + section.instructions, ''];
  if (professional ?? (catalog.workflowVersion === 4 || Boolean(segment.dialogue?.length))) {
    return lines.join('\n') + '\n' + professionalBody(catalog, segment, order, assetMap, language, style) + '\n';
  }
  lines.push(section.aspect + ' ' + catalog.width + '×' + catalog.height + '.', ...(style ? [style] : []), '');
  for (const shot of segment.shots) {
    const references = shot.assets.filter(id => order.has(id)).map(id =>
      '@' + (zh ? '图片' : 'Image') + order.get(id) + ' (' + assetMap.get(id).name[language] + ')');
    const fallback = shot.assets.filter(id => !order.has(id)).map(id => assetMap.get(id).appearance[language]);
    lines.push('**' + timecode(shot.startMs - segment.startMs) + '–' + timecode(shot.endMs - segment.startMs) + '**',
      section.scene + ' — ' + shot.visual[language] + (fallback.length ? ' ' + fallback.join(' / ') : ''),
      section.action + ' — ' + shot.action[language], section.camera + ' — ' + shot.camera[language]);
    if (shot.audio) lines.push(section.audio + ' — ' + shot.audio[language]);
    if (references.length) lines.push(section.reference + ' — ' + references.join(', '));
    lines.push('');
  }
  return lines.join('\n');
}
