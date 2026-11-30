import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureDiskSpace, processingCapacity, waitForProcessingCapacity } from '../src/course/resource-guard.js';

const MiB = 1024 * 1024;
test('disk guard accounts for the remaining download and preserves a safety reserve', async () => {
  const statfsImpl = async () => ({ bavail: 512, bsize: MiB });
  assert.equal((await ensureDiskSpace('unused', { requiredBytes: 128 * MiB, statfsImpl })).availableBytes, 512 * MiB);
  await assert.rejects(ensureDiskSpace('unused', { requiredBytes: 300 * MiB, statfsImpl }), { code: 'ENOSPC' });
});

test('worker admission respects memory, CPU, and user-selected concurrency', () => {
  assert.equal(processingCapacity(3, { freeBytes: 8 * 1024 * MiB, cpuCount: 8 }), 3);
  assert.equal(processingCapacity(3, { freeBytes: 8 * 1024 * MiB, cpuCount: 2 }), 1);
  assert.equal(processingCapacity(3, { freeBytes: 1400 * MiB, cpuCount: 8 }), 1);
  assert.equal(processingCapacity(3, { freeBytes: 800 * MiB, cpuCount: 8 }), 0);
  assert.equal(processingCapacity(1, { freeBytes: 8 * 1024 * MiB, cpuCount: 16 }), 1);
});

test('worker admission also clamps by output-disk headroom', () => {
  const free = 16 * 1024 * MiB;
  assert.equal(processingCapacity(10, { freeBytes: free, cpuCount: 32, diskFreeBytes: 3 * 1024 * MiB }), 2);
  assert.equal(processingCapacity(10, { freeBytes: free, cpuCount: 32, diskFreeBytes: 900 * MiB }), 0);
  assert.equal(processingCapacity(10, { freeBytes: free, cpuCount: 32 }), 10);
});

test('admission waits for memory recovery without cancelling running workers', async () => {
  let polls = 0; let warnings = 0;
  const result = await waitForProcessingCapacity(new Set(), 2, {
    capacity: () => ++polls < 3 ? 0 : 2,
    sleep: async () => {}, onWait: () => { warnings++; },
  });
  assert.equal(result, 2);
  assert.equal(polls, 3);
  assert.equal(warnings, 1);
  let finish;
  const task = new Promise((resolve) => { finish = resolve; });
  const active = new Set([task]);
  task.then(() => active.delete(task));
  const admission = waitForProcessingCapacity(active, 1, { capacity: () => 1, sleep: () => new Promise(() => {}) });
  finish();
  assert.equal(await admission, 1);
});

test('admission accepts an asynchronous disk-aware capacity probe', async () => {
  let calls = 0;
  const result = await waitForProcessingCapacity(new Set(), 2, {
    capacity: async () => { calls += 1; return calls < 2 ? 0 : 2; },
    sleep: async () => {},
  });
  assert.equal(result, 2);
  assert.equal(calls, 2);
});

test('sustained memory pressure fails clearly instead of waiting forever', async () => {
  let elapsed = 0;
  await assert.rejects(waitForProcessingCapacity(new Set(), 2, {
    capacity: () => 0, now: () => elapsed, timeoutMs: 2,
    sleep: async () => { elapsed++; },
  }), /可用内存或输出磁盘空间持续不足/);
});
