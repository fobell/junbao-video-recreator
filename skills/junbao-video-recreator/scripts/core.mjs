import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const roles = ['character', 'location', 'prop'];
export const directories = { character: 'characters', location: 'locations', prop: 'props' };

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

function appearanceLine(asset, language) {
  const text = asset.appearance[language];
  switch (asset.type) {
    case 'character':
      return language === 'zh'
        ? '生成同一角色与同一套服装的一张横向三视图，浅灰背景，三栏等宽。左栏正脸特写，是唯一露脸的栏。中栏仅从颈根到鞋底的正面身体，完整头部和下巴必须在画面外。右栏从后脑到鞋底的完整纯背面，禁止回头或露脸。保持发型、体型、服装和辨识特征一致。无文字。角色参考：' + text
        : 'Create one landscape character reference with three equal photographic panels on plain light gray. Left: frontal face close-up, the only visible face. Center: frontal body from base of neck to soles, with the entire head and chin outside the panel. Right: full back view from back of head to soles, no turn or visible face. Preserve the same identity, hair, build, outfit and distinguishing features. No text. Character reference: ' + text;
    case 'location':
      return language === 'zh'
        ? '生成无人场景图。保留来源的建筑、地形、固定陈设、材质、时间与光线。必要时合理补画画外空间。无文字。场景参考：' + text
        : 'Create an empty environment plate preserving the source layout, architecture, terrain, fixtures, materials, time and light. Extend only the missing surroundings when needed. No text. Location reference: ' + text;
    case 'prop':
      return language === 'zh'
        ? '生成正方形单品图，整件道具居中、轮廓完整、背景简洁中性。保留原片形状、颜色、材质和关键结构。无手、无杂物、无新增文字。道具参考：' + text
        : 'Create a square, centered, isolated prop on a plain neutral background. Keep its full silhouette, shape, color, material and distinctive construction. No hands, clutter or invented text. Prop reference: ' + text;
  }
}

export async function buildRun(runDir, { segment = 15, sceneAspect = '16:9' } = {}) {
  if (![15, 30].includes(segment)) throw new Error('Choose 15 or 30 seconds for prompt segments.');
  if (!['16:9', '21:9'].includes(sceneAspect)) throw new Error('Choose 16:9 or 21:9 scenes.');
  const video = await readJson(path.join(runDir, 'video.json'));
  const assets = new Map();
  const shots = [];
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
      const item = {
        id, entityId, type: entry.type,
        name: bilingual(entry.name, id + ' name'),
        appearance: bilingual(entry.appearance, id + ' appearance'),
        aspectRatio: entry.type === 'location' ? sceneAspect : entry.type === 'prop' ? '1:1' : '16:9',
        evidence: [],
        inferred: Array.isArray(entry.inferred) ? entry.inferred.filter(value => typeof value === 'string') : []
      };
      if (!Array.isArray(entry.evidenceMs) || !entry.evidenceMs.length) {
        throw new Error(id + ' needs at least one source timestamp.');
      }
      for (const value of entry.evidenceMs) {
        const atMs = sourceTime(value, slice.durationMs, id) + slice.startMs;
        const frame = slice.evidence.reduce((nearest, next) =>
          !nearest || Math.abs(next.atMs - atMs) < Math.abs(nearest.atMs - atMs) ? next : nearest, null);
        if (!frame) throw new Error('No extracted evidence in slice ' + slice.id + '.');
        if (!(await stat(localFile(runDir, frame.path))).isFile()) throw new Error('Evidence must be a file.');
        if (!item.evidence.some(known => known.path === frame.path)) {
          item.evidence.push({ atMs: frame.atMs, path: frame.path, requestedMs: atMs });
        }
      }
      const previous = assets.get(id);
      if (previous) {
        if (previous.type !== item.type || previous.entityId !== item.entityId) {
          throw new Error(id + ' has conflicting identity or type across slices.');
        }
        for (const frame of item.evidence) {
          if (!previous.evidence.some(known => known.path === frame.path)) previous.evidence.push(frame);
        }
        previous.inferred = [...new Set([...previous.inferred, ...item.inferred])];
      } else {
        assets.set(id, item);
      }
    }

    let localEnd = 0;
    const previousShot = shots.at(-1);
    for (const [index, entry] of analysis.shots.entries()) {
      const start = sourceTime(entry.startMs, slice.durationMs, 'Shot start');
      const end = sourceTime(entry.endMs, slice.durationMs, 'Shot end');
      if (start !== localEnd || end <= start) throw new Error('Shots must cover slice ' + slice.id + ' without gaps or overlaps.');
      const assetIds = [...new Set(entry.assets ?? [])].map(assertId);
      const shot = {
        startMs: slice.startMs + start,
        endMs: slice.startMs + end,
        visual: bilingual(entry.visual, 'Shot visual'),
        action: bilingual(entry.action, 'Shot action'),
        camera: bilingual(entry.camera, 'Shot camera'),
        audio: entry.audio ? bilingual(entry.audio, 'Shot audio') : null,
        assets: assetIds,
        continuation: Boolean(index === 0 && previousShot && analysis.continuesPrevious === true)
      };
      shots.push(shot);
      localEnd = end;
    }
    if (localEnd !== slice.durationMs) throw new Error('Analysis does not reach the end of slice ' + slice.id + '.');
    endMs = slice.endMs;
  }
  if (endMs !== video.durationMs) throw new Error('Analysis does not cover the full video.');
  for (const shot of shots) {
    for (const id of shot.assets) {
      if (!assets.has(id)) throw new Error('A shot references an unknown asset: ' + id);
    }
  }
  const assetList = [...assets.values()];
  const catalog = {
    version: 1, durationMs: video.durationMs, width: video.width, height: video.height,
    sliceCount: video.slices.length, assets: assetList, shots
  };
  const segments = segmentShots(shots, video.durationMs, segment * 1000);
  await writeJson(path.join(runDir, 'catalog.json'), catalog);
  await writeJson(path.join(runDir, 'segments.json'), { version: 1, segmentSeconds: segment, segments });
  return { assetCount: assetList.length, shotCount: shots.length, segmentCount: segments.length };
}

