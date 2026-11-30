import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_PARALLEL, normalizeParallel, requestedParallelLimit, workerThreadsFor } from '../src/course/parallel.js';
import { processingCapacity } from '../src/course/resource-guard.js';

test('parallel settings accept auto and supported manual levels', () => {
  assert.equal(normalizeParallel('auto'), 'auto');
  assert.deepEqual([1, 2, 3, 5, 8, 10].map(normalizeParallel), [1, 2, 3, 5, 8, 10]);
  assert.equal(requestedParallelLimit('auto'), MAX_PARALLEL);
  assert.equal(requestedParallelLimit('5'), 5);
  assert.throws(() => normalizeParallel(4), /自动或 1、2、3、5、8、10/);
  assert.throws(() => normalizeParallel(11), /自动或 1、2、3、5、8、10/);
});

test('resource capacity clamps auto and high requested levels by CPU and memory', () => {
  const memory = 16 * 1024 * 1024 * 1024;
  assert.equal(processingCapacity('auto', { freeBytes: memory, cpuCount: 16 }), 7);
  assert.equal(processingCapacity(10, { freeBytes: memory, cpuCount: 8 }), 3);
  assert.equal(processingCapacity(10, { freeBytes: 1400 * 1024 * 1024, cpuCount: 32 }), 1);
});

test('worker thread budget drops to one for high concurrency', () => {
  assert.equal(workerThreadsFor(2, { cpuCount: 8 }), 2);
  assert.equal(workerThreadsFor(5, { cpuCount: 16 }), 1);
  assert.equal(workerThreadsFor('auto', { cpuCount: 32 }), 1);
});
