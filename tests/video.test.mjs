import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { captureEvidence, prepareVideo } from "../skills/junbao-video-recreator/scripts/video.mjs";

const exec = promisify(execFile);
const hasFfmpeg = ["ffmpeg", "ffprobe"].every((command) => spawnSync(command, ["-version"]).status === 0);

async function syntheticVideo(input, sections, audio = false) {
  const sources = sections.flatMap(([color, duration]) => [
    "-f", "lavfi", "-i", `color=c=${color}:s=96x64:r=4:d=${duration}`,
  ]);
  const concatInputs = sections.map((_, index) => `[${index}:v]`).join("");
  const audioInput = audio ? [
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=8000:duration=${sections.reduce((total, [, duration]) => total + duration, 0)}`,
  ] : [];
  await exec("ffmpeg", [
    "-nostdin", "-v", "error", ...sources, ...audioInput,
    "-filter_complex", `${concatInputs}concat=n=${sections.length}:v=1:a=0[v]`, "-map", "[v]",
    ...(audio ? ["-map", `${sections.length}:a`, "-c:a", "aac"] : []),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", input,
  ]);
}

test("162.5 seconds splits at 60-second boundaries and retains absolute shot evidence", { skip: !hasFfmpeg }, async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "junbao-video-test-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const source = path.join(temporary, "合成 视频.mp4");
  const runDir = path.join(temporary, "run");
  await syntheticVideo(source, [["black", 30], ["white", 50.5], ["blue", 82]], true);

  const result = await prepareVideo({ input: source, runDir });
  assert.equal(result.durationMs, 162_500);
  assert.deepEqual([result.width, result.height], [96, 64]);
  assert.deepEqual(result.slices.map(({ id, startMs, endMs, durationMs }) => [id, startMs, endMs, durationMs]), [
    ["001", 0, 60_000, 60_000],
    ["002", 60_000, 120_000, 60_000],
    ["003", 120_000, 162_500, 42_500],
  ]);
  assert.deepEqual(result.slices.flatMap((slice) => slice.candidatesMs), [30_000, 80_500]);

  for (const slice of result.slices) {
    const { stdout } = await exec("ffprobe", [
      "-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", path.join(runDir, slice.path),
    ]);
    const { streams } = JSON.parse(stdout);
    assert.equal(Number(streams.find((stream) => stream.codec_type === "video").duration) * 1_000, slice.durationMs);
    assert.ok(streams.some((stream) => stream.codec_type === "audio"));
    assert.equal(slice.evidence[0].atMs, slice.startMs);
    assert.equal(slice.evidence.at(-1).atMs, slice.endMs - 250);
    for (const cut of slice.candidatesMs) {
      assert.ok(slice.evidence.some((frame) => frame.atMs === cut));
      assert.ok(slice.evidence.some((frame) => frame.atMs === cut - 250));
    }
    const sheetTimes = slice.contactSheets.flatMap(sheet => sheet.timesMs);
    assert.deepEqual(sheetTimes, [slice.startMs, ...slice.candidatesMs.flatMap(cut => [cut - 250, cut]), slice.endMs - 250]);
    assert.ok(sheetTimes.length < slice.evidence.length, 'static repeats stay available as local evidence without occupying the contact sheet');
  }

  const cached = path.join(runDir, result.slices[0].path);
  const before = await stat(cached);
  assert.deepEqual(await prepareVideo({ input: source, runDir }), result);
  assert.equal((await stat(cached)).mtimeMs, before.mtimeMs);
  assert.deepEqual(JSON.parse(await readFile(path.join(runDir, "video.json"), "utf8")), result);
  await assert.rejects(prepareVideo({ input: source, runDir, sceneThreshold: 0.5 }), /different source video or scene threshold/);
});

test("exactly 60 seconds uses one unmodified local copy", { skip: !hasFfmpeg }, async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "junbao-video-test-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const source = path.join(temporary, "source.mp4");
  const runDir = path.join(temporary, "run");
  await syntheticVideo(source, [["black", 60]]);

  const result = await prepareVideo({ input: source, runDir });
  assert.equal(result.slices.length, 1);
  const [slice] = result.slices;
  assert.equal(slice.durationMs, 60_000);
  assert.deepEqual(await readFile(path.join(runDir, slice.path)), await readFile(source));
  assert.deepEqual(slice.candidatesMs, []);
  assert.ok(slice.evidence.some((frame) => frame.atMs === 2_000));

  const first = await captureEvidence({ runDir, atMs: 3_234 });
  assert.equal(first.atMs, 3_250);
  assert.ok((await stat(path.join(runDir, first.path))).size > 0);
  assert.deepEqual(await captureEvidence({ runDir, atMs: 3_250 }), first);
  const [second, third] = await Promise.all([
    captureEvidence({ runDir, atMs: 3_510 }),
    captureEvidence({ runDir, atMs: 3_740 }),
  ]);
  const additions = [first, second, third];
  const indexed = JSON.parse(await readFile(path.join(runDir, "video.json"), "utf8"));
  assert.deepEqual(indexed.slices[0].evidence.filter(({ atMs }) => atMs >= 3_250 && atMs <= 3_750), additions);
  assert.deepEqual(indexed.slices[0].contactSheets, slice.contactSheets);
  assert.deepEqual(await prepareVideo({ input: source, runDir }), indexed);
  await assert.rejects(captureEvidence({ runDir, atMs: 60_000 }), /inside the source video/);
});
