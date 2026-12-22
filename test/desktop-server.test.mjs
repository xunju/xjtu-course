import test from 'node:test';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, rmdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDesktopTestServer, stopDesktopTestServer as stopChild } from '../scripts/fixtures/desktop-test-server.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForDown(url) { for (let i = 0; i < 150; i += 1) { try { await fetch(url); } catch { return; } await sleep(100); } throw new Error('server did not stop'); }
function minimalPdf() {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << >> >>\nendobj\n',
    '4 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n',
  ];
  let body = '%PDF-1.4\n'; const offsets = [0];
  for (const object of objects) { offsets.push(body.length); body += object; }
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return body;
}

test('desktop server persists API surface and confines PDF files to output root', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-'));
  const out = join(dir, 'out'); const cache = join(dir, 'cache'); const jobs = join(dir, 'jobs.json');
  await mkdir(out, { recursive: true }); await writeFile(join(out, 'demo.pdf'), '%PDF-1.4');
  const { child, port } = await startDesktopTestServer(['--out', out, '--cache', cache, '--jobs', jobs], ['--import', './scripts/fixtures/rename-exdev.mjs']);
  try {
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.version, 2);
    assert.equal(health.runtimeLayout, 'portable-v1');
    assert.equal(health.outputRoot, out);
    assert.equal(health.cacheRoot, cache);
    assert.deepEqual(Object.keys(health.dependencyChecks).sort(), ['ffmpeg', 'ffprobe', 'node', 'python']);
    assert.equal(health.dependencyChecks.node, 'ready');
    assert.equal(health.desktopPid, null);
    assert.equal(health.desktopConnected, null);
    assert.deepEqual((await (await fetch(`http://127.0.0.1:${port}/v1/jobs`)).json()).jobs, []);
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/v1/files`)).json()).files[0].name, 'demo.pdf');
    assert.equal((await fetch(`http://127.0.0.1:${port}/v1/files/..%2Foutside.pdf`)).status, 403);
    const invalidParallel = await fetch(`http://127.0.0.1:${port}/v1/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ page: { courseId: '32342' }, parallel: 4 }) });
    assert.equal(invalidParallel.status, 400);
    const shutdown = await fetch(`http://127.0.0.1:${port}/shutdown`, { method: 'POST' });
    assert.equal(shutdown.status, 202);
    await waitForDown(`http://127.0.0.1:${port}/health`);
    assert.deepEqual(JSON.parse(await readFile(jobs, 'utf8')), { version: 1, jobs: [] });
  } finally {
    await stopChild(child); await rm(dir, { recursive: true, force: true });
  }
});

test('health and tasks respond while the OS is still creating a media probe process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-stall-'));
  const marker = join(dir, 'probe');
  const env = { ...process.env, PROBE_MARKER: marker, FFPROBE: join(dir, 'absent-tool') };
  const { child, port } = await startDesktopTestServer([
    '--desktop', '--out', join(dir, 'out'), '--cache', join(dir, 'cache'), '--jobs', join(dir, 'jobs.json'),
  ], ['--import', './scripts/fixtures/stall-probe.mjs'], env);
  const read = async (route) => (await fetch(`http://127.0.0.1:${port}/${route}`, { signal: AbortSignal.timeout(5000) })).json();
  try {
    for (let i = 0; i < 200 && !await readFile(marker).catch(() => null); i++) await sleep(50);
    assert.equal(await readFile(marker, 'utf8'), 'waiting');
    const health = await read('health');
    assert.equal(health.dependencyChecks.ffprobe, 'checking');
    assert.equal(health.dependencies.ffprobe, undefined);
    assert.deepEqual((await read('v1/jobs')).jobs, []);
    await writeFile(`${marker}.resume`, 'go');
    for (let i = 0; i < 100 && (await read('health')).dependencyChecks.ffprobe === 'checking'; i++) await sleep(50);
    assert.equal((await read('health')).dependencyChecks.ffprobe, 'missing');
  } finally {
    await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('desktop server stays available with invalid dependencies and exits on IPC disconnect', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-probes-'));
  const invalid = join(dir, 'invalid.cmd');
  await writeFile(invalid, 'exit /b 1');
  const { child, port } = await startDesktopTestServer([
    '--desktop', '--out', join(dir, 'out'), '--cache', join(dir, 'cache'), '--jobs', join(dir, 'jobs.json'),
  ], [], { ...process.env, FFPROBE: invalid, FFMPEG: join(dir, 'missing-binary') });
  try {
    let health;
    for (let attempt = 0; attempt < 100; attempt++) {
      health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      if (![health.dependencyChecks.ffmpeg, health.dependencyChecks.ffprobe].includes('checking')) break;
      await sleep(50);
    }
    assert.equal(health.desktopPid, process.pid);
    assert.equal(health.desktopConnected, true);
    assert.equal(health.dependencyChecks.ffmpeg, 'missing');
    assert.equal(health.dependencyChecks.ffprobe, 'failed');
    assert.equal(health.dependencies.ffprobe, false);
    // Explicit IPC disconnect can leave ChildProcess without a 'close' event.
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(30_000) });
    child.disconnect();
    assert.deepEqual(await exited, [0, null]);
  } finally { await stopChild(child); await rm(dir, { recursive: true, force: true }); }
});

