/** Compare local recording identity and byte count with the signed-in player API. */
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { readCurrentXjtuVideoMetadata } from '../src/course/cdp-media.js';

const args = process.argv.slice(2);
const value = (flag, fallback) => { const i = args.indexOf(flag); return i >= 0 ? args[i+1] : fallback; };
const state = JSON.parse(await readFile(value('--state', 'E:/xjtu-course/xjtu-course-output/batch-state.json'), 'utf8'));
const courseId = value('--course', '32324');
const variant = value('--sampling-key', '1_0.03_0.999_0.98_0.999_0.99');
const output = value('--out', 'E:/xjtu-course/计算神经工程-成品/源录像核验.json');
const targets = await (await fetch(`http://127.0.0.1:${value('--port', '9344')}/json`)).json();
const target = targets.find((item) => /^https:\/\/lms\.xjtu\.edu\.cn\//.test(item.url));
if (!target) throw new Error('no signed-in LMS target');
const records = [];
const expectedLessonIds = Object.entries(state.lessons).filter(([key, lesson]) => key === `${courseId}/${lesson.lessonId}/${variant}`).map(([, lesson]) => String(lesson.lessonId));
for (const [key, lesson] of Object.entries(state.lessons)) {
  if (key !== `${courseId}/${lesson.lessonId}/${variant}` || lesson.status !== 'completed') continue;
  const scan = JSON.parse(await readFile(resolve(lesson.out, 'scan/manifest.json'), 'utf8'));
  const meta = JSON.parse(await readFile(resolve(dirname(scan.source), 'meta.json'), 'utf8'));
  const captureCode = meta.source.match(/\/captures\/([^/]+)/)?.[1];
  const videoId = meta.source.match(/\/videos\/(\d+)\/preview/)?.[1];
  if (!captureCode || !videoId) throw new Error(`unsupported recording source: ${lesson.lessonId}`);
  records.push({ lessonId: String(lesson.lessonId), captureCode, videoId, bytes: lesson.videoBytes, duration: scan.duration });
}
const results = [];
for (let i = 0; i < records.length; i += 4) {
  const group = records.slice(i, i+4);
  const metadata = await readCurrentXjtuVideoMetadata(target, { records: group.map(({ lessonId, captureCode }) => ({ lessonId, captureCode })), timeoutMs: 30000 });
  for (const record of group) {
    const matching = metadata.find((item) => item.lessonId === record.lessonId && item.captureCode === record.captureCode && item.videoId === record.videoId);
    const track = matching?.fileKey?.split('/').pop().match(/^(\d+)-/)?.[1];
    results.push({ ...record, sourceMetadata: matching || null, trackVerified: track === '2', bytesVerified: matching?.bytes === record.bytes });
  }
}
const failures = results.filter((row) => !row.trackVerified || !row.bytesVerified);
await writeFile(output, JSON.stringify({ courseId, expectedLessonIds, checkedLessons: results.length, status: failures.length ? 'failed' : results.length === expectedLessonIds.length ? 'verified' : 'incomplete', lessons: results }, null, 2), 'utf8');
console.log(JSON.stringify({ lessons: results.length, failures: failures.map((row) => row.lessonId), output }));
if (failures.length) process.exitCode = 1;
