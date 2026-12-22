/** Verify the smart benchmark export through the desktop API without its MP4. */
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { startDesktopTestServer, stopDesktopTestServer } from './fixtures/desktop-test-server.mjs';

const load = async (file) => JSON.parse(await readFile(file, 'utf8'));
const save = (file, value) => writeFile(file, JSON.stringify(value, null, 2));
export async function prepareReview(data, source) {
  const out = join(data, 'output'); const cache = join(data, 'cache'); const jobs = join(data, 'jobs.json');
  const folder = join(out, '123', 'smart', '01-校对课次');
  assert.ok(!existsSync(jobs) && !existsSync(folder) && !existsSync(join(out, 'batch-state.json')));
  await mkdir(cache, { recursive: true });
  await cp(source, folder, { recursive: true, filter: (path) => !/\.mp4$/i.test(path) });
  const courseFile = join(folder, 'course.json');
  const course = await load(courseFile);
  const videoPath = join(cache, 'not-present.mp4');
  assert.ok(!existsSync(videoPath));
  await save(courseFile, { ...course, source: videoPath });
  const sampling = { interval: 0.3, threshold: 0.03 };
  const lesson = { courseId: '123', lessonId: '456', title: '稳定步骤', pageMode: 'smart', status: 'completed', out: folder, sampling, videoPath };
  await save(join(out, 'batch-state.json'), { courses: { 123: { lessons: [{ lessonId: '456' }] } }, lessons: { '123/456/smart': lesson } });
  await save(jobs, { version: 1, jobs: [{ id: 'review-test', status: 'completed', outputRoot: out, cacheRoot: cache,
    request: { mode: 'course', courseId: '123', strategy: 'smart', sampling, page: { title: '动画恢复' } }, logs: [], progress: {} }] });
  return { out, cache, jobs, folder };
}

export async function verifyReview(folder, api, python = process.env.PYTHON || 'python') {
  const initial = await api('readReview');
  assert.equal(initial.manifest.pages.length, 20);
  assert.equal(initial.exportPages.length, 13);
  const pageIds = initial.manifest.pages.filter((p) => !p.included).map((p) => p.id);
  assert.equal(pageIds.length, 7);
  const { thumbs } = await api('writeReview', { op: 'thumbs', pageIds });
  assert.deepEqual(thumbs.map((t) => t.id), pageIds);
  for (const thumb of thumbs) {
    const original = await readFile(join(folder, thumb.id));
    assert.ok(original.length > 1000);
    assert.deepEqual(Buffer.from(thumb.dataUrl.split(',')[1], 'base64'), original);
  }
  await assert.rejects(api('writeReview', { op: 'frame', time: 0 }), /原视频缓存已不存在|没有可回看的原视频/);
  await api('writeReview', { op: 'restore', pageIds });
  const saved = await api('readReview');
  assert.deepEqual(saved.exportPages.map((p) => p.id), initial.manifest.pages.map((p) => p.id));
  const times = saved.exportPages.map((p) => p.firstSeen);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.equal(new Set(times).size, 20);
  const review = await api('writeReview', { op: 'export', layout: 'original' });
  const published = (await load(join(review.directory, 'course.json'))).chapters.flatMap((c) => c.pages);
  assert.deepEqual(published.map((p) => p.firstSeen), times);
  assert.deepEqual(published.map((p) => p.occurrences), saved.exportPages.map((p) => p.occurrences));
  const { merge } = await api('mergeCourse');
  assert.deepEqual(merge.completed, ['456']);
  await api('exportSiyuan');
  let result;
  for (let n = 0; n < 300; n++) {
    result = (await api('getJob')).siyuan;
    if (['completed', 'partial', 'failed'].includes(result?.status)) break;
    await delay(100);
  }
  assert.equal(result?.status, 'completed', result?.error);
  const course = await load(join(result.directory, 'export.json'));
  assert.equal(course.items[0].slides, 20);
  assert.ok(course.items[0].warnings.some((w) => w.includes('无可用的本地音频')));
  const lesson = join(result.directory, '456');
  const slides = await load(join(lesson, 'slides.json'));
  assert.deepEqual(slides.map((p) => p.capture_t), times);
  for (const [i, slide] of slides.entries()) {
    assert.deepEqual(await readFile(join(lesson, slide.image)), await readFile(join(folder, saved.exportPages[i].id)));
  }
  const checked = spawnSync(python, ['-c', `from pathlib import Path
from pypdf import PdfReader
import json, sys, zipfile
folder, pdf, images, merged = map(Path, sys.argv[1:])
assert len(PdfReader(folder/'course.pdf').pages) == 13
pages = json.loads((folder/'review-manifest.json').read_text(encoding='utf8'))['pages']
expected = [(folder/p['id']).read_bytes() for p in pages]
assert len(expected) == 20
for path in (pdf, merged):
    reader = PdfReader(path)
    assert len(reader.pages) == 20
    for p, data in zip(reader.pages, expected):
        # ImageFile.data may be re-encoded by Pillow; compare the original DCT stream.
        assert len(p.images) == 1 and p['/Resources']['/XObject']['/Image'].get_data() == data, (path, p.page_number)
with zipfile.ZipFile(images) as archive:
    assert [archive.read(n) for n in archive.namelist()] == expected
`, folder, review.path, review.images, merge.mergedPath], { windowsHide: true, encoding: 'utf8', timeout: 60_000 });
  assert.equal(checked.status, 0, checked.error?.message || checked.stderr);
  console.log('Review PASS: 13 selected, 7 restored without source; reviewed PDF, ZIP, course PDF and Siyuan each contain the same 20 ordered images.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('usage: node scripts/check-slide-review.mjs <smart benchmark export>');
  const source = resolve(process.argv[2]);
  const dir = await mkdtemp(join(dirname(source), 'review-check-'));
  console.log('Isolated evidence:', dir);
  const { out, cache, jobs, folder } = await prepareReview(dir, source);
  const { child, port } = await startDesktopTestServer(['--out', out, '--cache', cache, '--jobs', jobs]);
  try {
    await verifyReview(folder, async (op, data) => {
      const path = { getJob: '', mergeCourse: '/merge', exportSiyuan: '/siyuan' }[op] ?? '/lessons/456/review';
      const response = await fetch(`http://127.0.0.1:${port}/v1/jobs/review-test${path}`, {
        signal: AbortSignal.timeout(90_000), ...(['getJob', 'readReview'].includes(op) ? {} : {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data || {}),
        }),
      });
      const json = await response.json();
      if (!response.ok) throw new Error(json.error || `HTTP ${response.status}`);
      return json;
    });
  } finally { await stopDesktopTestServer(child); }
}
