/**
 * Optional local ASR component package.
 *
 * The desktop application ships the client and doctor only. A component
 * package carries its own service executable, model files and a small
 * `asr-component.json` manifest. Installation is a staged directory swap so
 * an interrupted upgrade leaves the previous component usable.
 */

import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isLoopback } from './asr.js';

export const ASR_COMPONENT_MANIFEST = 'asr-component.json';
export const ASR_COMPONENT_FORMAT = 1;

function platformId() {
  if (process.platform === 'win32' && process.arch === 'x64') return 'win32-x64';
  if (process.platform === 'win32' && process.arch === 'arm64') return 'win32-arm64';
  if (process.platform === 'darwin' && process.arch === 'arm64') return 'darwin-arm64';
  if (process.platform === 'darwin') return 'darwin-x64';
  if (process.platform === 'linux' && process.arch === 'arm64') return 'linux-arm64';
  if (process.platform === 'linux') return 'linux-x64';
  return `${process.platform}-${process.arch}`;
}

function inside(root, target) {
  const r = resolve(root);
  const t = resolve(target);
  const cmp = process.platform === 'win32' ? (value) => value.toLowerCase() : (value) => value;
  return cmp(t) === cmp(r) || cmp(t).startsWith(`${cmp(r)}${sep}`);
}

