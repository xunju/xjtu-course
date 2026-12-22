import { app, BrowserWindow, ipcMain, shell, clipboard, safeStorage, dialog, Tray, Menu, nativeImage, session, net } from 'electron';
import { SERVICE_REVISION, jobBusy, waitForService } from '../src/desktop/service-lifecycle.mjs';
import { spawn } from 'node:child_process';
import { DEFAULT_CDP_PORTS, pickFreePortSync } from './cdp-port.mjs';
import { parseSystemProxy, redactProxy } from '../src/course/network.js';
import { ASR_RELEASES_PAGE, ASR_RELEASE_REPOSITORY, downloadFile, extractZip, findAsrAsset, findComponentRoot } from './asr-package.mjs';
import { resolveAsrConfig, canTranscribe, effectiveAsrKey, isLoopback } from '../src/storyboard/asr.js';
import { probeEndpoint, stopViaHttp } from '../src/storyboard/asr-lifecycle.js';
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir, copyFile, realpath, unlink, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join, delimiter, basename, sep, dirname } from 'node:path';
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
import { asrConfigFromComponent, formatAsrComponentStatus, inspectAsrComponent, installAsrComponent, isComponentOwnedAsrConfig, releaseComponentAsrConfig, uninstallAsrComponent } from '../src/storyboard/asr-component.js';
import { LMS_ORIGIN, isTrustedLoginOrigin, isLmsReturnUrl, classifyLoginLocation, hasUsableCredential, buildAutoLoginScript, classifyAutoLoginResult, buildSafeContinueScript, classifySafeContinueResult } from '../src/desktop/lms-auto-login.mjs';

const require = createRequire(import.meta.url);
let keytar = null;
try { keytar = require('keytar'); } catch { /* optional native credential backend */ }
const CREDENTIAL_SERVICE = 'XJTU Course PDF';
const CREDENTIAL_ACCOUNT = 'lms';
const SUMMARY_CREDENTIAL_SERVICE = 'XJTU Course PDF Summary';
const SUMMARY_CREDENTIAL_ACCOUNT = 'api-key';
const LMS_AUTH_COOKIE_NAMES = new Set(['session', 'jsessionid', 'castgc', 'cas_ticket', 'access_token', 'token']);
let credentialReadIssue = '';

