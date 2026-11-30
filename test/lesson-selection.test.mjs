import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSelectedLessonIds, selectedLessonRoster, selectionMode } from '../src/course/lesson-selection.js';

const roster = [
  { lessonId: '1', title: '第一节', page: 1 },
  { lessonId: '2', title: '第二节', page: 1 },
  { lessonId: '3', title: '第三节', page: 2 },
];

test('没有选择时默认保留完整课次名单', () => {
  const result = normalizeSelectedLessonIds(roster);
  assert.deepEqual(result.selectedIds, ['1', '2', '3']);
  assert.deepEqual(result.excludedIds, []);
});

test('选择课次按原课程顺序返回并记录排除项', () => {
  const result = selectedLessonRoster(roster, ['3', '1', '1']);
  assert.deepEqual(result.selectedIds, ['1', '3']);
  assert.deepEqual(result.excludedIds, ['2']);
  assert.deepEqual(result.selectedRoster.map((lesson) => lesson.lessonId), ['1', '3']);
});

test('未知课次和空选择会明确报错', () => {
  assert.throws(() => normalizeSelectedLessonIds(roster, ['9']), /不存在/);
  assert.throws(() => normalizeSelectedLessonIds(roster, []), /至少选择/);
});

test('处理模式只接受快速生成或生成后校对', () => {
  assert.equal(selectionMode('review'), 'review');
  assert.equal(selectionMode(), 'fast');
  assert.throws(() => selectionMode('unknown'), /处理模式/);
});