function commandArray(value, label) {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${label} 必须是非空命令数组`);
  }
  return value.map((item) => item.trim());
}

export function normalizeAsrComponentManifest(raw = {}) {
  if (!raw || typeof raw !== 'object') throw new Error('ASR 组件清单不是对象');
  const id = String(raw.id ?? '').trim();
  const version = String(raw.version ?? '').trim();
  const baseUrl = String(raw.baseUrl ?? '').trim().replace(/\/$/, '');
  const model = String(raw.model ?? '').trim();
  if (Number(raw.format ?? ASR_COMPONENT_FORMAT) !== ASR_COMPONENT_FORMAT) throw new Error(`不支持的 ASR 组件清单格式：${raw.format}`);
  if (!id || !/^[a-z0-9][a-z0-9._-]{1,80}$/i.test(id)) throw new Error('ASR 组件 id 无效');
  if (!version) throw new Error('ASR 组件缺少 version');
  if (!baseUrl || !isLoopback(baseUrl)) throw new Error('ASR 组件 baseUrl 必须指向本机地址');
  if (!model) throw new Error('ASR 组件缺少 model');
  const start = commandArray(raw.start ?? raw.manage?.start, 'start');
  if (isAbsolute(start[0]) || start[0].split(/[\\/]/).includes('..')) throw new Error('start 的可执行文件必须位于组件目录内');
  const stop = raw.stop ?? raw.manage?.stop;
  if (stop !== undefined && stop !== null && typeof stop !== 'string') throw new Error('stop 必须是字符串');
  const files = Array.isArray(raw.files) ? raw.files.map(String).map((item) => item.trim()).filter(Boolean) : [];
  if (files.some((item) => isAbsolute(item) || item.split(/[\\/]/).includes('..'))) throw new Error('files 不能越过组件目录');
  return {
    format: Number(raw.format ?? ASR_COMPONENT_FORMAT),
    id,
    version,
    platform: String(raw.platform ?? 'win32-x64'),
    baseUrl,
    model,
    language: String(raw.language ?? 'zh'),
    start,
    ...(stop ? { stop: String(stop) } : {}),
    ...(files.length ? { files } : {}),
  };
}

export async function readAsrComponentManifest(root) {
  const file = resolve(root, ASR_COMPONENT_MANIFEST);
  return normalizeAsrComponentManifest(JSON.parse(await readFile(file, 'utf8')));
}

export async function inspectAsrComponent(root) {
  const componentRoot = resolve(root);
  try { await stat(componentRoot); } catch { return { installed: false, ready: false, root: componentRoot, status: 'missing' }; }
  let manifest;
  try { manifest = await readAsrComponentManifest(componentRoot); }
  catch (error) { return { installed: true, ready: false, root: componentRoot, status: 'invalid', error: error.message }; }
  if (manifest.platform && manifest.platform !== 'any' && manifest.platform !== platformId()) {
    return { installed: true, ready: false, root: componentRoot, status: 'unsupported-platform', manifest, error: `组件平台为 ${manifest.platform}，当前平台为 ${platformId()}` };
  }
  const requiredFiles = [manifest.start[0], ...(manifest.files ?? [])];
  const missing = [];
  for (const file of requiredFiles) {
    const target = resolve(componentRoot, file);
    if (!inside(componentRoot, target)) missing.push(file);
    else { try { await stat(target); } catch { missing.push(file); } }
  }
  return {
    installed: true,
    ready: missing.length === 0,
    root: componentRoot,
    status: missing.length ? 'incomplete' : 'ready',
    manifest,
    missing,
    start: [resolve(componentRoot, manifest.start[0]), ...manifest.start.slice(1)],
  };
}

export function asrConfigFromComponent(root, manifest) {
  const normalized = normalizeAsrComponentManifest(manifest);
  const componentRoot = resolve(root);
  const start = [resolve(componentRoot, normalized.start[0]), ...normalized.start.slice(1)];
  return {
    enabled: true,
    baseUrl: normalized.baseUrl,
    model: normalized.model,
    language: normalized.language,
    manage: {
      start,
      cwd: componentRoot,
      ...(normalized.stop ? { stop: normalized.stop } : {}),
      healthPath: '/health',
    },
  };
}

// A component bundles an interpreter and model (hundreds of MB). Keep exactly
// one recoverable copy (the newest backup/removed directory) so repeated
// upgrades do not silently fill the disk.
async function pruneComponentCopies(targetRoot, keep) {
  const parent = dirname(targetRoot);
  const prefix = `${basename(targetRoot)}.`;
  const names = await readdir(parent).catch(() => []);
  for (const name of names) {
    if (!name.startsWith(prefix) || !/^(?:backup|removed)-\d+$/.test(name.slice(prefix.length))) continue;
    const path = join(parent, name);
    if (keep && resolve(path) === resolve(keep)) continue;
    await rm(path, { recursive: true, force: true }).catch(() => {});
  }
}

export async function installAsrComponent(source, target) {
  const sourceRoot = resolve(source);
  const targetRoot = resolve(target);
  if (inside(sourceRoot, targetRoot) || inside(targetRoot, sourceRoot)) throw new Error('组件源目录和安装目录不能互相包含');
  const sourceStatus = await inspectAsrComponent(sourceRoot);
  if (!sourceStatus.ready) throw new Error(sourceStatus.error || `组件不完整：${(sourceStatus.missing || []).join('、')}`);
  await mkdir(resolve(targetRoot, '..'), { recursive: true });
  const staging = `${targetRoot}.staging-${randomUUID()}`;
  await cp(sourceRoot, staging, { recursive: true, force: true });
  const staged = await inspectAsrComponent(staging);
  if (!staged.ready) { await rm(staging, { recursive: true, force: true }); throw new Error(`组件复制后校验失败：${(staged.missing || []).join('、')}`); }
  let backup = null;
  try {
    try { await stat(targetRoot); } catch { /* new install */ }
    if (await stat(targetRoot).then(() => true).catch(() => false)) {
      backup = `${targetRoot}.backup-${Date.now()}`;
      await rename(targetRoot, backup);
    }
    await rename(staging, targetRoot);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    if (backup) await rename(backup, targetRoot).catch(() => {});
    throw error;
  }
  await pruneComponentCopies(targetRoot, backup);
  return { root: targetRoot, backup, manifest: staged.manifest };
}

export async function uninstallAsrComponent(target) {
  const targetRoot = resolve(target);
  try { await stat(targetRoot); } catch { return { removed: false, root: targetRoot }; }
  const backup = `${targetRoot}.removed-${Date.now()}`;
  await rename(targetRoot, backup);
  await pruneComponentCopies(targetRoot, backup);
  return { removed: true, root: targetRoot, backup };
}

export function formatAsrComponentStatus(status) {
  if (!status?.installed) return `本地 ASR 组件：未安装\n目录：${status?.root || ''}`;
  if (!status.ready) return `本地 ASR 组件：${status.status}\n目录：${status.root}\n${status.error || `缺少：${(status.missing || []).join('、')}`}`;
  return `本地 ASR 组件：已就绪\n${status.manifest.id} ${status.manifest.version}\n目录：${status.root}\n端点：${status.manifest.baseUrl}\n模型：${status.manifest.model}`;
}

/** Whether an asr.json was written for the component installed at `root`. */
export function isComponentOwnedAsrConfig(config, root) {
  const cwd = config?.manage?.cwd;
  if (!cwd) return false;
  const cmp = process.platform === 'win32' ? (value) => value.toLowerCase() : (value) => value;
  return cmp(resolve(String(cwd))) === cmp(resolve(String(root)));
}

/**
 * Remove the component's primary ASR target from asr.json after uninstall,
 * keeping user settings such as the cloud fallback. Without this the
 * transcript step would keep trying to launch a deleted executable.
 */
export function releaseComponentAsrConfig(config, root) {
  if (!isComponentOwnedAsrConfig(config, root)) return null;
  const { baseUrl, model, manage, ...rest } = config;
  return rest;
}
