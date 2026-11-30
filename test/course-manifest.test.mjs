import test from 'node:test';
import assert from 'node:assert/strict';
import { completeCourseLessons, mergeableCourseLessons } from '../src/course/course-manifest.js';

const keyFor = (id) => `course/${id}/variant`;
const roster = [{ lessonId: '2' }, { lessonId: '1' }];
const rows = { [keyFor('1')]: { status: 'completed', out: 'first' }, [keyFor('2')]: { status: 'completed', out: 'second' } };
test('whole-course merge preserves the scanned roster order and ignores old records', () => {
  assert.deepEqual(completeCourseLessons(roster, { ...rows, 'course/1': { status: 'completed', out: 'old' } }, keyFor).map((row) => row.out), ['second', 'first']);
});
test('whole-course merge rejects missing, failed, duplicated or colliding lessons', () => {
  assert.throws(() => completeCourseLessons(roster, { [keyFor('1')]: rows[keyFor('1')] }, keyFor), /1\/2/);
  assert.throws(() => completeCourseLessons(roster, { ...rows, [keyFor('2')]: { status: 'failed', out: 'failed' } }, keyFor), /1\/2/);
  assert.throws(() => completeCourseLessons([{ lessonId: '1' }, { lessonId: '1' }], rows, keyFor), /重复/);
  assert.throws(() => completeCourseLessons(roster, { ...rows, [keyFor('2')]: rows[keyFor('1')] }, keyFor), /同一个/);
});

test('partial merge accepts explicitly skipped lessons and preserves completed order', () => {
  const partial = mergeableCourseLessons(roster, { ...rows, [keyFor('2')]: { status: 'skipped', out: undefined } }, keyFor, { allowSkipped: true });
  assert.deepEqual(partial.completed.map((row) => row.out), ['first']);
  assert.equal(partial.skipped.length, 1);
});

test('partial merge still rejects an unmarked failed lesson', () => {
  assert.throws(() => mergeableCourseLessons(roster, { ...rows, [keyFor('2')]: { status: 'failed', out: 'failed' } }, keyFor, { allowSkipped: true }), /1\/2/);
});
