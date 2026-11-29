import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { readJson, writeJson } from '../skills/junbao-video-recreator/scripts/core.mjs';
import { buildPerformance, loadPerformance, performanceForUnit } from '../skills/junbao-video-recreator/scripts/performance.mjs';

const exec = promisify(execFile);
const available = ['ffmpeg', 'ffprobe'].every(program => !spawnSync(program, ['-version']).error);
const text = (zh, en) => ({ zh, en });
const shot = (startMs, endMs, action, speakers = []) => ({ startMs, endMs, action, speakers });

async function fixture(t) {
  const run = await mkdtemp(path.join(os.tmpdir(), 'junbao-performance-'));
  t.after(() => rm(run, { recursive: true, force: true }));
  const file = relative => path.join(run, relative);
  const save = (relative, data) => writeJson(file(relative), data);
  const catalog = { durationMs: 6000, sourceRanges: [{ startMs: 0, endMs: 4500 }],
    assets: [{ id: 'princess', type: 'character' }, { id: 'helena', type: 'character' }],
    shots: [
      shot(0, 1800, text('管家将折页递给公主。', 'The housekeeper offers the folded card.'), ['helena']),
      shot(1800, 4500, text('公主打开折页。', 'The princess opens the card.'), ['princess'])
    ] };
  await save('catalog.json', catalog);
  await save('video-state.json', { sourceSha256: 'same-source' });
  await save('media.json', {
    sourceSha256: 'same-source',
    burnedSubtitles: { status: 'ready', json: 'media/ocr.json' },
    transcript: { status: 'ready', json: 'media/asr.json' },
    softSubtitles: [{ status: 'ready', text: true, path: 'media/embedded.srt' }]
  });
  await save('media/ocr.json', { cues: [
    { startMs: 300, endMs: 700, text: '殿下，北境来信了\nYouy Highness' },
    { startMs: 700, endMs: 1400, text: '殿下北境来信了\nYouy Highness, a letter from the North' },
    { startMs: 2100, endMs: 3200, text: '把这个也带上\nBring this too.' },
    { startMs: 3300, endMs: 3350, text: '0' },
    { startMs: 5000, endMs: 5300, text: '平台片尾' }
  ] });
  await save('media/asr.json', { cues: [{ startMs: 230, endMs: 1500, text: 'Your Highness, a letter from the North.' }] });
  await writeFile(file('media/embedded.srt'), '1\n00:00:03,400 --> 00:00:04,200\nLet us go.\n');
  return { run, file, save, catalog };
}

test('dialogue review merges OCR fragments and preserves source evidence, speaker and independently estimated speech timing', async t => {
  const { run, save, file, catalog } = await fixture(t);
  const draft = await buildPerformance({ runDir: run });
  assert.equal(draft.status, 'needs-review');
  assert.equal(draft.lines.length, 3);
  const [first, second, third] = draft.lines;
  assert.equal(first.text.en, 'Youy Highness, a letter from the North');
  assert.equal(first.original.evidence.length, 3);
  assert.equal(first.suggestions[0].text, 'Your Highness, a letter from the North.');
  assert.equal(first.speakerId, 'helena');
  assert.equal(first.speakerStatus, 'suggested');
  assert.equal(first.timing, 'on-screen');
  assert.equal(first.speechVerified, false);
  assert.deepEqual(second.performance.action, catalog.shots[1].action);
  assert.equal(third.original.evidence[0].source, 'embedded');
  assert.deepEqual((await loadPerformance(run)).lines, draft.lines);

  const reviewFile = file('verified.json');
  await save('verified.json', { evidenceSignature: draft.evidenceSignature, lines: [{
    id: first.id, confirm: true, speakerId: 'helena', spokenLanguage: 'en', visible: false,
    text: { en: 'Your Highness, a letter from the North.' }, startMs: 250, endMs: 1450,
    evidenceVerified: true, speechVerified: true, evidenceNote: 'Compared the visible subtitle with the audible line at this time.',
    performance: { expression: text('平静低眉。', 'Lower her gaze calmly.') }
  }] });
  const confirmed = await buildPerformance({ runDir: run, reviewFile, keepOriginal: true });
  assert.equal(confirmed.status, 'ready');
  assert.equal(confirmed.edited, false);
  assert.equal(confirmed.lines[0].original.text.en, first.text.en);
  assert.equal(confirmed.lines[0].speechVerified, true);
  assert.equal(confirmed.lines[0].timing, 'reviewed');
  assert.equal(confirmed.lines[0].speakerStatus, 'confirmed');
  assert.equal(confirmed.lines[1].review, 'kept');
  assert.equal(confirmed.lines[1].speechVerified, false);
  const clipped = performanceForUnit(confirmed, { startMs: 800, endMs: 1550 });
  assert.deepEqual(clipped.map(({ startMs, endMs, continuing }) => ({ startMs, endMs, continuing })), [
    { startMs: 800, endMs: 1450, continuing: true }
  ]);
  assert.equal(clipped[0].visible, false);
  await save('catalog.json', { ...catalog, shots: [shot(0, 4500, text('改剪。', 'Re-cut.'))] });
  await assert.rejects(loadPerformance(run), /different source timeline/u);
  await assert.rejects(buildPerformance({ runDir: run, reviewFile }), /current evidence/u);
});

test('a new spoken line requires explicit linked acting and a decodable voice that fits its source window', { skip: !available }, async t => {
  const { run, file, save } = await fixture(t);
  const reviewFile = file('edit.json');
  const line = { id: 'line-002', text: text('把那个也带上。', 'Bring that too.'),
    confirm: true, speakerId: 'princess', spokenLanguage: 'zh' };
  const update = fields => save('edit.json', { lines: [{ ...line, ...fields }] });
  const build = () => buildPerformance({ runDir: run, reviewFile, keepOriginal: true });
  await update({});
  await assert.rejects(build(), /linked action.*local replacement/u);
  await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=450:duration=0.8', file('voice.wav')]);
  await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=450:duration=1.4', file('too-long.wav')]);
  const performance = {
    action: text('抬手指向右侧的物件。', 'Raise her hand and point to the object on the right.'),
    gaze: text('视线转向右侧物件。', 'Direct her gaze to the object on the right.'),
    mouth: text('跟随新台词语音开合。', 'Match mouth movement to the new recording.')
  };
  await update({ performance, audioFile: 'too-long.wav' });
  await assert.rejects(build(), /fit its confirmed 1100 ms speech window/u);
  await update({ performance, audioFile: 'voice.wav' });
  const report = await build();
  assert.equal(report.edited, true);
  assert.equal(report.status, 'ready');
  assert.equal(report.lines[1].review, 'edited');
  assert.deepEqual(report.lines[1].performance, performance);
  assert.equal(report.lines[0].review, 'kept');
  assert.equal(report.lines[2].review, 'kept');
  const [audio] = report.audioEdits;
  assert.deepEqual([audio.id, audio.startMs, audio.endMs, audio.durationMs], ['line-002', 2100, 3200, 800]);
  assert.ok((await stat(file(audio.path))).size > 70_000);
  assert.equal((await readJson(file('performance.json'))).audioEdits[0].sha256, audio.sha256);
  await update({ performance, audioFile: 'voice.wav', startMs: 1300 });
  await assert.rejects(build(), /overlaps another line/u);
  assert.equal((await loadPerformance(run)).audioEdits[0].startMs, 2100, 'failed edit leaves the last approved report intact');
});
