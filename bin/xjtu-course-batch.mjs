#!/usr/bin/env node
/** Batch XJTU LMS lessons through a user-owned, already logged-in CDP browser. */

import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { resolve, dirname, relative, isAbsolute } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { captureXjtuMedia, pickCdpTarget, readCdpCookieHeader, selectXjtuMediaCandidate } from '../src/course/cdp-media.js';
import { cacheXjtuMp4 } from '../src/course/xjtu-cache.js';
import { listTargets } from '../src/storyboard/browser-time.js';
import { cleanupLessonCache, markLessonSuccess } from '../src/course/cleanup.js';
import { pageTransitionConfirmed } from '../src/course/xjtu-pagination.js';
import { lmsExpression, scanAllLmsPages } from '../src/course/lms-page.js';
import { commitFile } from '../src/course/file-commit.js';
import { availableDiskBytes, ensureDiskSpace, processingCapacity, waitForProcessingCapacity } from '../src/course/resource-guard.js';
import { normalizeParallel, requestedParallelLimit, workerThreadsFor } from '../src/course/parallel.js';
import { pipelineStageParser, recordLessonStage, resetLessonAttempt, failLessonAttempt } from '../src/course/pipeline-stages.js';
import { mergeableCourseLessons } from '../src/course/course-manifest.js';
import { selectedLessonRoster, selectionMode } from '../src/course/lesson-selection.js';
import { runStoryboard } from '../src/storyboard/index.js';
import { addMediaCandidates, attachOutput, attachStoryboard, createLessonMediaManifest, selectManifestTrack, setManifestAudio, setManifestRoi } from '../src/course/lesson-media-manifest.js';
import { selectLessonAudio } from '../src/course/audio-fallback.js';
import { extractAudioTrack } from '../src/course/audio-extract.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const value = (flag, fallback = null) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : fallback; };
const port = Number(value('--port', 9333));
const courseId = value('--course');
const allCourses = args.includes('--all-courses');
const out = resolve(value('--out', './xjtu-course-output'));
const cache = resolve(value('--cache', './xjtu-course-cache'));
const track = String(value('--track', '2')).toLowerCase();
const seconds = Number(value('--seconds', 30));
const interval = Number(value('--interval', 0.3));
const threshold = Number(value('--threshold', 0.03));
const versionVisual = Number(value('--version-visual', 0.999));
const versionText = Number(value('--version-text', 0.98));
const slideVisual = Number(value('--slide-visual', 0.999));
const slideText = Number(value('--slide-text', 0.99));
const limit = Number(value('--limit', 0));
const page = Number(value('--page', 1));
const allPages = args.includes('--all-pages') || allCourses || value('--page', '') === 'all';
const lessonOnly = value('--lesson', null);
const selectedLessonIdsArg = value('--lesson-ids', null);
const force = args.includes('--force');
const retryFailed = args.includes('--retry-failed');
const useCurrentPage = args.includes('--current-page');
const deleteVideo = args.includes('--delete-video');
const dryRun = args.includes('--dry-run');
// Re-capture only the lecture audio of an already completed lesson (for
// lessons whose PDF track is silent); the PDF and review are left untouched.
const audioOnly = args.includes('--audio-only');
const strategy = String(value('--strategy', 'legacy')).toLowerCase();
const pageMode = ['smart', 'full'].includes(strategy) ? strategy : 'legacy';
const reviewMode = selectionMode(value('--review-mode', 'fast'));
const roi = value('--roi', null);
const maxRetries = Number(value('--max-retries', 3));
const parallel = normalizeParallel(value('--parallel', 2));
const parallelLimit = requestedParallelLimit(parallel);
const statePath = resolve(value('--state', resolve(out, 'batch-state.json')));

if (!Number.isFinite(port) || !Number.isFinite(seconds) || seconds <= 0) throw new Error('invalid --port/--seconds');
if (!Number.isInteger(maxRetries) || maxRetries < 1) throw new Error('invalid --max-retries');
if ((courseId && !/^\d+$/.test(courseId)) || (lessonOnly && !/^\d+$/.test(lessonOnly))) throw new Error('invalid course/lesson identity');
if (!courseId && !allCourses) throw new Error('use --course ID or --all-courses');
if (!['auto', '0', '1', '2'].includes(track)) throw new Error('invalid --track (expected auto, 0, 1 or 2)');
if (!['legacy', 'storyboard', 'smart', 'full'].includes(strategy)) throw new Error('invalid --strategy (expected legacy, storyboard, smart or full)');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function probeLocalAudio(filePath) {
  const result = spawnSync(process.env.FFPROBE || 'ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', filePath], { encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) return null;
  return Boolean(String(result.stdout || '').trim());
}
async function captureFallbackAudio({ state, key, candidates, selected, referer, target }) {
  // Audio selection is independent from the video track used for PPT OCR.
  // The decision (and the silent-track fault handling) lives in
  // selectLessonAudio so it can be fault-injected with real media files.
  const result = await selectLessonAudio({
    candidates,
    selectedTrack: selected?.track,
    probeAudio: probeLocalAudio,
    extractTrackAudio: async (sourceTrack) => {
      const candidate = (candidates || []).find((item) => String(item.track) === sourceTrack && item.url);
      if (!candidate) return null;
      const cookie = await readCdpCookieHeader(target, { host: new URL(candidate.url).hostname });
      const cacheDir = resolve(state.lessons[key].cachePath, `audio-track-${sourceTrack}`);
      const audioVideo = await cacheXjtuMp4(candidate.url, { dir: cacheDir, trackOverride: sourceTrack, headers: { ...(candidate.headers ?? {}), ...(cookie ? { Cookie: cookie } : {}), ...(referer ? { Referer: referer } : {}) } });
      // A track with no audio stream comes back as the video path and is then
      // probed as silent, so two silent tracks end in the stable no-audio state.
      return (await extractAudioTrack(audioVideo.path, resolve(cacheDir, `track-${sourceTrack}.m4a`))).path;
    },
  });
  // Persist only redacted metadata: drop signed URLs and request headers.
  const redacted = new Map(result.candidates.map((item) => [`${item.track}|${item.sourceName ?? item.sourceFileKey ?? ''}`, item.hasAudio]));
  state.lessons[key].mediaCandidates = (state.lessons[key].mediaCandidates || []).map((item) => {
    const hasAudio = redacted.get(`${item.track}|${item.sourceName ?? item.sourceFileKey ?? ''}`);
    return hasAudio === false ? { ...item, hasAudio: false } : item;
  });
  if (result.error) state.lessons[key].audioError = result.error;
  return result;
}

