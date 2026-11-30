import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDesktopTestServer, stopDesktopTestServer } from '../scripts/fixtures/desktop-test-server.mjs';
import { generateSummaryArtifacts, splitSummaryChapter } from '../src/course/course-summary.js';

const hasPdf = spawnSync(process.env.PYTHON || 'python', ['-c', 'import PIL'], { stdio: 'ignore' }).status === 0;

// 50-minute lecture: 39 slides, one transcript line every 4 seconds.
const pages = Array.from({ length: 39 }, (_, i) => ({ slideId: String(i + 1), firstSeen: 30 + i * 75, occurrences: [30 + i * 75], ocrText: `第${i + 1}页 内容` }));
const transcript = Array.from({ length: 750 }, (_, i) => ({ from: i * 4, to: i * 4 + 3, text: `讲解第${i}句，介绍神经系统的结构与功能。` }));

test('every transcript line goes to exactly one chunk and chunks stay few', () => {
  const chunks = splitSummaryChapter({ chapter: '未分类', pages }, { transcript, from: 0 });
  assert.ok(chunks.length >= 2 && chunks.length <= 6, `expected a few chunks, got ${chunks.length}`);
  const lines = chunks.map((chunk) => transcript.filter((s) => { const mid = (s.from + s.to) / 2; return mid >= chunk.window.from && mid < chunk.window.to; }).length);
  assert.equal(lines.reduce((a, b) => a + b, 0), transcript.length);
  assert.equal(chunks[0].window.from, 0, 'speech before the first slide belongs to the first chunk');
  assert.equal(chunks.at(-1).window.to, Infinity);
  assert.deepEqual(chunks.flatMap((chunk) => chunk.pages.map((page) => page.slideId)), pages.map((page) => page.slideId));
});

test('a long lecture is summarised in a few calls and merged into one note', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'summary-merge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'course.json'), JSON.stringify({ title: 'c', chapters: [{ chapter: '未分类', directory: '01-未分类', pages }] }));
  await writeFile(join(dir, 'transcript.json'), JSON.stringify({ segments: transcript }));
  const prompts = [];
  const fetchImpl = async (_url, init) => { const prompt = JSON.parse(init.body).messages[0].content; prompts.push(prompt); return { ok: true, json: async () => ({ choices: [{ message: { content: prompt.includes('合并成一份') ? '# 合并后的笔记' : `分段${prompts.length}` } }] }) }; };
  await generateSummaryArtifacts(join(dir, 'course.json'), { endpoint: 'https://gateway.test/v1', apiKey: 'k', fetchImpl, retries: 0 });
  const chunkPrompts = prompts.filter((p) => !p.includes('合并成一份'));
  assert.ok(chunkPrompts.length <= 6, `${chunkPrompts.length} chunk calls`);
  // No transcript line is sent twice (the old code re-sent all earlier speech).
  for (let i = 0; i < transcript.length; i += 1) assert.equal(chunkPrompts.filter((p) => p.includes(`讲解第${i}句，`)).length, 1, `line ${i}`);
  assert.equal(prompts.filter((p) => p.includes('合并成一份')).length, 1);
  assert.equal(await readFile(join(dir, '01-未分类', 'summary.md'), 'utf8'), '# 合并后的笔记');
  assert.match(await readFile(join(dir, '01-未分类', 'summary-parts.md'), 'utf8'), /第 1\/\d+ 段/);
});

test('a failed merge keeps the segment notes instead of failing the summary', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'summary-merge-fail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'course.json'), JSON.stringify({ title: 'c', chapters: [{ chapter: '未分类', directory: '01-未分类', pages }] }));
  await writeFile(join(dir, 'transcript.json'), JSON.stringify({ segments: transcript }));
  const fetchImpl = async (_url, init) => JSON.parse(init.body).messages[0].content.includes('合并成一份')
    ? { ok: false, status: 400, text: async () => 'bad', headers: { get: () => null } }
    : { ok: true, json: async () => ({ choices: [{ message: { content: '分段笔记' } }] }) };
  await generateSummaryArtifacts(join(dir, 'course.json'), { endpoint: 'https://gateway.test/v1', apiKey: 'k', fetchImpl, retries: 0 });
  assert.match(await readFile(join(dir, '01-未分类', 'summary.md'), 'utf8'), /第 1\/\d+ 部分[\s\S]*分段笔记/);
});

test('existing notes can be exported to PDF without calling the model again', { skip: !hasPdf && 'Pillow unavailable', timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'summary-pdf-later-'));
  const lesson = join(dir, 'out', '32324', 'v', '01-第一节'); await mkdir(join(lesson, 'notes', '01-未分类'), { recursive: true });
  const note = join(lesson, 'notes', '01-未分类', 'summary.md');
  await writeFile(note, '# 笔记\n\n- 动作电位');
  await writeFile(join(dir, 'out', 'batch-state.json'), JSON.stringify({ lessons: { a: { courseId: '32324', lessonId: '1', title: '第一节', status: 'completed', out: lesson, sampling: {} } } }));
  await writeFile(join(dir, 'jobs.json'), JSON.stringify({ version: 1, jobs: [{ id: 'j', status: 'completed', request: { courseId: '32324', sampling: {}, page: { title: 'c' } }, progress: {}, logs: [], summaries: [{ id: 's', scope: 'lesson', status: 'completed', lessonIds: ['1'], files: [note], lessons: [{ lessonId: '1', title: '第一节', files: [note] }] }] }] }));
  const { child, port } = await startDesktopTestServer(['--out', join(dir, 'out'), '--cache', join(dir, 'cache'), '--jobs', join(dir, 'jobs.json')]);
  t.after(async () => { await stopDesktopTestServer(child); await rm(dir, { recursive: true, force: true }); });
  const response = await fetch(`http://127.0.0.1:${port}/v1/summaries/s/pdf`, { method: 'POST' });
  assert.equal(response.status, 202);
  const body = await response.json();
  assert.equal(body.created, 1);
  assert.ok((await stat(note.replace(/\.md$/, '.pdf'))).size > 0);
  assert.ok(body.summary.files.some((file) => file.endsWith('summary.pdf')));
});