test('shutdown cannot race an incoming job and a failed save does not lock the server', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-shutdown-'));
  const jobs = join(dir, 'jobs.json');
  const { child, port } = await startDesktopTestServer(['--out', join(dir, 'out'), '--cache', join(dir, 'cache'), '--jobs', jobs]);
  const base = `http://127.0.0.1:${port}`;
  const shutdown = async () => (await fetch(`${base}/shutdown`, { method: 'POST' })).status;
  // Node's 100 Continue acknowledges the headers before the body is sent.
  const incoming = request(`${base}/v1/jobs`, { method: 'POST', headers: { Expect: '100-continue' } });
  try {
    const accepted = once(incoming, 'continue', { signal: AbortSignal.timeout(5000) });
    incoming.flushHeaders();
    await accepted;
    assert.equal(await shutdown(), 409);
    const reply = once(incoming, 'response');
    incoming.end('{'); // invalid JSON, no job created
    const [response] = await reply;
    response.resume();
    assert.equal(response.statusCode, 400);
    await mkdir(`${jobs}.tmp`);
    assert.equal(await shutdown(), 400);
    await rmdir(`${jobs}.tmp`);
    assert.equal(await shutdown(), 202);
    await waitForDown(`${base}/health`);
    assert.deepEqual(JSON.parse(await readFile(jobs, 'utf8')).jobs, []);
  } finally {
    incoming.once('error', () => {}).destroy(); // ignore an aborted socket only during cleanup
    await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('desktop server resumes work but drains only the active job on IPC disconnect', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-recovery-'));
  const out = join(dir, 'out'); const cache = join(dir, 'cache'); const jobs = join(dir, 'jobs.json');
  await mkdir(out, { recursive: true });
  const id = 'recovery-job';
  const first = {
    id, status: 'running', createdAt: new Date().toISOString(),
    request: {
      mode: 'activity', allPages: false, deleteVideo: false, parallel: 1,
      courseId: '32342', lessonId: '1291472', sampling: {},
      page: { kind: 'activity', courseId: '32342', lessonId: '1291472', title: '恢复测试', url: 'https://lms.xjtu.edu.cn/course/32342/learning-activity#/1291472' },
    }, logs: [], progress: { completed: 0, failed: 0 },
  };
  await writeFile(jobs, JSON.stringify({ version: 1, jobs: [first, { ...first, id: 'later', status: 'queued' }] }));
  // The queue is committed before spawning the batch worker. Wait for the
  // actual worker request, not a fixed number of polls while the disk is busy.
  let contacted = false;
  const cdp = createServer((_req, res) => { contacted = true; res.end('[]'); });
  cdp.listen(0, '127.0.0.1');
  await once(cdp, 'listening');
  t.after(() => cdp.close());
  const { child, port } = await startDesktopTestServer(['--desktop', '--cdp-port', String(cdp.address().port), '--out', out, '--cache', cache, '--jobs', jobs]);
  try {
    if (!contacted) await once(cdp, 'request', { signal: AbortSignal.timeout(30_000) });
    const recovered = await (await fetch(`http://127.0.0.1:${port}/v1/jobs`)).json();
    assert.equal(recovered.jobs[0].id, id);
    assert.ok(recovered.jobs[0].startedAt, 'recovered work must actually start, not just stay queued');
    assert.equal(recovered.jobs[0].status, 'running');
    assert.equal(recovered.jobs[0].recoveredFrom, 'running');
    assert.ok(recovered.jobs[0].recoveredAt);
    child.disconnect();
    const base = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (!(await (await fetch(`${base}/health`)).json()).desktopConnected) break;
      await sleep(50);
    }
    const refused = await fetch(`${base}/v1/jobs`, { method: 'POST', body: '{}' });
    assert.equal(refused.status, 409);
    assert.match((await refused.json()).error, /原桌面已退出/);
    assert.deepEqual(await once(child, 'exit', { signal: AbortSignal.timeout(60_000) }), [0, null]);
    const stored = JSON.parse(await readFile(jobs, 'utf8')).jobs;
    assert.equal(stored[0].status, 'failed');
    assert.ok(stored[0].completedAt);
    assert.equal(stored[1].status, 'queued');
    assert.equal(stored[1].startedAt, undefined);
  } finally {
    await stopChild(child); await rm(dir, { recursive: true, force: true });
  }
});