/**
 * Keep a visual evidence copy of track 2 when the user chose another video
 * track for the PDF.  Signed LMS URLs are intentionally never persisted, so
 * this must happen while the logged-in capture session is still available.
 * The summary module can then reuse the local storyboard without asking the
 * user to download the same track a second time.
 */
async function captureTrackTwoEvidence({ state, key, candidates, selected, referer, target, lessonOut }) {
  if (String(selected?.track) === '2') return null;
  const candidate = (candidates || []).find((item) => String(item.track) === '2' && item.url);
  if (!candidate) return null;
  try {
    const cookie = await readCdpCookieHeader(target, { host: new URL(candidate.url).hostname });
    const cacheDir = resolve(state.lessons[key].cachePath, 'visual-track-2');
    const cached = await cacheXjtuMp4(candidate.url, {
      dir: cacheDir,
      trackOverride: '2',
      headers: { ...(candidate.headers ?? {}), ...(cookie ? { Cookie: cookie } : {}), ...(referer ? { Referer: referer } : {}) },
    });
    if (candidate.expectedBytes > 0 && candidate.expectedBytes !== cached.bytes) throw new Error(`轨道 2 视频大小与播放器元数据不符：${cached.bytes}/${candidate.expectedBytes} bytes`);
    const storyboard = await runStoryboard({ input: cached.path, encode: true, transcript: 'off', audioStrip: false, cache: true, strategy: 'compact', maxFrames: 96 });
    const storyboardDir = resolve(lessonOut, 'storyboard-track-2');
    await mkdir(storyboardDir, { recursive: true });
    for (const sheet of storyboard.sheets ?? []) {
      if (sheet.png) await writeFile(resolve(storyboardDir, `storyboard-${String(sheet.sheet).padStart(2, '0')}.png`), Buffer.from(sheet.png));
    }
    const manifestPath = resolve(storyboardDir, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify({
      ...storyboard,
      sourceTrack: '2',
      sourceVideo: cached.path,
      sheets: (storyboard.sheets ?? []).map(({ buffer, png, ...sheet }) => sheet),
    }, null, 2), 'utf8');
    return { path: manifestPath, videoPath: cached.path, sourceTrack: '2' };
  } catch (error) {
    state.lessons[key].storyboardTrack2Error = String(error?.message ?? error).slice(-500);
    return null;
  }
}
async function currentProcessingCapacity() {
  try {
    const diskFreeBytes = await availableDiskBytes(out);
    return processingCapacity(parallelLimit, { diskFreeBytes });
  } catch {
    // A missing output root is created by the first state save. If the disk
    // probe itself is unavailable, retain the CPU/memory guard instead of
    // blocking a recoverable task forever.
    return processingCapacity(parallelLimit);
  }
}
function run(command, argv, { onStage } = {}) { return new Promise((resolveRun, reject) => {
  const workerThreads = String(workerThreadsFor(parallel));
  const child = spawn(command, argv, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, XJTU_WORKER_THREADS: workerThreads, XJTU_OCR_MAX_FRAMES: process.env.XJTU_OCR_MAX_FRAMES || '24', OMP_NUM_THREADS: workerThreads, OPENBLAS_NUM_THREADS: workerThreads, MKL_NUM_THREADS: workerThreads, OPENCV_FOR_THREADS_NUM: workerThreads } });
  let stderr = ''; child.stderr.on('data', (x) => { stderr += x; });
  const parser = pipelineStageParser(onStage);
  child.stdout.on('data', parser.push);
  child.on('error', reject); child.on('close', (code) => {
    parser.end();
    code === 0 ? resolveRun() : reject(new Error(`${command} exited ${code}: ${stderr.slice(-1200)}`));
  });
}); }

function cdp(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl); let id = 0;
  const pending = new Map();
  ws.onmessage = (event) => { let m; try { m = JSON.parse(String(event.data)); } catch { return; } if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result ?? {}); } };
  const open = new Promise((resolveOpen, reject) => { ws.onopen = resolveOpen; ws.onerror = reject; });
  const call = async (method, params = {}) => { await open; const n = ++id; return new Promise((resolveCall, reject) => { pending.set(n, { resolve: resolveCall, reject }); ws.send(JSON.stringify({ id: n, method, params })); }); };
  return { call, close: () => { try { ws.close(); } catch {} } };
}

async function currentTarget({ attempts = 10, delayMs = 1000 } = {}) {
  // The LMS window may still be navigating when the job starts; poll briefly
  // before failing, then report what the debugging port actually exposes.
  let targets = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    targets = await listTargets({ port, timeoutMs: 2000 });
    const target = pickCdpTarget(targets, /^https:\/\/lms\.xjtu\.edu\.cn\//i);
    if (target) return target;
    if (attempt + 1 < attempts) await sleep(delayMs);
  }
  const pages = (targets || []).filter((item) => item.type === 'page').map((item) => {
    try { const url = new URL(String(item.url)); return url.protocol === 'file:' ? '桌面端主窗口' : `${url.host}${url.pathname}`; } catch { return String(item.url || '空白页').slice(0, 60); }
  });
  const seen = targets == null
    ? `调试端口 ${port} 没有响应：桌面端可能没有正常启动，或端口被其他程序占用`
    : `调试端口 ${port} 上的页面：${pages.join('；') || '无'}`;
  const hint = pages.some((page) => /login\.xjtu|org\.xjtu|cas/i.test(page)) ? '；LMS 窗口停在统一认证页，请先完成登录' : '';
  throw new Error(`没有找到已打开的 lms.xjtu.edu.cn 课程页面（${seen}${hint}）。请在桌面端点“打开/重新打开 LMS”并确认已登录，再重试；如果同时开着安装版桌面端或带调试端口的 Edge，请先全部退出`);
}