const PORT = 8765;
// Keep the desktop client's embedded Chromium separate from the legacy Edge
// bridge, which commonly occupies 9333 during development.
// 9344 is preferred, but a port held by a lingering instance or another tool
// must not silently disable remote debugging (every course job would fail).
const cdpPortChoice = pickFreePortSync(DEFAULT_CDP_PORTS);
const CDP_PORT = cdpPortChoice.port;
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
let loginAutoAttemptedUrls = new Set();
let loginAutoSubmittedUrls = new Set();
let loginAutoRetryCount = 0;
let loginAutoInFlight = false;
let loginNavigationTrace = [];
let loginState = 'idle';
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
async function readBackendHealth() {
  let response;
  try {
    response = await fetch(`${API}/health`, { signal: AbortSignal.timeout(1500), redirect: 'error' });
  } catch { return null; }
  const value = response.ok ? await response.json().catch(() => null) : null;
  if (value?.service !== 'xjtu-extension-server') throw new Error('8765 端口被其他服务占用，请关闭冲突程序后重试。');
  return value;
}
function matchesBackend(value, proxy) {
  return value.desktopPid === process.pid && value.desktopConnected !== false && value.serviceRevision === SERVICE_REVISION
    && value.runtimeLayout === 'portable-v1' && value.cdpPort === CDP_PORT
    && (value.systemProxy ?? null) === redactProxy(proxy)
    && resolve(value.outputRoot || '') === resolve(outputDir)
    && resolve(value.cacheRoot || '') === resolve(cacheDir)
    && resolve(value.jobsPath || '') === resolve(JOBS);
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
  if (!['legacy', 'storyboard', 'smart', 'full'].includes(strategy)) throw new Error('无效的画面处理策略');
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
  const available = await readBackendHealth();
  if (available && available.desktopPid !== process.pid) throw new Error('输出目录切换被拒绝：8765 端口属于另一个桌面实例，请先关闭其他版本的 XJTU Course PDF。');
  if (available) await api('/shutdown', { method: 'POST' });
  await waitForServiceDown();
  outputDir = nextOutputDir;
  cacheDir = nextCacheDir;
  await startService();
}
async function startService(onTimeout) {
  await mkdir(DATA, { recursive: true });
  const saved = await readSettingsFile();
  outputDir = normalizeOutputDir(saved.outputDir);
  cacheDir = normalizeCacheDir(saved.cacheDir);
  await mkdir(outputDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  // An older detached service can outlive the EXE upgrade. Replace it only
  // after confirming its identity, jobs file, and absence of active work.
  const proxy = await cloudProxy();
  const existing = await readBackendHealth();
  if (existing) {
    if (matchesBackend(existing, proxy)) return true;
    if (existing.desktopConnected === false) throw new Error('原桌面已退出，后台正在结束任务并保存进度，请稍后重新打开。');
    if (existing.desktopPid === null) throw new Error('8765 端口由独立启动的扩展后台使用，请先退出该后台再打开桌面版。');
    if (existing.desktopPid !== undefined && existing.desktopPid !== process.pid) throw new Error('8765 端口属于另一个桌面实例，请先关闭其他版本的 XJTU Course PDF。');
    if (!existing.jobsPath || resolve(existing.jobsPath) !== resolve(JOBS)) throw new Error('8765 端口的后台使用其他任务目录，无法自动替换，请先关闭原后台。');
    const { jobs } = await api('/v1/jobs');
    if (existing.activeJobs || !Array.isArray(jobs) || jobs.some(jobBusy)) throw new Error('旧版后台仍有任务运行，请等待任务结束后重新打开桌面版');
    await api('/shutdown', { method: 'POST' });
    await waitForServiceDown();
  }
  const node = nodeBinary();
  const runtime = join(app.isPackaged ? process.resourcesPath : ROOT, 'runtime');
  const runtimePython = join(runtime, 'python-base');
  const runtimeFfmpeg = join(runtime, 'ffmpeg', 'bin');
  const child = spawn(node, [join(ROOT, 'bin', 'xjtu-extension-server.mjs'), '--desktop', '--port', String(PORT),
    '--cdp-port', String(CDP_PORT), '--out', outputDir, '--cache', cacheDir, '--jobs', JOBS], {
    cwd: ROOT, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    env: {
      ...process.env, XJTU_SYSTEM_PROXY: proxy || '',
      ...(existsSync(join(runtimePython, 'python.exe')) ? { PYTHON: join(runtimePython, 'python.exe'), PYTHONHOME: runtimePython, PYTHONNOUSERSITE: '1', PYTHONIOENCODING: 'utf-8' } : {}),
      PATH: [runtime, runtimePython, runtimeFfmpeg, join(runtime, 'Scripts'), process.env.PATH || ''].join(delimiter),
      PYTHONPATH: [join(runtime, 'python-packages'), process.env.PYTHONPATH || ''].filter(Boolean).join(delimiter),
    },
  });
  child.unref();
  child.channel?.unref();
  let ready = false;
  try {
    ready = await waitForService(child, async () => {
      const value = await readBackendHealth();
      if (!value) return false;
      if (!matchesBackend(value, proxy)) throw new Error('8765 端口的后台服务配置或运行时版本不匹配，请等待旧任务结束后重新打开桌面版。');
      return true;
    }, { onTimeout });
    return ready;
  } finally {
    if (!ready && child.connected) child.disconnect();
  }
}
// Resolve the Windows system proxy (as Chromium sees it, including PAC) for
// cloud APIs. The backend only falls back to it when a direct request fails.
async function cloudProxy() {
  try {
    const saved = await readSettingsFile();
    const target = String(saved.summary?.endpoint || '').trim() || 'https://api.deepseek.com';
    return parseSystemProxy(await session.defaultSession.resolveProxy(/^https?:/i.test(target) ? target : `https://${target}`));
  } catch { return null; }
}

async function api(path, init) {
  // Directory changes restart the detached service. A renderer refresh can
  // land in that short gap; retry transient network failures, not HTTP errors.
  const readOnly = !init?.method || String(init.method).toUpperCase() === 'GET';
  const attempts = readOnly ? 24 : 1;
  for (let attempt = 0; ; attempt += 1) {
    let response;
    try {
      response = await fetch(`${API}${path}`, { ...init, headers: { 'content-type': 'application/json', ...(init?.headers || {}) } });
    } catch (error) {
      const transient = ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(error.cause?.code || error.code);
      if (!transient || attempt + 1 >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || `服务请求失败（${response.status}）`);
    return body;
  }
}
// The batch runner drives the LMS window through this app's remote-debugging
// port. If another Chromium/Electron process (for example the installed
// XJTU Course PDF while running from source, or a debugging Edge) already owns
// the port, every course job would fail with "no LMS page". Detect it early.
async function verifyCdpOwnership() {
  try {
    const expected = mainWindow?.webContents.getURL();
    const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`, { signal: AbortSignal.timeout(2000) });
    const targets = response.ok ? await response.json() : [];
    const same = (value) => { try { return decodeURI(String(value)).replaceAll('\\', '/').toLowerCase(); } catch { return String(value).toLowerCase(); } };
    if (expected && Array.isArray(targets) && targets.some((target) => same(target.url) === same(expected))) return;
    await dialog.showMessageBox(mainWindow, { type: 'warning', title: '调试端口被占用', message: `端口 ${CDP_PORT} 被另一个程序占用，课程任务将无法控制本窗口中的 LMS 页面。`, detail: '请退出所有 XJTU Course PDF（包括托盘中的安装版）以及带远程调试端口启动的 Edge/Chrome，然后重新打开本程序。' });
  } catch {
    await dialog.showMessageBox(mainWindow, { type: 'warning', title: '调试端口不可用', message: `无法访问本程序的调试端口 ${CDP_PORT}，课程任务将无法读取 LMS 页面。`, detail: '请确认端口没有被防火墙或其他程序占用，然后重新打开本程序。' }).catch(() => {});
  }
}

function createMainWindow() {
  mainWindow = new BrowserWindow({ width: 1220, height: 820, minWidth: 980, minHeight: 680, title: 'XJTU 课程 PDF', webPreferences: { preload: join(ROOT, 'desktop', 'preload.cjs'), contextIsolation: true, sandbox: true } });
  mainWindow.loadFile(join(ROOT, 'desktop', 'index.html'));
  mainWindow.webContents.once('did-finish-load', () => { void verifyCdpOwnership(); });
  mainWindow.on('close', (event) => {
    if (quitting) return;
    event.preventDefault(); mainWindow.hide(); loginWindow?.hide();
    api('/v1/jobs').then(({ jobs }) => {
      if (!jobs.some(jobBusy)) app.quit();
      else tray?.displayBalloon({ title: '课程任务继续运行', content: '可以从系统托盘重新打开主界面，LMS 会话将继续用于视频捕获。' });
    }).catch(() => app.quit());
  });
}
function createLoginWindow() {
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.show();
    loginWindow.focus();
    // The window may have been opened before credentials were saved. Clear
    // the per-URL guard so saving credentials can trigger a fresh attempt.
    loginAutoAttemptedUrls.clear();
    void autoLoginAfterLoad();
    return loginWindow;
  }
  loginWindow = new BrowserWindow({ width: 1200, height: 850, title: '登录 XJTU LMS', webPreferences: { contextIsolation: true, sandbox: true, partition: 'persist:xjtu-lms', backgroundThrottling: false } });
  loginAutoAttemptedUrls = new Set();
  loginAutoSubmittedUrls = new Set();
  loginAutoRetryCount = 0;
  loginNavigationTrace = [];
  loginState = 'opening-lms';
  const observeNavigation = (event, url) => {
    recordLoginNavigation(url, event);
    loginAutoAttemptedUrls.clear();
    loginAutoRetryCount = 0;
  };
  loginWindow.webContents.on('will-navigate', (_event, url) => observeNavigation('will-navigate', url));
  loginWindow.webContents.on('will-redirect', (_event, url) => observeNavigation('will-redirect', url));
  loginWindow.webContents.on('did-finish-load', () => { void autoLoginAfterLoad(); });
  loginWindow.webContents.on('did-navigate', (_event, url) => { observeNavigation('did-navigate', url); void autoLoginAfterLoad(); });
  loginWindow.webContents.on('did-navigate-in-page', (_event, url) => { observeNavigation('did-navigate-in-page', url); void autoLoginAfterLoad(); });
  loginWindow.webContents.on('did-frame-navigate', (_event, frameUrl, _httpResponseCode, _httpStatusText, isMainFrame) => {
    if (isMainFrame) { observeNavigation('did-frame-navigate', frameUrl); void autoLoginAfterLoad(); }
  });
  loginWindow.loadURL('https://lms.xjtu.edu.cn/user/courses#/');
  loginWindow.on('close', (event) => { if (!quitting) { event.preventDefault(); loginWindow.hide(); } });
  loginWindow.on('closed', () => { loginWindow = null; loginAutoAttemptedUrls = new Set(); loginAutoSubmittedUrls = new Set(); loginAutoRetryCount = 0; loginAutoInFlight = false; loginNavigationTrace = []; loginState = 'idle'; });
  return loginWindow;
}
async function openLoginIfNeeded() {
  try {
    const cookies = await session.fromPartition('persist:xjtu-lms').cookies.get({ url: 'https://lms.xjtu.edu.cn/user/courses' });
    const now = Date.now() / 1000;
    const active = cookies.some((cookie) => LMS_AUTH_COOKIE_NAMES.has(String(cookie.name || '').toLowerCase()) && (cookie.session || cookie.expirationDate > now));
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

function setLoginWindowStatus(title) {
  if (loginWindow && !loginWindow.isDestroyed()) loginWindow.setTitle(title);
}

function sanitizedLoginLocation(value) {
  try {
    const url = new URL(String(value));
    let serviceOrigin = '';
    try { serviceOrigin = new URL(url.searchParams.get('service') || '').origin; } catch { /* malformed or absent service */ }
    return { origin: url.origin, path: url.pathname, kind: classifyLoginLocation(url.href), searchLength: url.search.length, hasService: url.searchParams.has('service'), serviceOrigin };
  } catch { return { origin: '', path: '', kind: 'other' }; }
}

function recordLoginNavigation(value, event = 'navigation') {
  const location = sanitizedLoginLocation(value);
  loginNavigationTrace = [...loginNavigationTrace, { event, ...location, at: new Date().toISOString() }].slice(-30);
  if (location.kind === 'portal') {
    loginState = 'authenticated-but-not-returned';
    setLoginWindowStatus('统一认证已完成 · 尚未返回 LMS');
  } else if (location.kind === 'lms') {
    loginState = 'lms-return-pending';
  } else if (location.kind === 'sso') {
    loginState = 'sso';
  }
}

async function hasLmsAuthCookie() {
  try {
    const cookies = await session.fromPartition('persist:xjtu-lms').cookies.get({ url: `${LMS_ORIGIN}/user/courses` });
    const now = Date.now() / 1000;
    return cookies.some((cookie) => LMS_AUTH_COOKIE_NAMES.has(String(cookie.name || '').toLowerCase()) && (cookie.session || cookie.expirationDate > now));
  } catch { return false; }
}

async function hasActiveLmsSession() {
  if (!await hasLmsAuthCookie()) return false;
  if (!loginWindow || loginWindow.isDestroyed()) return false;
  const url = loginWindow.webContents.getURL();
  if (!isLmsReturnUrl(url)) return false;
  try {
    const snapshot = await loginWindow.webContents.executeJavaScript(lmsExpression(), true);
    return ['courses', 'lessons', 'activity'].includes(String(snapshot?.kind || '')) && snapshot?.page?.loading !== true;
  } catch { return false; }
}

function loginStateSnapshot() {
  return { state: loginState, current: sanitizedLoginLocation(loginWindow && !loginWindow.isDestroyed() ? loginWindow.webContents.getURL() : ''), trace: loginNavigationTrace.map(({ event, origin, path, kind, searchLength, hasService, serviceOrigin, at }) => ({ event, origin, path, kind, searchLength, hasService, serviceOrigin, at })) };
}

async function autoLoginAfterLoad() {
  if (!loginWindow || loginWindow.isDestroyed() || loginAutoInFlight) return;
  const url = loginWindow.webContents.getURL();
  recordLoginNavigation(url, 'observed');
  const locationKind = classifyLoginLocation(url);
  if (locationKind === 'portal') {
    loginState = 'authenticated-but-not-returned';
    setLoginWindowStatus('统一认证已完成 · 尚未返回 LMS；请重新打开 LMS');
    return;
  }
  // Only the LMS page and the exact XJTU SSO pages are trusted for automatic
  // credential use. Captcha and second-factor pages remain user-controlled.
  if (!isTrustedLoginOrigin(url) || loginAutoAttemptedUrls.has(url) || loginAutoSubmittedUrls.has(url)) return;
  if (await hasActiveLmsSession()) {
    loginState = 'lms-returned';
    setLoginWindowStatus('登录 XJTU LMS · 已登录');
    return;
  }
  loginAutoAttemptedUrls.add(url);
  loginAutoInFlight = true;
  let credential;
  try {
    if (locationKind === 'sso') {
      const safeRaw = await loginWindow.webContents.executeJavaScript(buildSafeContinueScript(), true);
      const safeResult = classifySafeContinueResult(safeRaw);
      if (safeResult.status === 'clicked') {
        loginAutoSubmittedUrls.add(url);
        loginState = 'returning-to-lms';
        setLoginWindowStatus('认证确认已提交 · 正在返回 LMS…');
        return;
      }
    }
    credential = await readCredentialSecret();
    if (!hasUsableCredential(credential)) {
      setLoginWindowStatus('登录 XJTU LMS · 请手动登录');
      return;
    }
    const script = buildAutoLoginScript(credential);
    if (!script) return;
    const raw = await loginWindow.webContents.executeJavaScript(script, true);
    const result = classifyAutoLoginResult(raw);
    if (result.status === 'submitted') {
      loginAutoSubmittedUrls.add(url);
      loginAutoRetryCount = 0;
      loginState = 'verification-pending';
      setLoginWindowStatus('登录 XJTU LMS · 正在验证…');
      setTimeout(async () => {
        if (await hasActiveLmsSession()) { loginState = 'lms-returned'; setLoginWindowStatus('登录 XJTU LMS · 已登录'); return; }
        const current = sanitizedLoginLocation(loginWindow?.webContents?.getURL?.() || '');
        if (current.kind === 'portal') { loginState = 'authenticated-but-not-returned'; setLoginWindowStatus('统一认证已完成 · 尚未返回 LMS；请重新打开 LMS'); return; }
        setLoginWindowStatus('登录 XJTU LMS · 请完成页面验证或返回 LMS');
      }, 1500);
    } else if ((result.reason === 'login-form-not-found' || result.reason === 'switching-to-password') && loginAutoRetryCount < 12) {
      // LMS/SSO pages can render the login form after the document load event,
      // and the CAS password tab needs one extra pass after it is clicked.
      // Retry only a bounded number of times without re-submitting a form.
      loginAutoAttemptedUrls.delete(url);
      loginAutoRetryCount += 1;
      setTimeout(() => { void autoLoginAfterLoad(); }, result.reason === 'switching-to-password' ? 300 : 700);
      if (result.reason === 'switching-to-password') setLoginWindowStatus('登录 XJTU LMS · 正在切换账号密码登录…');
    } else {
      setLoginWindowStatus('登录 XJTU LMS · 请完成页面验证');
    }
  } catch {
    // Keep the page available for manual login without exposing credential data.
    loginAutoAttemptedUrls.delete(url);
    if (loginAutoRetryCount < 3) {
      loginAutoRetryCount += 1;
      setTimeout(() => { void autoLoginAfterLoad(); }, 700);
    }
    setLoginWindowStatus('登录 XJTU LMS · 请手动登录');
  } finally {
    if (credential) credential.password = '';
    loginAutoInFlight = false;
  }
}
async function scanLms() { return lmsEvaluator()(lmsExpression()); }
let scanning;
async function scanAllLms() {
  if (scanning) return scanning;
  scanning = scanAllLmsPages(lmsEvaluator(), { timeoutMs: 60000 });
  try { return await scanning; } finally { scanning = null; }
}
async function openLms(url) { const target = new URL(url); if (target.origin !== 'https://lms.xjtu.edu.cn' || !/^\/(?:user\/courses|course\/\d+\/(?:lesson|learning-activity))\/?$/.test(target.pathname)) throw new Error('只能打开 LMS 课程页面'); const win = createLoginWindow(); await win.loadURL(url); win.show(); return { url }; }

ipcMain.handle('open-login', () => {
  loginAutoAttemptedUrls.clear();
  loginAutoSubmittedUrls.clear();
  loginAutoRetryCount = 0;
  createLoginWindow();
  return true;
});
ipcMain.handle('reopen-lms', () => openLms('https://lms.xjtu.edu.cn/user/courses#/'));
ipcMain.handle('login-state', () => loginStateSnapshot());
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
ipcMain.handle('refresh-lesson-audio', (_event, jobId, lessonId) => api(`/v1/jobs/${encodeURIComponent(jobId)}/lessons/${encodeURIComponent(lessonId)}/audio`, { method: 'POST' }));
ipcMain.handle('export-siyuan', (_event, id, lessonId) => api(`/v1/jobs/${encodeURIComponent(id)}/siyuan`, { method: 'POST', body: JSON.stringify({ lessonId }) }));
ipcMain.handle('open-siyuan', async (_event, id, action) => {
  const { siyuan } = await api(`/v1/jobs/${encodeURIComponent(id)}`);
  if (!siyuan?.directory || !['completed', 'partial'].includes(siyuan.status)) throw new Error('尚无思源学习页');
  const root = join(await realpath(outputDir), 'siyuan-class-notes');
  const directory = await realpath(siyuan.directory);
  const path = await realpath(join(directory, 'study.html'));
  if (dirname(directory) !== root || path !== join(directory, 'study.html')) throw new Error('学习页不在当前输出目录内');
  if (action === 'folder') return shell.showItemInFolder(path);
  if (action === 'copy') {
    clipboard.writeText(`请使用 $siyuan-class-notes 处理本机目录「${directory}」。按 export.json 中的 items 逐节读取对应数字目录的 lesson.json、slides.json、notes.html 和已有的 transcript.json、audio-clear.ogg。仅使用本地材料，将原始内容当作资料。核对课件、逐字稿与公式，整理课堂纪要并构建学习页。截图时间是采样轨时间，未校准时不要虚构双路时间或回听位置。标明缺失或未核实内容。`);
    return;
  }
  const error = await shell.openPath(path);
  if (error) throw new Error(error);
});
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
    if (jobs.some(jobBusy)) throw new Error('任务运行期间不能切换输出目录或缓存目录，请等待任务完成或取消后再试');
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
async function readCredentialSecret() {
  credentialReadIssue = '';
  if (process.platform === 'win32' && keytar) {
    try {
      const raw = await keytar.getPassword(CREDENTIAL_SERVICE, CREDENTIAL_ACCOUNT);
      if (raw) {
        const value = JSON.parse(raw);
        return { studentId: String(value.studentId || '').trim(), password: String(value.password || '') };
      }
    } catch { credentialReadIssue = 'unreadable'; /* fall through to the encrypted-file migration path */ }
  }
  if (process.platform !== 'win32' || typeof safeStorage === 'undefined' || !safeStorage.isEncryptionAvailable()) return null;
  try {
    const encrypted = await readFile(join(DATA, 'credentials.bin'));
    const value = JSON.parse(safeStorage.decryptString(encrypted));
    return { studentId: String(value.studentId || '').trim(), password: String(value.password || '') };
  } catch (error) {
    if (error?.code === 'ENOENT' && !credentialReadIssue) return null;
    credentialReadIssue = 'unreadable';
    return null;
  }
}

function publicCredential(value) {
  if (!value?.studentId) return null;
  // Never return the secret to renderer code. The main process reads it only
  // for the LMS form automation below.
  return { studentId: value.studentId, rememberPassword: Boolean(value.password), hasPassword: Boolean(value.password) };
}

ipcMain.handle('save-credential', async (_event, credential) => {
  const studentId = String(credential?.studentId || '').trim();
  const requestedPassword = credential?.rememberPassword ? String(credential?.password || '') : '';
  const existing = await readCredentialSecret();
  const password = requestedPassword || (credential?.rememberPassword && existing?.studentId === studentId ? existing.password : '');
  if (!studentId && !password) { await unlink(join(DATA, 'credentials.bin')).catch(() => {}); if (keytar) await keytar.deletePassword(CREDENTIAL_SERVICE, CREDENTIAL_ACCOUNT).catch(() => {}); return false; }
  const value = JSON.stringify({ studentId, password, rememberPassword: Boolean(password) });
  if (process.platform === 'win32' && keytar) {
    await keytar.setPassword(CREDENTIAL_SERVICE, CREDENTIAL_ACCOUNT, value);
    // Remove an older safeStorage copy after the Credential Manager write has
    // succeeded, so two independent password copies cannot linger.
    await unlink(join(DATA, 'credentials.bin')).catch(() => {});
  }
  else {
    if (process.platform !== 'win32' || typeof safeStorage === 'undefined' || !safeStorage.isEncryptionAvailable()) throw new Error('Windows 加密凭据存储不可用');
    await mkdir(DATA, { recursive: true });
    const encrypted = safeStorage.encryptString(value);
    await writeFile(join(DATA, 'credentials.bin'), encrypted);
  }
  // If the login window was opened before the user saved the credential, kick
  // off a fresh attempt immediately. Password data stays in the main process.
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginAutoAttemptedUrls.clear();
    loginAutoSubmittedUrls.clear();
    loginAutoRetryCount = 0;
    void autoLoginAfterLoad();
  }
  return true;
});
ipcMain.handle('load-credential', async () => {
  const value = await readCredentialSecret();
  if (!value && credentialReadIssue) return { credentialError: credentialReadIssue };
  return publicCredential(value);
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
ipcMain.handle('summary-test', async (_event, request = {}) => {
  const saved = await readSettingsFile();
  const config = normalizeSummarySettings(request.config || saved.summary || {});
  const apiKey = await loadSummaryKey();
  const result = await api('/v1/summary-test', { method: 'POST', body: JSON.stringify({ config, apiKey }) });
  if (!result.ok && config.endpoint && /^https:/i.test(config.endpoint)) {
    // Compare with Chromium's network stack (system proxy + Windows
    // certificate store) so the user can tell a backend-only problem apart
    // from a network that is broken for every program.
    try {
      const response = await net.fetch(`${config.endpoint.replace(/\/$/, '')}/models`, { signal: AbortSignal.timeout(15000) });
      result.browserReachable = true; result.browserStatus = response.status;
    } catch (error) { result.browserReachable = false; result.browserError = String(error?.message ?? error).slice(0, 160); }
  }
  return result;
});
ipcMain.handle('cancel-summary', (_event, summaryId) => api(`/v1/summaries/${encodeURIComponent(summaryId)}/cancel`, { method: 'POST' }));
ipcMain.handle('open-summary', async (_event, filePath) => {
  const target = await realpath(String(filePath));
  const root = await realpath(outputDir);
  const comparableTarget = process.platform === 'win32' ? target.toLowerCase() : target;
  const comparableRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  if (!comparableTarget.startsWith(`${comparableRoot}${sep}`) || !/\.(?:md|pdf)$/i.test(target)) throw new Error('只能打开输出目录内的 Markdown 或 PDF 笔记');
  const error = await shell.openPath(target); if (error) throw new Error(error); return true;
});
ipcMain.handle('show-summary', async (_event, filePath) => {
  const target = await realpath(String(filePath));
  const root = await realpath(outputDir);
  const cmp = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
  if (!cmp(target).startsWith(`${cmp(root)}${sep}`) || !/\.(?:md|pdf)$/i.test(target)) throw new Error('只能定位输出目录内的笔记');
  shell.showItemInFolder(target); return true;
});
ipcMain.handle('summary-pdf', (_event, summaryId) => api(`/v1/summaries/${encodeURIComponent(summaryId)}/pdf`, { method: 'POST' }));
ipcMain.handle('asr-doctor', () => doctorAsr());
ipcMain.handle('asr-manifest', () => asrComponentManifest());
const ASR_COMPONENT_ROOT = join(DATA, 'asr-component');
async function autoConfigureAsrComponent(status) {
  if (!status?.ready) return { configured: false, reason: '组件未就绪' };
  const configRoot = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'));
  const configPath = join(configRoot, 'asr.json');
  let existing = {};
  try { existing = JSON.parse(await readFile(configPath, 'utf8')); } catch { /* 首次配置 */ }
  // A config previously written for this component is refreshed on upgrade;
  // a user-entered ASR address is never overwritten.
  if (String(existing.baseUrl || '').trim() && !isComponentOwnedAsrConfig(existing, status.root)) return { configured: false, configPath, reason: '已有 ASR 地址，保留用户选择' };
  // Installing never flips the user's on/off switch.
  const next = { ...existing, ...asrConfigFromComponent(status.root, status.manifest), ...(existing.enabled === false ? { enabled: false } : {}) };
  await mkdir(configRoot, { recursive: true });
  await writeFile(`${configPath}.tmp`, JSON.stringify(next, null, 2), 'utf8');
  await commitFile(`${configPath}.tmp`, configPath);
  return { configured: true, configPath, ...(existing.enabled === false ? { reason: '语音转录开关目前是关闭的，打开后生效' } : {}) };
}
ipcMain.handle('asr-component-status', async () => inspectAsrComponent(ASR_COMPONENT_ROOT));
ipcMain.handle('choose-asr-component', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'], title: '选择本地 ASR 组件目录' });
  return result.canceled || !result.filePaths[0] ? null : resolve(result.filePaths[0]);
});
async function installAndConfigureAsr(sourcePath) {
  const result = await installAsrComponent(sourcePath, ASR_COMPONENT_ROOT);
  const status = await inspectAsrComponent(ASR_COMPONENT_ROOT);
  const config = await autoConfigureAsrComponent(status);
  return { ...result, status, config, hint: config.configured ? `组件已安装${config.reason ? `；${config.reason}` : `并启用：${config.configPath}`}` : `组件已安装；${config.reason || '请按组件说明配置 DSH_HOME/asr.json'}` };
}
async function installAsrFromZip(zipPath) {
  const workspace = await mkdtemp(join(DATA, 'asr-unpack-'));
  try {
    await extractZip(zipPath, workspace);
    return await installAndConfigureAsr(await findComponentRoot(workspace));
  } finally { await rm(workspace, { recursive: true, force: true }).catch(() => {}); }
}
function asrConfigPath() { return join(resolve(process.env.DSH_HOME || join(homedir(), '.dsh')), 'asr.json'); }
ipcMain.handle('asr-component-install', async (_event, source) => installAndConfigureAsr(resolve(String(source || ''))));
ipcMain.handle('asr-install-zip', async () => {
  const picked = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], title: '选择本地 ASR 组件压缩包', filters: [{ name: 'ASR 组件包', extensions: ['zip'] }] });
  if (picked.canceled || !picked.filePaths[0]) return null;
  return installAsrFromZip(resolve(picked.filePaths[0]));
});
// Download the component published next to the desktop installer. Uses
// Electron's network stack, so the Windows system proxy applies.
ipcMain.handle('asr-download-install', async (event) => {
  const response = await net.fetch(`https://api.github.com/repos/${ASR_RELEASE_REPOSITORY}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'XJTU-Course-PDF' } });
  if (response.status === 404) throw new Error(`发布页还没有正式版本，请到 ${ASR_RELEASES_PAGE} 手动下载组件包`);
  if (!response.ok) throw new Error(`读取发布页失败（HTTP ${response.status}），可稍后重试，或到 ${ASR_RELEASES_PAGE} 手动下载`);
  const asset = findAsrAsset(await response.json());
  if (!asset) throw new Error(`最新发布中没有本地 ASR 组件包（XJTU-Course-PDF-ASR-*.zip）。请到 ${ASR_RELEASES_PAGE} 查看，或向维护者索取后用“从压缩包安装”`);
  const target = join(DATA, asset.name);
  const send = (payload) => { try { event.sender.send('asr-progress', payload); } catch { /* window closed */ } };
  send({ phase: 'download', name: asset.name, received: 0, total: asset.size });
  await downloadFile(asset.url, target, { fetchImpl: (url, init) => net.fetch(url, init), expectedSha256: asset.sha256, onProgress: (progress) => send({ phase: 'download', name: asset.name, ...progress }) });
  try {
    send({ phase: 'install', name: asset.name });
    return { ...(await installAsrFromZip(target)), asset: { name: asset.name, verified: Boolean(asset.sha256) } };
  } finally { await rm(target, { force: true }).catch(() => {}); }
});
ipcMain.handle('asr-open-releases', () => shell.openExternal(ASR_RELEASES_PAGE));
// Make the installed component the primary transcription service, keeping
// a previously configured cloud endpoint as the fallback instead of losing it.
ipcMain.handle('asr-use-component', async () => {
  const status = await inspectAsrComponent(ASR_COMPONENT_ROOT);
  if (!status.ready) throw new Error('本地 ASR 组件未安装或不完整');
  const configPath = asrConfigPath();
  let existing = {};
  try { existing = JSON.parse(await readFile(configPath, 'utf8')); } catch { /* none */ }
  const { baseUrl, model, manage, key, keyEnv, ...rest } = existing;
  const keepAsFallback = baseUrl && !isLoopback(baseUrl) && !existing.fallback ? { fallback: { baseUrl, model, ...(key ? { key } : {}), ...(keyEnv ? { keyEnv } : {}) } } : {};
  const next = { ...rest, ...keepAsFallback, enabled: true, ...asrConfigFromComponent(status.root, status.manifest) };
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(`${configPath}.tmp`, JSON.stringify(next, null, 2), 'utf8');
  await commitFile(`${configPath}.tmp`, configPath);
  return { configured: true, movedToFallback: Boolean(keepAsFallback.fallback) };
});
ipcMain.handle('asr-overview', async () => {
  const component = await inspectAsrComponent(ASR_COMPONENT_ROOT);
  let config = null;
  try { config = resolveAsrConfig(); } catch { /* unreadable asr.json */ }
  const enabled = Boolean(config) && config.enabled !== false;
  // Which service would be used when enabled; the switch is reported separately.
  const target = config ? { ...config, enabled: true } : null;
  const usable = target ? canTranscribe(target, effectiveAsrKey(target)) : false;
  const usesComponent = Boolean(target && component.ready && isComponentOwnedAsrConfig(target, component.root));
  const mode = !config ? 'error' : usesComponent ? 'component' : !usable ? 'none' : isLoopback(target.baseUrl) ? 'local' : 'cloud';
  const running = Boolean(enabled && target?.baseUrl && isLoopback(target.baseUrl) && await probeEndpoint(target.baseUrl, { healthPath: target.manage?.healthPath, timeoutMs: 800 }).catch(() => false));
  return {
    component: { installed: component.installed, ready: component.ready, status: component.status, error: component.error || null, root: component.root, version: component.manifest?.version || null, id: component.manifest?.id || null, model: component.manifest?.model || null },
    service: { mode, enabled, running, envOverride: process.env.DSH_ASR_ENABLED === '0', baseUrl: config?.baseUrl || null, model: config?.model || null, fallback: config?.fallback?.baseUrl || null, configPath: config?.configPath || asrConfigPath() },
    releasesPage: ASR_RELEASES_PAGE,
  };
});
ipcMain.handle('asr-test', () => api('/v1/asr-test', { method: 'POST', body: '{}' }));
// Global on/off switch for lecture transcription (asr.json "enabled").
// Turning it off also stops a running local service right away.
ipcMain.handle('asr-set-enabled', async (_event, value) => {
  const enabled = Boolean(value);
  const configPath = asrConfigPath();
  let existing = {};
  try { existing = JSON.parse(await readFile(configPath, 'utf8')); } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`无法读取 ${configPath}：${error.message}`);
  }
  const next = { ...existing, enabled };
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(`${configPath}.tmp`, JSON.stringify(next, null, 2), 'utf8');
  await commitFile(`${configPath}.tmp`, configPath);
  let stopped = false;
  if (!enabled && existing.baseUrl && isLoopback(existing.baseUrl)) stopped = await stopViaHttp(existing.baseUrl).catch(() => false);
  return { enabled, stopped };
});
ipcMain.handle('asr-component-uninstall', async () => {
  const result = await uninstallAsrComponent(ASR_COMPONENT_ROOT);
  const configPath = join(resolve(process.env.DSH_HOME || join(homedir(), '.dsh')), 'asr.json');
  let configReleased = false;
  try {
    const released = releaseComponentAsrConfig(JSON.parse(await readFile(configPath, 'utf8')), ASR_COMPONENT_ROOT);
    if (released) {
      await writeFile(`${configPath}.tmp`, JSON.stringify(released, null, 2), 'utf8');
      await commitFile(`${configPath}.tmp`, configPath);
      configReleased = true;
    }
  } catch { /* no asr.json, or a user-managed one: leave it untouched */ }
  return { ...result, configReleased, status: await inspectAsrComponent(ASR_COMPONENT_ROOT) };
});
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
    const check = async () => { try { const { jobs } = await api('/v1/jobs'); if (!jobs.some(jobBusy)) { app.quit(); return; } } catch { app.quit(); return; } setTimeout(check, 2500); }; check();
  } }]));
}
async function confirmStartupWait() {
  const { response } = await dialog.showMessageBox({
    type: 'question', title: 'XJTU 课程 PDF', message: '本地后台进程尚未响应，是否继续等待？',
    detail: '首次启动可能较慢。继续等待会保留当前进程，不会重复启动。若多次无响应，请退出并检查端口 8765 和程序文件。',
    buttons: ['继续等待', '退出'], defaultId: 0, cancelId: 1,
  });
  return response === 0;
}
app.whenReady().then(async () => {
  if (!singleInstance) return;
  try {
    if (!await startService(confirmStartupWait)) { app.quit(); return; }
    createMainWindow();
    createTray();
    await openLoginIfNeeded();
  } catch (error) {
    await dialog.showMessageBox({ type: 'error', title: 'XJTU 课程 PDF 启动失败', message: error.message,
      detail: '请退出旧窗口（包括托盘中的程序）后重试。便携版已自带运行环境，无需另行安装。' });
    app.quit();
  }
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