test('desktop server reports lesson and aggregate progress percentages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-progress-'));
  const out = join(dir, 'out'); const cache = join(dir, 'cache'); const jobs = join(dir, 'jobs.json');
  await mkdir(out, { recursive: true });
  await writeFile(join(out, 'batch-state.json'), JSON.stringify({ lessons: {
    '32342/1291472/demo': { courseId: '32342', lessonId: '1291472', title: '进度测试', status: 'processing', stages: { scan: 'completed', open: 'completed', capture: 'completed', download: 'completed', frames: 'completed', ocr: 'running' } },
  } }));
  await writeFile(jobs, JSON.stringify({ version: 1, jobs: [{
    id: 'progress-job', status: 'completed', createdAt: new Date().toISOString(),
    request: { mode: 'course', allPages: true, courseId: '32342', sampling: {}, page: { courseId: '32342' } },
    progress: {}, logs: [],
  }] }));
  const { child, port } = await startDesktopTestServer(['--out', out, '--cache', cache, '--jobs', jobs]);
  try {
    const body = await (await fetch(`http://127.0.0.1:${port}/v1/jobs`)).json();
    assert.equal(body.jobs[0].lessons[0].percent, 78);
    assert.equal(body.jobs[0].progress.percent, 78);
  } finally {
    await stopChild(child); await rm(dir, { recursive: true, force: true });
  }
});

test('desktop marks partial jobs retryable, hides stale success errors, and lists final PDFs only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-partial-'));
  const out = join(dir, 'out'); const cache = join(dir, 'cache'); const jobs = join(dir, 'jobs.json');
  const lessonRoot = join(out, '32324', '1_0.3_0.03_0.999_0.98_0.999_0.99', '02-计算神经工程 2026-09-14 17_40-18_30', '01-未分类');
  await mkdir(lessonRoot, { recursive: true });
  await writeFile(join(lessonRoot, 'slides.pdf'), '%PDF-intermediate');
  await writeFile(join(lessonRoot, 'course.pdf'), '%PDF-final');
  const oldLesson = join(out, '32324', '01-旧导出');
  await mkdir(oldLesson, { recursive: true });
  await writeFile(join(oldLesson, 'course.pdf'), '%PDF-old');
  await writeFile(join(out, '32324', 'course-all.pdf'), '%PDF-summary');
  const sampling = { interval: 0.3, threshold: 0.03, versionVisual: 0.999, versionText: 0.98, slideVisual: 0.999, slideText: 0.99 };
  await writeFile(join(out, 'batch-state.json'), JSON.stringify({ lessons: {
    '32324/1298000/current': { courseId: '32324', lessonId: '1298000', title: '已完成但遗留旧错误', status: 'completed', error: '旧的捕获失败信息', percent: 100, sampling, out: lessonRoot, completedAt: '2026-11-13T10:00:00Z' },
    '32324/1298000': { courseId: '32324', lessonId: '1298000', title: '旧导出', status: 'completed', sampling, out: oldLesson, completedAt: '2026-11-12T10:00:00Z' },
    failed: { courseId: '32324', lessonId: '1298001', title: '下载失败', status: 'failed', error: '下载失败原因', percent: 0, sampling },
  } }));
  await writeFile(jobs, JSON.stringify({ version: 1, jobs: [{
    id: 'partial-job', status: 'completed', createdAt: new Date().toISOString(),
    request: { mode: 'course', allPages: true, deleteVideo: false, parallel: 1, courseId: '32324', sampling },
    progress: {}, logs: [],
  }] }));
  const { child, port } = await startDesktopTestServer(['--cdp-port', '19999', '--out', out, '--cache', cache, '--jobs', jobs]);
  try {
    const body = await (await fetch(`http://127.0.0.1:${port}/v1/jobs`)).json();
    assert.equal(body.jobs[0].status, 'failed');
    assert.equal(body.jobs[0].progress.failed, 1);
    assert.equal(body.jobs[0].progress.total, 2, 'legacy and current keys must count as one lesson');
    assert.equal(body.jobs[0].lessons.find((lesson) => lesson.lessonId === '1298000').error, undefined);
    assert.equal(body.jobs[0].lessons.find((lesson) => lesson.lessonId === '1298001').error, '下载失败原因');

    const files = await (await fetch(`http://127.0.0.1:${port}/v1/files`)).json();
    assert.deepEqual(files.files.map((file) => file.name).sort(), ['course-all.pdf', 'course.pdf']);
    assert.equal(files.files.find((file) => file.name === 'course-all.pdf').displayName, '课程汇总.pdf');
    assert.match(files.files.find((file) => file.name === 'course.pdf').displayName, /计算神经工程/);

    const retry = await fetch(`http://127.0.0.1:${port}/v1/jobs/partial-job/retry`, { method: 'POST' });
    assert.equal(retry.status, 202);
    const retried = await retry.json();
    assert.notEqual(retried.jobId, 'partial-job');
  } finally { await stopChild(child); await rm(dir, { recursive: true, force: true }); }
});

