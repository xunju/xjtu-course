import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ffmpeg = process.env.FFMPEG || 'ffmpeg';
const hasFfmpeg = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status === 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a silent video is reported as no-audio instead of an ffmpeg error', { skip: !hasFfmpeg && 'ffmpeg unavailable' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'silent-transcript-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const video = join(dir, 'v.mp4');
  assert.equal(spawnSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=5', '-t', '2', '-an', '-pix_fmt', 'yuv420p', video]).status, 0);
  const home = join(dir, 'dsh'); await mkdir(home);
  // Even with a (fake, unreachable) local ASR configured, no request is attempted.
  await writeFile(join(home, 'asr.json'), JSON.stringify({ enabled: true, baseUrl: 'http://127.0.0.1:9/v1', model: 'm' }));
  const run = spawnSync(process.execPath, ['bin/course-transcript.mjs', video, '--out', join(dir, 't.json')], { cwd: root, env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const payload = JSON.parse(await readFile(join(dir, 't.json'), 'utf8'));
  assert.equal(payload.source, 'no-audio');
  assert.match(payload.reason, /没有音轨/);
});

test('desktop service queues an audio-only refresh for a completed lesson', { timeout: 30000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'audio-refresh-'));
  const lesson = join(dir, 'out', '32324', 'v', '01-第一节'); await mkdir(lesson, { recursive: true });
  await writeFile(join(dir, 'out', 'batch-state.json'), JSON.stringify({ lessons: {
    a: { courseId: '32324', lessonId: '1', title: '第一节', status: 'completed', out: lesson, sampling: {}, audio: { audioSourceTrack: null, audioWarning: 'unknown' } },
    b: { courseId: '32324', lessonId: '2', title: '第二节', status: 'failed', out: lesson, sampling: {} },
  } }));
  await writeFile(join(dir, 'jobs.json'), JSON.stringify({ version: 1, jobs: [{ id: 'j', status: 'completed', request: { mode: 'course', allPages: true, courseId: '32324', videoTrack: 'auto', sampling: {}, page: { kind: 'lessons', courseId: '32324', title: 'c', url: 'https://lms.xjtu.edu.cn/course/32324/lesson#/' } }, progress: {}, logs: [] }] }));
  const port = 18784;
  const child = spawn(process.execPath, ['bin/xjtu-extension-server.mjs', '--port', String(port), '--cdp-port', '1', '--out', join(dir, 'out'), '--cache', join(dir, 'cache'), '--jobs', join(dir, 'jobs.json')], { cwd: root, stdio: 'ignore' });
  t.after(async () => { child.kill(); await sleep(200); await rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i += 1) { try { if ((await fetch(`${base}/health`)).ok) break; } catch { /* starting */ } await sleep(100); }
  const rejected = await fetch(`${base}/v1/jobs/j/lessons/2/audio`, { method: 'POST' });
  assert.equal(rejected.status, 409);
  const queued = await fetch(`${base}/v1/jobs/j/lessons/1/audio`, { method: 'POST' });
  assert.equal(queued.status, 202);
  const { jobId } = await queued.json();
  const job = await (await fetch(`${base}/v1/jobs/${jobId}`)).json();
  assert.equal(job.request.audioOnly, true);
  assert.equal(job.request.mode, 'activity');
  assert.equal(job.request.lessonId, '1');
  assert.equal(job.request.deleteVideo, false);
});

test('an extracted audio-only track (.m4a) can be transcribed', { skip: !hasFfmpeg && 'ffmpeg unavailable', timeout: 30000 }, async (t) => {
  const { transcribeCourse } = await import('../src/course/transcript.js');
  const { createServer } = await import('node:http');
  const dir = await mkdtemp(join(tmpdir(), 'm4a-transcript-'));
  const audio = join(dir, 'track-0.m4a');
  assert.equal(spawnSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000', '-t', '3', '-c:a', 'aac', audio]).status, 0);
  let requests = 0;
  const server = createServer(async (req, res) => { requests += 1; for await (const _ of req); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ segments: [{ start: 0, end: 2, text: '老师讲解' }] })); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });
  const result = await transcribeCourse(audio, { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'm', apiKey: '' });
  assert.equal(result.source, 'asr');
  assert.equal(result.segments[0].text, '老师讲解');
  assert.equal(requests, 1);
});
