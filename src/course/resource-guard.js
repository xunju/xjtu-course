import { statfs } from 'node:fs/promises';
import { availableParallelism, freemem } from 'node:os';
import { requestedParallelLimit } from './parallel.js';

const MiB = 1024 * 1024;
export const diskReserveBytes = 256 * MiB;
// A conservative admission estimate for one local lesson worker. The actual
// download is checked again with ensureDiskSpace before it starts.
export const diskWorkerBytes = 1024 * MiB;

export async function availableDiskBytes(path, { statfsImpl = statfs } = {}) {
  const info = await statfsImpl(path);
  const available = Number(info.bavail) * Number(info.bsize);
  if (!Number.isFinite(available) || available < 0) throw new Error('无法读取输出磁盘剩余空间');
  return available;
}

export async function ensureDiskSpace(path, { requiredBytes = 0, reserveBytes = diskReserveBytes, statfsImpl = statfs } = {}) {
  const available = await availableDiskBytes(path, { statfsImpl });
  const needed = Math.max(0, Number(requiredBytes) || 0) + reserveBytes;
  if (!Number.isFinite(available) || available < needed) {
    const error = new Error('磁盘空间不足：可用 ' + Math.floor(available / MiB) + ' MiB，需要至少 ' + Math.ceil(needed / MiB) + ' MiB。请释放空间或在设置中切换存储目录。');
    error.code = 'ENOSPC';
    throw error;
  }
  return { availableBytes: available, requiredBytes: needed };
}

// Two native threads per worker, one core left for the UI when available.
// Memory budgets are admission estimates, not a promise of a hard OS limit.
export function processingCapacity(requested, {
  freeBytes = freemem(), cpuCount = availableParallelism(),
  reserveBytes = 512 * MiB, workerBytes = 512 * MiB,
  diskFreeBytes = Number.POSITIVE_INFINITY, diskReserve = diskReserveBytes,
  diskWorker = diskWorkerBytes,
} = {}) {
  const requestedLimit = requestedParallelLimit(requested);
  const byCpu = Math.max(1, Math.floor((cpuCount - 1) / 2));
  const byMemory = Math.max(0, Math.floor((freeBytes - reserveBytes) / workerBytes));
  const byDisk = Number.isFinite(diskFreeBytes)
    ? Math.max(0, Math.floor((diskFreeBytes - diskReserve) / Math.max(1, diskWorker)))
    : requestedLimit;
  return Math.min(requestedLimit, byCpu, byMemory, byDisk);
}

export async function waitForProcessingCapacity(active, requested, {
  capacity = () => processingCapacity(requested),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  timeoutMs = 60000,
  onWait,
} = {}) {
  const started = now();
  let notified = false;
  for (;;) {
    const allowed = await capacity();
    if (allowed > active.size) return allowed;
    if (!notified) { onWait?.(allowed); notified = true; }
    if (active.size) {
      // Existing workers finish normally; only new admissions are delayed.
      await Promise.race([...active, sleep(1000)]);
    } else {
      if (now() - started >= timeoutMs) throw new Error('可用内存或输出磁盘空间持续不足，已停止启动新的处理任务；请关闭其他应用、释放磁盘或切换存储目录后重试。');
      await sleep(1000);
    }
  }
}
