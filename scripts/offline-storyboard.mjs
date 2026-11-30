#!/usr/bin/env node

/**
 * Build track-2 storyboard evidence from videos already present in the local
 * XJTU cache.  This is intentionally offline: it never opens a browser,
 * contacts LMS, or persists signed media URLs.
 *
 * Example:
 *   node scripts/offline-storyboard.mjs \
 *     --cache "E:/.../视频缓存/32324/0.3_0.03_0.999_0.98_0.999_0.99" \
 *     --out "E:/.../xjtu-course-output/32324/0.3_0.03_0.999_0.98_0.999_0.99" \
 *     --lesson-ids 1298000,1298588
 */

import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { runStoryboard } from '../src/storyboard/index.js';
import { commitFile } from '../src/course/file-commit.js';

const args = process.argv.slice(2);
const value = (flag, fallback = null) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : fallback;
};
const cacheRoot = resolve(value('--cache', 'xjtu-course-cache'));
const outRoot = resolve(value('--out', 'xjtu-course-output'));
const requested = String(value('--lesson-ids', '') || '').split(',').map((x) => x.trim()).filter(Boolean);
const limit = Number(value('--limit', 0));
const force = args.includes('--force');
const dryRun = args.includes('--dry-run');

if (!Number.isFinite(limit) || limit < 0 || !Number.isInteger(limit)) throw new Error('--limit must be a non-negative integer');
if (!requested.every((id) => /^\d+$/.test(id))) throw new Error('--lesson-ids must be comma-separated numeric lesson ids');

async function directories(root) {
  const entries = await readdir(root, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name));
}

async function listVideos(root) {
  const entries = await readdir(root, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...await listVideos(path));
    else if (entry.isFile() && entry.name.toLowerCase() === 'video.mp4') files.push(path);
  }
  return files;
}

async function findVideo(root) {
  const files = await listVideos(root);
  if (!files.length) return null;
  const withSize = await Promise.all(files.map(async (path) => ({ path, size: (await stat(path)).size })));
  return withSize.sort((a, b) => b.size - a.size)[0].path;
}

async function findOutputDir(root, lessonId) {
  for (const path of await directories(root)) {
    const courseFile = join(path, 'course.json');
    try {
      const data = JSON.parse(await readFile(courseFile, 'utf8'));
      const source = String(data?.source || '').replaceAll('/', '\\');
      if (source.includes(`\\${lessonId}\\`)) return path;
    } catch {
      // Ignore non-lesson directories and malformed historical exports.
    }
  }
  return null;
}

async function lessonIdsFromCache() {
  const ids = (await directories(cacheRoot)).map((path) => basename(path)).filter((id) => /^\d+$/.test(id));
  return ids.sort((a, b) => Number(a) - Number(b));
}

async function writeStoryboard(videoPath, outputDir) {
  const storyboard = await runStoryboard({
    input: videoPath,
    encode: true,
    transcript: 'off',
    audioStrip: false,
    cache: true,
    strategy: 'compact',
    maxFrames: 96,
  });
  const storyboardDir = join(outputDir, 'storyboard-track-2');
  await mkdir(storyboardDir, { recursive: true });
  for (const sheet of storyboard.sheets ?? []) {
    if (sheet.png) await writeFile(join(storyboardDir, `storyboard-${String(sheet.sheet).padStart(2, '0')}.png`), Buffer.from(sheet.png));
  }
  const manifest = {
    ...storyboard,
    sourceTrack: '2',
    sourceVideo: videoPath,
    offline: true,
    sheets: (storyboard.sheets ?? []).map(({ buffer, png, ...sheet }) => sheet),
  };
  const temporary = join(storyboardDir, 'manifest.json.tmp');
  await writeFile(temporary, JSON.stringify(manifest, null, 2), 'utf8');
  await commitFile(temporary, join(storyboardDir, 'manifest.json'));
  return manifest;
}

const allIds = await lessonIdsFromCache();
const ids = (requested.length ? requested : allIds).filter((id) => allIds.includes(id));
if (!ids.length) throw new Error(`未在缓存根目录找到课次：${cacheRoot}`);
const selected = limit > 0 ? ids.slice(0, limit) : ids;
const results = [];

for (const lessonId of selected) {
  const lessonCache = join(cacheRoot, lessonId);
  const videoPath = await findVideo(lessonCache);
  if (!videoPath) {
    results.push({ lessonId, status: 'failed', error: '缓存目录中没有 video.mp4' });
    continue;
  }
  const outputDir = await findOutputDir(outRoot, lessonId);
  if (!outputDir) {
    results.push({ lessonId, status: 'failed', error: '输出目录中没有匹配 course.json' });
    continue;
  }
  const manifestPath = join(outputDir, 'storyboard-track-2', 'manifest.json');
  if (!force) {
    try {
      const previous = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (previous?.sourceTrack === '2' && previous?.sourceVideo === videoPath) {
        results.push({ lessonId, status: 'skipped', outputDir, manifestPath });
        continue;
      }
    } catch {
      // Missing or malformed manifests are regenerated.
    }
  }
  if (dryRun) {
    results.push({ lessonId, status: 'ready', outputDir, videoPath, manifestPath });
    console.log(`READY ${lessonId} ${videoPath}`);
    continue;
  }
  try {
    const manifest = await writeStoryboard(videoPath, outputDir);
    results.push({ lessonId, status: 'completed', outputDir, manifestPath, sheets: manifest.sheets?.length ?? 0, frames: manifest.plan?.frames ?? 0 });
    console.log(`DONE ${lessonId} sheets=${manifest.sheets?.length ?? 0} frames=${manifest.plan?.frames ?? 0}`);
  } catch (error) {
    results.push({ lessonId, status: 'failed', outputDir, error: String(error?.message ?? error).slice(-1000) });
    console.error(`FAIL ${lessonId}: ${String(error?.message ?? error)}`);
  }
}

console.log(JSON.stringify({ cacheRoot, outRoot, requested: selected, results }, null, 2));
if (results.some((item) => item.status === 'failed')) process.exitCode = 1;
