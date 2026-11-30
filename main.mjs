import { app, BrowserWindow, ipcMain, shell, clipboard, safeStorage, dialog, Tray, Menu, nativeImage, session } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir, copyFile, realpath, unlink } from 'node:fs/promises';
import { resolve, join, delimiter, basename, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { validateSampling, samplingPresets } from '../src/course/sampling.js';
import { lmsExpression, scanAllLmsPages } from '../src/course/lms-page.js';
import { commitFile } from '../src/course/file-commit.js';
import { checkForDesktopUpdate, trustedReleaseUrl } from './updates.mjs';
import { normalizeParallel } from '../src/course/parallel.js';
import { resolveReviewAsset, storyboardSheetPath } from '../src/course/storyboard-review.js';
import { asrComponentManifest, doctorAsr } from '../src/storyboard/asr-doctor.js';
import { asrConfigFromComponent, formatAsrComponentStatus, inspectAsrComponent, installAsrComponent, uninstallAsrComponent } from '../src/storyboard/asr-component.js';

const require = createRequire(import.meta.url);
let keytar = null;
try { keytar = require('keytar'); } catch { /* optional native credential backend */ }
const CREDENTIAL_SERVICE = 'XJTU Course PDF';
const CREDENTIAL_ACCOUNT = 'lms';
const SUMMARY_CREDENTIAL_SERVICE = 'XJTU Course PDF Summary';
const SUMMARY_CREDENTIAL_ACCOUNT = 'api-key';

const PORT = 8765;
const SERVICE_REVISION = '2026-11-16-r3';
// Keep the desktop client's embedded Chromium separate from the legacy Edge
// bridge, which commonly occupies 9333 during development.
const CDP_PORT = 9344;
const API = `http://127.0.0.1:${PORT}`;
const ROOT = app.isPackaged ? app.getAppPath() : resolve(fileURLToPath(new URL('..', import.meta.url)));
const DATA = join(app.getPath('userData'), 'data');
const DEFAULT_OUTPUT = join(DATA, 'output');
const DEFAULT_CACHE = join(DATA, 'cache');
const JOBS = join(DATA, 'jobs.json');
let outputDir = DEFAULT_OUTPUT;
let cacheDir = DEFAULT_CACHE;
let mainWindow;
let loginWindow;
let serviceProcess;
let tray;
let quitting = false;
const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) app.quit();
app.on('second-instance', () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } });
app.on('before-quit', () => { quitting = true; });

app.commandLine.appendSwitch('remote-debugging-port', String(CDP_PORT));