async function evaluate(target, expression) {
  const c = cdp(target); try { const r = await c.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result?.value; } finally { c.close(); }
}
async function playEmbeddedVideos(target) {
  const c = cdp(target);
  try {
    const tree = await c.call('Page.getFrameTree');
    const frames = [];
    const walk = (node) => { if (/rms-v5\.xjtu\.edu\.cn/i.test(node?.frame?.url ?? '')) frames.push(node.frame.id); for (const child of node?.childFrames ?? []) walk(child); };
    walk(tree.frameTree);
    for (const frameId of frames) {
      const world = await c.call('Page.createIsolatedWorld', { frameId, worldName: 'dsh-batch-play', grantUniveralAccess: true });
      await c.call('Runtime.evaluate', { contextId: world.executionContextId, awaitPromise: true, returnByValue: true,
        expression: "JSON.stringify([...document.querySelectorAll('button[aria-label*=播放],.mvp-toggle-play')].map(b => { b.click(); return b.getAttribute('aria-label'); }))" });
      await c.call('Runtime.evaluate', { contextId: world.executionContextId, awaitPromise: true, returnByValue: true,
        expression: "JSON.stringify([...document.querySelectorAll('video')].map(v => { try { v.muted=true; v.playsInline=true; v.load(); const p=v.play(); return {src:v.currentSrc||v.src, play:!!p}; } catch (error) { return {src:v.currentSrc||v.src, play:false, error:String(error)}; } }))" });
    }
  } finally { c.close(); }
}
async function navigate(target, url) { const c = cdp(target); try { await c.call('Page.navigate', { url }); } finally { c.close(); } }

