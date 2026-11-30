import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { resolveReviewAsset, storyboardSheetPath } from '../src/course/storyboard-review.js';
import { reviewCellLabel } from '../src/course/storyboard-review-label.js';

test('storyboard review assets stay inside output and allow only review formats', () => {
  const root = resolve('review-output');
  assert.equal(resolveReviewAsset(root, resolve(root, '32324', 'storyboard', 'manifest.json')).endsWith('manifest.json'), true);
  assert.throws(() => resolveReviewAsset(root, resolve(root, '..', 'secret.json')), /输出目录内/);
  assert.throws(() => resolveReviewAsset(root, resolve(root, 'video.mp4')), /storyboard 复核文件/);
});

test('storyboard sheets and cells are addressable for review', () => {
  assert.equal(storyboardSheetPath('C:/out/lesson/storyboard/manifest.json', 3), resolve('C:/out/lesson/storyboard/storyboard-03.png'));
  assert.throws(() => storyboardSheetPath('C:/out/lesson/storyboard/manifest.json', 0), /分镜编号/);
  assert.match(reviewCellLabel({ i: 4, from: 12.5, to: 18.25, frame: 15.2, sharp: 86.3 }), /第 5 格/);
  assert.match(reviewCellLabel({ i: 4, from: 12.5, to: 18.25, frame: 15.2, sharp: 86.3 }), /12.50/);
});
