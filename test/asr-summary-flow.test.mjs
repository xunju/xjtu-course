// Installing ASR later must improve existing lessons: the summary job starts
// the on-demand service, transcribes the cached video and feeds the speech to
// the model. Uses a fake OpenAI-compatible ASR server managed like the real
// component (manage.start + /health + /shutdown).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ffmpeg = process.env.FFMPEG || 'ffmpeg';
const hasFfmpeg = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status === 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('summary transcribes lessons on demand once ASR is installed', { skip: !hasFfmpeg && 'ffmpeg unavailable', timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'asr-summary-'));
  const asrPort = 18972; const port = 18782;
  const home = join(dir, 'dsh'); await mkdir(home);
  await writeFile(join(home, 'asr.json'), JSON.stringify({ enabled: true, baseUrl: `http://127.0.0.1:${asrPort}/v1`, model: 'fake', language: 'zh', manage: { start: [process.execPath, join(root, 'scripts/fixtures/fake-asr-server.mjs'), '--port', String(asrPort)], cwd: dir, healthPath: '/health' } }));
  const lesson = join(dir, 'out', '32324', 'v', '01-第一节'); await mkdir(lesson, { recursive: true });
  const video = join(dir, 'v.mp4');
  assert.equal(spawnSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=5', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000', '-t', '4', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', video]).status, 0);
  await writeFile(join(lesson, 'course.json'), JSON.stringify({ title: 'c', chapters: [{ chapter: '第一章', directory: '01-第一章', pages: [{ slideId: '1', image: '1.jpg', firstSeen: 0, occurrences: [0, 2], ocrText: '动作电位' }] }] }));
  await writeFile(join(lesson, 'transcript.json'), JSON.stringify({ segments: [], status: { state: 'not-configured' } }));
  await writeFile(join(dir, 'out', 'batch-state.json'), JSON.stringify({ lessons: { a: { courseId: '32324', lessonId: '1', title: '第一节', status: 'completed', out: lesson, videoPath: video, sampling: {} } } }));
  await writeFile(join(dir, 'jobs.json'), JSON.stringify({ version: 1, jobs: [{ id: 'j', status: 'completed', request: { mode: 'course', allPages: true, courseId: '32324', sampling: {}, page: { title: 'c' } }, progress: {}, logs: [] }] }));
  const prompts = [];
  const model = createServer(async (req, res) => { let body = ''; for await (const chunk of req) body += chunk; prompts.push(JSON.parse(body).messages[0].content); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: 'note' } }] })); });
  await new Promise((r) => model.listen(0, '127.0.0.1', r));
  const child = spawn(process.execPath, ['bin/xjtu-extension-server.mjs', '--port', String(port), '--out', join(dir, 'out'), '--cache', join(dir, 'cache'), '--jobs', join(dir, 'jobs.json')], { cwd: root, stdio: 'ignore', env: { ...process.env, DSH_HOME: home } });
  t.after(async () => { child.kill(); model.close(); await fetch(`http://127.0.0.1:${asrPort}/shutdown`).catch(() => {}); await sleep(200); await rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i += 1) { try { if ((await fetch(`${base}/health`)).ok) break; } catch { /* starting */ } await sleep(100); }
  const started = await fetch(`${base}/v1/jobs/j/summaries`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'lesson', lessonIds: ['1'], config: { endpoint: `http://127.0.0.1:${model.address().port}/v1`, model: 'm' } }) });
  assert.equal(started.status, 202);
  let summary;
  for (let i = 0; i < 300; i += 1) { summary = (await (await fetch(`${base}/v1/jobs/j/summaries`)).json()).summaries[0]; if (!['queued', 'running'].includes(summary.status)) break; await sleep(100); }
  assert.equal(summary.status, 'completed', summary.error);
  assert.deepEqual(summary.lessons[0].transcript, { state: 'ready', segments: 1, generated: true });
  assert.match(prompts[0], /钠离子内流/);
  assert.ok(summary.files.some((file) => file.endsWith('讲解逐字稿.md')), 'transcript document is listed with the notes');
  const selfTest = await (await fetch(`${base}/v1/asr-test`, { method: 'POST', body: '{}' })).json();
  assert.equal(selfTest.ok, true);
});

test('turning the ASR switch off skips transcription and never starts the service', { skip: !hasFfmpeg && 'ffmpeg unavailable', timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'asr-off-'));
  const asrPort = 18973; const port = 18783;
  const home = join(dir, 'dsh'); await mkdir(home);
  const marker = join(dir, 'started');
  await writeFile(join(home, 'asr.json'), JSON.stringify({ enabled: false, baseUrl: `http://127.0.0.1:${asrPort}/v1`, model: 'fake', manage: { start: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`], cwd: dir } }));
  const lesson = join(dir, 'out', '32324', 'v', '01-第一节'); await mkdir(lesson, { recursive: true });
  const video = join(dir, 'v.mp4');
  assert.equal(spawnSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=5', '-t', '2', '-pix_fmt', 'yuv420p', video]).status, 0);
  await writeFile(join(lesson, 'course.json'), JSON.stringify({ title: 'c', chapters: [{ chapter: '第一章', directory: '01-第一章', pages: [{ slideId: '1', image: '1.jpg', firstSeen: 0, ocrText: '动作电位' }] }] }));
  await writeFile(join(dir, 'out', 'batch-state.json'), JSON.stringify({ lessons: { a: { courseId: '32324', lessonId: '1', title: '第一节', status: 'completed', out: lesson, videoPath: video, sampling: {} } } }));
  await writeFile(join(dir, 'jobs.json'), JSON.stringify({ version: 1, jobs: [{ id: 'j', status: 'completed', request: { mode: 'course', allPages: true, courseId: '32324', sampling: {}, page: { title: 'c' } }, progress: {}, logs: [] }] }));
  const child = spawn(process.execPath, ['bin/xjtu-extension-server.mjs', '--port', String(port), '--out', join(dir, 'out'), '--cache', join(dir, 'cache'), '--jobs', join(dir, 'jobs.json')], { cwd: root, stdio: 'ignore', env: { ...process.env, DSH_HOME: home } });
  t.after(async () => { child.kill(); await sleep(200); await rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i += 1) { try { if ((await fetch(`${base}/health`)).ok) break; } catch { /* starting */ } await sleep(100); }
  await fetch(`${base}/v1/jobs/j/summaries`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'lesson', lessonIds: ['1'], config: { endpoint: '' } }) });
  let summary;
  for (let i = 0; i < 100; i += 1) { summary = (await (await fetch(`${base}/v1/jobs/j/summaries`)).json()).summaries[0]; if (!['queued', 'running'].includes(summary.status)) break; await sleep(100); }
  assert.equal(summary.status, 'completed', summary.error);
  assert.deepEqual(summary.lessons[0].transcript, { state: 'no-asr' });
  const selfTest = await (await fetch(`${base}/v1/asr-test`, { method: 'POST', body: '{}' })).json();
  assert.match(selfTest.error, /已在配置中关闭/);
  await assert.rejects(readFile(marker), 'the service must not be launched while switched off');
});
