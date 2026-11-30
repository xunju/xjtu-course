import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { cacheXjtuMp4, readXjtuCacheMeta } from '../src/course/xjtu-cache.js';

const url = 'https://rms-v5.xjtu.edu.cn/media/0-21301-202609141430-202609141530.mp4?token=secret';

test('download completes when redirected Windows cache rejects rename with EXDEV', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-cache-exdev-'));
  try {
    const script = `import { cacheXjtuMp4 } from './src/course/xjtu-cache.js';
      const result = await cacheXjtuMp4(${JSON.stringify(url)}, { dir: ${JSON.stringify(dir)},
        fetchImpl: async () => new Response('complete-video') });
      console.log(JSON.stringify(result));`;
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', './scripts/fixtures/rename-exdev.mjs', '--input-type=module', '-e', script], { windowsHide: true });
    const result = JSON.parse(stdout);
    assert.equal(await readFile(result.path, 'utf8'), 'complete-video');
    await assert.rejects(readFile(`${result.path}.part`), { code: 'ENOENT' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('downloads XJTU MP4 and persists only redacted metadata', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-cache-'));
  try {
    const result = await cacheXjtuMp4(url, {
      dir,
      headers: { Cookie: 'must-not-persist' },
      fetchImpl: async (_url, init) => {
        assert.equal(init.headers.Cookie, 'must-not-persist');
        return new Response(new Blob(['ppt-bytes']), { status: 200, headers: { 'content-type': 'video/mp4' } });
      },
    });
    assert.equal(await readFile(result.path, 'utf8'), 'ppt-bytes');
    const meta = await readXjtuCacheMeta(join(dir, result.path.split(/[/\\]/).at(-2)));
    assert.equal(meta.source.includes('token='), false);
    assert.equal(JSON.stringify(meta).includes('must-not-persist'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('retries transient XJTU HTTP responses before failing the lesson', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-cache-retry-'));
  try {
    let attempts = 0;
    const result = await cacheXjtuMp4(url, {
      dir,
      retryDelays: [0, 0],
      fetchImpl: async () => {
        attempts += 1;
        if (attempts < 3) return new Response('busy', { status: 429 });
        return new Response('complete-video', { status: 200 });
      },
    });
    assert.equal(attempts, 3);
    assert.equal(await readFile(result.path, 'utf8'), 'complete-video');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('does not retry permanent XJTU HTTP errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-cache-no-retry-'));
  try {
    let attempts = 0;
    await assert.rejects(cacheXjtuMp4(url, {
      dir,
      retryDelays: [0, 0],
      fetchImpl: async () => { attempts += 1; return new Response('forbidden', { status: 403 }); },
    }), /HTTP 403/);
    assert.equal(attempts, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resumes automatically when the network terminates after response headers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-cache-body-retry-'));
  try {
    let attempts = 0;
    const result = await cacheXjtuMp4(url, { dir, retryDelays: [0, 0], fetchImpl: async (_url, init) => {
      attempts += 1;
      if (attempts === 1) return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('abc'));
        setTimeout(() => controller.error(new TypeError('terminated')), 100);
      } }), { headers: { 'content-length': '6' } });
      assert.equal(init.headers.Range, 'bytes=3-');
      return new Response('def', { status: 206, headers: { 'content-length': '3', 'content-range': 'bytes 3-5/6' } });
    } });
    assert.equal(attempts, 2);
    assert.equal(await readFile(result.path, 'utf8'), 'abcdef');
    assert.equal(result.bytes, 6);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('rejects a resumed response that starts at the wrong byte', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-cache-bad-range-'));
  try {
    const first = await cacheXjtuMp4(url, { dir, fetchImpl: async () => new Response('abc') });
    await rm(first.path);
    await writeFile(`${first.path}.part`, 'abc');
    await assert.rejects(cacheXjtuMp4(url, { dir, fetchImpl: async () => new Response('def', { status: 206, headers: { 'content-range': 'bytes 0-2/6' } }) }), /错误的字节范围/);
    assert.equal(await readFile(`${first.path}.part`, 'utf8'), 'abc');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('resumes a partial file with Range and appends 206 body', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-cache-resume-'));
  try {
    // The cache key is opaque; seed the only directory after deriving it from first call.
    const first = await cacheXjtuMp4(url, { dir, fetchImpl: async () => new Response(new Blob(['abc'])) });
    await rm(first.path);
    await writeFile(`${first.path}.part`, 'abc');
    const result = await cacheXjtuMp4(url, {
      dir,
      fetchImpl: async (_url, init) => {
        assert.equal(init.headers.Range, 'bytes=3-');
        return new Response(new Blob(['def']), { status: 206 });
      },
    });
    assert.equal(await readFile(result.path, 'utf8'), 'abcdef');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('download reports actual bytes and refuses insufficient disk space before fetching', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-cache-disk-'));
  try {
    let fetched = false;
    const noSpace = Object.assign(new Error('not enough space'), { code: 'ENOSPC' });
    await assert.rejects(cacheXjtuMp4(url, { dir, checkDiskSpace: async () => { throw noSpace; }, fetchImpl: async () => { fetched = true; } }), { code: 'ENOSPC' });
    assert.equal(fetched, false);
    const required = []; const progress = [];
    const result = await cacheXjtuMp4(url, {
      dir, checkDiskSpace: async (_folder, options) => required.push(options?.requiredBytes || 0),
      fetchImpl: async () => new Response('abcdef', { headers: { 'content-length': '6' } }),
      onProgress: (event) => progress.push(event),
    });
    assert.ok(required.includes(6));
    assert.ok(progress.some((event) => event.phase === 'download' && event.bytes === 6 && event.totalBytes === 6));
    assert.equal(result.bytes, 6);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('incomplete response remains a partial cache instead of being committed as a video', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-cache-incomplete-'));
  try {
    await assert.rejects(cacheXjtuMp4(url, { dir, fetchImpl: async () => new Response('abc', { headers: { 'content-length': '6' } }) }), /视频下载不完整/);
    const folder = join(dir, (await readdir(dir))[0]);
    await assert.rejects(readFile(join(folder, 'video.mp4')), { code: 'ENOENT' });
    assert.equal(await readFile(join(folder, 'video.mp4.part'), 'utf8'), 'abc');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('download rechecks disk headroom during large unknown-length responses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-cache-stream-disk-'));
  try {
    let checks = 0;
    await assert.rejects(cacheXjtuMp4(url, {
      dir,
      checkDiskSpace: async () => { if (++checks >= 3) throw Object.assign(new Error('disk space exhausted'), { code: 'ENOSPC' }); },
      fetchImpl: async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(16 * 1024 * 1024)); controller.close(); } })),
    }), { code: 'ENOSPC' });
    assert.equal(checks, 3);
    const folder = join(dir, (await readdir(dir))[0]);
    await assert.rejects(readFile(join(folder, 'video.mp4')), { code: 'ENOENT' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
