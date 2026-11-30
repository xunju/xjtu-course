#!/usr/bin/env node
/**
 * Local processing-pool stress harness.
 *
 * This deliberately uses generated videos and the real course-ppt/OCR/PDF
 * pipeline. It does not access XJTU, so its results are local pipeline
 * evidence and must not be reported as an XJTU end-to-end acceptance.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, delimiter } from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const runtime = resolve(ROOT, 'runtime');
const python = join(runtime, 'python-base', process.platform === 'win32' ? 'python.exe' : 'bin/python3');
const ffmpegBin = join(runtime, 'ffmpeg', 'bin');
const packages = join(runtime, 'python-packages');
const args = process.argv.slice(2);
const option = (name, fallback) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : fallback; };
const levels = String(option('--levels', '1,2,3,5,10')).split(',').map((value) => Number(value.trim())).filter((value) => Number.isInteger(value) && value > 0);
const jobs = Number(option('--jobs', 10));
const keep = args.includes('--keep');
const dryRun = args.includes('--dry-run');

if (!levels.length || levels.some((value) => ![1, 2, 3, 5, 8, 10].includes(value))) throw new Error('levels must use 1,2,3,5,8,10');
if (!Number.isInteger(jobs) || jobs < 1 || jobs > 20) throw new Error('jobs must be 1..20');
if (!existsSync(python)) throw new Error(`portable Python runtime not found: ${python}`);

const env = {
  ...process.env,
  PYTHON: python,
  PYTHONHOME: join(runtime, 'python-base'),
  PYTHONPATH: packages,
  PYTHONNOUSERSITE: '1',
  PYTHONIOENCODING: 'utf-8',
  XJTU_OCR_MAX_FRAMES: process.env.XJTU_OCR_MAX_FRAMES || '0',
  OMP_NUM_THREADS: '1',
  OPENBLAS_NUM_THREADS: '1',
  MKL_NUM_THREADS: '1',
  OPENCV_FOR_THREADS_NUM: '1',
  PATH: [ffmpegBin, join(runtime, 'python-base'), process.env.SystemRoot ? join(process.env.SystemRoot, 'System32') : '', process.env.PATH || ''].filter(Boolean).join(delimiter),
};
for (const key of ['DSH_ASR_BASE_URL', 'COURSE_SUMMARY_ENDPOINT', 'FFMPEG', 'FFPROBE', 'VIRTUAL_ENV']) delete env[key];

function run(command, argv, { capture = true } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, argv, { cwd: ROOT, env, windowsHide: true, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'ignore' });
    let output = '';
    if (capture) {
      child.stdout.on('data', (chunk) => { output += String(chunk); });
      child.stderr.on('data', (chunk) => { output += String(chunk); });
    }
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolveRun(output) : reject(new Error(`${command} ${argv.join(' ')} exited ${code}\n${output.slice(-3000)}`)));
  });
}

async function createFixture(dir) {
  const video = join(dir, 'fixture.avi');
  await run(python, ['-s', '-c', `import cv2, numpy as np, sys
out=sys.argv[1]
writer=cv2.VideoWriter(out, cv2.VideoWriter_fourcc(*'MJPG'), 5, (640, 360))
assert writer.isOpened(), 'fixture video encoder unavailable'
for number in (1, 2, 3):
    frame=np.full((360, 640, 3), 255, dtype=np.uint8)
    cv2.putText(frame, 'PARALLEL PDF ' + str(number), (70, 160), cv2.FONT_HERSHEY_SIMPLEX, 1.2, (0, 0, 0), 3)
    cv2.rectangle(frame, (70, 210), (500, 280), (80 + number * 20, 80, 80), -1)
    for _ in range(5): writer.write(frame)
writer.release()`, video]);
  return video;
}

async function processOne(video, out) {
  await run(process.execPath, ['bin/course-ppt.mjs', video, '--out', out, '--interval', '0.3', '--ocr']);
  await run(process.execPath, ['bin/course-audit.mjs', out]);
}

async function runLevel(video, root, level) {
  const started = performance.now();
  let active = 0; let peakActive = 0; let next = 0;
  const errors = [];
  const outputs = Array.from({ length: jobs }, (_, index) => join(root, `lesson-${String(index + 1).padStart(2, '0')}`));
  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= outputs.length) return;
      active += 1; peakActive = Math.max(peakActive, active);
      try { await processOne(video, outputs[index]); } catch (error) { errors.push({ index, error: String(error?.message || error) }); }
      active -= 1;
    }
  }
  await Promise.all(Array.from({ length: Math.min(level, jobs) }, () => worker()));
  const completed = outputs.length - errors.length;
  let merged = false;
  if (!errors.length) {
    const manifest = join(root, 'lessons.json');
    await writeFile(manifest, JSON.stringify(outputs), 'utf8');
    await run(python, [resolve(ROOT, 'src/course/merge_course.py'), root, join(root, 'course-all.pdf'), '--lessons-json', manifest]);
    merged = true;
  }
  return { requestedParallel: level, jobs, peakActive, completed, failed: errors.length, merged, elapsedMs: Math.round(performance.now() - started), errors };
}

const root = await mkdtemp(join(ROOT, '.tmp', 'parallel-stress-'));
try {
  await mkdir(root, { recursive: true });
  const video = await createFixture(root);
  const plan = { root, video, levels, jobs, note: 'synthetic local fixture; not XJTU acceptance' };
  if (dryRun) {
    console.log(JSON.stringify(plan, null, 2));
  } else {
    const results = [];
    for (const level of levels) {
      const result = await runLevel(video, join(root, `parallel-${level}`), level);
      results.push(result);
      console.log(JSON.stringify(result));
      if (result.failed || !result.merged) process.exitCode = 1;
    }
    const report = { ...plan, results, finishedAt: new Date().toISOString() };
    await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
    console.log(JSON.stringify({ report: join(root, 'report.json'), results }, null, 2));
  }
} finally {
  if (!keep && !dryRun) await rm(root, { recursive: true, force: true });
}
