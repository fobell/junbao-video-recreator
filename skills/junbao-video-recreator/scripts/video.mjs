import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

const MAX_SLICE_MS = 60_000;
const DEFAULT_SCENE_THRESHOLD = 0.27;
const INTERVAL_MS = 2_000;
const SHEET_CAPACITY = 12;
const COMPARE_FRAME_BYTES = 32 * 32 * 3;
const SCAN_FILTER = "scale=w='min(iw,640)':h='min(ih,640)':force_original_aspect_ratio=decrease";
const JPEG_FILTER = "scale=w='min(iw,960)':h='min(ih,960)':force_original_aspect_ratio=decrease";

const timeArg = (ms) => (ms / 1_000).toFixed(3);

function run(program, options, binary = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, options, { stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        const output = Buffer.concat(stdout);
        resolve(binary ? output : output.toString("utf8"));
      } else {
        reject(new Error(`${program} exited with status ${code}: ${Buffer.concat(stderr).toString("utf8").trim().slice(-2000)}`));
      }
    });
  });
}

async function ffmpeg(options, binary = false) {
  return run("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", ...options], binary);
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function readMetadata(input) {
  const info = JSON.parse(await run("ffprobe", [
    "-v", "error", "-select_streams", "V:0",
    "-show_entries", "stream=width,height,duration,avg_frame_rate:stream_side_data=rotation:format=duration", "-of", "json", input,
  ]));
  const stream = info.streams?.[0];
  const duration = Number(stream?.duration);
  const durationMs = Math.round((duration > 0 ? duration : Number(info.format?.duration)) * 1_000);
  if (!stream?.width || !stream.height || !Number.isSafeInteger(durationMs) || durationMs < 1) {
    throw new Error("Input needs a video stream with a known positive duration.");
  }
  const rotation = stream.side_data_list?.find((item) => Number.isFinite(item.rotation))?.rotation ?? 0;
  const turnedSideways = Math.abs(rotation % 180) === 90;
  const [frames, seconds] = (stream.avg_frame_rate ?? '').split('/').map(Number);
  const frameRate = frames / seconds;
  return { durationMs, width: turnedSideways ? stream.height : stream.width,
    height: turnedSideways ? stream.width : stream.height,
    ...(Number.isFinite(frameRate) && frameRate > 0 ? { frameRate } : {}) };
}