export function segmentShots(shots, durationMs, limitMs) {
  const segments = [];
  let startMs = 0;
  let position = 0;
  while (startMs < durationMs) {
    const limit = Math.min(startMs + limitMs, durationMs);
    let scan = position;
    let cut = startMs;
    while (scan < shots.length && shots[scan].endMs <= limit) {
      if (!shots[scan + 1]?.continuation) cut = shots[scan].endMs;
      scan++;
    }
    const endMs = cut > startMs ? cut : limit;
    const section = [];
    while (position < shots.length && shots[position].endMs <= startMs) position++;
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
  return segments;
}

export async function loadCatalog(runDir) {
  return readJson(path.join(runDir, 'catalog.json'));
}

export async function loadAsset(runDir, id) {
  assertId(id);
  const catalog = await loadCatalog(runDir);
  const asset = catalog.assets.find(candidate => candidate.id === id);
  if (!asset) throw new Error('Unknown asset: ' + id);
  return asset;
}

export function assetRequest(runDir, asset) {
  return {
    assetId: asset.id,
    type: asset.type,
    aspectRatio: asset.aspectRatio,
    prompt: appearanceLine(asset, 'en') + ' Deliver a full-bleed ' + asset.aspectRatio + ' image.',
    promptZh: appearanceLine(asset, 'zh') + ' 画幅为 ' + asset.aspectRatio + '。',
    references: asset.evidence.slice(0, 4).map(frame => localFile(runDir, frame.path))
  };
}

export function timecode(ms) {
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor(ms / 60000) % 60;
  const seconds = Math.floor(ms / 1000) % 60;
  return [hours, minutes, seconds].map(value => String(value).padStart(2, '0')).join(':') +
    '.' + String(ms % 1000).padStart(3, '0');
}

export function renderPrompt(catalog, segment, ready, language) {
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
  const lines = ['# ' + segment.id + ' · ' + timecode(segment.startMs) + '–' + timecode(segment.endMs), '',
    '## ' + section.references, '',
    ...assets.map(id => order.get(id) + '. ' + ready.get(id) + ' · ' + assetMap.get(id).name[language] + ' (' + id + ')'),
    '', '## ' + section.missing, '',
    ...segment.assets.filter(id => !ready.has(id)).map(id => '- ' + assetMap.get(id).name[language] + ' (' + id + ')'),
    '', '## ' + section.instructions, '',
    section.aspect + ' ' + catalog.width + '×' + catalog.height + '.', ''];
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
