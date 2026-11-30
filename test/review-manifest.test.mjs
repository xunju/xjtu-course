import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  addReviewPages,
  createReviewManifest,
  excludeReviewPages,
  loadReviewManifest,
  reorderReviewPages,
  restoreReviewPages,
  saveReviewManifest,
  selectReviewExport,
  setReviewExportSelection,
} from '../src/course/review-manifest.js';

function courseFixture() {
  return {
    source: 'slides.json',
    courseId: '32324',
    title: '计算神经工程',
    chapters: [
      { chapter: '第一章', directory: '01-intro', pages: [
        { slideId: '1', versionId: '1-v1', image: '001-v1.jpg', firstSeen: 0, occurrences: [0], ocrText: '第一页' },
        { slideId: '2', versionId: '2-v1', image: '002-v1.jpg', firstSeen: 10, occurrences: [10], ocrText: '第二页' },
      ] },
      { chapter: '第二章', directory: '02-model', pages: [
        { slideId: '3', versionId: '3-v1', image: '001-v1.jpg', firstSeen: 20, occurrences: [20], ocrText: '第三页' },
      ] },
    ],
  };
}

test('creates a stable ordered page manifest from course.json chapters', () => {
  const manifest = createReviewManifest(courseFixture(), { now: '2026-01-01T00:00:00.000Z' });
  assert.equal(manifest.version, 1);
  assert.equal(manifest.courseId, '32324');
  assert.deepEqual(manifest.pages.map((page) => page.id), [
    '01-intro/001-v1.jpg', '01-intro/002-v1.jpg', '02-model/001-v1.jpg',
  ]);
  assert.deepEqual(manifest.pages.map((page) => page.order), [0, 1, 2]);
  assert.ok(manifest.pages.every((page) => page.included && !page.excluded));
  assert.equal(manifest.exportSelection, null);
});

test('adds pages, excludes/restores them, and keeps export selection valid', () => {
  let manifest = createReviewManifest(courseFixture());
  manifest = setReviewExportSelection(manifest, ['01-intro/001-v1.jpg', '02-model/001-v1.jpg']);
  manifest = excludeReviewPages(manifest, ['02-model/001-v1.jpg'], '画面模糊');
  assert.deepEqual(manifest.exportSelection, ['01-intro/001-v1.jpg']);
  assert.equal(manifest.pages[2].excludeReason, '画面模糊');
  assert.deepEqual(selectReviewExport(manifest).map((page) => page.id), ['01-intro/001-v1.jpg']);

  manifest = restoreReviewPages(manifest, ['02-model/001-v1.jpg']);
  manifest = addReviewPages(manifest, [{ id: 'extra/page.jpg', chapter: '补页', image: 'extra/page.jpg', ocrText: '补录' }], { index: 1 });
  assert.deepEqual(manifest.pages.map((page) => page.id), [
    '01-intro/001-v1.jpg', 'extra/page.jpg', '01-intro/002-v1.jpg', '02-model/001-v1.jpg',
  ]);
  assert.equal(manifest.pages[3].included, true);
});

test('reorders every page and rejects incomplete or duplicate orders', () => {
  const manifest = createReviewManifest(courseFixture());
  const ids = manifest.pages.map((page) => page.id).reverse();
  const reordered = reorderReviewPages(manifest, ids);
  assert.deepEqual(reordered.pages.map((page) => page.id), ids);
  assert.deepEqual(reordered.pages.map((page) => page.order), [0, 1, 2]);
  assert.throws(() => reorderReviewPages(manifest, ids.slice(1)), /every page exactly once/);
  assert.throws(() => reorderReviewPages(manifest, [ids[0], ids[0], ids[2]]), /duplicates/);
});

test('selection defaults to included pages and can be cleared', () => {
  let manifest = createReviewManifest(courseFixture());
  manifest = excludeReviewPages(manifest, ['01-intro/002-v1.jpg']);
  assert.deepEqual(selectReviewExport(manifest).map((page) => page.id), ['01-intro/001-v1.jpg', '02-model/001-v1.jpg']);
  manifest = setReviewExportSelection(manifest, ['02-model/001-v1.jpg']);
  assert.deepEqual(selectReviewExport(manifest).map((page) => page.id), ['02-model/001-v1.jpg']);
  manifest = setReviewExportSelection(manifest, null);
  assert.deepEqual(selectReviewExport(manifest).map((page) => page.id), ['01-intro/001-v1.jpg', '02-model/001-v1.jpg']);
  assert.throws(() => setReviewExportSelection(manifest, ['01-intro/002-v1.jpg']), /excluded/);
});

test('save and load use a staged atomic file and preserve the review state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'review-manifest-'));
  try {
    const path = join(dir, 'review.json');
    let manifest = createReviewManifest(courseFixture());
    manifest = excludeReviewPages(manifest, ['01-intro/002-v1.jpg'], '排除测试');
    await saveReviewManifest(path, manifest);
    const loaded = await loadReviewManifest(path);
    assert.deepEqual(loaded.pages.map((page) => [page.id, page.included, page.excludeReason]), [
      ['01-intro/001-v1.jpg', true, null],
      ['01-intro/002-v1.jpg', false, '排除测试'],
      ['02-model/001-v1.jpg', true, null],
    ]);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).pages.length, 3);
    assert.deepEqual((await readdir(dir)).filter((name) => name.startsWith('review.json.tmp-')), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

