import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, join, delimiter } from 'node:path';
import { pipelineStageParser } from '../src/course/pipeline-stages.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const runtime = join(root, 'runtime');
const bundledPython = join(runtime, 'python-base', 'python.exe');
const bundledNode = join(runtime, 'node.exe');

async function exerciseCoursePipeline(t, { node, python, runtimeEnv }) {
  const temporary = join(root, '.tmp');
  await mkdir(temporary, { recursive: true });
  const dir = await mkdtemp(join(temporary, 'course-pipeline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const video = join(dir, 'slides.avi');
  const out = join(dir, 'output');
  const env = {
    ...process.env,
    DSH_HOME: join(dir, 'dsh-home'),
    DSH_ASR_ENABLED: '0',
    COURSE_SUMMARY_ENDPOINT: '',
    PYTHONNOUSERSITE: '1',
    PYTHONIOENCODING: 'utf-8',
    XJTU_WORKER_THREADS: '2',
    OMP_NUM_THREADS: '2',
    OPENBLAS_NUM_THREADS: '2',
    MKL_NUM_THREADS: '2',
    ...runtimeEnv,
    PYTHON: python,
  };
  if (runtimeEnv) {
    delete env.FFMPEG;
    delete env.FFPROBE;
    delete env.VIRTUAL_ENV;
  }
  const run = (command, args, onOutput) => new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
  await run(python, ['-s', 'src/course/slide_scan.py', video, '--out', join(dir, 'storyboard-scan'), '--times-file', storyboardTimes, '--page-mode', 'smart']);
  const storyboardScan = JSON.parse(await readFile(join(dir, 'storyboard-scan', 'manifest.json'), 'utf8'));
  assert.equal(storyboardScan.sampler, 'storyboard');
  assert.deepEqual(storyboardScan.candidates.map((candidate) => candidate.time), [0.2, 1.2]);
  // The embedded Windows Python uses a ._pth file and does not add the
  // script directory to sys.path automatically. Exercise the sibling import.
  const stableDir = join(dir, 'stable-scan');
  await run(python, ['-s', 'src/course/slide_scan.py', video, '--out', stableDir, '--page-mode', 'smart', '--sequential']);
  const stable = JSON.parse(await readFile(join(stableDir, 'manifest.json'), 'utf8'));
  assert.equal(stable.pageMode, 'smart');
  assert.ok(stable.candidates.length >= 2 && stable.candidates.every((page) => page.stable && !page.sample));
  const stages = [];
  const parser = pipelineStageParser((stage, status) => stages.push([stage, status]));
  await run(node, ['bin/course-ppt.mjs', video, '--out', out, '--interval', '0.3', '--ocr'], parser.push);
  parser.end();
  assert.deepEqual(stages, ['frames', 'ocr', 'pdf'].flatMap((stage) => [[stage, 'running'], [stage, 'completed']]));
  const manifest = JSON.parse(await readFile(join(out, 'scan', 'manifest-ocr.json'), 'utf8'));
  assert.ok(manifest.candidates.length >= 2);
  assert.ok(manifest.candidates.every((candidate) => !candidate.ocrError));
  assert.ok(manifest.candidates.some((candidate) => /COURSE|PDF/.test(candidate.ocrText)));
  const audit = JSON.parse(await run(node, ['bin/course-audit.mjs', out]));
  assert.equal(audit.ok, true);
  assert.ok(audit.versions >= 2);
  // The automatic cache cleanup must not run if a retained build is gone.
  const courseFile = join(out, 'course.json');
  const course = JSON.parse(await readFile(courseFile, 'utf8'));
  course.chapters[0].pages[0].alternatives = [{ image: 'scan/frame-999999.jpg', firstSeen: 0 }];
  await writeFile(courseFile, JSON.stringify(course));
  await assert.rejects(run(node, ['bin/course-audit.mjs', out]), /missing or invalid build evidence/);
  assert.equal((await readFile(join(out, 'course.pdf'))).subarray(0, 4).toString(), '%PDF');
}

test('source runtime extracts frames, recognizes text, exports PDF and validates its audit', { timeout: 120000 }, async (t) => {
  const python = process.env.PYTHON || 'python';
  const available = spawnSync(python, ['-s', '-c', 'import cv2, numpy, PIL, pypdf, rapidocr, onnxruntime'], { encoding: 'utf8', windowsHide: true });
  if (available.status !== 0 && process.env.XJTU_REQUIRE_COURSE_RUNTIME !== '1') return t.skip('Python dependencies in requirements.txt are not installed');
  assert.equal(available.status, 0, available.stderr || available.error?.message);
  await exerciseCoursePipeline(t, { node: process.execPath, python });
});

test('portable runtime runs real video extraction, OCR, PDF, audit and reports each stage', { timeout: 120000 }, async (t) => {
  if (process.platform !== 'win32' || !existsSync(bundledPython) || !existsSync(bundledNode)) return t.skip('Windows portable OCR runtime is not staged');
  await exerciseCoursePipeline(t, {
    node: bundledNode,
    python: bundledPython,
    runtimeEnv: {
      PYTHONHOME: join(runtime, 'python-base'),
      PYTHONPATH: join(runtime, 'python-packages'),
      PATH: [join(runtime, 'ffmpeg', 'bin'), join(runtime, 'python-base'), join(process.env.SystemRoot, 'System32')].join(delimiter),
    },
  });
});
