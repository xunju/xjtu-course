// Acceptance regressions for page review, reviewed exports, course merge,
// reviewed summary evidence, summary cancellation and review suggestions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addReviewPages, createReviewManifest, excludeReviewPages, reorderReviewPages, saveReviewManifest } from '../src/course/review-manifest.js';
import { reviewedCourseEvidence, generateSummaryArtifacts, callSummaryModel } from '../src/course/course-summary.js';
import { findSimilarPages, fineCheckTimes, hashDistance, ocrSimilarity, suggestReviewGaps } from '../src/course/review-similar.js';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const python = process.env.PYTHON || 'python';
const hasPython = spawnSync(python, ['-c', 'import PIL, pypdf'], { stdio: 'ignore' }).status === 0;
const ffmpeg = process.env.FFMPEG || 'ffmpeg';
const hasFfmpeg = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status === 0;

function run(command, argv) {
  const result = spawnSync(command, argv, { cwd: root, encoding: 'utf8' });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** A lesson with chapters A(2 pages) and B(2 pages) and distinguishable JPEGs. */
async function lesson(dir, name = '01-第一节', pages = [['A', 'a1'], ['A', 'a2'], ['B', 'b1'], ['B', 'b2']]) {
  const out = join(dir, name);
  const chapters = new Map();
  const slides = [];
  for (const [index, [chapter, text]] of pages.entries()) {
    const src = join(dir, `${name}-src-${index}.jpg`);
    const color = `${(index * 50) % 255},${(index * 90) % 255},120`;
    assert.equal(run(python, ['-c', `from PIL import Image; Image.new('RGB',(64,36),(${color})).save(r'${src}')`]).code, 0);
    slides.push({ chapter, slideId: text, firstSeen: (index + 1) * 10, versions: [{ versionId: text, image: src, firstSeen: (index + 1) * 10, occurrences: [(index + 1) * 10], ocrText: text }] });
    chapters.set(chapter, true);
  }
  await mkdir(out, { recursive: true });
  await writeFile(join(dir, `${name}-slides.json`), JSON.stringify({ slides }), 'utf8');
  assert.equal(run(python, ['src/course/course_export.py', join(dir, `${name}-slides.json`), '--out', out]).code, 0);
  return out;
}

const exportedTexts = async (dir) => JSON.parse(await readFile(join(dir, 'course.json'), 'utf8')).chapters.flatMap((chapter) => chapter.pages.map((page) => page.ocrText));

test('review export follows manifest order across interleaved chapters and writes an image pack', { skip: !hasPython && 'python/Pillow unavailable' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'review-order-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = await lesson(dir);
  let manifest = createReviewManifest(JSON.parse(await readFile(join(out, 'course.json'), 'utf8')));
  const ids = manifest.pages.map((page) => page.id);
  // Delete a2, swap b1 before a1 (interleaving chapters), add a manual page in the middle.
  await mkdir(join(out, 'review-pages'), { recursive: true });
  assert.equal(run(python, ['-c', `from PIL import Image; Image.new('RGB',(64,36),(1,2,3)).save(r'${join(out, 'review-pages', 'm.jpg')}')`]).code, 0);
  manifest = excludeReviewPages(manifest, [ids[1]], '删除');
  manifest = reorderReviewPages(manifest, [ids[2], ids[0], ids[1], ids[3]]);
  manifest = addReviewPages(manifest, [{ id: 'review-pages/m.jpg', image: 'review-pages/m.jpg', chapter: 'B', firstSeen: 5, ocrText: 'manual', added: true }], { index: 2 });
  await saveReviewManifest(join(out, 'review-manifest.json'), manifest);
  const result = run(process.execPath, ['bin/course-review-export.mjs', join(out, 'review-manifest.json'), '--out', join(out, 'review-export'), '--layout', 'a4']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(await exportedTexts(join(out, 'review-export')), ['b1', 'a1', 'manual', 'b2']);
  const course = JSON.parse(await readFile(join(out, 'review-export', 'course.json'), 'utf8'));
  assert.deepEqual(course.chapters.flatMap((c) => c.pages.map((p) => p.firstSeen)), [30, 10, 5, 40]);
  const meta = JSON.parse(await readFile(join(out, 'review-export', 'review-export.json'), 'utf8'));
  assert.equal(meta.revision, manifest.revision);
  assert.equal(meta.pages, 4);
  const zip = run(python, ['-c', `import zipfile,json;print(json.dumps(zipfile.ZipFile(r'${join(out, 'review-export', 'images.zip')}').namelist()))`]);
  assert.equal(JSON.parse(zip.stdout).length, 4);
  assert.match(JSON.parse(zip.stdout)[0], /^0001-/);
  const pages = run(python, ['-c', `from pypdf import PdfReader;print(len(PdfReader(r'${join(out, 'review-export', 'course.pdf')}').pages))`]);
  assert.equal(pages.stdout.trim(), '4');
});

test('course merge uses reviewed exports and refuses unexported review edits', { skip: !hasPython && 'python/pypdf unavailable' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'review-merge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = await lesson(dir, '01-一');
  const second = await lesson(dir, '02-二', [['A', 'x1'], ['A', 'x2']]);
  await writeFile(join(dir, 'lessons.json'), JSON.stringify([first, second]), 'utf8');
  const merge = () => run(python, ['src/course/merge_course.py', dir, join(dir, 'course-all.pdf'), '--lessons-json', join(dir, 'lessons.json')]);
  const pageCount = () => Number(run(python, ['-c', `from pypdf import PdfReader;print(len(PdfReader(r'${join(dir, 'course-all.pdf')}').pages))`]).stdout.trim());
  assert.equal(merge().code, 0);
  assert.equal(pageCount(), 6);
  // An untouched review manifest (revision 0) keeps using the automatic PDF.
  let manifest = createReviewManifest(JSON.parse(await readFile(join(first, 'course.json'), 'utf8')));
  await saveReviewManifest(join(first, 'review-manifest.json'), manifest);
  assert.equal(merge().code, 0);
  manifest = excludeReviewPages(manifest, [manifest.pages[0].id]);
  await saveReviewManifest(join(first, 'review-manifest.json'), manifest);
  const stale = merge();
  assert.notEqual(stale.code, 0);
  assert.match(stale.stderr, /尚未导出的页面校对修改/);
  assert.equal(run(process.execPath, ['bin/course-review-export.mjs', join(first, 'review-manifest.json')]).code, 0);
  assert.equal(merge().code, 0);
  assert.equal(pageCount(), 5);
});

test('summary evidence follows the page review', async () => {
  const course = { title: 'c', chapters: [{ chapter: '第一章', directory: '01-第一章', pages: [{ slideId: '1', image: '1.jpg', firstSeen: 1, ocrText: '保留' }, { slideId: '2', image: '2.jpg', firstSeen: 2, ocrText: '错误页' }] }] };
  let manifest = createReviewManifest(course);
  manifest = excludeReviewPages(manifest, [manifest.pages[1].id]);
  manifest = addReviewPages(manifest, [{ id: 'review-pages/m.jpg', chapter: '第一章', firstSeen: 3, ocrText: '补页', added: true }]);
  const reviewed = reviewedCourseEvidence(course, manifest);
  assert.deepEqual(reviewed.chapters.map((chapter) => chapter.directory), ['01-第一章']);
  assert.deepEqual(reviewed.chapters[0].pages.map((page) => page.ocrText), ['保留', '补页']);
  assert.equal(reviewedCourseEvidence(course, null), course);
});

test('summary generation reads review-manifest.json and never sends excluded pages', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'review-summary-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const course = { title: 'c', chapters: [{ chapter: '第一章', directory: '01-第一章', pages: [{ slideId: '1', image: '1.jpg', firstSeen: 1, ocrText: '神经元' }, { slideId: '2', image: '2.jpg', firstSeen: 2, ocrText: '不应出现的错误页' }] }] };
  await writeFile(join(dir, 'course.json'), JSON.stringify(course), 'utf8');
  const manifest = createReviewManifest(course);
  await saveReviewManifest(join(dir, 'review-manifest.json'), excludeReviewPages(manifest, [manifest.pages[1].id]));
  const prompts = [];
  await generateSummaryArtifacts(join(dir, 'course.json'), {
    endpoint: 'https://gateway.test/v1', apiKey: 'k', retries: 0,
    fetchImpl: async (_url, request) => { prompts.push(JSON.parse(request.body).messages[0].content); return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) }; },
  });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /神经元/);
  assert.doesNotMatch(prompts[0], /不应出现的错误页/);
});

