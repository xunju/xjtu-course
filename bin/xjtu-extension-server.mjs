#!/usr/bin/env node
/** Local HTTP bridge for the MV3 extension. It never accepts credentials. */
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, stat, readdir, realpath } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { resolve, relative, isAbsolute, sep, dirname, basename } from 'node:path';
import { exportSiyuan, siyuanLessons } from '../src/course/siyuan-export.js';
import { validateSampling } from '../src/course/sampling.js';
import { commitFile } from '../src/course/file-commit.js';
import { randomUUID } from 'node:crypto';
import { SERVICE_REVISION, jobBusy, jobInFlight } from '../src/desktop/service-lifecycle.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { mergeableCourseLessons } from '../src/course/course-manifest.js';
import { normalizeParallel } from '../src/course/parallel.js';
import { selectionMode } from '../src/course/lesson-selection.js';
import { createProxyFetch, redactProxy } from '../src/course/network.js';
import { trustSystemCertificates } from '../src/course/system-ca.js';
import { canTranscribe, effectiveAsrKey, resolveAsrConfig } from '../src/storyboard/asr.js';
import { testAsr } from '../src/storyboard/asr-selftest.js';
import { probeLocalAudio } from '../src/course/audio-extract.js';
import { buildCourseIndex, callSummaryModel, generateSummaryArtifacts, normalizeSummaryConfig, SummaryCancelledError, writeSummaryPdf } from '../src/course/course-summary.js';
import { findSimilarPages, fineCheckTimes, suggestReviewGaps } from '../src/course/review-similar.js';
import { addReviewPages, createReviewManifest, excludeReviewPages, loadReviewManifest, reorderReviewPages, restoreReviewPages, saveReviewManifest, selectReviewExport, setReviewExportSelection } from '../src/course/review-manifest.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const value = (flag, fallback) => { const i = args.indexOf(flag); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const port = Number(value('--port', 8765));
const cdpPort = Number(value('--cdp-port', 9333));
const outRoot = resolve(value('--out', './xjtu-course-output'));
const cacheRoot = resolve(value('--cache', './xjtu-course-cache'));
const jobsPath = resolve(value('--jobs', resolve(outRoot, 'jobs.json')));
const jobs = new Map();
const summarySecrets = new Map();
const summaryControllers = new Map();
// The desktop passes the Windows system proxy it resolved for cloud APIs.
// Summary calls try a direct connection first and fall back to this proxy.
// Trust the Windows certificate store like the Electron window does (HTTPS
// inspected by a local proxy otherwise fails with SELF_SIGNED_CERT_IN_CHAIN).
const systemCa = trustSystemCertificates();
const systemProxy = String(process.env.XJTU_SYSTEM_PROXY || '').trim() || null;
const systemProxyFetch = systemProxy ? createProxyFetch(systemProxy) : null;
const runtimeLayout = 'portable-v1';
const desktopPid = args.includes('--desktop') ? process.ppid : null;
const desktopGone = () => desktopPid !== null && !process.connected;
// Version checks are diagnostics, not a prerequisite for accepting requests.
// In particular the first launch of either large media binary can take tens
// of seconds. Keep the event loop and the desktop available during that time.
const dependencies = { node: true };
const dependencyChecks = { node: 'ready' };
const probeController = new AbortController();
function probeDependency(id, file, arg) {
  dependencyChecks[id] = 'checking';
  let worker;
  const finish = (status) => {
    if (dependencyChecks[id] !== 'checking') return;
    dependencyChecks[id] = status;
    dependencies[id] = status === 'ready';
  };
  try {
    worker = new Worker(new URL('../src/desktop/dependency-probe.mjs', import.meta.url), { workerData: { file, arg } });
  } catch {
    finish('failed');
    return;
  }
  // Time the entire operation, including process creation. Let the worker
  // abort its child rather than terminating the thread and orphaning a tool.
  const cancel = () => worker.postMessage('abort');
  const timer = setTimeout(() => { finish('timeout'); cancel(); }, 60_000);
  probeController.signal.addEventListener('abort', cancel, { once: true });
  worker.once('message', finish);
  worker.once('error', () => finish('failed'));
  worker.once('exit', () => {
    clearTimeout(timer);
    probeController.signal.removeEventListener('abort', cancel);
    finish('failed'); // exited without reporting a result
  });
}

