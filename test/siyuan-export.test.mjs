import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { createReviewManifest, saveReviewManifest } from '../src/course/review-manifest.js';
import { exportSiyuan, siyuanLessons } from '../src/course/siyuan-export.js';

const exec = promisify(execFileCallback);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jrcsAAAAASUVORK5CYII=', 'base64');
const fixture = async (root) => {
  const outputRoot = join(root, 'output');
  const cacheRoot = join(root, 'cache');
  const out = join(outputRoot, 'lesson-01');
  await mkdir(join(out, '01-test'), { recursive: true });
  await mkdir(join(out, 'notes', '01-test'), { recursive: true });
  await mkdir(cacheRoot, { recursive: true });
  await writeFile(join(out, '01-test', '0001.png'), png);
  await writeFile(join(out, 'notes', '01-test', 'summary.md'), '# 原有笔记\n\n<script>alert("文字而非代码")</script>');
  const course = { title: '演示课程', source: 'https://lms.xjtu.edu.cn/course/123/learning-activity#/456', chapters: [{ chapter: '第一讲', directory: '01-test', pages: [{ image: '0001.png', firstSeen: 88.2, ocrText: 'H<sub>0</sub>' }] }] };
  await writeFile(join(out, 'course.json'), JSON.stringify(course));
  await saveReviewManifest(join(out, 'review-manifest.json'), createReviewManifest(course));
  await writeFile(join(out, 'transcript.json'), JSON.stringify({ status: { state: 'ready' }, segments: [{ start: 0, end: 0.6, text: 'transcript <script>alert(1)</script> https://example.invalid/replay?ticket=private123' }] }));
  const audio = join(cacheRoot, 'one-second.m4a');
  await exec(process.env.FFMPEG || 'ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=600:duration=1', '-c:a', 'aac', '-y', audio], { windowsHide: true });
  return { outputRoot, cacheRoot, lesson: { courseId: '123', lessonId: '456', title: '测试课次', status: 'completed', out, audioPath: audio } };
};

test('lesson exporter filters completed and selected numeric lessons only', () => {
  const job = { request: { courseId: '123', selectedLessonIds: ['456'] }, lessons: [
    { lessonId: '456', courseId: '123', status: 'completed', out: 'course/456' },
    { lessonId: '789', courseId: '123', status: 'completed', out: 'course/789' },
    { lessonId: '321', courseId: '123', status: 'failed', out: 'course/321' },
  ] };
  assert.deepEqual(siyuanLessons(job).map(({ lessonId }) => lessonId), ['456']);
  assert.deepEqual(siyuanLessons(job, '456').map(({ lessonId }) => lessonId), ['456']);
  assert.throws(() => siyuanLessons(job, '789'), /没有可导出/);
  assert.throws(() => siyuanLessons({ request: { courseId: 'x' }, lessons: [] }), /编号无效/);
});

test('exports selected lesson pages, existing transcript/audio and safe offline HTML', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-siyuan-export-'));
  try {
    const input = await fixture(dir);
    const result = await exportSiyuan({ request: { courseId: '123', page: { courseTitle: '演示课程' } }, lessons: [input.lesson], ...input });
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].slides, 1);
    assert.equal(result.items[0].segments, 1);
    assert.equal(result.items[0].audio, true);
    const target = join(result.directory, '456');
    const lesson = JSON.parse(await readFile(join(target, 'lesson.json'), 'utf8'));
    assert.equal(lesson.offset_verified, false);
    assert.equal(lesson.slides[0].capture_t, 88.2);
    assert.equal(JSON.parse(await readFile(join(target, 'transcript.json'), 'utf8'))[0].text, 'transcript <script>alert(1)</script> [已省略带参数链接]');
    assert.match(await readFile(join(target, 'preview.html'), 'utf8'), /transcript &lt;script&gt;/);
    assert.doesNotMatch(await readFile(join(target, 'preview.html'), 'utf8'), /<script>alert/);
    assert.match(await readFile(join(target, 'preview.html'), 'utf8'), /Content-Security-Policy/);
    assert.match(await readFile(join(target, 'preview.html'), 'utf8'), /audio-clear\.ogg/);
    assert.equal((await readFile(join(target, 'audio-clear.ogg'))).length > 0, true);
    assert.doesNotMatch(await readFile(join(target, 'transcript.json'), 'utf8'), /private123/);
    assert.match(await readFile(join(result.directory, 'study.html'), 'utf8'), /456\/preview\.html/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('accepts authorized absolute asset paths through Windows-style directory aliases', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-siyuan-alias-'));
  try {
    const input = await fixture(dir);
    const outputAlias = join(dir, 'output-alias');
    const cacheAlias = join(dir, 'cache-alias');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(input.outputRoot, outputAlias, linkType);
    await symlink(input.cacheRoot, cacheAlias, linkType);
    const lesson = { ...input.lesson, out: join(outputAlias, 'lesson-01'), audioPath: join(cacheAlias, 'one-second.m4a') };
    const result = await exportSiyuan({ request: { courseId: '123' }, lessons: [lesson], ...input });
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].audio, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('rejects course assets that resolve outside the authorized task output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-siyuan-traversal-'));
  try {
    const outputRoot = join(dir, 'output');
    await mkdir(outputRoot, { recursive: true });
    const outside = join(dir, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'course.json'), JSON.stringify({ title: 'leak', chapters: [] }));
    await assert.rejects(exportSiyuan({ request: { courseId: '123' }, outputRoot, cacheRoot: null, lessons: [{ lessonId: '456', status: 'completed', out: outside }] }), /越界/);
    const escapedLink = join(outputRoot, 'escaped');
    await symlink(outside, escapedLink, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(exportSiyuan({ request: { courseId: '123' }, outputRoot, cacheRoot: null, lessons: [{ lessonId: '456', status: 'completed', out: escapedLink }] }), /允许目录之外/);
    assert.equal(await readFile(join(outside, 'course.json'), 'utf8'), JSON.stringify({ title: 'leak', chapters: [] }));
    assert.deepEqual(await readdir(join(outputRoot, 'siyuan-class-notes')), []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
