import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTranscriptDocument, formatClock, isFiller, mergeSpeech, pageWindows, TRANSCRIPT_DOC_NAME } from '../src/course/transcript-doc.js';
import { generateSummaryArtifacts } from '../src/course/course-summary.js';

const course = { title: '计算神经工程', chapters: [
  { chapter: '第一章', pages: [{ slideId: '1', firstSeen: 60, ocrText: '神经元模型' }, { slideId: '2', firstSeen: 300, ocrText: '动作电位' }] },
  { chapter: '第二章', pages: [{ slideId: '3', firstSeen: 3700, ocrText: '突触' }] },
] };
const transcript = [
  { from: 5, to: 7, text: '同学们好' }, { from: 7.5, to: 9, text: '今天讲神经元。' }, { from: 20, to: 21, text: '嗯。' },
  { from: 310, to: 315, text: '动作电位由钠离子内流引起。' }, { from: 3710, to: 3712, text: '突触传递' },
];

test('clock format and filler detection', () => {
  assert.equal(formatClock(75), '01:15');
  assert.equal(formatClock(3725), '1:02:05');
  assert.equal(isFiller('嗯。'), true);
  assert.equal(isFiller('。'), true);
  assert.equal(isFiller('对，钠离子'), false);
  assert.deepEqual(mergeSpeech([{ from: 0, to: 1, text: 'a' }, { from: 1.5, to: 2, text: 'b' }, { from: 9, to: 10, text: 'c' }]).map((item) => item.text), ['ab', 'c']);
});

test('transcript is grouped by PPT page with every sentence exactly once', () => {
  const windows = pageWindows(course);
  assert.deepEqual(windows.map((item) => [item.from, item.to]), [[0, 300], [300, 3700], [3700, Infinity]]);
  const doc = buildTranscriptDocument(course, transcript);
  assert.match(doc, /^# 计算神经工程 · 讲解逐字稿/);
  assert.match(doc, /## 第一章[\s\S]*### 第 1 页 · 00:00 – 05:00[\s\S]*> PPT：神经元模型[\s\S]*- \[00:05\] 同学们好今天讲神经元。/);
  assert.match(doc, /### 第 2 页 · 05:00 – 1:01:40[\s\S]*- \[05:10\] 动作电位由钠离子内流引起。/);
  assert.match(doc, /## 第二章[\s\S]*### 第 3 页 · 1:01:40 起[\s\S]*突触传递/);
  assert.doesNotMatch(doc, /嗯。/);
  assert.equal((doc.match(/钠离子/g) || []).length, 1);
});

test('summary generation writes the transcript document next to the notes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'transcript-doc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'course.json'), JSON.stringify(course));
  await writeFile(join(dir, 'transcript.json'), JSON.stringify({ segments: transcript }));
  const result = await generateSummaryArtifacts(join(dir, 'course.json'), { outputDir: join(dir, 'notes') });
  assert.equal(result.transcriptDoc, join(dir, 'notes', TRANSCRIPT_DOC_NAME));
  assert.match(await readFile(result.transcriptDoc, 'utf8'), /动作电位由钠离子内流引起/);
  // No speech -> no document.
  await writeFile(join(dir, 'transcript.json'), JSON.stringify({ segments: [] }));
  const empty = await generateSummaryArtifacts(join(dir, 'course.json'), { outputDir: join(dir, 'notes2') });
  assert.equal(empty.transcriptDoc, null);
});
