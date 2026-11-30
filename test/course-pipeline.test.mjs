import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { resolve, join, delimiter } from 'node:path';
import { pipelineStageParser } from '../src/course/pipeline-stages.js';

const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const runtime = resolve('runtime');
const python = join(runtime, 'python-base', 'python.exe');

test('portable runtime runs real video extraction, OCR, PDF, audit and reports each stage', { timeout: 120000 }, async (t) => {
  if (process.platform !== 'win32' || !existsSync(python)) return t.skip('Windows portable OCR runtime is not staged');
  const temporary = resolve('.tmp');
  await mkdir(temporary, { recursive: true });
  const dir = await mkdtemp(join(temporary, 'course-pipeline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const video = join(dir, 'slides.avi');
  const out = join(dir, 'output');
  const env = { ...process.env, PYTHON: python, PYTHONHOME: join(runtime, 'python-base'), PYTHONPATH: join(runtime, 'python-packages'), PYTHONNOUSERSITE: '1', PYTHONIOENCODING: 'utf-8', XJTU_WORKER_THREADS: '2', OMP_NUM_THREADS: '2', OPENBLAS_NUM_THREADS: '2', MKL_NUM_THREADS: '2', PATH: [join(runtime, 'ffmpeg', 'bin'), join(runtime, 'python-base'), join(process.env.SystemRoot, 'System32')].join(delimiter) };
  delete env.DSH_ASR_BASE_URL;
  delete env.COURSE_SUMMARY_ENDPOINT;
  delete env.FFMPEG;
  delete env.FFPROBE;
  delete env.VIRTUAL_ENV;
  const run = (command, args, onOutput) => new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; onOutput?.(chunk); });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolveRun(output) : reject(new Error(output)));
  });
  await run(python, ['-s', '-c', `import cv2, numpy as np, sys
video = cv2.VideoWriter(sys.argv[1], cv2.VideoWriter_fourcc(*'MJPG'), 5, (640, 360))
assert video.isOpened(), 'fixture video encoder unavailable'
for number in (1, 2):
    frame = np.full((360, 640, 3), 255, dtype=np.uint8)
    cv2.putText(frame, 'COURSE PDF ' + str(number), (70, 160), cv2.FONT_HERSHEY_SIMPLEX, 1.2, (0, 0, 0), 3)
    if number == 2: cv2.rectangle(frame, (70, 210), (500, 280), (60, 60, 60), -1)
    for _ in range(5): video.write(frame)
video.release()`, video]);
  const storyboardTimes = join(dir, 'storyboard-times.json');
  await writeFile(storyboardTimes, '[0.2, 1.2]', 'utf8');
  await run(python, ['-s', 'src/course/slide_scan.py', video, '--out', join(dir, 'storyboard-scan'), '--times-file', storyboardTimes]);
  const storyboardScan = JSON.parse(await readFile(join(dir, 'storyboard-scan', 'manifest.json'), 'utf8'));
  assert.equal(storyboardScan.sampler, 'storyboard');
  assert.deepEqual(storyboardScan.candidates.map((candidate) => candidate.time), [0.2, 1.2]);
  const stages = [];
  const parser = pipelineStageParser((stage, status) => stages.push([stage, status]));
  await run(process.execPath, ['bin/course-ppt.mjs', video, '--out', out, '--interval', '0.3', '--ocr'], parser.push);
  parser.end();
  assert.deepEqual(stages, ['frames', 'ocr', 'pdf'].flatMap((stage) => [[stage, 'running'], [stage, 'completed']]));
  const manifest = JSON.parse(await readFile(join(out, 'scan', 'manifest-ocr.json'), 'utf8'));
  assert.ok(manifest.candidates.length >= 2);
  assert.ok(manifest.candidates.every((candidate) => !candidate.ocrError));
  assert.ok(manifest.candidates.some((candidate) => /COURSE|PDF/.test(candidate.ocrText)));
  const audit = JSON.parse(await run(process.execPath, ['bin/course-audit.mjs', out]));
  assert.equal(audit.ok, true);
  assert.ok(audit.versions >= 2);
  assert.equal((await readFile(join(out, 'course.pdf'))).subarray(0, 4).toString(), '%PDF');
});