test('desktop can retry one failed lesson as an activity job', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-lesson-retry-'));
  const out = join(dir, 'out'); const cache = join(dir, 'cache'); const jobs = join(dir, 'jobs.json');
  await mkdir(out, { recursive: true });
  const sampling = { interval: 0.3, threshold: 0.03, versionVisual: 0.999, versionText: 0.98, slideVisual: 0.999, slideText: 0.99 };
  await writeFile(join(out, 'batch-state.json'), JSON.stringify({ lessons: {
    failed: { courseId: '32324', lessonId: '1298001', title: '只重试这一节', status: 'failed', error: '捕获失败', sampling },
    completed: { courseId: '32324', lessonId: '1298002', title: '保持完成', status: 'completed', sampling },
  } }));
  await writeFile(jobs, JSON.stringify({ version: 1, jobs: [{
    id: 'parent-job', status: 'failed', createdAt: new Date().toISOString(),
    request: { mode: 'course', allPages: true, deleteVideo: true, parallel: 1, courseId: '32324', sampling, page: { kind: 'lessons', courseId: '32324', title: '课程' } },
    progress: {}, logs: [],
  }] }));
  const { child, port } = await startDesktopTestServer(['--cdp-port', '19998', '--out', out, '--cache', cache, '--jobs', jobs]);
  try {
    const retry = await fetch(`http://127.0.0.1:${port}/v1/jobs/parent-job/lessons/1298001/retry`, { method: 'POST' });
    assert.equal(retry.status, 202);
    const { jobId } = await retry.json();
    assert.ok(jobId);
    const body = await (await fetch(`http://127.0.0.1:${port}/v1/jobs`)).json();
    const created = body.jobs.find((job) => job.id === jobId);
    assert.equal(created.request.mode, 'activity');
    assert.equal(created.request.lessonId, '1298001');
    assert.equal(created.request.retryLessonId, '1298001');
    assert.equal(created.request.parentJobId, 'parent-job');
    assert.equal(created.request.page.url, 'https://lms.xjtu.edu.cn/course/32324/learning-activity#/1298001');
    const completedRetry = await fetch(`http://127.0.0.1:${port}/v1/jobs/parent-job/lessons/1298002/retry`, { method: 'POST' });
    assert.equal(completedRetry.status, 409);
  } finally { await stopChild(child); await rm(dir, { recursive: true, force: true }); }
});