async function initializeVideoState(input, runDir, sceneThreshold) {
  const hash = createHash("sha256");
  for await (const data of createReadStream(input)) hash.update(data);
  const state = { version: 1, sourceSha256: hash.digest("hex"), sceneThreshold };
  const stateFile = path.join(runDir, "video-state.json");
  let existing = await readJson(stateFile);
  if (!existing) {
    const staging = await mkdtemp(path.join(runDir, ".video-state-"));
    try {
      const staged = path.join(staging, "state.json");
      await writeFile(staged, JSON.stringify(state));
      // Publish the completed file without overwriting another process's state.
      await link(staged, stateFile).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
      existing = await readJson(stateFile);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  if (
    existing.version !== state.version ||
    existing.sourceSha256 !== state.sourceSha256 ||
    existing.sceneThreshold !== state.sceneThreshold
  ) {
    throw new Error("This run directory belongs to a different source video or scene threshold. Use a new run directory.");
  }
}

async function scanFrames(file, durationMs) {
  const output = await ffmpeg([
    "-i", file, "-map", "0:V:0", "-an",
    "-vf", `${SCAN_FILTER},select='gte(scene,0)',metadata=mode=print:key=lavfi.scene_score:file=-`,
    "-fps_mode", "passthrough", "-f", "null", "-",
  ]);
  const frames = [...output.matchAll(/frame:(\d+)\s+pts:\S+\s+pts_time:(\S+)\s+lavfi\.scene_score=(\S+)/g)]
    .map((match) => ({
      index: Number(match[1]),
      atMs: Math.round(Number(match[2]) * 1_000),
      score: Number(match[3]),
    }))
    .filter((frame) => frame.atMs >= 0 && frame.atMs < durationMs);
  if (frames.length === 0) throw new Error("The slice contains no decodable video frames.");
  return frames;
}

function selectEvidence(frames, candidates) {
  const selected = new Set();
  const boundaries = [0, ...candidates, frames.length];
  for (let i = 1; i < boundaries.length; i++) {
    const start = boundaries[i - 1];
    const last = boundaries[i] - 1;
    selected.add(start).add(last);
    const middleMs = (frames[start].atMs + frames[last].atMs) / 2;
    let middle = start;
    while (middle < last && frames[middle].atMs < middleMs) middle += 1;
    selected.add(middle);
  }
  let previousInterval = -1;
  for (const [index, frame] of frames.entries()) {
    const interval = Math.floor(frame.atMs / INTERVAL_MS);
    if (interval !== previousInterval) {
      selected.add(index);
      previousInterval = interval;
    }
  }
  return [...selected].sort((a, b) => a - b).map((index) => frames[index]);
}

function selectExpression(frames) {
  const runs = [];
  for (const frame of frames) {
    const current = runs.at(-1);
    if (current?.end === frame.index - 1) current.end = frame.index;
    else runs.push({ start: frame.index, end: frame.index });
  }
  return runs.map(({ start, end }) => start === end ? `eq(n,${start})` : `between(n,${start},${end})`).join("+");
}

async function writeEvidence(file, staging, frames) {
  const evidenceDir = path.join(staging, "evidence");
  await mkdir(evidenceDir);
  // Keep the select expression below the operating system's argument size limit.
  for (let offset = 0; offset < frames.length; offset += 512) {
    await ffmpeg([
      "-i", file, "-map", "0:V:0", "-an",
      "-vf", `select='${selectExpression(frames.slice(offset, offset + 512))}',${JPEG_FILTER}`,
      "-fps_mode", "passthrough", "-start_number", String(offset + 1), "-q:v", "3", path.join(evidenceDir, "%06d.jpg"),
    ]);
  }
}

function similarThumbnail(first, second) {
  let total = 0;
  let strong = 0;
  for (let i = 0; i < first.length; i++) {
    const change = Math.abs(first[i] - second[i]);
    total += change;
    if (change >= 18) strong++;
  }
  return total / first.length <= 3 && strong / first.length <= 0.04;
}

async function writeContactSheets(staging, evidence, relativeDir, cutTimes) {
  const sheetsDir = path.join(staging, "sheets");
  const framesDir = path.join(staging, "sheet-frames");
  await mkdir(sheetsDir);
  await mkdir(framesDir);
  const thumbnails = await ffmpeg([
    "-i", path.join(staging, "evidence", "%06d.jpg"),
    "-vf", "scale=32:32:flags=area,format=rgb24", "-threads", "1", "-f", "rawvideo", "-"
  ], true);
  if (thumbnails.length !== evidence.length * COMPARE_FRAME_BYTES) throw new Error("Could not compare all evidence thumbnails.");
  const kept = [];
  let previous;
  const protectedFrames = new Set([0, evidence.length - 1]);
  for (const [index, frame] of evidence.entries()) {
    if (cutTimes.has(frame.atMs)) {
      protectedFrames.add(index);
      protectedFrames.add(index - 1);
    }
  }
  for (const [index, frame] of evidence.entries()) {
    const start = index * COMPARE_FRAME_BYTES;
    const thumbnail = thumbnails.subarray(start, start + COMPARE_FRAME_BYTES);
    if (!protectedFrames.has(index) && similarThumbnail(previous, thumbnail)) continue;
    kept.push(frame);
    previous = thumbnail;
    await link(path.join(staging, "evidence", path.basename(frame.path)),
      path.join(framesDir, String(kept.length).padStart(6, "0") + ".jpg"));
  }
  const filter = "scale=156:240:force_original_aspect_ratio=decrease,pad=156:240:(ow-iw)/2:(oh-ih)/2:white,setsar=1,tile=6x2:padding=4:margin=4:color=white";
  await ffmpeg([
    "-start_number", "1", "-i", path.join(framesDir, "%06d.jpg"), "-vf", filter,
    "-fps_mode", "passthrough", "-q:v", "3", path.join(sheetsDir, "%03d.jpg"),
  ]);
  await rm(framesDir, { recursive: true });
  const sheets = [];
  for (let offset = 0; offset < kept.length; offset += SHEET_CAPACITY) {
    const index = String(sheets.length + 1).padStart(3, "0");
    await stat(path.join(sheetsDir, `${index}.jpg`));
    sheets.push({
      path: `${relativeDir}/sheets/${index}.jpg`,
      timesMs: kept.slice(offset, offset + SHEET_CAPACITY).map(({ atMs }) => atMs),
    });
  }
  return sheets;
}

async function readSlice(directory, base, runDir) {
  const cached = await readJson(path.join(directory, "slice.json"));
  if (!cached) return undefined;
  const relativeDir = `slices/${base.id}/`;
  const paths = [
    cached.path, ...(cached.evidence ?? []).map((entry) => entry.path),
    ...(cached.contactSheets ?? []).map((entry) => entry.path),
  ];
  if (
    cached.id !== base.id || cached.startMs !== base.startMs || cached.endMs !== base.endMs ||
    !cached.evidence?.length || paths.some((file) =>
      typeof file !== "string" || !file.startsWith(relativeDir) || path.posix.normalize(file) !== file)
  ) {
    throw new Error(`Invalid cached slice ${base.id}. Use a new run directory.`);
  }
  for (const file of paths) {
    const info = await stat(path.resolve(runDir, file));
    if (!info.isFile() || info.size === 0) {
      throw new Error(`Cached media is missing or empty in ${base.id}: ${file}`);
    }
  }
  return cached;
}

async function prepareSlice({ input, directory, runDir, base, original, sceneThreshold }) {
  const relativeDir = `slices/${base.id}`;
  const cached = await readSlice(directory, base, runDir);
  if (cached) return cached;
  const staging = await mkdtemp(path.join(runDir, ".video-slice-"));
  try {
    const extension = /^\.[a-z0-9]{1,8}$/i.test(path.extname(input)) ? path.extname(input).toLowerCase() : ".media";
    const name = original ? `source${extension}` : "video.mp4";
    const file = path.join(staging, name);
    if (original) {
      await copyFile(input, file);
    } else {
      await ffmpeg([
        "-ss", timeArg(base.startMs), "-i", input, "-t", timeArg(base.durationMs),
        "-map", "0:V:0", "-map", "0:a:0?", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
        "-fps_mode", "passthrough", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart", file,
      ]);
    }
    const frames = await scanFrames(file, base.durationMs);
    const candidates = frames.flatMap((frame, index) => index > 0 && frame.score > sceneThreshold ? [index] : []);
    const selected = selectEvidence(frames, candidates);
    await writeEvidence(file, staging, selected);
    const evidence = selected.map((frame, index) => ({
      atMs: base.startMs + frame.atMs,
      path: `${relativeDir}/evidence/${String(index + 1).padStart(6, "0")}.jpg`,
    }));
    const cutTimes = new Set(candidates.map((index) => base.startMs + frames[index].atMs));
    const contactSheets = await writeContactSheets(staging, evidence, relativeDir, cutTimes);
    const slice = {
      ...base,
      path: `${relativeDir}/${name}`,
      candidatesMs: [...cutTimes],
      evidence,
      contactSheets,
    };
    await writeFile(path.join(staging, "slice.json"), JSON.stringify(slice, null, 2));
    try {
      await rename(staging, directory);
    } catch (error) {
      if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
      // A concurrent run of the same source may have published the same slice.
      const winner = await readSlice(directory, base, runDir);
      if (!winner) throw error;
      return winner;
    }
    return slice;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function withAdditionalEvidence(runDir, manifest) {
  const slices = await Promise.all(manifest.slices.map(async (slice) => {
    const relativeDir = `slices/${slice.id}/extra`;
    const baseEvidence = slice.evidence.filter(({ path: file }) => !file.startsWith(`${relativeDir}/`));
    const recordedTimes = new Set(baseEvidence.map(({ atMs }) => atMs));
    const names = await readdir(path.join(runDir, relativeDir)).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    const added = names.flatMap((name) => {
      if (!/^\d+\.jpg$/.test(name)) return [];
      const atMs = Number(name.slice(0, -4));
      if (atMs < slice.startMs || atMs >= slice.endMs || recordedTimes.has(atMs)) return [];
      return [{ atMs, path: `${relativeDir}/${name}` }];
    });
    return { ...slice, evidence: [...baseEvidence, ...added].sort((left, right) => left.atMs - right.atMs) };
  }));
  return { ...manifest, slices };
}

async function publishIndex(runDir, manifest) {
  const staging = await mkdtemp(path.join(runDir, ".video-index-"));
  try {
    const staged = path.join(staging, "video.json");
    // Reconcile any frame that another analysis process adds while this index is written.
    for (;;) {
      const current = await withAdditionalEvidence(runDir, manifest);
      const serialized = `${JSON.stringify(current, null, 2)}\n`;
      await writeFile(staged, serialized);
      await rename(staged, path.join(runDir, "video.json"));
      if (`${JSON.stringify(await withAdditionalEvidence(runDir, manifest), null, 2)}\n` === serialized) return current;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Produce ordered local slices, automatic candidate cuts, and timestamped visual evidence. */
export async function prepareVideo({ input, runDir, sceneThreshold = DEFAULT_SCENE_THRESHOLD }) {
  if (!Number.isFinite(sceneThreshold) || sceneThreshold < 0 || sceneThreshold > 1) {
    throw new Error("Scene threshold must be between 0 and 1.");
  }
  input = path.resolve(input);
  runDir = path.resolve(runDir);
  if (!(await stat(input)).isFile()) throw new Error("Input must be a single local video file.");
  const metadata = await readMetadata(input);
  const { durationMs } = metadata;
  await mkdir(path.join(runDir, "slices"), { recursive: true });
  await initializeVideoState(input, runDir, sceneThreshold);
  const slices = [];
  for (let startMs = 0; startMs < durationMs; startMs += MAX_SLICE_MS) {
    const endMs = Math.min(startMs + MAX_SLICE_MS, durationMs);
    const id = String(slices.length + 1).padStart(3, "0");
    const base = { id, startMs, endMs, durationMs: endMs - startMs };
    const directory = path.join(runDir, "slices", id);
    slices.push(await prepareSlice({
      input, directory, runDir, base, original: durationMs <= MAX_SLICE_MS, sceneThreshold,
    }));
  }
  return publishIndex(runDir, { version: 1, ...metadata, slices });
}

/** Add the closest decodable frame to the index without changing the existing contact sheets. */
export async function captureEvidence({ runDir, atMs }) {
  runDir = path.resolve(runDir);
  const manifest = await readJson(path.join(runDir, "video.json"));
  if (!manifest) throw new Error("Prepare the video before capturing additional evidence.");
  if (!Number.isSafeInteger(atMs) || atMs < 0 || atMs >= manifest.durationMs) {
    throw new Error("Evidence timestamp must be an integer millisecond inside the source video.");
  }
  const slice = manifest.slices.find((item) => item.startMs <= atMs && atMs < item.endMs);
  if (!slice || !/^\d+$/.test(slice.id)) throw new Error("Cannot find a valid slice for that evidence timestamp.");
  const existing = slice.evidence.find((entry) => entry.atMs === atMs);
  if (existing) return existing;

  const directory = path.join(runDir, "slices", slice.id);
  const base = await readSlice(directory, slice, runDir);
  if (!base) throw new Error("Missing prepared slice; run preparation again before capturing evidence.");
  const file = path.join(runDir, base.path);
  const target = atMs - slice.startMs;
  const frames = await scanFrames(file, base.durationMs);
  const nearest = frames.reduce((closest, frame) =>
    Math.abs(frame.atMs - target) < Math.abs(closest.atMs - target) ? frame : closest);
  const actual = base.startMs + nearest.atMs;
  const alreadyCaptured = slice.evidence.find((entry) => entry.atMs === actual);
  if (alreadyCaptured) return alreadyCaptured;

  const name = `${actual}.jpg`;
  const relative = `slices/${slice.id}/extra/${name}`;
  const destination = path.join(runDir, relative);
  const staging = await mkdtemp(path.join(runDir, ".video-frame-"));
  try {
    const staged = path.join(staging, "frame.jpg");
    await ffmpeg([
      "-i", file, "-map", "0:V:0", "-an",
      "-vf", `select='eq(n,${nearest.index})',${JPEG_FILTER}`,
      "-fps_mode", "passthrough", "-frames:v", "1", "-q:v", "3", staged,
    ]);
    await mkdir(path.join(directory, "extra"), { recursive: true });
    await link(staged, destination).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  await publishIndex(runDir, manifest);
  return { atMs: actual, path: relative };
}