test('summary model calls stop on cancellation without retrying', async () => {
  const controller = new AbortController();
  let calls = 0;
  const pending = callSummaryModel('p', {
    endpoint: 'https://gateway.test/v1', apiKey: 'k', retries: 3, retryBaseMs: 0, signal: controller.signal,
    fetchImpl: (_url, request) => { calls += 1; return new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))); },
  });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, (error) => error.code === 'SUMMARY_CANCELLED');
  assert.equal(calls, 1);
});

test('review suggestions only propose, with OCR guarding template look-alikes', () => {
  assert.ok(ocrSimilarity('动作电位 定义', '动作电位 定义。') >= 0.9);
  assert.equal(ocrSimilarity('神经元', '神经元'), 1);
  assert.equal(ocrSimilarity('', 'x'), null);
  assert.equal(hashDistance('0000000000000000', '000000000000000f'), 4);
  const pages = [
    { id: 'a', order: 0, included: true, ocrText: '神经元模型' },
    { id: 'b', order: 1, included: true, ocrText: '神经元模型' },
    { id: 'c', order: 2, included: true, ocrText: '突触传递' },
    { id: 'd', order: 3, included: true, ocrText: '网络动力学' },
    { id: 'e', order: 4, included: false, ocrText: '网络动力学' },
  ];
  const similar = findSimilarPages(pages, { a: '0000000000000000', b: '0000000000000001', c: '0000000000000003', d: '0000000000000003', e: '0000000000000003' });
  // a/b: text equal. c/d: same template but different text -> no suggestion. e is excluded.
  assert.deepEqual(similar.map((item) => [item.keepId, item.dropId]), [['a', 'b']]);
  assert.deepEqual(suggestReviewGaps([{ firstSeen: 10 }, { firstSeen: 400 }], { minGapSeconds: 180, duration: 700 }), [{ from: 10, to: 400 }, { from: 400, to: 700 }]);
  assert.deepEqual(fineCheckTimes(0, 10, 3), [0, 5, 10]);
  assert.throws(() => fineCheckTimes(10, 5), /细查时间段无效/);
});