test('desktop can skip a failed lesson and merge the remaining audited lessons', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-skip-'));
  const out = join(dir, 'out'); const cache = join(dir, 'cache'); const jobs = join(dir, 'jobs.json');
  const variant = join(out, '32324', '1_0.3_0.03_0.999_0.98_0.999_0.99');
  const lessonOne = join(variant, '01-完成'); const lessonTwo = join(variant, '02-失败');
  await mkdir(lessonOne, { recursive: true }); await mkdir(lessonTwo, { recursive: true });
  const pdf = minimalPdf();
  await writeFile(join(lessonOne, 'course.pdf'), pdf); await writeFile(join(lessonTwo, 'course.pdf'), pdf);
  await writeFile(join(lessonOne, 'course.json'), JSON.stringify({ chapters: [{ pages: [{}] }] }));
  await writeFile(join(lessonTwo, 'course.json'), JSON.stringify({ chapters: [{ pages: [{}] }] }));
  const sampling = { interval: 0.3, threshold: 0.03, versionVisual: 0.999, versionText: 0.98, slideVisual: 0.999, slideText: 0.99 };
  await writeFile(join(out, 'batch-state.json'), JSON.stringify({ courses: { '32324': { lessons: [{ lessonId: '1', title: '完成' }, { lessonId: '2', title: '失败' }] } }, lessons: {
    '32324/1/current': { courseId: '32324', lessonId: '1', title: '完成', status: 'completed', sampling, out: lessonOne, completedAt: '2026-11-14T10:00:00Z' },
    '32324/2/current': { courseId: '32324', lessonId: '2', title: '失败', status: 'failed', error: '下载失败', sampling },
  } }));
  await writeFile(jobs, JSON.stringify({ version: 1, jobs: [{ id: 'skip-job', status: 'failed', createdAt: new Date().toISOString(), request: { mode: 'course', allPages: true, deleteVideo: false, parallel: 1, courseId: '32324', sampling }, progress: {}, logs: [] }] }));
  const { child, port } = await startDesktopTestServer(['--cdp-port', '19999', '--out', out, '--cache', cache, '--jobs', jobs]);
  try {
    const skip = await fetch(`http://127.0.0.1:${port}/v1/jobs/skip-job/lessons/2/skip`, { method: 'POST' });
    assert.equal(skip.status, 202);
    const skipped = await skip.json();
    assert.equal(skipped.lessons.find((lesson) => lesson.lessonId === '2').status, 'skipped');
    const merge = await fetch(`http://127.0.0.1:${port}/v1/jobs/skip-job/merge`, { method: 'POST' });
    assert.equal(merge.status, 202);
    const merged = await merge.json();
    assert.equal(merged.status, 'partial');
    assert.deepEqual(merged.merge.skipped, ['2']);
    assert.deepEqual(merged.merge.completed, ['1']);
    assert.equal((await readFile(join(variant, 'course-all.pdf'), 'utf8')).startsWith('%PDF-'), true);
    const unskip = await fetch(`http://127.0.0.1:${port}/v1/jobs/skip-job/lessons/2/unskip`, { method: 'POST' });
    assert.equal(unskip.status, 202);
    assert.equal((await unskip.json()).lessons.find((lesson) => lesson.lessonId === '2').status, 'failed');
  } finally { await stopChild(child); await rm(dir, { recursive: true, force: true }); }
});

test('desktop retains every terminal job snapshot after a directory change', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-history-'));
  const out = join(dir, 'new-output'); const cache = join(dir, 'cache'); const jobs = join(dir, 'jobs.json');
  await mkdir(out, { recursive: true });
  const request = { courseId: '32324', lessonId: '1298000', sampling: {} };
  await writeFile(jobs, JSON.stringify({ version: 1, jobs: ['first-job', 'second-job'].map((id) => ({
    id, status: 'completed', request, progress: { completed: 1, failed: 0, percent: 100 },
    lessons: [{ courseId: '32324', lessonId: '1298000', status: 'completed', percent: 100, out: join(dir, 'old-output', id) }],
  })) }));
  // A different run of the same lesson must not overwrite past snapshots.
  await writeFile(join(out, 'batch-state.json'), JSON.stringify({ lessons: {
    conflicting: { courseId: '32324', lessonId: '1298000', status: 'failed', error: 'a different run failed' },
  } }));
  const { child, port } = await startDesktopTestServer(['--out', out, '--cache', cache, '--jobs', jobs]);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const body = await (await fetch(`http://127.0.0.1:${port}/v1/jobs`)).json();
      assert.equal(body.jobs.length, 2);
      for (const job of body.jobs) {
        assert.equal(job.lessons[0].status, 'completed');
        assert.equal(job.progress.percent, 100);
        assert.equal(job.progress.failed, 0);
      }
    }
  } finally { await stopChild(child); await rm(dir, { recursive: true, force: true }); }
});