const linksExpression = `JSON.stringify([...document.querySelectorAll('a[href],a.title,.learning-activity')].map(a => ({href:a.href||'',text:(a.innerText||a.textContent||'').trim(),id:a.id||'',clickIndex:a.classList.contains('title')?[...document.querySelectorAll('a.title')].indexOf(a):null,cls:a.className||''})).filter(x => x.text))`;
const lessonSnapshotExpression = `JSON.stringify((function(){
  const text=x=>String(x?.innerText||x?.textContent||'').trim();
  const controls=[...document.querySelectorAll('.pagination a,.pagination button,.pagination li,.pager-button,[ng-click*="changePage"],[aria-current]')];
  const pages=controls.map(x=>({text:text(x),className:String(x.className||''),ariaCurrent:x.getAttribute('aria-current')||'',ngClick:x.getAttribute('ng-click')||'',disabled:!!x.disabled||x.getAttribute('aria-disabled')==='true'})).filter(x=>x.text||x.ariaCurrent||x.ngClick);
  const active=pages.filter(x=>/active|current|selected/i.test(x.className)||/^(true|page)$/i.test(x.ariaCurrent)).map(x=>x.text).filter(Boolean);
  const currentPage=pages.find(x=>/^(true|page)$/i.test(x.ariaCurrent))?.text || active.find(x=>/^\\d+$/.test(x)) || null;
  const loading=!!document.querySelector('.loading,.spinner,[aria-busy="true"],.is-loading');
  return {ids:[...document.querySelectorAll('.learning-activity')].map(x=>x.id||x.getAttribute('data-id')||'').filter(Boolean),active,pages,currentPage,loading};
})())`;
async function lessonSnapshot(target) {
  const raw = await evaluate(target, lessonSnapshotExpression).catch(() => '{}');
  try { return JSON.parse(raw || '{}'); } catch { return {}; }
}
async function selectLessonPage(target, pageNumber) {
  if (pageNumber <= 1) return;
  const pageExpr = `(function(){
    const exact='[ng-click="changePage(${pageNumber})"]';
    const x=document.querySelector(exact); if(x){x.click(); return true;}
    const candidates=[...document.querySelectorAll('a,button,.pager-button,[role="button"]')];
    const y=candidates.find(a=>String(a.innerText||a.textContent||'').trim()==='${pageNumber}');
    if(y){y.click(); return true;}
    const next=candidates.find(a=>/下一页|next/i.test(String(a.innerText||a.textContent||'')));
    if(next){next.click(); return true;} return false;
  })()`;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const before = await lessonSnapshot(target);
    const clicked = await evaluate(target, pageExpr).catch(() => false);
    if (!clicked) throw new Error(`无法点击课程分页第 ${pageNumber} 页`);
    for (let wait = 0; wait < 30; wait++) {
      await sleep(500);
      const after = await lessonSnapshot(target);
      if (pageTransitionConfirmed(before, after, pageNumber)) return after;
    }
  }
  throw new Error(`课程分页第 ${pageNumber} 页加载超时，页面状态未确认`);
}
async function discoverLinks(target, url, kind, pageNumber = 1) {
  const currentHref = await evaluate(target, 'location.href').catch(() => '');
  const stay = useCurrentPage && kind === 'lesson' && /\/course\/\d+\/lesson/i.test(String(currentHref));
  if (!stay) await navigate(target, url);
  for (let wait = 0; wait < 20; wait++) {
    const ready = await evaluate(target, kind === 'lesson' ? "document.querySelectorAll('.learning-activity').length > 0" : "document.querySelectorAll('a[href]').length > 0").catch(() => false);
    if (ready) break;
    await sleep(750);
  }
  if (!stay && kind === 'lesson' && pageNumber > 1) await selectLessonPage(target, pageNumber);
  for (let i = 0; i < 8; i++) {
    const raw = await evaluate(target, linksExpression).catch(() => '[]');
    let links = []; try { links = JSON.parse(raw || '[]'); } catch {}
    const filtered = links.filter((x) => kind === 'course'
      ? /\/course\/\d+\//i.test(x.href)
      : (/\/learning-activity|\/lesson\//i.test(x.href) || /^learning-activity-\d+$/i.test(x.id)));
    if (kind === 'lesson') {
      const page = new URL(url);
      const base = page.origin + page.pathname.replace(/\/lesson\/?$/i, '/learning-activity') + '#/';
      for (const item of filtered) {
        const match = item.id.match(/^learning-activity-(\d+)$/i);
        if (match && !item.href) item.href = `${base}${match[1]}`;
      }
    }
    if (filtered.length) return [...new Map(filtered.map((x) => [x.href, x])).values()];
    await sleep(1000);
  }
  return [];
}

async function loadState() { try { return JSON.parse(await readFile(statePath, 'utf8')); } catch { return { version: 1, lessons: {} }; } }
async function writeState(data) { await mkdir(dirname(statePath), { recursive: true }); const temporary = `${statePath}.tmp`; await writeFile(temporary, data, 'utf8'); await commitFile(temporary, statePath); }
let saveQueue = Promise.resolve();
function saveState(state) { const data = JSON.stringify(state, null, 2); saveQueue = saveQueue.catch(() => {}).then(() => writeState(data)); return saveQueue; }
function samplingKey() {
  const prefix = pageMode === 'legacy' ? '' : `${pageMode}_`;
  return prefix + [interval, threshold, versionVisual, versionText, slideVisual, slideText].map((value) => String(value).replace(/[^a-zA-Z0-9.-]/g, '_')).join('_');
}
function keyOf(item) { return `${item.courseId}/${item.lessonId}/${samplingKey()}`; }
function idFrom(url, fallback) {
  const text = String(url);
  return text.match(/#\/(\d+)/)?.[1]
    || text.match(/\/(?:activity|lesson)[/=](\d+)/i)?.[1]
    || text.match(/\/course\/(\d+)/i)?.[1]
    || fallback;
}

async function discoverAllPages(target, url, kind) {
  await navigate(target, url);
  const expected = new URL(url).pathname.replace(/\/$/, '');
  let navigated = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    const path = await evaluate(target, 'location.pathname').catch(() => '');
    if (String(path).replace(/\/$/, '') === expected) { navigated = true; break; }
    await sleep(250);
  }
  if (!navigated) throw new Error('LMS 未进入目标课程页面，请确认登录状态');
  const result = await scanAllLmsPages((expression) => evaluate(target, expression), { timeoutMs: 60000 });
  if (result.kind !== kind) throw new Error('LMS 登录已失效或未进入目标页面');
  console.error(`[scan] ${result.page.totalPages} 页，${result.page.total} 项`);
  return (kind === 'courses' ? result.courses : result.lessons).map((item) => ({ href: item.url, text: item.title, id: item.id }));
}

async function captureLesson({ state, key, cid, lid, lesson, target }) {
  state.lessons[key].status = 'opening'; recordLessonStage(state.lessons[key], 'open', 'running'); await saveState(state);
  await navigate(target, lesson.href);
  let loaded = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    const ready = await evaluate(target, `location.href === ${JSON.stringify(lesson.href)} && document.readyState !== 'loading'`).catch(() => false);
    if (ready) { loaded = true; break; }
    await sleep(250);
  }
  if (!loaded) throw new Error('课次页面未加载或登录已失效');
  recordLessonStage(state.lessons[key], 'open', 'completed');
  state.lessons[key].status = 'capturing'; recordLessonStage(state.lessons[key], 'capture', 'running'); await saveState(state);
  // Listen only after navigation: reading currentSrc on the previous activity
  // can otherwise export the previous lesson under the new lesson's name.
  let result = null;
  let lastCaptureError = null;
  // The LMS player initializes asynchronously. A short, bounded second pass
  // handles the common case where the iframe was still mounting when the
  // first CDP listener started, without looping forever on a lesson with no
  // usable recording.
  // A lesson can expose its RMS iframe several seconds after the LMS route
  // reports ready. Keep one extra bounded pass so a transient empty capture
  // does not fail an otherwise valid lesson.
  for (let pass = 0; pass < 3 && !result; pass += 1) {
    if (pass > 0) {
      await navigate(target, lesson.href);
      for (let wait = 0; wait < 80; wait += 1) {
        const ready = await evaluate(target, `location.href === ${JSON.stringify(lesson.href)} && document.readyState !== 'loading'`).catch(() => false);
        if (ready) break;
        await sleep(250);
      }
    }
    const capture = captureXjtuMedia({ port, targetId: target.id, timeoutMs: Math.max(10_000, seconds * 1000),
      onProgress: (p) => { if (p.phase === 'media') console.error(`[media] ${cid}/${lid} track=${p.track}`); } });
    capture.catch(() => {});
    for (let attempt = 0; attempt < 15; attempt++) {
      await sleep(700);
      await playEmbeddedVideos(target).catch(() => {});
    }
    try {
      const candidateResult = await capture;
      if (track === 'auto' ? candidateResult.candidates.length > 0 : candidateResult.candidates.some((x) => x.track === track)) result = candidateResult;
      else {
        lastCaptureError = candidateResult;
        // A single pass can see only the camera track while the PPT iframe is
        // still loading. Let the bounded second pass refresh the player.
      }
    } catch (error) { lastCaptureError = error; }
  }
  if (!result) {
    const tracks = [...new Set(lastCaptureError?.candidates?.map((x) => x.track) || [])];
    const detail = tracks.length === 1 && tracks[0] === '0'
      ? '页面只提供 0 路视频（通常是摄像头轨道，需裁剪兜底）'
      : tracks.length ? `捕获到 ${tracks.length} 条候选，但没有目标轨道 ${track}` : '播放器未暴露可用媒体地址（可能尚未播放、监听启动过晚或课次没有视频）';
    throw new Error(`未捕获 PPT 轨道 ${track}；${detail}；实际轨道: ${tracks.join(', ') || 'none'}`);
  }
  const candidate = selectXjtuMediaCandidate(result.candidates, track);
  if (!candidate) throw new Error(`未找到可用视频轨道 ${track}`);
  state.lessons[key].mediaCandidates = result.candidates.map((item) => ({
    track: item.track,
    sourceName: item.sourceName ?? item.sourceFileKey ?? null,
    expectedBytes: item.expectedBytes ?? null,
    evidence: item.trackEvidence ?? item.evidence ?? null,
    ...(item.hasAudio !== undefined ? { hasAudio: Boolean(item.hasAudio) } : {}),
    ...(item.audioMissing !== undefined ? { audioMissing: Boolean(item.audioMissing) } : {}),
  }));
  const cookie = await readCdpCookieHeader(target, { host: new URL(candidate.url).hostname });
  recordLessonStage(state.lessons[key], 'capture', 'completed');
  state.lessons[key].status = 'downloading'; recordLessonStage(state.lessons[key], 'download', 'running'); await saveState(state);
  let lastDownloadSave = 0;
  const cached = await cacheXjtuMp4(candidate.url, { dir: state.lessons[key].cachePath, trackOverride: candidate.track,
    headers: { ...(candidate.headers ?? {}), ...(cookie ? { Cookie: cookie } : {}), Referer: result.target.url },
    onProgress: (progress) => {
      state.lessons[key].downloadBytes = progress.bytes;
      state.lessons[key].downloadTotalBytes = progress.totalBytes;
      if (Date.now() - lastDownloadSave >= 1000) { lastDownloadSave = Date.now(); saveState(state).catch(() => {}); }
    } });
  if (candidate.expectedBytes > 0 && candidate.expectedBytes !== cached.bytes) throw new Error(`视频大小与播放器元数据不符：${cached.bytes}/${candidate.expectedBytes} bytes`);
  const localHasAudio = probeLocalAudio(cached.path);
  state.lessons[key].videoPath = cached.path;
  state.lessons[key].mediaCandidates = (state.lessons[key].mediaCandidates || []).map((item) => String(item.track) === String(candidate.track) && localHasAudio !== null ? { ...item, hasAudio: localHasAudio } : item);
  const savedCandidates = state.lessons[key].mediaCandidates || [];
  const audioCandidates = result.candidates.map((item) => {
    const saved = savedCandidates.find((row) => String(row.track) === String(item.track) && String(row.sourceName ?? '') === String(item.sourceName ?? item.sourceFileKey ?? ''));
    return saved ? { ...item, ...saved, url: item.url, headers: item.headers } : item;
  });
  const lessonAudio = await captureFallbackAudio({ state, key, candidates: audioCandidates, selected: candidate, referer: result.target.url, target });
  state.lessons[key].audio = lessonAudio.audio;
  if (lessonAudio.audioPath) state.lessons[key].audioPath = lessonAudio.audioPath;
  state.lessons[key].mediaEvidence = { track: candidate.track, originalTrack: candidate.originalTrack, sourceFileKey: candidate.sourceFileKey, trackEvidence: candidate.trackEvidence || 'source-filename', expectedBytes: candidate.expectedBytes };
  state.lessons[key].videoBytes = cached.bytes; recordLessonStage(state.lessons[key], 'download', 'completed'); await saveState(state);
  // Keep the raw candidate URLs only in memory for the duration of this
  // attempt.  Persisted lesson state contains the redacted metadata above.
  return { ...cached, mediaCandidates: result.candidates, mediaReferer: result.target.url };
}

async function refreshLessonAudio({ state, key, cid, lid, lesson, target }) {
  const previous = state.lessons[key];
  if (!previous || previous.status !== 'completed' || !previous.out) throw new Error('只能为已完成的课次补抓音频');
  // captureLesson reports its own stages; keep the completed lesson's state.
  const snapshot = { status: previous.status, stages: previous.stages, stageTimes: previous.stageTimes, completedAt: previous.completedAt, out: previous.out };
  let outcome;
  try {
    console.error(`[stage] ${cid}/${lid} 补抓音频`);
    const cached = await captureLesson({ state, key, cid, lid, lesson, target });
    const audio = state.lessons[key].audio;
    const media = state.lessons[key].audioPath || cached.path;
    if (!audio?.audioSourceTrack) {
      outcome = audio?.audioWarning === 'no-audio' ? '所有轨道都没有音频' : '没有找到可用的音频轨道';
    } else {
      console.error(`[stage] ${cid}/${lid} 转录老师讲解`);
      await run(process.execPath, [resolve(ROOT, 'bin/course-transcript.mjs'), media, '--out', resolve(snapshot.out, 'transcript.json')]);
      outcome = `音频来自轨道 ${audio.audioSourceTrack}`;
    }
    const manifestPath = resolve(snapshot.out, 'lesson-media-manifest.json');
    try {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      manifest.candidates = (manifest.candidates || []).map((item) => {
        const fresh = (state.lessons[key].mediaCandidates || []).find((row) => String(row.track) === String(item.track));
        return fresh?.hasAudio !== undefined ? { ...item, hasAudio: fresh.hasAudio } : item;
      });
      for (const row of state.lessons[key].mediaCandidates || []) {
        if (!manifest.candidates.some((item) => String(item.track) === String(row.track))) manifest.candidates.push({ track: row.track, sourceName: row.sourceName, expectedBytes: row.expectedBytes, evidence: row.evidence, redactedUrl: null, ...(row.hasAudio !== undefined ? { hasAudio: row.hasAudio } : {}) });
      }
      manifest.audio = audio;
      manifest.outputs = { ...(manifest.outputs || {}), ...(state.lessons[key].audioPath ? { audioPath: state.lessons[key].audioPath } : {}) };
      await writeFile(`${manifestPath}.tmp`, JSON.stringify(manifest, null, 2), 'utf8');
      await commitFile(`${manifestPath}.tmp`, manifestPath);
    } catch { /* older lessons may have no media manifest */ }
  } finally {
    Object.assign(state.lessons[key], snapshot);
    delete state.lessons[key].error; delete state.lessons[key].failedAt;
    await saveState(state);
  }
  console.error(`[stage] ${cid}/${lid} 补抓音频完成：${outcome}`);
  console.log(`[done] ${cid}/${lid} ${lesson.text}`);
}

async function processDownloaded({ state, key, cid, lid, lessonOut, lessonCache, videoPath, lesson, storyboardManifest }) {
  try {
    await mkdir(lessonOut, { recursive: true });
    await ensureDiskSpace(lessonOut);
    state.lessons[key].status = 'processing'; state.lessons[key].stages = { ...(state.lessons[key].stages || {}), frames: 'running', ocr: 'pending', pdf: 'pending' }; await saveState(state);
    console.error(`[stage] ${cid}/${lid} 抽取视频帧/OCR`);
    await run(process.execPath, [resolve(ROOT, 'bin/course-ppt.mjs'), videoPath, '--out', lessonOut,
      '--interval', String(interval), '--threshold', String(threshold),
      '--version-visual', String(versionVisual), '--version-text', String(versionText),
      '--slide-visual', String(slideVisual), '--slide-text', String(slideText), '--page-mode', pageMode, '--ocr',
      ...(roi ? ['--roi', roi] : []), ...(storyboardManifest ? ['--storyboard-manifest', storyboardManifest] : []),
      ...(state.lessons[key].audioPath ? ['--audio-input', state.lessons[key].audioPath] : [])], {
      onStage: (stage, status) => {
        const row = state.lessons[key];
        recordLessonStage(row, stage, status);
        if (status === 'running') console.error(`[stage] ${cid}/${lid} ${{ frames: '抽取视频帧', ocr: 'OCR', pdf: '生成 PDF' }[stage]}`);
        saveState(state).catch(() => {});
      },
    });
    recordLessonStage(state.lessons[key], 'audit', 'running'); state.lessons[key].status = 'auditing'; await saveState(state);
    console.error(`[stage] ${cid}/${lid} 生成 PDF/审计`);
    await run(process.execPath, [resolve(ROOT, 'bin/course-audit.mjs'), lessonOut]);
    const successMarker = await markLessonSuccess(lessonCache, { courseId: cid, lessonId: lid, output: lessonOut });
    state.lessons[key].successMarker = successMarker;
    recordLessonStage(state.lessons[key], 'audit', 'completed'); state.lessons[key].status = 'completed'; state.lessons[key].completedAt = new Date().toISOString(); delete state.lessons[key].error; delete state.lessons[key].failedAt; state.lessons[key].videoDeleted = false; await saveState(state);
    if (deleteVideo) {
      try { await cleanupLessonCache(cache, lessonCache); state.lessons[key].videoDeleted = true; delete state.lessons[key].cleanupError; }
      catch (error) { state.lessons[key].cleanupError = String(error?.message ?? error); }
      await saveState(state);
    }
    console.log(`[done] ${cid}/${lid} ${lesson.text}`);
  } catch (error) {
    failLessonAttempt(state.lessons[key], error); await saveState(state);
    console.error(`[failed] ${cid}/${lid}: ${state.lessons[key].error}`);
  }
}

async function writeLessonMediaManifest({ state, key, cid, lid, lessonOut, videoPath, lesson, candidate }) {
  let manifest = createLessonMediaManifest({ courseId: cid, lessonId: lid, title: lesson.text, requestedTrack: track });
  manifest = addMediaCandidates(manifest, [candidate]);
  manifest = addMediaCandidates(manifest, state.lessons[key].mediaCandidates || []);
  manifest = selectManifestTrack(manifest, candidate, track);
  manifest = setManifestAudio(manifest, state.lessons[key].mediaCandidates || [candidate]);
  if (state.lessons[key].audio) manifest = { ...manifest, audio: state.lessons[key].audio };
  if (roi) {
    const values = roi.split(',').map(Number);
    if (values.length !== 8 || values.some((value) => !Number.isFinite(value))) throw new Error('invalid --roi (expected eight normalized coordinates)');
    manifest = setManifestRoi(manifest, { sourceTrack: String(candidate.track ?? ''), points: [0, 1, 2, 3].map((index) => ({ x: values[index * 2], y: values[index * 2 + 1] })) });
  }
  manifest = attachOutput(manifest, { videoPath, lessonOut, cachePath: state.lessons[key].cachePath, ...(state.lessons[key].audioPath ? { audioPath: state.lessons[key].audioPath } : {}) });
  if (strategy === 'storyboard') {
    const storyboard = await runStoryboard({ input: videoPath, encode: true, transcript: 'auto', audioStrip: true, cache: true, strategy: 'compact', maxFrames: 96 });
    manifest = attachStoryboard(manifest, storyboard, { strategy });
    const storyboardDir = resolve(lessonOut, 'storyboard');
    await mkdir(storyboardDir, { recursive: true });
    for (const sheet of storyboard.sheets ?? []) {
      if (sheet.png) await writeFile(resolve(storyboardDir, `storyboard-${String(sheet.sheet).padStart(2, '0')}.png`), Buffer.from(sheet.png));
    }
    await writeFile(resolve(storyboardDir, 'manifest.json'), JSON.stringify({ ...storyboard, sheets: (storyboard.sheets ?? []).map(({ buffer, png, ...sheet }) => sheet) }, null, 2), 'utf8');
    state.lessons[key].storyboardManifest = resolve(storyboardDir, 'manifest.json');
    manifest = {
      ...manifest,
      storyboard: {
        ...(manifest.storyboard || {}),
        sourceTrack: String(candidate.track ?? ''),
        manifest: state.lessons[key].storyboardManifest,
      },
    };
  }
  if (state.lessons[key].storyboardTrack2Manifest) {
    manifest = {
      ...manifest,
      storyboardTrack2: {
        sourceTrack: '2',
        manifest: state.lessons[key].storyboardTrack2Manifest,
        ...(state.lessons[key].storyboardTrack2VideoPath ? { videoPath: state.lessons[key].storyboardTrack2VideoPath } : {}),
      },
    };
  }
  await mkdir(lessonOut, { recursive: true });
  await writeFile(resolve(lessonOut, 'lesson-media-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  state.lessons[key].mediaManifest = resolve(lessonOut, 'lesson-media-manifest.json');
  state.lessons[key].storyboard = manifest.storyboard ?? null;
  await saveState(state);
}

const state = await loadState();
const target = await currentTarget();
const courseLinks = allCourses
  ? await discoverAllPages(target, 'https://lms.xjtu.edu.cn/user/courses#/', 'courses')
  : [{ href: `https://lms.xjtu.edu.cn/course/${courseId}/lesson#/`, text: `course-${courseId}` }];
if (!courseLinks.length) throw new Error('未发现课程链接；请确认当前账号已登录且课程列表已加载');

const relevantKeys = new Set();
for (const course of courseLinks) {
  const cid = idFrom(course.href, courseId);
  // A directly opened activity may be on any list page. Its identity comes
  // from the selected activity URL, so it must not depend on list discovery.
  const activity = lessonOnly ? await evaluate(target, lmsExpression()) : null;
  const lessons = lessonOnly
    ? [{ href: `https://lms.xjtu.edu.cn/course/${cid}/learning-activity#/${lessonOnly}`, text: value('--lesson-title') || (activity?.lessonId === lessonOnly ? activity.title : `课次-${lessonOnly}`) }]
    : allPages ? await discoverAllPages(target, course.href, 'lessons') : await discoverLinks(target, course.href, 'lesson', page);
  if (!lessons.length) throw new Error(`${course.text}: 未发现课次，任务未执行`);
  const filteredLessons = lessonOnly ? lessons.filter((x) => idFrom(x.href, '') === String(lessonOnly)) : lessons;
  const normalizedLessons = filteredLessons.map((lesson, index) => ({ lessonId: idFrom(lesson.href, String(index + 1)), title: lesson.text, page, url: lesson.href }));
  const selection = selectedLessonRoster(normalizedLessons, lessonOnly ? null : selectedLessonIdsArg);
  const selectedIds = new Set(selection.selectedIds);
  const selectedLessons = (limit > 0 ? selection.selectedRoster.slice(0, limit) : selection.selectedRoster)
    .map((lesson) => filteredLessons.find((candidate) => idFrom(candidate.href, '') === lesson.lessonId) || { href: lesson.url, text: lesson.title });
  if (!selectedLessons.length) throw new Error('没有找到所选课次，任务未执行');
  if (allPages && !lessonOnly && !limit) {
    state.courses ??= {};
    state.courses[cid] = {
      scannedAt: new Date().toISOString(),
      lessons: selection.selectedRoster.map((lesson) => ({ lessonId: lesson.lessonId, title: lesson.title, page: lesson.page, url: lesson.url })),
      allLessons: selection.roster,
      selectedLessonIds: selection.selectedIds,
      excludedLessonIds: selection.excludedIds,
      reviewMode,
    };
  }
  for (const lesson of selectedLessons) {
    const lid = idFrom(lesson.href, '');
    const key = keyOf({ courseId: cid, lessonId: lid });
    relevantKeys.add(key);
    if (!state.lessons[key]) state.lessons[key] = { courseId: cid, lessonId: lid, title: lesson.text, status: 'discovered', createdAt: new Date().toISOString(), pageMode, sampling: { interval, threshold, versionVisual, versionText, slideVisual, slideText } };
  }
  await saveState(state);
  const processing = new Set();
  console.error(`[parallel] requested=${parallel} effective=${await currentProcessingCapacity()}`);
  for (let index = 0; index < selectedLessons.length; index++) {
    const lesson = selectedLessons[index]; const lid = idFrom(lesson.href, String(index + 1));
    const key = keyOf({ courseId: cid, lessonId: lid });
    if (audioOnly) {
      try { await refreshLessonAudio({ state, key, cid, lid, lesson, target }); }
      catch (error) { process.exitCode = 1; console.error(`[failed] ${cid}/${lid}: ${String(error?.message ?? error)}`); }
      continue;
    }
    if (!force && state.lessons[key]?.status === 'completed') {
      const previous = state.lessons[key];
      if (!previous.videoDeleted && previous.cachePath && deleteVideo) {
        try {
          await cleanupLessonCache(cache, previous.cachePath);
          previous.videoDeleted = true; previous.cleanupError = undefined; await saveState(state);
        } catch (error) { previous.cleanupError = String(error?.message ?? error); await saveState(state); }
      }
      continue;
    }
    if (!force && state.lessons[key]?.status === 'skipped') continue;
    if (!force && state.lessons[key]?.status === 'failed'
      && !retryFailed && Number(state.lessons[key].attempts ?? 0) >= maxRetries) {
      console.error(`[skip] ${cid}/${lid}: 已达到 ${maxRetries} 次重试上限，可用 --force 重新尝试`);
      continue;
    }
    const lessonNumber = lessonOnly ? lid : allPages ? selection.roster.findIndex((item) => item.lessonId === lid) + 1 : (page - 1) * 20 + index + 1;
    const variant = samplingKey();
    const previousAttempt = state.lessons[key];
    const previousRelative = previousAttempt?.out ? relative(resolve(out, cid, variant), resolve(previousAttempt.out)) : null;
    const reuseOutput = lessonOnly && previousRelative && previousRelative !== '..' && !previousRelative.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) && !isAbsolute(previousRelative);
    const lessonOut = reuseOutput ? resolve(previousAttempt.out) : resolve(out, cid, variant, `${String(lessonNumber).padStart(2, '0')}-${lesson.text.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80) || lid}`);
    const lessonCache = resolve(cache, cid, variant, lid);
    state.lessons[key] = { ...(previousAttempt ?? {}), courseId: cid, lessonId: lid, title: lesson.text,
      status: 'opening', url: lesson.href, out: lessonOut, cachePath: lessonCache,
      stages: { scan: 'completed', open: 'pending', capture: 'pending', download: 'pending', frames: 'pending', ocr: 'pending', pdf: 'pending', audit: 'pending' },
      pageMode, sampling: { interval, threshold, versionVisual, versionText, slideVisual, slideText },
      attempts: (retryFailed && previousAttempt?.status === 'failed' ? 0 : Number(previousAttempt?.attempts ?? 0)) + 1, lastStartedAt: new Date().toISOString() };
    resetLessonAttempt(state.lessons[key]);
    if (strategy !== 'storyboard') delete state.lessons[key].storyboardManifest;
    delete state.lessons[key].storyboardTrack2Manifest;
    delete state.lessons[key].storyboardTrack2VideoPath;
    await saveState(state);
    try {
      if (dryRun) { state.lessons[key].status = 'pending'; console.log(`[dry-run] ${course.text} -> ${lesson.text}`); await saveState(state); continue; }
      // Capture remains strictly serial. Once a video is cached, local CPU/OCR
      // work is handed to the bounded processing pool.
      await waitForProcessingCapacity(processing, parallelLimit, { capacity: currentProcessingCapacity, onWait: (allowed) => { console.error(`[parallel] requested=${parallel} effective=${allowed}`); console.error(`[stage] ${cid}/${lid} 等待系统资源（当前允许 ${allowed} 个处理任务）`); } });
      const cached = await captureLesson({ state, key, cid, lid, lesson, target });
      const trackTwoEvidence = await captureTrackTwoEvidence({
        state,
        key,
        candidates: cached.mediaCandidates || [],
        selected: state.lessons[key].mediaEvidence,
        referer: cached.mediaReferer || lesson.href,
        target,
        lessonOut,
      });
      if (trackTwoEvidence) {
        state.lessons[key].storyboardTrack2Manifest = trackTwoEvidence.path;
        state.lessons[key].storyboardTrack2VideoPath = trackTwoEvidence.videoPath;
      }
      await writeLessonMediaManifest({ state, key, cid, lid, lessonOut, videoPath: cached.path, lesson, candidate: state.lessons[key].mediaEvidence });
      await waitForProcessingCapacity(processing, parallelLimit, { capacity: currentProcessingCapacity, onWait: (allowed) => { console.error(`[parallel] requested=${parallel} effective=${allowed}`); console.error(`[stage] ${cid}/${lid} 等待系统资源（当前允许 ${allowed} 个处理任务）`); } });
      const task = processDownloaded({ state, key, cid, lid, lessonOut, lessonCache, videoPath: cached.path, lesson, storyboardManifest: state.lessons[key].storyboardManifest ?? null });
      processing.add(task);
      task.finally(() => processing.delete(task)).catch(() => {});
      if (processing.size >= parallelLimit) await Promise.race(processing);
    } catch (error) {
      failLessonAttempt(state.lessons[key], error); await saveState(state);
      console.error(`[failed] ${cid}/${lid}: ${state.lessons[key].error}`);
    }
  }
  await Promise.all(processing);
  // Rebuild the course-level PDF after each batch. Explicitly skipped lessons
  // are excluded, while any unmarked failure still blocks the merge.
  const roster = state.courses?.[cid]?.lessons;
  // A successful single-lesson retry can finish while other lessons are still
  // incomplete. Only a course task requires the whole roster to succeed here.
  const canMerge = roster?.length && (!lessonOnly || roster.every((item) => ['completed', 'skipped'].includes(state.lessons[keyOf({ courseId: cid, lessonId: item.lessonId })]?.status)));
  if (audioOnly) {
    // Audio refresh never touches lesson PDFs, so there is nothing to merge.
  } else if (!dryRun && canMerge && reviewMode === 'review') {
    // "生成后校对" must not publish a course PDF built from pages the user has
    // not reviewed yet. The desktop offers an explicit merge after review.
    console.log(`[merge-deferred] ${cid} 生成后校对模式：请校对并导出各课次后再合并整课 PDF`);
  } else if (!dryRun && canMerge) {
    const courseRoot = resolve(out, cid, samplingKey());
    const merged = resolve(courseRoot, 'course-all.pdf');
    try {
      const expected = mergeableCourseLessons(roster, state.lessons, (lessonId) => keyOf({ courseId: cid, lessonId }), { allowSkipped: true });
      const audited = expected.completed.map((lesson) => lesson.out);
      const manifest = resolve(courseRoot, 'merge-lessons.json');
      await mkdir(courseRoot, { recursive: true }); await writeFile(manifest, JSON.stringify(audited), 'utf8');
      await run(process.env.PYTHON || 'python', [resolve(ROOT, 'src/course/merge_course.py'), courseRoot, merged, '--lessons-json', manifest]);
      console.log(`[merged] ${cid} -> ${merged}`);
    } catch (error) {
      console.error(`[merge-failed] ${cid}: ${String(error?.message ?? error)}`);
      process.exitCode = 1;
    }
  }
}
if (!dryRun && [...relevantKeys].some((key) => state.lessons[key]?.status === 'failed')) process.exitCode = 1;
console.log(JSON.stringify({ courses: courseLinks.length, state: statePath }, null, 2));