function nodeBinary() {
  const bundled = join(app.isPackaged ? process.resourcesPath : ROOT, 'runtime', process.platform === 'win32' ? 'node.exe' : 'bin/node');
  if (existsSync(bundled)) return bundled;
  return process.env.npm_node_execpath || 'node';
}
async function health() {
  try {
    const response = await fetch(`${API}/health`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return false;
    const value = await response.json();
    if (value.service !== 'xjtu-extension-server' || value.serviceRevision !== SERVICE_REVISION || value.runtimeLayout !== 'portable-v1' || value.cdpPort !== CDP_PORT || resolve(value.outputRoot || '') !== resolve(outputDir) || resolve(value.cacheRoot || '') !== resolve(cacheDir)) throw new Error('8765 端口的后台服务配置或运行时版本不匹配，请等待旧任务结束后重新打开桌面版');
    return true;
  } catch (error) { if (error.message?.includes('8765')) throw error; return false; }
}
async function readSettingsFile() {
  try { return JSON.parse(await readFile(join(DATA, 'settings.json'), 'utf8')); } catch { return {}; }
}
async function writeSettingsFile(settings) {
  await mkdir(DATA, { recursive: true });
  const target = join(DATA, 'settings.json');
  await writeFile(`${target}.tmp`, JSON.stringify(settings, null, 2), 'utf8');
  await commitFile(`${target}.tmp`, target);
}
function normalizeOutputDir(value) {
  const raw = String(value ?? '').trim();
  return raw ? resolve(raw) : DEFAULT_OUTPUT;
}
function normalizeCacheDir(value) {
  const raw = String(value ?? '').trim();
  return raw ? resolve(raw) : DEFAULT_CACHE;
}
function normalizeSummarySettings(value = {}) {
  const endpoint = String(value.endpoint ?? '').trim().replace(/\/$/, '');
  const model = String(value.model ?? 'deepseek-chat').trim() || 'deepseek-chat';
  const wireApi = String(value.wireApi ?? 'chat').toLowerCase();
  if (!['chat', 'responses'].includes(wireApi)) throw new Error('总结 API 必须选择 chat 或 responses');
  const temperature = Number(value.temperature ?? 0.1);
  const maxOutputTokens = Number(value.maxOutputTokens ?? 4096);
  const includePdf = Boolean(value.includePdf);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) throw new Error('总结温度必须在 0～2 之间');
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 256 || maxOutputTokens > 32768) throw new Error('总结最大输出必须在 256～32768 之间');
  return { endpoint, model, wireApi, temperature: Number(temperature.toFixed(3)), maxOutputTokens, includePdf };
}
function normalizeVideoTrack(value) {
  const track = String(value ?? '2').toLowerCase();
  if (!['auto', '0', '1', '2'].includes(track)) throw new Error('视频轨道必须选择自动、0、1 或 2');
  return track;
}
function normalizeProcessingStrategy(value) {
  const strategy = String(value ?? 'legacy').toLowerCase();
  if (!['legacy', 'storyboard'].includes(strategy)) throw new Error('处理策略必须选择传统采样或 storyboard 分镜');
  return strategy;
}
function normalizeRoi(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const values = raw.split(',').map(Number);
  if (values.length !== 8 || values.some((item) => !Number.isFinite(item) || item < 0 || item > 1)) throw new Error('ROI 必须是 8 个 0～1 之间的坐标');
  return values.map((item) => Number(item.toFixed(6))).join(',');
}
async function waitForServiceDown() {
  for (let i = 0; i < 40; i += 1) {
    try { await fetch(`${API}/health`, { signal: AbortSignal.timeout(300) }); } catch { return; }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('本地后台服务未能停止，无法切换存储目录');
}
async function restartService(nextOutputDir, nextCacheDir = cacheDir) {
  const available = await fetch(`${API}/health`, { signal: AbortSignal.timeout(1500) }).catch(() => null);
  if (available) await api('/shutdown', { method: 'POST' });
  await waitForServiceDown();
  outputDir = nextOutputDir;
  cacheDir = nextCacheDir;
  await startService();
}
async function startService() {
  await mkdir(DATA, { recursive: true });
  const saved = await readSettingsFile();
  outputDir = normalizeOutputDir(saved.outputDir);
  cacheDir = normalizeCacheDir(saved.cacheDir);
  await mkdir(outputDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  // An older detached service can outlive the EXE upgrade. Replace it only
  // after confirming its identity, output root, and absence of active work.
  const existing = await fetch(`${API}/health`, { signal: AbortSignal.timeout(1500) }).then((response) => response.ok ? response.json() : null).catch(() => null);
  if (existing?.service === 'xjtu-extension-server' && existing.cdpPort === CDP_PORT && resolve(existing.outputRoot || '') === resolve(outputDir) && (!existing.cacheRoot || resolve(existing.cacheRoot) === resolve(cacheDir)) && (existing.serviceRevision !== SERVICE_REVISION || existing.runtimeLayout !== 'portable-v1')) {
    const { jobs = [] } = await api('/v1/jobs');
    if (jobs.some((job) => ['queued', 'running'].includes(job.status))) throw new Error('旧版后台仍有任务运行，请等待任务结束后重新打开桌面版');
    await api('/shutdown', { method: 'POST' });
    await waitForServiceDown();
  }
  if (await health()) return;
  const node = nodeBinary();
  const runtime = join(app.isPackaged ? process.resourcesPath : ROOT, 'runtime');
  const runtimePython = join(runtime, 'python-base');
  const runtimeFfmpeg = join(runtime, 'ffmpeg', 'bin');
  serviceProcess = spawn(node, [join(ROOT, 'bin', 'xjtu-extension-server.mjs'), '--port', String(PORT), '--cdp-port', String(CDP_PORT), '--out', outputDir, '--cache', cacheDir, '--jobs', JOBS], { cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ...(existsSync(join(runtimePython, 'python.exe')) ? { PYTHON: join(runtimePython, 'python.exe'), PYTHONHOME: runtimePython, PYTHONNOUSERSITE: '1', PYTHONIOENCODING: 'utf-8' } : {}), PATH: `${runtime}${delimiter}${runtimePython}${delimiter}${runtimeFfmpeg}${delimiter}${join(runtime, 'Scripts')}${delimiter}${process.env.PATH || ''}`, PYTHONPATH: [join(runtime, 'python-packages'), process.env.PYTHONPATH || ''].filter(Boolean).join(delimiter) } });
  serviceProcess.unref();
  for (let i = 0; i < 40; i += 1) { if (await health()) return; await new Promise((r) => setTimeout(r, 250)); }
  throw new Error('本地后台服务启动失败，请检查 Node/Python/FFmpeg 环境');
}
async function api(path, init) {
  const response = await fetch(`${API}${path}`, { ...init, headers: { 'content-type': 'application/json', ...(init?.headers || {}) } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `服务请求失败（${response.status}）`);
  return body;
}
function createMainWindow() {
  mainWindow = new BrowserWindow({ width: 1220, height: 820, minWidth: 980, minHeight: 680, title: 'XJTU 课程 PDF', webPreferences: { preload: join(ROOT, 'desktop', 'preload.cjs'), contextIsolation: true, sandbox: true } });
  mainWindow.loadFile(join(ROOT, 'desktop', 'index.html'));
  mainWindow.on('close', (event) => {
    if (quitting) return;
    event.preventDefault(); mainWindow.hide(); loginWindow?.hide();
    api('/v1/jobs').then(({ jobs }) => {
      if (!jobs.some((job) => ['queued', 'running'].includes(job.status))) app.quit();
      else tray?.displayBalloon({ title: '课程任务继续运行', content: '可以从系统托盘重新打开主界面，LMS 会话将继续用于视频捕获。' });
    }).catch(() => app.quit());
  });
}
function createLoginWindow() {
  if (loginWindow && !loginWindow.isDestroyed()) { loginWindow.show(); loginWindow.focus(); return loginWindow; }
  loginWindow = new BrowserWindow({ width: 1200, height: 850, title: '登录 XJTU LMS', webPreferences: { contextIsolation: true, sandbox: true, partition: 'persist:xjtu-lms', backgroundThrottling: false } });
  loginWindow.loadURL('https://lms.xjtu.edu.cn/user/courses#/');
  loginWindow.on('close', (event) => { if (!quitting) { event.preventDefault(); loginWindow.hide(); } });
  loginWindow.on('closed', () => { loginWindow = null; });
  return loginWindow;
}
async function openLoginIfNeeded() {
  try {
    const cookies = await session.fromPartition('persist:xjtu-lms').cookies.get({ url: 'https://lms.xjtu.edu.cn/user/courses' });
    const now = Date.now() / 1000;
    const active = cookies.some((cookie) => cookie.session || cookie.expirationDate > now);
    if (!active) createLoginWindow();
  } catch {
    createLoginWindow();
  }
}
function lmsEvaluator() {
  if (!loginWindow || loginWindow.isDestroyed()) throw new Error('请先打开 LMS 登录窗口');
  const contents = loginWindow.webContents;
  return (expression) => {
    if (contents.isDestroyed()) throw new Error('LMS 窗口已关闭');
    return contents.executeJavaScript(expression);
  };
}
async function scanLms() { return lmsEvaluator()(lmsExpression()); }
let scanning;
async function scanAllLms() {
  if (scanning) return scanning;
  scanning = scanAllLmsPages(lmsEvaluator(), { timeoutMs: 60000 });
  try { return await scanning; } finally { scanning = null; }
}
async function openLms(url) { const target = new URL(url); if (target.origin !== 'https://lms.xjtu.edu.cn' || !/^\/(?:user\/courses|course\/\d+\/(?:lesson|learning-activity))\/?$/.test(target.pathname)) throw new Error('只能打开 LMS 课程页面'); const win = createLoginWindow(); await win.loadURL(url); win.show(); return { url }; }

ipcMain.handle('open-login', () => { createLoginWindow(); return true; });
ipcMain.handle('scan-lms', () => scanLms());
ipcMain.handle('scan-lms-all', () => scanAllLms());
ipcMain.handle('open-lms', (_event, url) => openLms(String(url)));
ipcMain.handle('health', () => api('/health'));
let updateCheck = null;
let updateResult = null;
ipcMain.handle('check-update', async () => {
  if (!updateCheck) updateCheck = checkForDesktopUpdate(app.getVersion()).then((value) => { updateResult = value; return value; }).finally(() => { updateCheck = null; });
  return updateCheck;
});
ipcMain.handle('open-update', async () => {
  if (!updateResult?.available || !updateResult.releaseUrl) throw new Error('请先检查更新，确认有新的正式桌面版本');
  await shell.openExternal(trustedReleaseUrl(updateResult.releaseUrl));
  return true;
});
ipcMain.handle('list-jobs', () => api('/v1/jobs'));
ipcMain.handle('list-files', () => api('/v1/files'));
ipcMain.handle('start-job', (_event, request) => api('/v1/jobs', { method: 'POST', body: JSON.stringify({ source: 'electron-desktop', ...request }) }));
ipcMain.handle('get-job', (_event, id) => api(`/v1/jobs/${encodeURIComponent(id)}`));
ipcMain.handle('cancel-job', (_event, id) => api(`/v1/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }));
ipcMain.handle('retry-job', (_event, id) => api(`/v1/jobs/${encodeURIComponent(id)}/retry`, { method: 'POST' }));
ipcMain.handle('retry-lesson', (_event, jobId, lessonId) => api(`/v1/jobs/${encodeURIComponent(jobId)}/lessons/${encodeURIComponent(lessonId)}/retry`, { method: 'POST' }));
ipcMain.handle('skip-lesson', (_event, jobId, lessonId) => api(`/v1/jobs/${encodeURIComponent(jobId)}/lessons/${encodeURIComponent(lessonId)}/skip`, { method: 'POST' }));
ipcMain.handle('unskip-lesson', (_event, jobId, lessonId) => api(`/v1/jobs/${encodeURIComponent(jobId)}/lessons/${encodeURIComponent(lessonId)}/unskip`, { method: 'POST' }));
ipcMain.handle('merge-course', (_event, id) => api(`/v1/jobs/${encodeURIComponent(id)}/merge`, { method: 'POST' }));
ipcMain.handle('read-review', (_event, jobId, lessonId) => api(`/v1/jobs/${encodeURIComponent(jobId)}/lessons/${encodeURIComponent(lessonId)}/review`));
ipcMain.handle('write-review', (_event, jobId, lessonId, request) => api(`/v1/jobs/${encodeURIComponent(jobId)}/lessons/${encodeURIComponent(lessonId)}/review`, { method: 'POST', body: JSON.stringify(request || {}) }));
async function outputFile(filePath) {
  const target = await realpath(String(filePath));
  const root = await realpath(outputDir);
  const comparableTarget = process.platform === 'win32' ? target.toLowerCase() : target;
  const comparableRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  if (!comparableTarget.startsWith(`${comparableRoot}${sep}`) || !/\.pdf$/i.test(target)) throw new Error('只能读取下载中心内的 PDF');
  return target;
}
ipcMain.handle('open-file', async (_event, filePath) => { const error = await shell.openPath(await outputFile(filePath)); if (error) throw new Error(error); });
ipcMain.handle('open-asset', async (_event, filePath) => {
  const target = await realpath(String(filePath));
  const safe = resolveReviewAsset(outputDir, target);
  const error = await shell.openPath(safe);
  if (error) throw new Error(error);
  return true;
});
ipcMain.handle('save-file', async (_event, filePath) => {
  const source = await outputFile(filePath);
  const result = await dialog.showSaveDialog(mainWindow, { defaultPath: basename(source), filters: [{ name: 'PDF', extensions: ['pdf'] }] });
  if (result.canceled || !result.filePath) return false;
  if (resolve(result.filePath) !== source) await copyFile(source, result.filePath);
  return true;
});
ipcMain.handle('show-file', async (_event, filePath) => { shell.showItemInFolder(await outputFile(filePath)); return true; });
ipcMain.handle('read-storyboard', async (_event, manifestPath) => {
  const manifestCandidate = resolveReviewAsset(outputDir, manifestPath, { extension: '.json' });
  const manifest = await realpath(manifestCandidate);
  resolveReviewAsset(outputDir, manifest, { extension: '.json' });
  const data = JSON.parse(await readFile(manifest, 'utf8'));
  const sheets = [];
  for (const sheet of Array.isArray(data.sheets) ? data.sheets : []) {
    const number = Number(sheet?.sheet);
    const candidate = storyboardSheetPath(manifest, number);
    const path = await realpath(candidate).catch(() => null);
    if (!path) continue;
    resolveReviewAsset(outputDir, path, { extension: '.png' });
    const image = nativeImage.createFromPath(path);
    if (image.isEmpty()) continue;
    sheets.push({ sheet: number, path, dataUrl: image.toDataURL(), width: image.getSize().width, height: image.getSize().height });
  }
  return { manifest, data, sheets };
});
ipcMain.handle('copy-text', (_event, value) => { clipboard.writeText(String(value)); return true; });
ipcMain.handle('settings-read', async () => {
  const saved = await readSettingsFile();
  const summary = normalizeSummarySettings(saved.summary || {});
  summary.apiKeyConfigured = Boolean(await loadSummaryKey());
  return { parallel: normalizeParallel(saved.parallel ?? 2), deleteVideo: Boolean(saved.deleteVideo), videoTrack: normalizeVideoTrack(saved.videoTrack), strategy: normalizeProcessingStrategy(saved.strategy), roi: normalizeRoi(saved.roi), outputDir: normalizeOutputDir(saved.outputDir || outputDir), cacheDir: normalizeCacheDir(saved.cacheDir || cacheDir), sampling: validateSampling(saved.sampling || samplingPresets.balanced), summary };
});
let settingsWrite = Promise.resolve();
ipcMain.handle('settings-write', (_event, incoming) => {
  const pending = settingsWrite.then(() => saveSettings(incoming));
  settingsWrite = pending.catch(() => {});
  return pending;
});
async function saveSettings(incoming) {
  const parallel = normalizeParallel(incoming.parallel);
  const nextOutputDir = normalizeOutputDir(incoming.outputDir);
  const nextCacheDir = incoming.cacheDir === undefined ? cacheDir : normalizeCacheDir(incoming.cacheDir);
  const next = { parallel, deleteVideo: Boolean(incoming.deleteVideo), videoTrack: normalizeVideoTrack(incoming.videoTrack), strategy: normalizeProcessingStrategy(incoming.strategy), roi: normalizeRoi(incoming.roi), outputDir: nextOutputDir, cacheDir: nextCacheDir, sampling: validateSampling(incoming.sampling), summary: normalizeSummarySettings(incoming.summary || {}) };
  const changed = resolve(nextOutputDir) !== resolve(outputDir) || resolve(nextCacheDir) !== resolve(cacheDir);
  if (changed) {
    const { jobs = [] } = await api('/v1/jobs');
    if (jobs.some((job) => ['queued', 'running'].includes(job.status))) throw new Error('任务运行期间不能切换输出目录或缓存目录，请等待任务完成或取消后再试');
  }
  await mkdir(nextOutputDir, { recursive: true });
  await mkdir(nextCacheDir, { recursive: true });
  const previous = await readSettingsFile();
  const previousOutputDir = outputDir;
  const previousCacheDir = cacheDir;
  try {
    await writeSettingsFile(next);
    if (changed) await restartService(nextOutputDir, nextCacheDir);
  } catch (error) {
    try {
      await writeSettingsFile(previous);
      if (resolve(outputDir) !== resolve(previousOutputDir) || resolve(cacheDir) !== resolve(previousCacheDir)) await restartService(previousOutputDir, previousCacheDir);
    } catch (rollbackError) {
      throw new Error(`保存设置失败：${error.message}；恢复原设置失败：${rollbackError.message}`);
    }
    throw error;
  }
  return next;
}
ipcMain.handle('choose-output-dir', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'], defaultPath: outputDir, title: '选择 PDF 输出目录' });
  return result.canceled || !result.filePaths[0] ? null : resolve(result.filePaths[0]);
});
ipcMain.handle('choose-cache-dir', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'], defaultPath: cacheDir, title: '选择视频缓存目录' });
  return result.canceled || !result.filePaths[0] ? null : resolve(result.filePaths[0]);
});
ipcMain.handle('choose-roi-image', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], filters: [{ name: '图像', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }], title: '选择轨道 0/1 的参考帧' });
  if (result.canceled || !result.filePaths[0]) return null;
  const source = resolve(result.filePaths[0]);
  const image = nativeImage.createFromPath(source);
  if (image.isEmpty()) throw new Error('无法读取所选参考帧');
  const size = image.getSize();
  return { path: source, dataUrl: image.toDataURL(), width: size.width, height: size.height };
});
ipcMain.handle('save-credential', async (_event, credential) => {
  const studentId = String(credential?.studentId || '').trim();
  const password = credential?.rememberPassword ? String(credential?.password || '') : '';
  if (!studentId && !password) { await unlink(join(DATA, 'credentials.bin')).catch(() => {}); if (keytar) await keytar.deletePassword(CREDENTIAL_SERVICE, CREDENTIAL_ACCOUNT).catch(() => {}); return false; }
  const value = JSON.stringify({ studentId, password, rememberPassword: Boolean(password) });
  if (process.platform === 'win32' && keytar) { await keytar.setPassword(CREDENTIAL_SERVICE, CREDENTIAL_ACCOUNT, value); return true; }
  if (process.platform !== 'win32' || typeof safeStorage === 'undefined' || !safeStorage.isEncryptionAvailable()) throw new Error('Windows 加密凭据存储不可用');
  await mkdir(DATA, { recursive: true });
  const encrypted = safeStorage.encryptString(value);
  await writeFile(join(DATA, 'credentials.bin'), encrypted);
  return true;
});
ipcMain.handle('load-credential', async () => {
  if (process.platform === 'win32' && keytar) {
    try { const raw = await keytar.getPassword(CREDENTIAL_SERVICE, CREDENTIAL_ACCOUNT); return raw ? JSON.parse(raw) : null; } catch { return null; }
  }
  if (process.platform !== 'win32' || typeof safeStorage === 'undefined' || !safeStorage.isEncryptionAvailable()) return null;
  try {
    const encrypted = await readFile(join(DATA, 'credentials.bin'));
    const value = JSON.parse(safeStorage.decryptString(encrypted));
    return { studentId: String(value.studentId || ''), password: String(value.password || ''), rememberPassword: Boolean(value.rememberPassword && value.password) };
  } catch { return null; }
});
ipcMain.handle('clear-credential', async () => { await unlink(join(DATA, 'credentials.bin')).catch(() => {}); if (keytar) await keytar.deletePassword(CREDENTIAL_SERVICE, CREDENTIAL_ACCOUNT).catch(() => {}); return true; });

async function saveSummaryKey(value) {
  const apiKey = String(value || '').trim();
  if (!apiKey) {
    await unlink(join(DATA, 'summary-api-key.bin')).catch(() => {});
    if (keytar) await keytar.deletePassword(SUMMARY_CREDENTIAL_SERVICE, SUMMARY_CREDENTIAL_ACCOUNT).catch(() => {});
    return false;
  }
  if (process.platform === 'win32' && keytar) { await keytar.setPassword(SUMMARY_CREDENTIAL_SERVICE, SUMMARY_CREDENTIAL_ACCOUNT, apiKey); return true; }
  if (process.platform !== 'win32' || typeof safeStorage === 'undefined' || !safeStorage.isEncryptionAvailable()) throw new Error('Windows 加密凭据存储不可用');
  await mkdir(DATA, { recursive: true });
  await writeFile(join(DATA, 'summary-api-key.bin'), safeStorage.encryptString(apiKey));
  return true;
}
async function loadSummaryKey() {
  if (process.platform === 'win32' && keytar) {
    try { return await keytar.getPassword(SUMMARY_CREDENTIAL_SERVICE, SUMMARY_CREDENTIAL_ACCOUNT); } catch { return null; }
  }
  if (process.platform !== 'win32' || typeof safeStorage === 'undefined' || !safeStorage.isEncryptionAvailable()) return null;
  try { return safeStorage.decryptString(await readFile(join(DATA, 'summary-api-key.bin'))); } catch { return null; }
}
ipcMain.handle('summary-key-write', async (_event, value) => ({ configured: await saveSummaryKey(value) }));
ipcMain.handle('summary-key-clear', async () => { await saveSummaryKey(''); return { configured: false }; });
ipcMain.handle('list-summaries', (_event, id) => api(`/v1/jobs/${encodeURIComponent(id)}/summaries`));
ipcMain.handle('generate-summary', async (_event, id, request = {}) => {
  const saved = await readSettingsFile();
  const config = normalizeSummarySettings(request.config || saved.summary || {});
  const apiKey = await loadSummaryKey();
  return api(`/v1/jobs/${encodeURIComponent(id)}/summaries`, { method: 'POST', body: JSON.stringify({ scope: request.scope, lessonIds: request.lessonIds, config, apiKey }) });
});
ipcMain.handle('retry-summary', async (_event, summaryId, request = {}) => {
  const saved = await readSettingsFile();
  const config = normalizeSummarySettings(request.config || saved.summary || {});
  const apiKey = await loadSummaryKey();
  return api(`/v1/summaries/${encodeURIComponent(summaryId)}/retry`, { method: 'POST', body: JSON.stringify({ config, apiKey }) });
});
ipcMain.handle('open-summary', async (_event, filePath) => {
  const target = await realpath(String(filePath));
  const root = await realpath(outputDir);
  const comparableTarget = process.platform === 'win32' ? target.toLowerCase() : target;
  const comparableRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  if (!comparableTarget.startsWith(`${comparableRoot}${sep}`) || !/\.(?:md|pdf)$/i.test(target)) throw new Error('只能打开输出目录内的 Markdown 或 PDF 笔记');
  const error = await shell.openPath(target); if (error) throw new Error(error); return true;
});
ipcMain.handle('asr-doctor', () => doctorAsr());
ipcMain.handle('asr-manifest', () => asrComponentManifest());
const ASR_COMPONENT_ROOT = join(DATA, 'asr-component');
async function autoConfigureAsrComponent(status) {
  if (!status?.ready) return { configured: false, reason: '组件未就绪' };
  const configRoot = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'));
  const configPath = join(configRoot, 'asr.json');
  let existing = {};
  try { existing = JSON.parse(await readFile(configPath, 'utf8')); } catch { /* 首次配置 */ }
  if (existing.enabled === false) return { configured: false, configPath, reason: '用户显式关闭了 ASR' };
  if (String(existing.baseUrl || '').trim()) return { configured: false, configPath, reason: '已有 ASR 地址，保留用户选择' };
  const next = { ...existing, ...asrConfigFromComponent(status.root, status.manifest) };
  await mkdir(configRoot, { recursive: true });
  await writeFile(`${configPath}.tmp`, JSON.stringify(next, null, 2), 'utf8');
  await commitFile(`${configPath}.tmp`, configPath);
  return { configured: true, configPath };
}
ipcMain.handle('asr-component-status', async () => inspectAsrComponent(ASR_COMPONENT_ROOT));
ipcMain.handle('choose-asr-component', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'], title: '选择本地 ASR 组件目录' });
  return result.canceled || !result.filePaths[0] ? null : resolve(result.filePaths[0]);
});
ipcMain.handle('asr-component-install', async (_event, source) => {
  const sourcePath = resolve(String(source || ''));
  const result = await installAsrComponent(sourcePath, ASR_COMPONENT_ROOT);
  const status = await inspectAsrComponent(ASR_COMPONENT_ROOT);
  const config = await autoConfigureAsrComponent(status);
  return { ...result, status, config, hint: config.configured ? `组件已安装并启用：${config.configPath}` : `组件已安装；${config.reason || '请按组件说明配置 DSH_HOME/asr.json'}` };
});
ipcMain.handle('asr-component-uninstall', async () => ({ ...(await uninstallAsrComponent(ASR_COMPONENT_ROOT)), status: await inspectAsrComponent(ASR_COMPONENT_ROOT) }));
ipcMain.handle('asr-component-open', async () => {
  const status = await inspectAsrComponent(ASR_COMPONENT_ROOT);
  if (!status.installed) throw new Error(formatAsrComponentStatus(status));
  const error = await shell.openPath(status.root); if (error) throw new Error(error); return true;
});

function createTray() {
  const pixels = Buffer.alloc(32 * 32 * 4);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const i = (y * 32 + x) * 4; const white = x > 7 && x < 24 && ((y > 7 && y < 11) || (y > 14 && y < 18) || (y > 21 && y < 25));
    pixels[i] = white ? 255 : 230; pixels[i + 1] = white ? 255 : 103; pixels[i + 2] = white ? 255 : 45; pixels[i + 3] = 255;
  }
  tray = new Tray(nativeImage.createFromBitmap(pixels, { width: 32, height: 32 }));
  tray.setToolTip('XJTU 课程 PDF');
  const show = () => { mainWindow.show(); mainWindow.focus(); };
  tray.on('double-click', show);
  tray.setContextMenu(Menu.buildFromTemplate([{ label: '打开主界面', click: show }, { label: '打开 LMS 登录', click: createLoginWindow }, { label: '任务完成后退出', click: () => {
    mainWindow.hide(); loginWindow?.hide();
    const check = async () => { try { const { jobs } = await api('/v1/jobs'); if (!jobs.some((job) => ['queued','running'].includes(job.status))) { app.quit(); return; } } catch { app.quit(); return; } setTimeout(check, 2500); }; check();
  } }]));
}
app.whenReady().then(async () => { if (!singleInstance) return; try { await startService(); createMainWindow(); createTray(); await openLoginIfNeeded(); } catch (error) { await dialog.showMessageBox({ type: 'error', title: 'XJTU 课程 PDF 启动失败', message: error.message, detail: '请确认 Node.js、Python、FFmpeg 和 FFprobe 已安装，或将它们放入安装包的 runtime 目录。' }); app.quit(); } });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