test('PDF download supports redirected roots without permitting escaped junctions or traversal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-redirect-'));
  const actual = join(dir, 'actual'); const outside = join(dir, 'outside'); const out = join(dir, 'redirected');
  await mkdir(actual); await mkdir(outside);
  await writeFile(join(actual, '课程.pdf'), '%PDF-real-content');
  await writeFile(join(outside, 'secret.pdf'), '%PDF-outside');
  await symlink(actual, out, process.platform === 'win32' ? 'junction' : 'dir');
  await symlink(outside, join(actual, 'escaped'), process.platform === 'win32' ? 'junction' : 'dir');
  const { child, port } = await startDesktopTestServer(['--out', out, '--cache', join(dir, 'cache'), '--jobs', join(dir, 'jobs.json')]);
  try {
    const { files } = await (await fetch(`http://127.0.0.1:${port}/v1/files`)).json();
    const pdf = files.find((file) => file.name === '课程.pdf');
    assert.ok(pdf);
    const response = await fetch(pdf.url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/pdf');
    assert.equal(await response.text(), '%PDF-real-content');
    for (const rel of ['../outside/secret.pdf', 'escaped/secret.pdf']) {
      assert.equal((await fetch(`http://127.0.0.1:${port}/v1/files/${encodeURIComponent(rel)}`)).status, 403);
    }
  } finally { await stopChild(child); await rm(dir, { recursive: true, force: true }); }
});

test('download center publishes the complete verified course without old duplicate PDFs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-published-'));
  const out = join(dir, 'out');
  const course = join(out, '32324');
  const old = join(course, '01-旧导出');
  const published = join(course, '已验收成品');
  await mkdir(old, { recursive: true });
  await mkdir(published, { recursive: true });
  await writeFile(join(old, 'course.pdf'), '%PDF-old');
  await writeFile(join(course, 'course-all.pdf'), '%PDF-old-summary');
  await writeFile(join(published, '01.pdf'), '%PDF-verified-lesson');
  await writeFile(join(published, 'all.pdf'), '%PDF-verified-summary');
  await writeFile(join(out, 'published-courses.json'), JSON.stringify({ courses: [{
    courseId: '32324', title: '计算神经工程', status: 'verified', expectedLessons: 1,
    lessons: [{ lessonId: '1298000', path: '32324/已验收成品/01.pdf', displayName: '01_计算神经工程.pdf' }],
    mergedPath: '32324/已验收成品/all.pdf',
  }] }));
  const { child, port } = await startDesktopTestServer(['--out', out, '--cache', join(dir, 'cache'), '--jobs', join(dir, 'jobs.json')]);
  try {
    const { files } = await (await fetch(`http://127.0.0.1:${port}/v1/files`)).json();
    assert.equal(files.length, 2);
    assert.deepEqual(files.map((file) => file.kind).sort(), ['course', 'lesson']);
    assert.equal(files.find((file) => file.kind === 'lesson').displayName, '01_计算神经工程.pdf');
    assert.equal(await (await fetch(files.find((file) => file.kind === 'course').url)).text(), '%PDF-verified-summary');
    assert.equal(await readFile(join(old, 'course.pdf'), 'utf8'), '%PDF-old', 'publishing must retain the old output on disk');
  } finally { await stopChild(child); await rm(dir, { recursive: true, force: true }); }
});

