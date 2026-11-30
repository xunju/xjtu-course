import { availableParallelism } from 'node:os';

export const MAX_PARALLEL = 10;
export const PARALLEL_CHOICES = Object.freeze(['auto', 1, 2, 3, 5, 8, 10]);

export function normalizeParallel(value = 2) {
  const raw = String(value ?? '2').trim().toLowerCase();
  if (raw === 'auto') return 'auto';
  if (!/^\d+$/.test(raw)) throw new Error('并行数必须选择自动或 1、2、3、5、8、10');
  const number = Number(raw);
  if (!PARALLEL_CHOICES.includes(number)) throw new Error('并行数必须选择自动或 1、2、3、5、8、10');
  return number;
}

export function requestedParallelLimit(value) {
  const normalized = normalizeParallel(value);
  return normalized === 'auto' ? MAX_PARALLEL : normalized;
}

// Each OCR/FFmpeg worker is allowed up to two native threads. With a high
// requested concurrency, reducing that budget prevents N workers from
// multiplying into an unbounded native-thread storm.
export function workerThreadsFor(value, { cpuCount = availableParallelism() } = {}) {
  const requested = requestedParallelLimit(value);
  const available = Math.max(1, Number(cpuCount) || 1);
  return requested >= 5 || available <= requested * 2 ? 1 : 2;
}
