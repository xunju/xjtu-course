/**
 * Authorized MP4 cache for the XJTU LMS player.
 *
 * The caller supplies an already-authorized URL and, when required, request
 * headers from its own browser session. This module never logs or persists
 * those headers or the signed query string.
 */

import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';

import { parseXjtuMediaUrl } from './xjtu-media.js';
import { commitFile } from './file-commit.js';
import { ensureDiskSpace } from './resource-guard.js';

const RETRYABLE_HTTP = new Set([408, 425, 429]);
const retryableStatus = (status) => RETRYABLE_HTTP.has(status) || status >= 500;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function retryableStreamError(error) {
  const codes = new Set(['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'ENETRESET', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT', 'ERR_STREAM_PREMATURE_CLOSE']);
  for (let current = error, depth = 0; current && depth < 4; current = current.cause, depth += 1) {
    if (codes.has(current.code) || (current.name === 'TypeError' && /terminated|fetch failed|network/i.test(current.message))) return true;
  }
  return false;
}

function cacheKey(media) {
  return createHash('sha256').update(`${media.redactedUrl}|${media.track}`).digest('hex').slice(0, 24);
}

function safeMeta(media, trackOverride) {
  return {
    source: media.redactedUrl,
    track: trackOverride ?? media.track,
    lesson: media.lesson,
    from: media.from,
    to: media.to,
  };
}

/**
 * Download an authorized XJTU MP4 with resumable .part storage.
 *
 * @param {string} url signed MP4 URL captured from the authorized player
 * @param {object} options
 * @param {string} options.dir cache root
 * @param {Record<string,string>} [options.headers] browser-derived headers
 * @param {typeof fetch} [options.fetchImpl] injectable fetch for tests
 * @param {(p:object)=>void} [options.onProgress]
 */
export async function cacheXjtuMp4(url, {
  dir,
  headers = {},
  trackOverride,
  fetchImpl = fetch,
  onProgress,
  checkDiskSpace = ensureDiskSpace,
  retries = 2,
  retryDelays = [500, 1500],
  streamRetries = retries,
} = {}) {
  const media = parseXjtuMediaUrl(url);
  if (!media) throw new Error('expected an XJTU rms-v5 MP4 URL');
  if (!dir) throw new Error('cache directory is required');

  const folder = join(dir, cacheKey(media));
  const target = join(folder, 'video.mp4');
  const part = `${target}.part`;
  const metaPath = join(folder, 'meta.json');
  await mkdir(folder, { recursive: true });

  const complete = await stat(target).catch(() => null);
  if (complete?.size > 0) {
    onProgress?.({ phase: 'cache-hit', path: target, bytes: complete.size, meta: safeMeta(media, trackOverride) });
    return { path: target, bytes: complete.size, cached: true, meta: safeMeta(media, trackOverride) };
  }

  await checkDiskSpace(folder);

  let offset = (await stat(part).catch(() => null))?.size ?? 0;
  const requestHeaders = { ...headers };
  if (offset > 0) requestHeaders.Range = `bytes=${offset}-`;
  onProgress?.({ phase: 'download', bytes: offset, meta: safeMeta(media, trackOverride) });
  let response;
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      response = await fetchImpl(url, { headers: requestHeaders });
      if (response.ok || response.status === 206 || !retryableStatus(response.status) || attempt >= retries) break;
      const cancelled = response.body?.cancel?.();
      if (cancelled) await cancelled.catch(() => {});
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
      if (attempt >= retries) throw error;
    }
    await wait(retryDelays[attempt] ?? retryDelays.at(-1) ?? 0);
  }
  if (!response) throw lastError || new Error('XJTU MP4 request failed');
  if (!response.ok && response.status !== 206) {
    throw new Error(`XJTU MP4 request failed: HTTP ${response.status}`);
  }

  // A server that ignores Range returns 200; discard the partial file before writing.
  if (offset > 0 && response.status !== 206) {
    await rm(part, { force: true });
    offset = 0;
  }

  if (!response.body) throw new Error('XJTU MP4 response has no body');
  const lengthHeader = response.headers.get('content-length');
  const remaining = lengthHeader === null ? null : Number(lengthHeader);
  const rangeHeader = response.headers.get('content-range');
  const range = rangeHeader?.match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/i);
  if (response.status === 206 && rangeHeader && (!range || Number(range[1]) !== offset)) {
    await response.body.cancel().catch(() => {});
    throw new Error('视频续传返回了错误的字节范围，已保留临时文件');
  }
  const total = range && range[3] !== '*' ? Number(range[3]) : Number.isFinite(remaining) && remaining >= 0 ? offset + remaining : null;
  try { await checkDiskSpace(folder, { requiredBytes: total === null ? 0 : total - offset }); }
  catch (error) { await response.body.cancel().catch(() => {}); throw error; }
  let received = offset;
  let checked = offset;
  const monitor = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      const verify = received - checked >= 16 * 1024 * 1024;
      if (verify) checked = received;
      Promise.resolve(verify ? checkDiskSpace(folder, { requiredBytes: total === null ? chunk.length : Math.max(0, total - received) }) : null)
        .then(() => { onProgress?.({ phase: 'download', bytes: received, totalBytes: total, meta: safeMeta(media, trackOverride) }); callback(null, chunk); }, callback);
    },
  });
  const mode = offset > 0 ? 'a' : 'w';
  try {
    await pipeline(Readable.fromWeb(response.body), monitor, createWriteStream(part, { flags: mode }));
  } catch (error) {
    // Network failures can occur after HTTP headers have arrived. Retry the
    // body as a new Range request from the bytes actually flushed to disk.
    if (streamRetries <= 0 || !retryableStreamError(error)) throw error;
    onProgress?.({ phase: 'retry', bytes: (await stat(part).catch(() => null))?.size || 0, meta: safeMeta(media, trackOverride) });
    await wait(retryDelays[Math.max(0, retries - streamRetries)] ?? retryDelays.at(-1) ?? 0);
    return cacheXjtuMp4(url, { dir, headers, trackOverride, fetchImpl, onProgress, checkDiskSpace, retries, retryDelays, streamRetries: streamRetries - 1 });
  }
  const done = await stat(part);
  if (!done.size || (total !== null && done.size !== total)) throw new Error('视频下载不完整，已保留临时文件供重试');
  try { await commitFile(part, target); } catch (error) {
    // A failed copy must not look like a complete video on the next retry.
    await rm(target, { force: true }).catch(() => {});
    throw error;
  }
  // Only safe metadata is persisted; signed URL and headers never enter the cache.
  await writeFile(metaPath, JSON.stringify({ ...safeMeta(media, trackOverride), bytes: done.size }, null, 2), 'utf8');
  onProgress?.({ phase: 'downloaded', path: target, bytes: done.size, meta: safeMeta(media, trackOverride) });
  return { path: target, bytes: done.size, cached: false, meta: safeMeta(media, trackOverride) };
}

export async function readXjtuCacheMeta(path) {
  try { return JSON.parse(await readFile(join(path, 'meta.json'), 'utf8')); } catch { return null; }
}