test('desktop summary jobs generate evidence notes without persisting the API key', { timeout: 45000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-summary-'));
  const out = join(dir, 'out'); const variant = join(out, '32324', 'variant'); const lessonOut = join(variant, '01-计算神经工程');
  const cache = join(dir, 'cache'); const jobs = join(dir, 'jobs.json');
  await mkdir(lessonOut, { recursive: true });
  const outputAlias = join(dir, 'output-alias');
  await symlink(out, outputAlias, process.platform === 'win32' ? 'junction' : 'dir');
  const lessonThroughAlias = join(outputAlias, '32324', 'variant', '01-计算神经工程');
  await writeFile(join(lessonOut, 'course.json'), JSON.stringify({ title: '计算神经工程', chapters: [{ chapter: '第一节', directory: '01-第一节', pages: [{ slideId: 's1', firstSeen: 1, occurrences: [1], ocrText: '神经元模型' }] }] }));
  await writeFile(join(out, 'batch-state.json'), JSON.stringify({ lessons: { current: { courseId: '32324', lessonId: '1298000', title: '第一节', status: 'completed', out: lessonThroughAlias, sampling: {} } } }));
  await writeFile(jobs, JSON.stringify({ version: 1, jobs: [{ id: 'summary-parent', status: 'completed', request: { mode: 'course', courseId: '32324', sampling: {}, page: { title: '计算神经工程' } }, progress: {}, logs: [] }] }));
  const { child, port } = await startDesktopTestServer(['--out', out, '--cache', cache, '--jobs', jobs]);
  try {
    const submit = () => fetch(`http://127.0.0.1:${port}/v1/jobs/summary-parent/summaries`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'lesson', lessonIds: ['1298000'], config: { endpoint: '', model: 'deepseek-chat', includePdf: true }, apiKey: 'do-not-persist' }) });
    await mkdir(`${jobs}.tmp`); // Simulate an unwritable job file, not a model error.
    assert.equal((await submit()).status, 409);
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/health`)).json()).activeJobs, 0);
    await rmdir(`${jobs}.tmp`);
    const response = await submit();
    assert.equal(response.status, 202);
    const { summary } = await response.json();
    let current;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      current = (await (await fetch(`http://127.0.0.1:${port}/v1/jobs/summary-parent/summaries`)).json()).summaries.find((item) => item.id === summary.id);
      if (current?.status === 'completed' || current?.status === 'failed') break;
      await sleep(100);
    }
    assert.equal(current?.status, 'completed', current?.error);
    assert.ok(current.files.some((file) => file.endsWith('summary.md')));
    assert.ok(current.files.some((file) => file.endsWith('summary.pdf')));
    assert.match(await readFile(current.files.find((file) => file.endsWith(join('01-第一节', 'summary.md'))), 'utf8'), /神经元模型/);
    assert.doesNotMatch(await readFile(jobs, 'utf8'), /do-not-persist/);
  } finally { await stopChild(child); await rm(dir, { recursive: true, force: true }); }
});

test('desktop review endpoint persists page inclusion and ordering separately from course.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-review-api-'));
  const out = join(dir, 'out'); const lessonOut = join(out, '32324', 'variant', '01-第一节'); const cache = join(dir, 'cache'); const jobs = join(dir, 'jobs.json');
  await mkdir(lessonOut, { recursive: true });
  await writeFile(join(lessonOut, 'course.json'), JSON.stringify({ title: '校对测试', chapters: [{ chapter: '未分类', directory: '01-未分类', pages: [{ slideId: '1', image: '001.jpg', firstSeen: 0, occurrences: [0], ocrText: '一' }, { slideId: '2', image: '002.jpg', firstSeen: 1, occurrences: [1], ocrText: '二' }] }] }));
  await writeFile(join(out, 'batch-state.json'), JSON.stringify({ lessons: { one: { courseId: '32324', lessonId: '1', title: '第一节', status: 'completed', out: lessonOut, sampling: {} } } }));
  await writeFile(jobs, JSON.stringify({ version: 1, jobs: [{ id: 'review-parent', status: 'completed', request: { courseId: '32324', sampling: {}, page: { title: '校对测试' } }, progress: {}, logs: [] }] }));
  const { child, port } = await startDesktopTestServer(['--out', out, '--cache', cache, '--jobs', jobs]);
  try {
    const initial = await (await fetch(`http://127.0.0.1:${port}/v1/jobs/review-parent/lessons/1/review`)).json();
    const ids = initial.manifest.pages.map((page) => page.id).reverse();
    const saved = await fetch(`http://127.0.0.1:${port}/v1/jobs/review-parent/lessons/1/review`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'reorder', orderedIds: ids }) });
    assert.equal(saved.status, 202);
    const excluded = await fetch(`http://127.0.0.1:${port}/v1/jobs/review-parent/lessons/1/review`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'exclude', pageIds: [ids[0]], reason: '重复页' }) });
    assert.equal(excluded.status, 202);
    const current = await (await fetch(`http://127.0.0.1:${port}/v1/jobs/review-parent/lessons/1/review`)).json();
    assert.equal(current.manifest.pages[0].id, ids[0]);
    assert.equal(current.manifest.pages[0].included, false);
    assert.equal(JSON.parse(await readFile(join(lessonOut, 'course.json'))).chapters[0].pages.length, 2);
  } finally { await stopChild(child); await rm(dir, { recursive: true, force: true }); }
});

