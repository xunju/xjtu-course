/** Local hand-off to siyuan-class-notes. Never pass a raw job or course manifest to the reader. */
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { createReviewManifest, selectReviewExport } from './review-manifest.js';
import { normalizeTranscriptPayload } from './course-summary.js';
import { renderCatalog, renderNotes, renderStudyPage } from './siyuan-reader.js';

const exec = promisify(execFile);
const validId = /^[1-9]\d*$/;
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n');
const text = (value) => String(value ?? '').replace(/https?:\/\/[^\s<>"']+\?[^\s<>"']*/gi, '[已省略带参数链接]').trim();

// Check relative inputs before touching the filesystem, then authorize the real
// target. Absolute paths can arrive through Windows short-name/junction aliases;
// their real target must still resolve inside the canonical root.
function inside(root, path) {
  const rel = relative(root, path);
  return rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
async function localPath(root, path, extensions, optional = false, label = '素材') {
  const target = resolve(root, path);
  const targetInside = inside(root, target);
  const supportedExtension = (file) => !extensions || extensions.includes(extname(file).toLowerCase());
  const invalid = () => new Error(`${label}路径越界或文件类型不支持`);
  if ((!targetInside && !isAbsolute(path)) || !supportedExtension(target)) throw invalid();
  try {
    const actual = await realpath(target);
    if (!inside(root, actual) || !supportedExtension(actual)) throw new Error(`${label}路径越界（链接指向允许目录之外）`);
    const info = await stat(actual);
    if (extensions ? !info.isFile() : !info.isDirectory()) throw new Error(`${label}类型错误`);
    return actual;
  } catch (error) {
    if (optional && error.code === 'ENOENT' && targetInside) return null;
    if (error.code === 'ENOENT' && !targetInside) throw invalid();
    throw error;
  }
}
async function json(root, name, optional = false) {
  const path = await localPath(root, name, ['.json'], optional, `课程文件 ${name}`);
  if (!path) return null;
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch { throw new Error(`无法读取 ${name}`); }
}

export function siyuanLessons(job, lessonId = null) {
  const { courseId, selectedLessonIds, lessonId: single } = job.request;
  if (!validId.test(courseId) || (lessonId != null && !validId.test(lessonId))) throw new Error('课程或课次编号无效');
  const selected = selectedLessonIds?.length ? new Set(selectedLessonIds.map(String)) : null;
  const lessons = (job.lessons || []).filter((row) => row.status === 'completed' && row.out && validId.test(row.lessonId)
    && (row.courseId == null || String(row.courseId) === String(courseId))
    && (!single || String(row.lessonId) === String(single)) && (!selected || selected.has(String(row.lessonId)))
    && (lessonId == null || String(row.lessonId) === String(lessonId)));
  if (!lessons.length) throw new Error('任务内没有可导出的已完成课次');
  return lessons;
}

function seconds(value) {
  if (value == null || value === '') return null;
  return Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
}
function transcriptRows(payload) {
  const state = payload?.state ?? payload?.status?.state;
  if (state && state !== 'ready') return [];
  return normalizeTranscriptPayload(payload).flatMap((row) => {
    const start = seconds(row?.start ?? row?.from);
    const end = seconds(row?.end ?? row?.to);
    const content = text(row?.text ?? row?.content);
    return start !== null && end !== null && end > start && content ? [{ start, end, text: content }] : [];
  }).sort((a, b) => a.start - b.start);
}

async function audioForLesson(lesson, cacheRoot, folder) {
  const source = lesson.audioPath || lesson.videoPath;
  if (!source || !cacheRoot || lesson.audio?.audioWarning === 'no-audio') return false;
  const file = await localPath(cacheRoot, source, ['.mp4', '.m4a', '.wav', '.ogg', '.mp3', '.webm'], true, '本地音频');
  if (!file) return false;
  const output = join(folder, 'audio-clear.ogg');
  try {
    await exec(process.env.FFMPEG || 'ffmpeg', ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-i', file,
      '-map', '0:a:0', '-vn', '-map_metadata', '-1', '-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '32k', output], { windowsHide: true });
    return true;
  } catch {
    await unlink(output).catch(() => {});
    return false;
  }
}

async function exportLesson({ request, lesson, outputRoot, cacheRoot, directory }) {
  const id = String(lesson.lessonId);
  if (!validId.test(id)) throw new Error('课次编号无效');
  const input = await localPath(outputRoot, lesson.out, null, false, '课次输出目录');
  const course = await json(input, 'course.json');
  const review = await json(input, 'review-manifest.json', true);
  const pages = selectReviewExport(review ?? createReviewManifest(course));
  const folder = join(directory, id);
  await mkdir(folder);
  await mkdir(join(folder, 'frames'));
  const slides = [];
  const warnings = [];
  for (const page of pages) {
    // Exporter pages use chapter/name as id, while added pages store the full relative image path.
    const types = ['.jpg', '.jpeg', '.png', '.webp'];
    const path = await localPath(input, page.image, types, true, '选中课件图片')
      ?? (types.includes(extname(page.id).toLowerCase()) && await localPath(input, page.id, types, true, '兼容课件图片'));
    if (!path) { warnings.push(`缺少第 ${slides.length + 1} 页图片`); continue; }
    const number = slides.length + 1;
    const image = `frames/${String(number).padStart(4, '0')}${extname(path).toLowerCase()}`;
    await copyFile(path, join(folder, image));
    slides.push({ id: `slide-${number}`, title: `${text(page.chapter) || '课件'} · ${number}`, image,
      capture_t: seconds(page.firstSeen), ocr: text(page.ocrText) });
  }
  const transcript = transcriptRows(await json(input, 'transcript.json', true));
  const audio = await audioForLesson(lesson, cacheRoot, folder);
  if (!audio) warnings.push('无可用的本地音频，无法回听');
  if (!transcript.length) warnings.push('暂无有效逐字稿');
  if (!slides.length) warnings.push('未导出课件图片');
  if (!slides.length && !transcript.length && !audio) throw new Error('没有可用课件、逐字稿或音频，请检查原输出和校对选择');
  const summaries = [];
  for (const chapter of course.chapters || []) {
    const path = await localPath(input, join('notes', chapter.directory || '01-未分类', 'summary.md'), ['.md'], true, '章节总结');
    if (!path) continue;
    const summary = text(await readFile(path, 'utf8'));
    if (summary && !summary.includes('未配置可用总结模型')) summaries.push(summary);
  }
  const title = text(lesson.title) || `课次 ${id}`;
  const date = title.match(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?:\s+\d{1,2}:\d{2})?/u)?.[0] || '';
  const courseId = String(request.courseId);
  const data = {
    course_id: courseId, course: text(request.page?.courseTitle || (request.mode === 'course' ? request.page?.title : '')) || `课程 ${courseId}`,
    title, date, source: `https://lms.xjtu.edu.cn/course/${courseId}/learning-activity#/${id}`,
    media_prefix: `/media/${id}`, offset: 0, offset_verified: false, has_computer: null,
    slides, events: [],
  };
  // A frame time is relative to the sampled track. It is not a verified teacher timestamp.
  const notes = renderNotes(data, summaries);
  await writeJson(join(folder, 'lesson.json'), data);
  await writeJson(join(folder, 'slides.json'), slides);
  if (transcript.length) await writeJson(join(folder, 'transcript.json'), transcript);
  await writeFile(join(folder, 'notes.html'), notes);
  await writeFile(join(folder, 'preview.html'), renderStudyPage({ data, notes, audio, transcript, warnings }));
  return { id, title, slides: slides.length, segments: transcript.length, audio, warnings };
}

export async function exportSiyuan({ request, lessons, outputRoot, cacheRoot, onProgress = () => {} }) {
  if (!validId.test(String(request?.courseId)) || !Array.isArray(lessons) || lessons.some((lesson) => !validId.test(String(lesson?.lessonId)))) throw new Error('课程或课次编号无效');
  const root = await realpath(outputRoot);
  const cache = cacheRoot ? await realpath(cacheRoot).catch(() => null) : null;
  const base = join(root, 'siyuan-class-notes');
  await mkdir(base, { recursive: true });
  if (await realpath(base) !== base) throw new Error('思源导出目录不能是链接');
  const directory = await mkdtemp(join(base, `${request.courseId}-`));
  const items = [], failures = [];
  for (const lesson of lessons) {
    try { items.push(await exportLesson({ request, lesson, outputRoot: root, cacheRoot: cache, directory })); }
    catch (error) {
      await rm(join(directory, String(lesson.lessonId)), { recursive: true, force: true }).catch(() => {});
      failures.push({ id: String(lesson.lessonId), message: error.message });
    }
    onProgress(items.length + failures.length);
  }
  if (!items.length) {
    await rm(directory, { recursive: true, force: true });
    throw new Error(failures[0]?.message || '没有可导出的课次');
  }
  await writeFile(join(directory, 'study.html'), renderCatalog(items, failures));
  await writeJson(join(directory, 'export.json'), { version: 1, items, failures });
  return { directory, items, failures };
}