async function waitFor(url) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try { if ((await fetch(url)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not start: ${url}`);
}

test('desktop service cancels and retries a running summary; review helpers are read-only', { skip: (!hasPython || !hasFfmpeg) && 'python/ffmpeg unavailable', timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'summary-cancel-'));
  const out = join(dir, 'out');
  await mkdir(join(out, '32324', 'v'), { recursive: true });
  const lessonOut = await lesson(join(out, '32324', 'v'), '01-第一节');
  const video = join(dir, 'v.mp4');
  assert.equal(spawnSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=5', '-t', '60', '-pix_fmt', 'yuv420p', video]).status, 0);
  await writeFile(join(out, 'batch-state.json'), JSON.stringify({ lessons: { a: { courseId: '32324', lessonId: '1', title: '第一节', status: 'completed', out: lessonOut, videoPath: video, sampling: {} } } }));
  await writeFile(join(dir, 'jobs.json'), JSON.stringify({ version: 1, jobs: [{ id: 'j', status: 'completed', request: { mode: 'course', allPages: true, courseId: '32324', sampling: {}, page: { title: 'c' } }, progress: {}, logs: [] }] }));
  let modelCalls = 0;
  const model = createServer(async (req, res) => { modelCalls += 1; for await (const _ of req); setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: 'note' } }] })); }, 1500); });
  await new Promise((r) => model.listen(0, '127.0.0.1', r));
  const port = 18781;
  const child = spawn(process.execPath, ['bin/xjtu-extension-server.mjs', '--port', String(port), '--out', out, '--cache', join(dir, 'cache'), '--jobs', join(dir, 'jobs.json')], { cwd: root, stdio: 'ignore', windowsHide: true });
  t.after(async () => { child.kill(); model.close(); await new Promise((r) => setTimeout(r, 200)); await rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  await waitFor(`${base}/health`);
  const post = async (path, body) => { const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  const config = { endpoint: `http://127.0.0.1:${model.address().port}/v1`, model: 'local' };
  const started = await post('/v1/jobs/j/summaries', { scope: 'course', config });
  assert.equal(started.status, 202);
  const id = started.body.summary.id;
  await new Promise((r) => setTimeout(r, 400));
  assert.equal((await post(`/v1/summaries/${id}/cancel`, {})).status, 202);
  const status = async () => (await (await fetch(`${base}/v1/jobs/j/summaries`)).json()).summaries.find((item) => item.id === id);
  let current;
  for (let attempt = 0; attempt < 40; attempt += 1) { current = await status(); if (current.status !== 'running') break; await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(current.status, 'cancelled');
  assert.equal((await post(`/v1/summaries/${id}/cancel`, {})).status, 409);
  assert.equal((await post(`/v1/summaries/${id}/retry`, { config })).status, 202);
  for (let attempt = 0; attempt < 100; attempt += 1) { current = await status(); if (!['queued', 'running'].includes(current.status)) break; await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(current.status, 'completed');
  assert.ok(modelCalls >= 2);

  const review = `/v1/jobs/j/lessons/1/review`;
  const frame = await post(review, { op: 'frame', time: 3 });
  assert.equal(frame.status, 200);
  assert.match(frame.body.dataUrl, /^data:image\/jpeg;base64,/);
  const fine = await post(review, { op: 'fine-check', from: 0, to: 10, count: 3 });
  assert.deepEqual(fine.body.frames.map((item) => item.time), [0, 5, 10]);
  const suggest = await post(review, { op: 'suggest' });
  assert.ok(Array.isArray(suggest.body.similar) && Array.isArray(suggest.body.gaps));
  const thumbs = await post(review, { op: 'thumbs', pageIds: [...(await (await fetch(`${base}${review}`)).json()).manifest.pages.map((page) => page.id), '../../../etc/passwd'] });
  assert.equal(thumbs.body.thumbs.length, 4);
  assert.equal((await (await fetch(`${base}${review}`)).json()).manifest.revision, 0, 'read-only helpers must not modify the manifest');
  const added = await post(review, { op: 'add-from-video', time: 45 });
  assert.equal(added.status, 202);
  const manual = added.body.manifest.pages.find((page) => page.added);
  assert.equal(manual.chapter, 'B', 'a frame after the last page joins the last chapter');
  assert.equal(added.body.manifest.pages.at(-1).id, manual.id);
});

test('large OCR text does not block review export on an unread child pipe', { skip: !hasPython && 'python/Pillow unavailable' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'review-ocr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = await lesson(dir, 'test', [['A', 'one']]);
  const manifest = createReviewManifest(JSON.parse(await readFile(join(out, 'course.json'), 'utf8')));
  const text = '逐步增加的动画'.repeat(100_000);
  manifest.pages[0].ocrText = text;
  const file = join(out, 'review-manifest.json');
  await saveReviewManifest(file, manifest);
  const result = spawnSync(process.execPath, ['bin/course-review-export.mjs', file], { cwd: root, encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  const saved = await exportedTexts(join(out, 'review-export'));
  assert.equal(saved[0].length, text.length);
});