test('desktop server exports completed lessons into a local Siyuan hand-off package', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-desktop-siyuan-'));
  const out = join(dir, 'out'); const cache = join(dir, 'cache'); const jobsPath = join(dir, 'jobs.json');
  const lessonDir = join(out, '123', '456');
  await mkdir(join(lessonDir, '01-test'), { recursive: true }); await mkdir(cache, { recursive: true });
  await writeFile(join(lessonDir, '01-test', '0001.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jrcsAAAAASUVORK5CYII=', 'base64'));
  await writeFile(join(lessonDir, 'course.json'), JSON.stringify({ title: 'Integration test', chapters: [{ chapter: 'Chapter 1', directory: '01-test', pages: [{ image: '0001.png', firstSeen: 2.5 }] }] }));
  const job = { id: 'siyuan-job', status: 'completed', outputRoot: out, cacheRoot: cache,
    request: { courseId: '123', lessonId: null, selectedLessonIds: ['456'], page: { title: 'Course', courseTitle: 'Course' } },
    lessons: [{ courseId: '123', lessonId: '456', title: 'Lesson 1', status: 'completed', out: '123/456' }],
    progress: { completed: 1, total: 1 } };
  await writeFile(jobsPath, JSON.stringify({ version: 1, jobs: [job] }));
  const { child, port } = await startDesktopTestServer(['--out', out, '--cache', cache, '--jobs', jobsPath]);
  const base = `http://127.0.0.1:${port}`;
  try {
    const missing = await fetch(`${base}/v1/jobs/missing/siyuan`, { method: 'POST', body: '{}' });
    assert.equal(missing.status, 404);
    const invalid = await fetch(`${base}/v1/jobs/siyuan-job/siyuan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lessonId: '999' }) });
    assert.equal(invalid.status, 409);
    const queued = await fetch(`${base}/v1/jobs/siyuan-job/siyuan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(queued.status, 202);
    let current;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      current = await (await fetch(`${base}/v1/jobs/siyuan-job`)).json();
      if (['completed', 'partial', 'failed'].includes(current.siyuan?.status)) break;
      await sleep(50);
    }
    assert.equal(current.siyuan.status, 'completed', current.siyuan?.error);
    assert.equal(current.siyuan.count, 1);
    const exported = JSON.parse(await readFile(join(current.siyuan.directory, 'export.json'), 'utf8'));
    assert.equal(exported.items[0].id, '456');
    assert.match(await readFile(join(current.siyuan.directory, '456', 'preview.html'), 'utf8'), /frames\/0001\.png/);
    const persisted = JSON.parse(await readFile(jobsPath, 'utf8'));
    assert.equal(persisted.jobs[0].siyuan.status, 'completed');
    assert.equal((await fetch(`${base}/shutdown`, { method: 'POST' })).status, 202);
    await waitForDown(`${base}/health`);
  } finally {
    await stopChild(child); await rm(dir, { recursive: true, force: true });
  }
});

test('progress and course merge do not mix classic and stable sampling outputs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-variant-'));
  const out = join(dir, 'out'); const jobs = join(dir, 'jobs.json');
  const modes = ['legacy', 'smart', 'full'];
  await mkdir(out);
  const rows = Object.fromEntries(modes.map((mode) => [`123/1/${mode}`, { courseId: '123', lessonId: '1',
    pageMode: mode, title: mode, status: 'completed', out: join(out, mode, '1') }]));
  rows['123/2'] = { courseId: '123', lessonId: '2', title: 'old', status: 'completed', out: join(out, 'legacy', '2') };
  await writeFile(join(out, 'batch-state.json'), JSON.stringify({ courses: { 123: { lessons: [{ lessonId: '1' }, { lessonId: '2' }] } }, lessons: rows }));
  await writeFile(jobs, JSON.stringify({ version: 1, jobs: modes.map((strategy) => ({ id: strategy, status: 'completed',
    request: { mode: 'course', courseId: '123', strategy }, progress: {}, logs: [] })) }));
  const { child, port } = await startDesktopTestServer(['--out', out, '--cache', join(dir, 'cache'), '--jobs', jobs]);
  try {
    const base = `http://127.0.0.1:${port}/v1/jobs`;
    for (const strategy of modes) {
      const job = await (await fetch(`${base}/${strategy}`)).json();
      assert.deepEqual(job.lessons.map((l) => l.title), strategy === 'legacy' ? ['legacy', 'old'] : [strategy]);
      if (strategy !== 'legacy') {
        const response = await fetch(`${base}/${strategy}/merge`, { method: 'POST' });
        assert.equal(response.status, 409);
        assert.match((await response.json()).error, /整课尚未完成/);
      }
    }
  } finally { await stopChild(child); await rm(dir, { recursive: true, force: true }); }
});
