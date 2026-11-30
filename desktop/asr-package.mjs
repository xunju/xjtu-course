/**
 * Distribution helpers for the optional local ASR component.
 *
 * The main installer never contains the model. The component is published as
 * a separate zip next to the desktop installer on the project's release page
 * (built with `npm run asr:component:pack`). Users can install it from that
 * zip, from an unpacked folder, or let the desktop download it.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const ASR_RELEASE_REPOSITORY = 'SAOS-3624/dsh-video-storyboard';
export const ASR_RELEASES_PAGE = `https://github.com/${ASR_RELEASE_REPOSITORY}/releases`;
export const ASR_ASSET_PATTERN = /^XJTU-Course-PDF-ASR-.+-(?:win32-x64|any)\.zip$/i;

export function asrAssetName(manifest) {
  const safe = (value) => String(value).replace(/[^0-9A-Za-z._-]+/g, '-');
  return `XJTU-Course-PDF-ASR-${safe(manifest.id)}-${safe(manifest.version)}-${safe(manifest.platform || 'win32-x64')}.zip`;
}

/** Pick the ASR component asset from a GitHub release (newest version name wins). */
export function findAsrAsset(release) {
  const assets = (release?.assets || []).filter((asset) => ASR_ASSET_PATTERN.test(String(asset?.name || '')) && /^https:\/\/(?:github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com)\//.test(String(asset.browser_download_url || '')));
  if (!assets.length) return null;
  const asset = assets.sort((a, b) => String(b.name).localeCompare(String(a.name), 'en', { numeric: true }))[0];
  const digest = /^sha256:([0-9a-f]{64})$/i.exec(String(asset.digest || ''))?.[1]?.toLowerCase() || null;
  return { name: asset.name, url: asset.browser_download_url, size: Number(asset.size) || null, sha256: digest };
}

/** The component root is the zip root or its single top-level folder. */
export async function findComponentRoot(dir) {
  const has = async (path) => stat(join(path, 'asr-component.json')).then((info) => info.isFile(), () => false);
  if (await has(dir)) return dir;
  const folders = (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  for (const folder of folders) if (await has(join(dir, folder.name))) return join(dir, folder.name);
  throw new Error('压缩包里没有 asr-component.json：这不是 XJTU Course PDF 的本地 ASR 组件包');
}

function run(command, argv, spawnImpl) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawnImpl(command, argv, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', rejectRun);
    child.on('close', (code) => code === 0 ? resolveRun() : rejectRun(new Error(`${command} exited ${code}: ${stderr.slice(-400)}`)));
  });
}

/** Extract a zip with the tools shipped by the OS (tar.exe on Windows 10+). */
export async function extractZip(zipPath, destination, { platform = process.platform, spawnImpl = spawn } = {}) {
  if (platform === 'win32') {
    const systemTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    try { await run(systemTar, ['-xf', zipPath, '-C', destination], spawnImpl); return; } catch (error) {
      // Very old Windows builds have no tar.exe; PowerShell can always expand zips.
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zipPath.replaceAll("'", "''")}' -DestinationPath '${destination.replaceAll("'", "''")}' -Force`], spawnImpl).catch(() => { throw error; });
      return;
    }
  }
  await run('python3', ['-m', 'zipfile', '-e', zipPath, destination], spawnImpl);
}

/** Stream a download to disk, reporting progress and verifying SHA-256 when known. */
export async function downloadFile(url, target, { fetchImpl = fetch, onProgress = null, expectedSha256 = null, signal = null } = {}) {
  const response = await fetchImpl(url, { redirect: 'follow', ...(signal ? { signal } : {}) });
  if (!response.ok || !response.body) throw new Error(`下载失败（HTTP ${response.status}）`);
  const total = Number(response.headers.get('content-length')) || null;
  const temporary = `${target}.part`;
  const hash = createHash('sha256');
  const file = createWriteStream(temporary);
  let received = 0;
  let lastReport = 0;
  try {
    for await (const chunk of response.body) {
      const buffer = Buffer.from(chunk);
      hash.update(buffer);
      received += buffer.length;
      if (!file.write(buffer)) await new Promise((resolveDrain) => file.once('drain', resolveDrain));
      if (onProgress && Date.now() - lastReport > 250) { lastReport = Date.now(); onProgress({ received, total }); }
    }
    await new Promise((resolveClose, rejectClose) => file.end((error) => error ? rejectClose(error) : resolveClose()));
    const actual = hash.digest('hex');
    if (expectedSha256 && actual !== expectedSha256.toLowerCase()) throw new Error('下载的组件包校验失败（SHA-256 不一致），已丢弃，请重试');
    await rename(temporary, target);
    onProgress?.({ received, total: total || received, done: true });
    return { path: target, bytes: received, sha256: actual };
  } catch (error) {
    file.destroy();
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