let persistQueue = Promise.resolve();
async function persistJobs() {
  const data = JSON.stringify({ version: 1, jobs: [...jobs.values()].map(({ pid, child, summaryKey, ...job }) => ({
    ...job,
    summaries: Array.isArray(job.summaries) ? job.summaries.map(({ apiKey, ...summary }) => summary) : job.summaries,
  })) }, null, 2);
  persistQueue = persistQueue.catch(() => {}).then(async () => {
    const temporary = `${jobsPath}.tmp`;
    await writeFile(temporary, data, 'utf8');
    await commitFile(temporary, jobsPath);
  });
  return persistQueue;
}
async function restoreJobs() {
  let recovered = false;
  try {
    const data = JSON.parse(await readFile(jobsPath, 'utf8'));
    for (const job of data.jobs ?? []) {
      // A service restart ends the old child process, but the batch runner is
      // resumable from its persisted lesson state. Requeue those jobs so a
      // desktop restart continues work without requiring a manual retry.
      if (job.status === 'running' || job.status === 'queued') {
        job.recoveredFrom = job.status;
        job.recoveredAt = new Date().toISOString();
        job.status = 'queued';
        recovered = true;
      }
      if (siyuanBusy(job)) {
        job.siyuan.status = 'failed';
        job.siyuan.error = '导出期间服务已重启，请重新导出';
        recovered = true;
      }
      if (Array.isArray(job.summaries)) {
        for (const summary of job.summaries) {
          if (summary.status === 'running' || summary.status === 'queued') {
            recovered = true;
            summary.status = 'failed';
            summary.error = '后台服务重启，课程笔记任务已停止；可点击重试';
            summary.failedAt = new Date().toISOString();
          }
        }
      }
      jobs.set(job.id, job);
    }
  } catch { /* first launch */ }
  return recovered;
}
async function preferredLessonOutputs() {
  const managed = new Set();
  const selected = new Map();
  const published = new Map();
  const publishedCourses = new Set();
  try {
    const state = JSON.parse(await readFile(resolve(outRoot, 'batch-state.json'), 'utf8'));
    for (const [stateKey, lesson] of Object.entries(state.lessons || {})) {
      if (!lesson.courseId || !lesson.lessonId || !lesson.out) continue;
      managed.add(String(lesson.courseId));
      if (lesson.status !== 'completed') continue;
      const key = `${lesson.courseId}/${lesson.lessonId}`;
      const changed = Date.parse(lesson.completedAt || lesson.lastStartedAt || lesson.createdAt || '') || 0;
      const priority = stateKey.split('/').length > 2 ? 1 : 0;
      const previous = selected.get(key);
      if (!previous || changed > previous.changed || (changed === previous.changed && priority >= previous.priority)) selected.set(key, { out: lesson.out, changed, priority });
    }
  } catch { /* standalone PDF folders have no batch state */ }
  try {
    const manifest = JSON.parse(await readFile(resolve(outRoot, 'published-courses.json'), 'utf8'));
    for (const course of manifest.courses || []) {
      if (course.status !== 'verified' || !course.lessons?.length || course.lessons.length !== course.expectedLessons || new Set(course.lessons.map((lesson) => lesson.lessonId)).size !== course.lessons.length) continue;
      const entries = [...course.lessons.map((lesson) => ({ ...lesson, kind: 'lesson' })), { path: course.mergedPath, displayName: `${course.title || '课程'}_整门课程.pdf`, kind: 'course' }];
      if (!(await Promise.all(entries.map((entry) => stat(resolve(outRoot, entry.path)).then((file) => file.isFile() && file.size > 0, () => false)))).every(Boolean)) continue;
      publishedCourses.add(String(course.courseId));
      for (const entry of entries) published.set(resolve(outRoot, entry.path), entry);
    }
  } catch { /* no verified course has been published yet */ }
  return { managed, paths: new Set([...selected.values()].map((item) => resolve(item.out, 'course.pdf'))), published, publishedCourses };
}
async function pdfFiles(dir = outRoot, prefix = '', selection = null) {
  selection ||= await preferredLessonOutputs();
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const result = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) result.push(...await pdfFiles(resolve(dir, entry.name), rel, selection));
    else if (/\.pdf$/i.test(entry.name) && !/^slides\.pdf$/i.test(entry.name)) {
      const segments = rel.split('/');
      const publication = selection.published.get(resolve(dir, entry.name));
      if (selection.publishedCourses.has(segments[0]) && !publication) continue;
      if (!publication && /^course\.pdf$/i.test(entry.name) && selection.managed.has(segments[0]) && !selection.paths.has(resolve(dir, entry.name))) continue;
      const ancestors = segments.slice(0, -1);
      const lessonSegment = ancestors.find((segment) => /^\d{2,}-/.test(segment)) || ancestors.at(-1);
      const lessonTitle = lessonSegment?.replace(/^\d{2,}-/, '').trim();
      const isCourseSummary = publication?.kind === 'course' || /^course-all\.pdf$/i.test(entry.name);
      const isLessonFinal = publication?.kind === 'lesson' || /^course\.pdf$/i.test(entry.name);
      const displayName = publication?.displayName || (isCourseSummary ? '课程汇总.pdf' : isLessonFinal ? `${lessonTitle || '课次最终'}.pdf` : entry.name);
      result.push({ path: rel, name: entry.name, displayName, kind: isCourseSummary ? 'course' : isLessonFinal ? 'lesson' : 'other', absolutePath: resolve(dir, entry.name), url: `http://127.0.0.1:${server.address().port}/v1/files/${encodeURIComponent(rel)}` });
    }
  }
  return result;
}
const lessonStagePercent = { scan: 5, open: 12, capture: 28, download: 45, frames: 62, ocr: 78, pdf: 90, audit: 98 };
function lessonPercent(lesson) {
  if (lesson.status === 'completed') return 100;
  if (lesson.status === 'skipped') return 100;
  const stages = lesson.stages ?? {};
  const completed = Object.entries(lessonStagePercent).filter(([stage]) => stages[stage] === 'completed').map(([, value]) => value);
  const running = Object.entries(lessonStagePercent).find(([stage]) => stages[stage] === 'running');
  return running ? running[1] : Math.max(0, ...completed);
}
function normalizeJobLessons(job) {
  if (!Array.isArray(job.lessons)) return job;
  job.lessons = job.lessons.map((lesson) => {
    if (lesson.status === 'failed') return lesson;
    const { error, ...clean } = lesson;
    return clean;
  });
  const failed = job.lessons.filter((lesson) => lesson.status === 'failed').length;
  const completed = job.lessons.filter((lesson) => lesson.status === 'completed').length;
  const skipped = job.lessons.filter((lesson) => lesson.status === 'skipped').length;
  const processing = job.lessons.filter((lesson) => ['opening', 'capturing', 'downloading', 'processing', 'auditing'].includes(lesson.status)).length;
  const waiting = job.lessons.filter((lesson) => ['discovered', 'pending'].includes(lesson.status)).length;
  job.progress = { ...(job.progress || {}), total: job.lessons.length, completed, skipped, failed, processing, waiting, percent: job.lessons.length ? Math.round(job.lessons.reduce((sum, lesson) => sum + lessonPercent(lesson), 0) / job.lessons.length) : 0 };
  if (job.status === 'completed' && completed !== job.lessons.length) {
    job.status = 'failed';
    job.error = job.error || `有 ${job.lessons.length - completed} 节课尚未完成，可重试课次`;
  }
  return job;
}
function matchesVariant(job, lesson) {
  const strategy = job.request?.strategy;
  const pageMode = ['smart', 'full'].includes(strategy) ? strategy : 'legacy';
  return (lesson.pageMode ?? 'legacy') === pageMode
    && Object.entries(job.request?.sampling || {}).every(([name, value]) => Number(lesson.sampling?.[name]) === Number(value));
}
async function withLessonState(job, force = false) {
  if (!force && !['queued', 'running'].includes(job.status) && job.lessons) return normalizeJobLessons(job);
  try {
    const state = JSON.parse(await readFile(resolve(job.outputRoot || outRoot, 'batch-state.json'), 'utf8'));
    const selected = new Map();
    for (const [key, lesson] of Object.entries(state.lessons ?? {})) {
      if (String(lesson.courseId) !== String(job.request?.courseId) || (job.request?.lessonId && String(lesson.lessonId) !== String(job.request.lessonId)) || !matchesVariant(job, lesson)) continue;
      const id = String(lesson.lessonId);
      const previous = selected.get(id);
      const priority = key.split('/').length > 2 ? 1 : 0;
      const changed = Date.parse(lesson.lastStartedAt || lesson.completedAt || lesson.createdAt || '') || 0;
      if (!previous || priority > previous.priority || (priority === previous.priority && changed >= previous.changed)) selected.set(id, { lesson, priority, changed });
    }
    const lessons = [...selected.values()].map((entry) => entry.lesson).sort((a, b) => String(a.title).localeCompare(String(b.title)));
    job.lessons = lessons.map((lesson) => ({ courseId: lesson.courseId, lessonId: lesson.lessonId, title: lesson.title, status: lesson.status, stages: lesson.stages, stageTimes: lesson.stageTimes, createdAt: lesson.createdAt, completedAt: lesson.completedAt, failedAt: lesson.failedAt, skippedAt: lesson.skippedAt, skipReason: lesson.skipReason, percent: lessonPercent(lesson), out: lesson.out, videoPath: lesson.videoPath, videoBytes: lesson.videoBytes, downloadBytes: lesson.downloadBytes, downloadTotalBytes: lesson.downloadTotalBytes, ...(lesson.mediaManifest ? { mediaManifest: lesson.mediaManifest } : {}), ...(lesson.mediaCandidates ? { mediaCandidates: lesson.mediaCandidates } : {}), ...(lesson.audio ? { audio: lesson.audio } : {}), ...(lesson.audioPath ? { audioPath: lesson.audioPath } : {}), ...(lesson.storyboardManifest ? { storyboardManifest: lesson.storyboardManifest } : {}), ...(lesson.storyboard ? { storyboard: lesson.storyboard } : {}), ...(lesson.status === 'failed' && lesson.error ? { error: lesson.error } : {}), sampling: lesson.sampling }));
    job.progress = { ...(job.progress || {}), total: lessons.length, completed: lessons.filter((x) => x.status === 'completed').length, failed: lessons.filter((x) => x.status === 'failed').length, processing: lessons.filter((x) => ['opening','capturing','downloading','processing','auditing'].includes(x.status)).length, waiting: lessons.filter((x) => ['discovered','pending'].includes(x.status)).length, percent: lessons.length ? Math.round(lessons.reduce((sum, lesson) => sum + lessonPercent(lesson), 0) / lessons.length) : 0 };
    normalizeJobLessons(job);
  } catch { /* state file appears after batch initialization */ }
  return job;
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
function runCommand(command, argv) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, argv, { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', rejectRun);
    child.on('close', (code) => code === 0 ? resolveRun() : rejectRun(new Error(`${command} exited ${code}: ${stderr.slice(-1200)}`)));
  });
}
function stateLessonEntry(state, job, lessonId) {
  const selected = [];
  for (const [key, lesson] of Object.entries(state.lessons || {})) {
    if (String(lesson.courseId) !== String(job.request?.courseId) || String(lesson.lessonId) !== String(lessonId)) continue;
    if (!matchesVariant(job, lesson)) continue;
    selected.push({ key, lesson, priority: key.split('/').length > 2 ? 1 : 0, changed: Date.parse(lesson.lastStartedAt || lesson.completedAt || lesson.createdAt || '') || 0 });
  }
  selected.sort((a, b) => b.priority - a.priority || b.changed - a.changed);
  return selected[0] || null;
}
async function updateLessonDecision(job, lessonId, decision) {
  const statePath = resolve(job.outputRoot || outRoot, 'batch-state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  const entry = stateLessonEntry(state, job, lessonId);
  if (!entry) throw new Error('找不到对应课次状态');
  if (decision === 'skipped') {
    if (entry.lesson.status !== 'failed') throw new Error('只有失败课次可以跳过');
    entry.lesson.status = 'skipped';
    entry.lesson.skippedAt = new Date().toISOString();
    entry.lesson.skipReason = '用户选择跳过';
  } else {
    if (entry.lesson.status !== 'skipped') throw new Error('该课次当前没有被跳过');
    entry.lesson.status = 'failed';
    delete entry.lesson.skippedAt;
    delete entry.lesson.skipReason;
  }
  const temporary = `${statePath}.tmp`;
  await writeFile(temporary, JSON.stringify(state, null, 2), 'utf8');
  await commitFile(temporary, statePath);
  await withLessonState(job, true);
  await persistJobs();
  return job;
}
async function mergeCourseJob(job) {
  const statePath = resolve(job.outputRoot || outRoot, 'batch-state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  const cid = String(job.request?.courseId || '');
  const roster = state.courses?.[cid]?.lessons;
  // Missing strategy/sampling variants must stay missing, never fall back
  // to an unrelated legacy export of the same lesson.
  const keyFor = (lessonId) => stateLessonEntry(state, job, lessonId)?.key;
  const selected = mergeableCourseLessons(roster, state.lessons || {}, keyFor, { allowSkipped: true });
  const outputs = selected.completed.map((lesson) => resolve(lesson.out));
  const courseRoot = dirname(outputs[0]);
  if (outputs.some((output) => dirname(output) !== courseRoot)) throw new Error('已完成课次的输出目录不一致，无法合并');
  if (!(await insideOutputRoot(courseRoot))) throw new Error('合并目录不在当前输出目录内');
  const merged = resolve(courseRoot, 'course-all.pdf');
  const manifest = resolve(courseRoot, 'merge-lessons.json');
  await mkdir(courseRoot, { recursive: true });
  await writeFile(manifest, JSON.stringify(outputs), 'utf8');
  await runCommand(process.env.PYTHON || 'python', [resolve(ROOT, 'src/course/merge_course.py'), courseRoot, merged, '--lessons-json', manifest]);
  const result = { mergedPath: merged, completed: selected.completed.map((lesson) => String(lesson.lessonId)), skipped: selected.skipped.map((lesson) => String(lesson.lessonId)) };
  job.partialMerge = result;
  job.mergeDeferred = false;
  job.status = result.skipped.length ? 'partial' : 'completed';
  job.error = undefined;
  await withLessonState(job, true);
  await persistJobs();
  return result;
}

function summaryConfig(value = {}) {
  const config = normalizeSummaryConfig(value);
  return { ...config, endpoint: config.endpoint || '' };
}

function completedLessonRecords(job, lessonIds = null) {
  const wanted = lessonIds == null ? null : new Set(lessonIds.map(String));
  return (job.lessons || [])
    .filter((lesson) => lesson.status === 'completed' && lesson.out && (!wanted || wanted.has(String(lesson.lessonId))))
    .map((lesson) => ({ lessonId: String(lesson.lessonId), title: lesson.title || `课次-${lesson.lessonId}`, out: resolve(lesson.out), courseFile: resolve(lesson.out, 'course.json'), media: lesson.audioPath || lesson.videoPath || null }));
}

// A page captured from the video belongs to the chapter it is inserted into.
// Without an explicit index it is placed by source time, so a supplementary
// frame lands between the pages that surround it in the recording.
function reviewIndexForTime(manifest, time) {
  const pages = manifest.pages.slice().sort((a, b) => a.order - b.order);
  const after = pages.findIndex((page) => Number.isFinite(Number(page.firstSeen)) && Number(page.firstSeen) > time);
  return after < 0 ? pages.length : after;
}
function reviewChapterAt(manifest, index, time) {
  const pages = manifest.pages.slice().sort((a, b) => a.order - b.order);
  const at = Number.isInteger(Number(index)) && index !== null ? Number(index) : reviewIndexForTime(manifest, time);
  return (pages[at - 1] || pages[at])?.chapter || '人工补页';
}

function captureOutput(command, argv, { input = null, maxBytes = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, argv, { cwd: ROOT, windowsHide: true, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'], env: process.env });
    const chunks = []; let size = 0; let stderr = '';
    child.stdout.on('data', (chunk) => { size += chunk.length; if (size > maxBytes) child.kill(); else chunks.push(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', rejectRun);
    child.on('close', (code) => code === 0 && size <= maxBytes ? resolveRun(Buffer.concat(chunks)) : rejectRun(new Error(`${command} exited ${code}: ${stderr.slice(-600)}`)));
    if (input != null) child.stdin.end(input);
  });
}
async function videoFrame(videoPath, time, width = 960) {
  const jpeg = await captureOutput(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-ss', String(time), '-i', videoPath, '-frames:v', '1', '-vf', `scale='min(${width},iw)':-2`, '-q:v', '4', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1']);
  if (!jpeg.length) throw new Error(`视频在 ${time} 秒处没有画面（可能超出时长）`);
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}
function videoDuration(videoPath) {
  const result = spawnSync(process.env.FFPROBE || 'ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', videoPath], { encoding: 'utf8', windowsHide: true });
  const value = Number(String(result.stdout || '').trim());
  return result.status === 0 && Number.isFinite(value) ? value : null;
}
function reviewImagePath(lesson, page) {
  const root = resolve(lesson.out);
  for (const candidate of [page.image, page.id].filter(Boolean)) {
    const target = resolve(root, candidate);
    const rel = relative(root, target);
    if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && existsSync(target)) return target;
  }
  return null;
}
async function reviewVideo(lesson) {
  if (!lesson.videoPath) throw new Error('该课次没有可回看的原视频（可能已在完成后删除），无法定位视频画面');
  const info = await stat(lesson.videoPath).catch(() => null);
  if (!info?.isFile()) throw new Error('原视频缓存已不存在，无法定位视频画面');
  return lesson.videoPath;
}

async function ensureReviewManifest(lesson) {
  if (!lesson?.out) throw new Error('课次没有输出目录');
  const output = resolve(lesson.out);
  if (!(await insideOutputRoot(output))) throw new Error('校对目录不在当前输出目录内');
  const target = resolve(output, 'review-manifest.json');
  try { return { path: target, manifest: await loadReviewManifest(target) }; } catch {
    const courseFile = resolve(output, 'course.json');
    const course = JSON.parse(await readFile(courseFile, 'utf8'));
    const manifest = createReviewManifest(course, { courseId: lesson.courseId, title: lesson.title, source: course.source });
    await saveReviewManifest(target, manifest);
    return { path: target, manifest };
  }
}

/**
 * Make sure a lesson has a lecture transcript before it is summarised.
 *
 * Lessons processed before an ASR service existed have transcript.json in the
 * "not-configured" state. Once the user installs the local component (or
 * configures a cloud endpoint) the summary transcribes them on demand from the
 * cached audio/video, so installing ASR also improves existing lessons.
 */
async function ensureLessonTranscript(item, onStart = null) {
  const target = resolve(item.out, 'transcript.json');
  let current = null;
  try { current = JSON.parse(await readFile(target, 'utf8')); } catch { /* missing */ }
  if (current?.status?.state === 'ready' || current?.segments?.length) return { state: 'ready', segments: current.segments?.length || current.status?.segments || 0 };
  const asr = resolveAsrConfig();
  if (!canTranscribe(asr, effectiveAsrKey(asr))) return { state: 'no-asr' };
  const media = item.media ? resolve(item.media) : null;
  const exists = media ? await stat(media).then((info) => info.isFile(), () => false) : false;
  if (!exists) return { state: 'missing-media', reason: '原视频/音频缓存已删除，无法补充转录' };
  if (probeLocalAudio(media) === false) return { state: 'no-audio', reason: '缓存的视频没有音轨（只有画面），可在任务卡片中点“补抓音频”获取有声音的轨道' };
  if (typeof onStart === 'function') await onStart();
  try {
    await runCommand(process.execPath, [resolve(ROOT, 'bin/course-transcript.mjs'), media, '--out', target]);
    const next = JSON.parse(await readFile(target, 'utf8'));
    if (next?.segments?.length) return { state: 'ready', segments: next.segments.length, generated: true };
    return { state: next?.source === 'asr-failed' ? 'failed' : next?.source === 'no-audio' ? 'no-audio' : 'empty', reason: String(next?.reason || '').slice(0, 200) };
  } catch (error) {
    return { state: 'failed', reason: String(error?.message ?? error).slice(-200) };
  }
}

// Serialise audio encoding independently of the PDF queue. A failed export must
// never change the capture result or prevent the next job from starting.
let exportQueue = Promise.resolve();
function siyuanBusy(job) { return ['queued', 'running'].includes(job.siyuan?.status); }
function queueSiyuan(job, lessonId) {
  if (['queued', 'running'].includes(job.status) || siyuanBusy(job)) throw new Error('任务仍在运行，请稍后再导出');
  const lessons = siyuanLessons(job, lessonId);
  const record = { status: 'queued', total: lessons.length, processed: 0 };
  job.siyuan = record;
  exportQueue = exportQueue.then(async () => {
    record.status = 'running';
    try {
      await persistJobs();
      const { directory, items, failures } = await exportSiyuan({
        request: job.request, lessons, outputRoot: outRoot, cacheRoot,
        onProgress: (count) => { record.processed = count; },
      });
      Object.assign(record, { status: failures.length ? 'partial' : 'completed', directory,
        count: items.length, audio: items.filter((item) => item.audio).length,
        transcripts: items.filter((item) => item.segments).length, failures });
    } catch (error) { record.status = 'failed'; record.error = error.message; }
    await persistJobs();
  }).catch((error) => { record.status = 'failed'; record.error = error.message; });
  return record;
}

async function startSummaryJob(job, request) {
  await withLessonState(job, true);
  if (['running', 'queued'].includes(job.status)) throw new Error('任务仍在处理中，完成后再生成课程笔记');
  const scope = ['lesson', 'selected', 'course'].includes(String(request.scope)) ? String(request.scope) : 'selected';
  const requestedIds = request.lessonIds == null ? null : (Array.isArray(request.lessonIds) ? request.lessonIds : String(request.lessonIds).split(','));
  const ids = scope === 'lesson' ? requestedIds?.slice(0, 1) : requestedIds;
  const records = completedLessonRecords(job, ids);
  if (!records.length) throw new Error('没有可用于总结的已完成课次，请先完成或跳过失败课次');
  const config = summaryConfig(request.config || {});
  const id = randomUUID();
  const record = { id, scope, status: 'queued', createdAt: new Date().toISOString(), lessonIds: records.map((item) => item.lessonId), config: { ...config, apiKeyConfigured: Boolean(request.apiKey) }, lessons: [], files: [] };
  job.summaries = Array.isArray(job.summaries) ? job.summaries : [];
  job.summaries.push(record);
  await queueSummary(job, record, records, config, String(request.apiKey || ''));
  return record;
}

async function queueSummary(job, record, records, config, apiKey) {
  summarySecrets.set(record.id, apiKey);
  try {
    await persistJobs();
  } catch (error) {
    record.status = 'failed';
    record.error = `课程笔记任务保存失败：${error.message}`;
    record.failedAt = new Date().toISOString();
    summarySecrets.delete(record.id);
    throw error;
  }
  void runSummaryJob(job, record, records, config, apiKey).catch((error) => {
    // A final persistence error must not crash the service or leave it busy.
    record.status = 'failed';
    record.error = `课程笔记状态保存失败：${error.message}`;
    record.failedAt = new Date().toISOString();
  });
}

async function runSummaryJob(job, record, records, config, apiKey) {
  const controller = new AbortController();
  summaryControllers.set(record.id, controller);
  if (record.status === 'cancelled') { summaryControllers.delete(record.id); summarySecrets.delete(record.id); return; }
  record.status = 'running';
  record.startedAt = new Date().toISOString();
  record.progress = { phase: 'running', totalLessons: records.length, completedLessons: 0, currentLessonId: null, currentLessonTitle: null, chapter: null, chapterIndex: 0, chapterCount: 0, chunkIndex: 0, chunkCount: 0 };
  try {
    await persistJobs();
    for (const item of records) {
      if (controller.signal.aborted) throw new SummaryCancelledError();
      if (!(await insideOutputRoot(item.out)) || !(await insideOutputRoot(item.courseFile))) throw new Error('总结输入不在当前输出目录内');
      const transcript = await ensureLessonTranscript(item, async () => {
        record.progress = { ...(record.progress || {}), phase: 'transcribe', currentLessonId: item.lessonId, currentLessonTitle: item.title };
        await persistJobs();
      });
      if (controller.signal.aborted) throw new SummaryCancelledError();
      const result = await generateSummaryArtifacts(item.courseFile, {
        ...config,
        apiKey,
        signal: controller.signal,
        fallbackFetchImpl: systemProxyFetch,
        proxyLabel: systemProxy,
        outputDir: resolve(item.out, 'notes'),
        onProgress: async (progress) => {
          record.progress = {
            ...(record.progress || {}),
            ...progress,
            currentLessonId: item.lessonId,
            currentLessonTitle: item.title,
          };
          await persistJobs();
        },
      });
      const lessonFiles = [...result.entries.flatMap((entry) => [entry.path, ...(entry.pdfPath ? [entry.pdfPath] : [])]), ...(result.transcriptDoc ? [result.transcriptDoc] : []), ...(result.transcriptPdf ? [result.transcriptPdf] : [])];
      record.lessons.push({ lessonId: item.lessonId, title: item.title, index: result.index, pdf: result.pdf, files: lessonFiles, configured: result.configured, transcript, ...(result.transcriptDoc ? { transcriptDoc: result.transcriptDoc } : {}) });
      record.files.push(result.index, ...(result.pdf ? [result.pdf] : []), ...lessonFiles);
      record.progress = { ...(record.progress || {}), phase: 'lesson-complete', completedLessons: (record.progress?.completedLessons || 0) + 1, currentLessonId: item.lessonId, currentLessonTitle: item.title };
      await persistJobs();
    }
    if (controller.signal.aborted) throw new SummaryCancelledError();
    if (record.scope !== 'lesson') {
      const courseDir = resolve(dirname(records[0].out), 'course-notes');
      await mkdir(courseDir, { recursive: true });
      const courseIndex = resolve(courseDir, 'course-summary.md');
      await writeFile(courseIndex, buildCourseIndex({
        title: job.request?.page?.title || '课程笔记',
        entries: record.lessons.map((lesson) => ({ title: lesson.title, path: lesson.index, pdfPath: lesson.pdf })),
        baseDir: courseDir,
      }), 'utf8');
      record.files.push(courseIndex);
      if (config.includePdf) {
        const coursePdf = await writeSummaryPdf(courseIndex, resolve(courseDir, 'course-summary.pdf'), { title: job.request?.page?.title || '课程笔记' });
        record.coursePdf = coursePdf;
        record.files.push(coursePdf);
      }
    }
    record.status = 'completed';
    record.completedAt = new Date().toISOString();
    record.progress = { ...(record.progress || {}), phase: 'completed', completedLessons: records.length, currentLessonId: null, currentLessonTitle: null };
  } catch (error) {
    if (controller.signal.aborted || error?.code === 'SUMMARY_CANCELLED') {
      record.status = 'cancelled';
      record.error = '课程笔记任务已取消；已生成的课次笔记保留，可点击重试重新生成';
      record.cancelledAt = record.cancelledAt || new Date().toISOString();
      record.progress = { ...(record.progress || {}), phase: 'cancelled' };
    } else {
      record.status = 'failed';
      record.error = error.message;
      record.failedAt = new Date().toISOString();
      record.progress = { ...(record.progress || {}), phase: 'failed' };
    }
  } finally {
    summaryControllers.delete(record.id);
    summarySecrets.delete(record.id);
    await persistJobs();
  }
}
async function body(req) {
  let raw = ''; for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > 1_000_000) throw new Error('request body too large'); }
  try { return raw ? JSON.parse(raw) : {}; } catch { throw new Error('invalid JSON body'); }
}
const sampling = validateSampling;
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
function normalizeSelectedIds(value) {
  if (value == null || value === '') return null;
  const ids = Array.isArray(value) ? value : String(value).split(',').map((item) => item.trim()).filter(Boolean);
  if (!ids.length) throw new Error('至少选择一节课');
  if (ids.some((id) => !/^\d+$/.test(String(id)))) throw new Error('选择的课次编号无效');
  return [...new Set(ids.map(String))];
}
function requestPage(request) {
  if (request.page) return request.page;
  const courseId = String(request.courseId ?? '');
  const lessonId = request.lessonId == null ? null : String(request.lessonId);
  return {
    kind: request.mode === 'activity' ? 'activity' : 'lessons',
    courseId,
    lessonId,
    title: request.title || (lessonId ? `课次-${lessonId}` : `课程-${courseId}`),
    url: request.mode === 'activity'
      ? `https://lms.xjtu.edu.cn/course/${courseId}/learning-activity#/${lessonId}`
      : `https://lms.xjtu.edu.cn/course/${courseId}/lesson#/`,
  };
}
function argsForJob(request, roots = {}) {
  const page = requestPage(request);
  const cid = String(page.courseId ?? '');
  if (!/^\d+$/.test(cid)) throw new Error('page.courseId is required');
  const sourceUrl = new URL(String(page.url));
  if (sourceUrl.origin !== 'https://lms.xjtu.edu.cn') throw new Error('只允许学校 LMS 课程页面');
  const s = sampling(request.sampling);
  const videoTrack = normalizeVideoTrack(request.videoTrack);
  const strategy = normalizeProcessingStrategy(request.strategy);
  const reviewMode = selectionMode(request.reviewMode);
  const selectedLessonIds = normalizeSelectedIds(request.selectedLessonIds);
  const roi = normalizeRoi(request.roi);
  const parallel = normalizeParallel(request.parallel ?? 2);
  const argv = ['bin/xjtu-course-batch.mjs', '--port', String(cdpPort), '--course', cid,
    '--out', roots.outputRoot || outRoot, '--cache', roots.cacheRoot || cacheRoot, '--interval', String(s.interval), '--threshold', String(s.threshold),
    '--version-visual', String(s.versionVisual), '--version-text', String(s.versionText), '--parallel', String(parallel),
    '--slide-visual', String(s.slideVisual), '--slide-text', String(s.slideText),
    '--max-retries', '3', '--track', videoTrack, '--strategy', strategy, '--review-mode', reviewMode,
    ...(selectedLessonIds ? ['--lesson-ids', selectedLessonIds.join(',')] : []), ...(roi ? ['--roi', roi] : [])];
  if (request.mode === 'activity') {
    if (!/^\d+$/.test(String(page.lessonId ?? ''))) throw new Error('page.lessonId is required for an activity');
  } else if (request.mode !== 'course') throw new Error('mode must be course or activity');
  if (request.mode === 'course' && !request.allPages) throw new Error('course tasks require allPages');
  if (request.allPages && request.mode === 'activity') throw new Error('activity tasks cannot scan all pages');
  if (request.mode === 'course' && (page.kind !== 'lessons' || !new RegExp(`^/course/${cid}/lesson/?$`).test(sourceUrl.pathname))) throw new Error('请从所选课程的录播教材页面启动整门课程任务');
  if (request.mode === 'activity' && (page.kind !== 'activity' || !new RegExp(`^/course/${cid}/learning-activity/?$`).test(sourceUrl.pathname) || sourceUrl.hash !== `#/${page.lessonId}`)) throw new Error('请从所选课次的播放页面启动单节任务');
  if (request.allPages) argv.push('--all-pages');
  if (request.deleteVideo) argv.push('--delete-video');
  if (request.retryFailed) argv.push('--retry-failed');
  if (request.audioOnly) {
    if (request.mode !== 'activity') throw new Error('补抓音频只能针对单节课');
    argv.push('--audio-only');
  }
  if (request.mode === 'activity' && /^\d+$/.test(String(page.lessonId ?? ''))) argv.push('--lesson', String(page.lessonId), '--lesson-title', String(page.title || `课次-${page.lessonId}`).slice(0, 200), '--current-page');
  return argv;
}
let activeJob = null;
function startJob(request) {
  argsForJob(request); // Reject invalid work before it enters the persistent queue.
  const page = requestPage(request);
  const parallel = normalizeParallel(request.parallel ?? 2);
  const id = randomUUID();
  const parallelStatus = { requested: parallel, effective: null };
  const job = { id, status: 'queued', createdAt: new Date().toISOString(), outputRoot: outRoot, cacheRoot, parallel: parallelStatus, request: { exportSiyuan: request.exportSiyuan === true, retryFailed: Boolean(request.retryFailed), mode: request.mode, allPages: Boolean(request.allPages), deleteVideo: Boolean(request.deleteVideo), videoTrack: normalizeVideoTrack(request.videoTrack), strategy: normalizeProcessingStrategy(request.strategy), reviewMode: selectionMode(request.reviewMode), selectedLessonIds: normalizeSelectedIds(request.selectedLessonIds), roi: normalizeRoi(request.roi), sampling: sampling(request.sampling), courseId: page.courseId, lessonId: page.lessonId ?? null, page, parallel, ...(request.parentJobId ? { parentJobId: String(request.parentJobId) } : {}), ...(request.retryLessonId ? { retryLessonId: String(request.retryLessonId) } : {}), ...(request.audioOnly ? { audioOnly: true } : {}) }, logs: [], progress: { completed: 0, skipped: 0, failed: 0, parallel: parallelStatus } };
  jobs.set(id, job);
  persistJobs().then(pumpQueue).catch((error) => { job.status = 'failed'; job.error = `任务保存失败：${error.message}`; });
  return { jobId: id, status: job.status };
}
function pumpQueue() {
  if (activeJob || desktopGone()) return;
  const job = [...jobs.values()].find((item) => item.status === 'queued');
  if (!job) return;
  activeJob = job;
  const child = spawn(process.execPath, argsForJob(job.request, job), { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  job.pid = child.pid; job.status = 'running'; job.startedAt = new Date().toISOString(); persistJobs().catch(() => {});
  let buffers = { out: '', err: '' };
  const append = (chunk, stream) => {
    const lines = (buffers[stream] + String(chunk)).split(/\r?\n/); buffers[stream] = lines.pop();
    for (const raw of lines) {
      const line = raw.trim(); if (!line) continue;
      job.logs.push(line); if (job.logs.length > 100) job.logs.shift();
      const done = line.match(/^\[done\]\s+(\S+)\s*(.*)$/);
      const failed = line.match(/^\[failed\]\s+(\S+)\s*:\s*(.*)$/);
      const stage = line.match(/^\[stage\]\s+(\S+)\s+(.+)$/);
      const parallelStatus = line.match(/^\[parallel\]\s+requested=(\S+)\s+effective=(\d+)$/);
      if (done) { job.progress.completed += 1; job.current = { key: done[1], title: done[2] }; }
      if (failed) { job.progress.failed += 1; job.current = { key: failed[1], error: failed[2] }; }
      if (stage) job.current = { key: stage[1], stage: stage[2] };
      if (parallelStatus) { job.progress.parallel = { requested: parallelStatus[1], effective: Number(parallelStatus[2]) }; job.parallel = job.progress.parallel; }
      if (/^\[merged\]/.test(line)) job.progress.merged = true;
      if (/^\[merge-deferred\]/.test(line)) { job.progress.merged = 'deferred'; job.mergeDeferred = true; }
    }
  };
  child.stdout.on('data', (chunk) => append(chunk, 'out')); child.stderr.on('data', (chunk) => append(chunk, 'err'));
  child.on('error', (error) => { job.error = error.message; });
  child.on('close', async (code, signal) => {
    for (const stream of ['out','err']) if (buffers[stream]) append('\n', stream);
    await withLessonState(job, true);
    if (job.status !== 'cancelled') job.status = code === 0 && job.lessons?.length > 0 && job.progress.completed === job.lessons.length && (job.request.mode !== 'course' || job.progress.merged) ? 'completed' : 'failed';
    job.exitCode = code; job.signal = signal; job.completedAt = new Date().toISOString();
    if (job.status === 'failed' && !job.error) job.error = job.logs.slice(-5).join('\n') || `后台进程退出（${code}）`;
    if (job.request.exportSiyuan && job.status !== 'cancelled' && job.progress.completed > 0) {
      try { queueSiyuan(job); }
      catch (error) { job.siyuan = { status: 'failed', error: error.message }; }
    }
    activeJob = null; persistJobs().then(pumpQueue).catch(() => {});
  });
}
async function cancelJob(job) {
  if (!['queued','running'].includes(job.status)) return;
  const wasRunning = job.status === 'running';
  job.status = 'cancelled'; job.cancelledAt = new Date().toISOString();
  await persistJobs();
  if (wasRunning && job.pid) {
    // Terminate processing children as well as the batch process on Windows.
    if (process.platform === 'win32') {
      await new Promise((resolve, reject) => {
        const killer = spawn('taskkill', ['/pid', String(job.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', reject); killer.on('close', resolve);
      });
    } else process.kill(job.pid, 'SIGTERM');
  }
}

await mkdir(outRoot, { recursive: true }); await mkdir(cacheRoot, { recursive: true }); await mkdir(resolve(jobsPath, '..'), { recursive: true });
const canonicalOutputRoot = await realpath(outRoot);
function isPathDescendant(root, path) {
  const rel = relative(root, path);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
async function insideOutputRoot(path) {
  // Windows temp paths can contain junctions or short names. Compare both
  // paths after resolving aliases, and reject links out of the output root.
  const canonical = await realpath(path).catch(() => null);
  return canonical !== null && isPathDescendant(canonicalOutputRoot, canonical);
}
const recoveredJobs = await restoreJobs();
// A job may be between receiving its headers and being visible in jobs.
// Do not switch roots or close the server in the middle of such a write.
let pendingWrites = 0;
let shuttingDown = false;
const server = createServer(async (req, res) => {
  const origin = req.headers.origin;
  const boundPort = server.address().port;
  // Browser extensions use this API; websites must not enqueue local work or
  // read exported courses. Node/Electron IPC calls have no Origin header.
  if ((req.headers.host !== `127.0.0.1:${boundPort}` && req.headers.host !== `localhost:${boundPort}`) || (origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin))) { json(res, 403, { error: 'origin or host is not allowed' }); return; }
  if (origin) { res.setHeader('access-control-allow-origin', origin); res.setHeader('vary', 'Origin'); }
  res.setHeader('access-control-allow-headers', 'content-type');
  res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') { json(res, 204, {}); return; }
  let writing = false;
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    if (req.method === 'GET' && url.pathname === '/health') { json(res, 200, { ok: true, service: 'xjtu-extension-server', version: 2, serviceRevision: SERVICE_REVISION, runtimeLayout, desktopPid, desktopConnected: desktopPid ? process.connected : null, dependencyChecks, systemProxy: redactProxy(systemProxy), systemCa: { applied: systemCa.applied, count: systemCa.count }, jobs: jobs.size, activeJobs: [...jobs.values()].filter(jobBusy).length, dependencies, cdpPort, outputRoot: outRoot, cacheRoot, jobsPath }); return; }
    if (req.method === 'POST' && desktopGone()) { json(res, 409, { error: '原桌面已退出，后台正在结束任务，请稍后重试' }); return; }
    if (req.method === 'POST' && shuttingDown) { json(res, 409, { error: '后台正在退出并保存进度，请稍后重试' }); return; }
    if (req.method === 'POST' && url.pathname === '/shutdown') {
      if (pendingWrites || activeJob || [...jobs.values()].some(jobBusy)) { json(res, 409, { error: 'cannot shut down while jobs are running' }); return; }
      shuttingDown = true;
      try { await persistJobs(); } catch (error) { shuttingDown = false; throw error; }
      json(res, 202, { ok: true });
      probeController.abort();
      // Release the port now, but let cancelled probes reap their children.
      setImmediate(() => server.close(() => process.channel?.unref()));
      return;
    }
    writing = req.method === 'POST';
    if (writing) pendingWrites++;
    if (req.method === 'GET' && url.pathname === '/v1/jobs') { json(res, 200, { jobs: await Promise.all([...jobs.values()].map((job) => withLessonState(job))) }); return; }
    if (req.method === 'GET' && url.pathname === '/v1/files') { json(res, 200, { files: await pdfFiles() }); return; }
    if (req.method === 'POST' && url.pathname === '/v1/jobs') { json(res, 202, startJob(await body(req))); return; }
    const siyuan = url.pathname.match(/^\/v1\/jobs\/([^/]+)\/siyuan$/);
    if (req.method === 'POST' && siyuan) {
      const job = jobs.get(siyuan[1]);
      if (!job) { json(res, 404, { error: 'job not found' }); return; }
      const { lessonId } = await body(req);
      try { json(res, 202, { siyuan: queueSiyuan(await withLessonState(job), lessonId) }); }
      catch (error) { json(res, 409, { error: error.message }); }
      return;
    }
    const summaries = url.pathname.match(/^\/v1\/jobs\/([^/]+)\/summaries$/);
    if (req.method === 'GET' && summaries) {
      const job = jobs.get(summaries[1]);
      if (!job) { json(res, 404, { error: 'job not found' }); return; }
      json(res, 200, { summaries: (job.summaries || []).map(({ apiKey, ...item }) => item) }); return;
    }
    if (req.method === 'POST' && summaries) {
      const job = jobs.get(summaries[1]);
      if (!job) { json(res, 404, { error: 'job not found' }); return; }
      try { json(res, 202, { summary: await startSummaryJob(job, await body(req)) }); } catch (error) { json(res, 409, { error: error.message }); }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/asr-test') { json(res, 200, await testAsr()); return; }
    if (req.method === 'POST' && url.pathname === '/v1/summary-test') {
      const request = await body(req);
      let config;
      try { config = summaryConfig(request.config || {}); } catch (error) { json(res, 200, { ok: false, error: error.message }); return; }
      if (!config.endpoint) { json(res, 200, { ok: false, error: '未填写总结 API Endpoint；未配置时只会生成证据提示词，不调用模型' }); return; }
      const started = Date.now();
      let transport = 'direct';
      try {
        const reply = await callSummaryModel('连接测试：请只回复 OK。', { ...config, maxOutputTokens: 256, apiKey: String(request.apiKey || ''), retries: 0, timeoutMs: 30_000, fallbackFetchImpl: systemProxyFetch, proxyLabel: systemProxy, onTransport: (event) => { transport = event.transport; } });
        json(res, 200, { ok: true, latencyMs: Date.now() - started, transport, systemProxy: redactProxy(systemProxy), reply: String(reply).slice(0, 60) });
      } catch (error) {
        json(res, 200, { ok: false, latencyMs: Date.now() - started, transport, systemProxy: redactProxy(systemProxy), error: error.message });
      }
      return;
    }
    const summaryPdf = url.pathname.match(/^\/v1\/summaries\/([^/]+)\/pdf$/);
    if (req.method === 'POST' && summaryPdf) {
      let owner = null; let item = null;
      for (const job of jobs.values()) { item = (job.summaries || []).find((summary) => summary.id === summaryPdf[1]) || null; if (item) { owner = job; break; } }
      if (!item) { json(res, 404, { error: 'summary not found' }); return; }
      if (item.status !== 'completed') { json(res, 409, { error: '只有已完成的课程笔记可以导出 PDF' }); return; }
      try {
        // Render the existing Markdown notes; the model is not called again.
        const created = [];
        const render = async (markdown, title) => {
          if (!markdown || !/\.md$/i.test(markdown) || !(await insideOutputRoot(markdown))) return null;
          const pdf = markdown.replace(/\.md$/i, '.pdf');
          if (!(await stat(pdf).then((info) => info.isFile(), () => false))) { await writeSummaryPdf(markdown, pdf, { title }); created.push(pdf); }
          return pdf;
        };
        for (const lesson of item.lessons || []) {
          for (const file of [...(lesson.files || [])]) {
            const pdf = await render(file, lesson.title);
            if (pdf && !lesson.files.includes(pdf)) lesson.files.splice(lesson.files.indexOf(file) + 1, 0, pdf);
          }
          if (lesson.index) lesson.pdf = await render(lesson.index, lesson.title) || lesson.pdf;
        }
        const courseIndex = (item.files || []).find((file) => /course-notes[\\/]course-summary\.md$/i.test(file));
        if (courseIndex) item.coursePdf = await render(courseIndex, owner.request?.page?.title || '课程笔记');
        item.files = [...new Set([...(item.files || []), ...created])];
        item.config = { ...(item.config || {}), includePdf: true };
        await persistJobs();
        json(res, 202, { summary: item, created: created.length });
      } catch (error) { json(res, 409, { error: error.message }); }
      return;
    }
    const summaryCancel = url.pathname.match(/^\/v1\/summaries\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && summaryCancel) {
      let item = null;
      for (const job of jobs.values()) { item = (job.summaries || []).find((summary) => summary.id === summaryCancel[1]) || null; if (item) break; }
      if (!item) { json(res, 404, { error: 'summary not found' }); return; }
      if (!['queued', 'running'].includes(item.status)) { json(res, 409, { error: '该课程笔记任务没有在运行' }); return; }
      item.cancelRequestedAt = new Date().toISOString();
      const controller = summaryControllers.get(item.id);
      if (controller) controller.abort();
      else { item.status = 'cancelled'; item.cancelledAt = item.cancelRequestedAt; item.error = '课程笔记任务已取消'; summarySecrets.delete(item.id); }
      await persistJobs();
      json(res, 202, { summary: item }); return;
    }
    const summaryRetry = url.pathname.match(/^\/v1\/summaries\/([^/]+)\/retry$/);
    if (req.method === 'POST' && summaryRetry) {
      let owner = null; let previous = null;
      for (const job of jobs.values()) {
        const item = (job.summaries || []).find((summary) => summary.id === summaryRetry[1]);
        if (item) { owner = job; previous = item; break; }
      }
      if (!owner || !previous) { json(res, 404, { error: 'summary not found' }); return; }
      if (['queued', 'running'].includes(previous.status)) { json(res, 409, { error: 'summary is still running' }); return; }
      try {
        const request = await body(req);
        const config = summaryConfig(request.config || previous.config || {});
        const records = completedLessonRecords(owner, previous.lessonIds);
        if (!records.length) throw new Error('没有可重试的已完成课次');
        // A retry may deliberately use a different endpoint, model, or wire
        // protocol. Persist the effective config immediately so the UI and
        // later retries show the request that is actually being executed.
        previous.config = { ...config, apiKeyConfigured: Boolean(request.apiKey) };
        previous.status = 'queued'; delete previous.error; delete previous.failedAt; delete previous.cancelledAt; delete previous.cancelRequestedAt;
        previous.lessons = []; previous.files = [];
        delete previous.progress;
        await queueSummary(owner, previous, records, config, String(request.apiKey || ''));
        json(res, 202, { summary: previous });
      } catch (error) { json(res, 409, { error: error.message }); }
      return;
    }
    const match = url.pathname.match(/^\/v1\/jobs\/([^/]+)$/);
    if (req.method === 'GET' && match) { const job = jobs.get(match[1]); if (!job) { json(res, 404, { error: 'job not found' }); return; } json(res, 200, await withLessonState(job)); return; }
    const review = url.pathname.match(/^\/v1\/jobs\/([^/]+)\/lessons\/([^/]+)\/review$/);
    if (review) {
      const job = jobs.get(review[1]);
      if (!job) { json(res, 404, { error: 'job not found' }); return; }
      await withLessonState(job, true);
      const lesson = (job.lessons || []).find((item) => String(item.lessonId) === String(decodeURIComponent(review[2])));
      if (!lesson) { json(res, 404, { error: 'lesson not found' }); return; }
      try {
        const current = await ensureReviewManifest(lesson);
        if (req.method === 'POST') {
          const request = await body(req); const op = String(request.op || 'save'); let next = current.manifest;
          if (op === 'export') {
            const exportDir = resolve(lesson.out, 'review-export');
            await runCommand(process.execPath, [resolve(ROOT, 'bin/course-review-export.mjs'), current.path, '--out', exportDir, '--layout', request.layout === 'a4' ? 'a4' : 'original']);
            json(res, 202, { path: resolve(exportDir, 'course.pdf'), images: resolve(exportDir, 'images.zip'), directory: exportDir, layout: request.layout === 'a4' ? 'a4' : 'original' }); return;
          }
          // Read-only helpers: they never modify the review manifest.
          if (op === 'frame') {
            const time = Number(request.time);
            if (!Number.isFinite(time) || time < 0) throw new Error('定位时间必须是大于等于 0 的秒数');
            json(res, 200, { time, dataUrl: await videoFrame(await reviewVideo(lesson), time) }); return;
          }
          if (op === 'fine-check') {
            const video = await reviewVideo(lesson);
            const times = fineCheckTimes(request.from, request.to, request.count);
            const frames = [];
            for (const time of times) frames.push({ time, dataUrl: await videoFrame(video, time, 320).catch(() => null) });
            json(res, 200, { frames: frames.filter((frame) => frame.dataUrl) }); return;
          }
          if (op === 'thumbs') {
            const wanted = new Set((request.pageIds || []).map(String).slice(0, 60));
            const thumbs = [];
            for (const page of current.manifest.pages.filter((item) => wanted.has(item.id))) {
              const target = reviewImagePath(lesson, page);
              const data = target ? await readFile(target).catch(() => null) : null;
              if (data && data.length <= 4 * 1024 * 1024) thumbs.push({ id: page.id, dataUrl: `data:image/jpeg;base64,${data.toString('base64')}` });
            }
            json(res, 200, { thumbs }); return;
          }
          if (op === 'suggest') {
            const included = current.manifest.pages.filter((page) => page.included);
            const paths = included.map((page) => reviewImagePath(lesson, page) || '');
            let hashes = {};
            try {
              const raw = await captureOutput(process.env.PYTHON || 'python', [resolve(ROOT, 'src/course/review_similar.py')], { input: JSON.stringify(paths) });
              const values = JSON.parse(String(raw));
              hashes = Object.fromEntries(included.map((page, index) => [page.id, values[index]]));
            } catch { /* fall back to OCR-only suggestions */ }
            const duration = lesson.videoPath ? videoDuration(lesson.videoPath) : null;
            json(res, 200, { similar: findSimilarPages(current.manifest.pages, hashes), gaps: suggestReviewGaps(current.manifest.pages, { duration }), duration, hasVideo: Boolean(lesson.videoPath) }); return;
          }
          if (op === 'add-from-video') {
            const time = Number(request.time);
            if (!Number.isFinite(time) || time < 0) throw new Error('补页时间必须是大于等于 0 的秒数');
            if (!lesson.videoPath) throw new Error('该课次没有可回看的原视频，无法补页');
            const pagesDir = resolve(lesson.out, 'review-pages'); await mkdir(pagesDir, { recursive: true });
            const fileName = `manual-${Date.now()}-${Math.round(time * 1000)}.jpg`; const image = resolve(pagesDir, fileName);
            await runCommand(process.env.FFMPEG || 'ffmpeg', ['-y', '-ss', String(time), '-i', lesson.videoPath, '-frames:v', '1', '-q:v', '2', image]);
            next = addReviewPages(next, [{ id: `review-pages/${fileName}`, image: `review-pages/${fileName}`, chapter: request.chapter || reviewChapterAt(next, request.index, time), firstSeen: time, occurrences: [time], ocrText: '', added: true }], { index: request.index ?? reviewIndexForTime(next, time) });
          } else if (op === 'add') next = addReviewPages(next, request.pages || (request.page ? [request.page] : []), { index: request.index, chapter: request.chapter, chapterIndex: request.chapterIndex });
          else if (op === 'exclude') next = excludeReviewPages(next, request.pageIds || [], request.reason || '');
          else if (op === 'restore') next = restoreReviewPages(next, request.pageIds || []);
          else if (op === 'reorder') next = reorderReviewPages(next, request.orderedIds || []);
          else if (op === 'select') next = setReviewExportSelection(next, request.pageIds ?? null);
          else if (op !== 'save') throw new Error(`未知校对操作：${op}`);
          const saved = await saveReviewManifest(current.path, next);
          json(res, 202, { path: current.path, manifest: saved, exportPages: selectReviewExport(saved) }); return;
        }
        json(res, 200, { path: current.path, manifest: current.manifest, exportPages: selectReviewExport(current.manifest) });
      } catch (error) { json(res, 409, { error: error.message }); }
      return;
    }
    const cancel = url.pathname.match(/^\/v1\/jobs\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancel) {
      const job = jobs.get(cancel[1]);
      if (!job) { json(res, 404, { error: 'job not found' }); return; }
      await cancelJob(job);
      json(res, 202, job); return;
    }
    const retry = url.pathname.match(/^\/v1\/jobs\/([^/]+)\/retry$/);
    if (req.method === 'POST' && retry) {
      const previous = jobs.get(retry[1]);
      if (!previous) { json(res, 404, { error: 'job not found' }); return; }
      await withLessonState(previous);
      if (['running', 'queued'].includes(previous.status)) { json(res, 409, { error: 'job is still running' }); return; }
      const hasFailedLessons = (previous.lessons || []).some((lesson) => lesson.status === 'failed');
      if (previous.status === 'completed' && !hasFailedLessons) { json(res, 409, { error: '没有失败课次可重试' }); return; }
      json(res, 202, startJob({ ...previous.request, retryFailed: true })); return;
    }
    const retryLesson = url.pathname.match(/^\/v1\/jobs\/([^/]+)\/lessons\/([^/]+)\/retry$/);
    if (req.method === 'POST' && retryLesson) {
      const previous = jobs.get(retryLesson[1]);
      if (!previous) { json(res, 404, { error: 'job not found' }); return; }
      await withLessonState(previous);
      if (['running', 'queued'].includes(previous.status)) { json(res, 409, { error: 'job is still running' }); return; }
      const lessonId = decodeURIComponent(retryLesson[2]);
      const lesson = (previous.lessons || []).find((item) => String(item.lessonId) === String(lessonId));
      if (!lesson) { json(res, 404, { error: 'lesson not found' }); return; }
      if (lesson.status !== 'failed') { json(res, 409, { error: '该课次没有失败，不能单独重试' }); return; }
      const courseId = String(lesson.courseId || previous.request?.courseId || '');
      const page = { kind: 'activity', courseId, lessonId: String(lesson.lessonId), title: lesson.title || `课次-${lesson.lessonId}`, url: `https://lms.xjtu.edu.cn/course/${courseId}/learning-activity#/${lesson.lessonId}` };
      json(res, 202, startJob({
        ...previous.request,
        mode: 'activity', allPages: false, page, courseId, lessonId: String(lesson.lessonId),
        title: page.title, retryFailed: true, parentJobId: previous.id, retryLessonId: String(lesson.lessonId),
      })); return;
    }
    const audioLesson = url.pathname.match(/^\/v1\/jobs\/([^/]+)\/lessons\/([^/]+)\/audio$/);
    if (req.method === 'POST' && audioLesson) {
      const previous = jobs.get(audioLesson[1]);
      if (!previous) { json(res, 404, { error: 'job not found' }); return; }
      await withLessonState(previous, true);
      if (['running', 'queued'].includes(previous.status)) { json(res, 409, { error: 'job is still running' }); return; }
      const lessonId = decodeURIComponent(audioLesson[2]);
      const lesson = (previous.lessons || []).find((item) => String(item.lessonId) === String(lessonId));
      if (!lesson) { json(res, 404, { error: 'lesson not found' }); return; }
      if (lesson.status !== 'completed') { json(res, 409, { error: '只能为已完成的课次补抓音频' }); return; }
      const courseId = String(lesson.courseId || previous.request?.courseId || '');
      const page = { kind: 'activity', courseId, lessonId: String(lesson.lessonId), title: lesson.title || `课次-${lesson.lessonId}`, url: `https://lms.xjtu.edu.cn/course/${courseId}/learning-activity#/${lesson.lessonId}` };
      json(res, 202, startJob({ ...previous.request, mode: 'activity', allPages: false, retryFailed: false, page, courseId, lessonId: String(lesson.lessonId), title: page.title, parentJobId: previous.id, audioOnly: true, deleteVideo: false }));
      return;
    }
    const lessonDecision = url.pathname.match(/^\/v1\/jobs\/([^/]+)\/lessons\/([^/]+)\/(skip|unskip)$/);
    if (req.method === 'POST' && lessonDecision) {
      const previous = jobs.get(lessonDecision[1]);
      if (!previous) { json(res, 404, { error: 'job not found' }); return; }
      await withLessonState(previous);
      if (['running', 'queued'].includes(previous.status)) { json(res, 409, { error: 'job is still running' }); return; }
      const lessonId = decodeURIComponent(lessonDecision[2]);
      const lesson = (previous.lessons || []).find((item) => String(item.lessonId) === String(lessonId));
      if (!lesson) { json(res, 404, { error: 'lesson not found' }); return; }
      const decision = lessonDecision[3] === 'skip' ? 'skipped' : 'failed';
      try { await updateLessonDecision(previous, lessonId, decision); } catch (error) { json(res, 409, { error: error.message }); return; }
      json(res, 202, await withLessonState(previous, true)); return;
    }
    const merge = url.pathname.match(/^\/v1\/jobs\/([^/]+)\/merge$/);
    if (req.method === 'POST' && merge) {
      const previous = jobs.get(merge[1]);
      if (!previous) { json(res, 404, { error: 'job not found' }); return; }
      await withLessonState(previous);
      if (['running', 'queued'].includes(previous.status)) { json(res, 409, { error: 'job is still running' }); return; }
      try {
        const result = await mergeCourseJob(previous);
        json(res, 202, { ...previous, merge: result });
      } catch (error) { json(res, 409, { error: error.message }); }
      return;
    }
    const file = url.pathname.match(/^\/v1\/files\/(.+)$/);
    if (req.method === 'GET' && file) {
      const rel = decodeURIComponent(file[1]).replaceAll('\\', '/');
      const target = resolve(outRoot, rel);
      const canonical = await realpath(target).catch(() => null);
      const inside = canonical ? isPathDescendant(canonicalOutputRoot, canonical) : isPathDescendant(outRoot, target);
      if (!inside || !target.toLowerCase().endsWith('.pdf') || (canonical && !canonical.toLowerCase().endsWith('.pdf'))) { json(res, 403, { error: 'file outside output root' }); return; }
      const info = canonical ? await stat(canonical).catch(() => null) : null;
      if (!info?.isFile()) { json(res, 404, { error: 'file not found' }); return; }
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': info.size, 'content-disposition': `attachment; filename="download.pdf"; filename*=UTF-8''${encodeURIComponent(target.split(/[\\/]/).pop())}` });
      createReadStream(canonical).pipe(res); return;
    }
    json(res, 404, { error: 'not found' });
  } catch (error) { json(res, 400, { error: error.message }); }
  finally { if (writing) pendingWrites--; }
});
// Portable launchers remove their extracted Python and FFmpeg when Electron
// exits. A detached, apparently healthy server must not outlive those files.
// Leave standalone extension servers and unfinished jobs alone.
function closeWhenIdle() {
  if (pendingWrites || activeJob || [...jobs.values()].some(jobInFlight)) {
    setTimeout(closeWhenIdle, 1000).unref();
    return;
  }
  // Keep the port reserved until the last job state has been written.
  persistQueue.finally(() => server.close()).catch((error) => console.error('任务状态保存失败：', error.message));
}
server.listen(port, '127.0.0.1', () => {
  if (desktopPid) {
    if (desktopGone()) { server.close(); return; }
    process.once('disconnect', () => { probeController.abort(); closeWhenIdle(); });
  }
  probeDependency('python', process.env.PYTHON || 'python', '--version');
  probeDependency('ffmpeg', process.env.FFMPEG || 'ffmpeg', '-version');
  probeDependency('ffprobe', process.env.FFPROBE || 'ffprobe', '-version');
  console.log(JSON.stringify({ service: 'xjtu-extension-server', port: server.address().port, cdpPort, out: outRoot, cache: cacheRoot }));
  if (recoveredJobs) persistJobs().then(pumpQueue).catch(() => {});
});
