/** Register fully verified PDFs in the desktop download center. */
import { mkdir, readFile, writeFile, copyFile, realpath, stat } from 'node:fs/promises';
import { resolve, relative, isAbsolute, basename, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { commitFile } from '../src/course/file-commit.js';

const args = process.argv.slice(2);
if (args.length !== 2) throw new Error('usage: publish-verified-course <verified-folder> <desktop-output-root>');
const source = resolve(args[0]);
const root = resolve(args[1]);
const report = JSON.parse(await readFile(resolve(source, '验收记录.json'), 'utf8'));
const sourceMetadata = JSON.parse(await readFile(resolve(source, '源录像核验.json'), 'utf8'));
const hash = async (path) => createHash('sha256').update(await readFile(path)).digest('hex');
const expected = report.expectedLessonIds || [];
if (report.status !== 'verified' || !report.sourceRecordingVerified || !/^\d+$/.test(report.courseId) || !expected.length || expected.length !== new Set(expected).size || report.lessons.length !== expected.length || report.lessons.some((row, index) => row.lessonId !== expected[index])) throw new Error('whole-course verification is incomplete');
if (sourceMetadata.status !== 'verified' || sourceMetadata.lessons.length !== expected.length || await hash(resolve(source, '源录像核验.json')) !== report.sourceMetadataSha256) throw new Error('source metadata verification changed or is incomplete');
for (const row of report.lessons) if (await hash(row.pdf) !== row.pdfSha256) throw new Error(`lesson PDF changed after verification: ${row.lessonId}`);
if (await hash(report.mergedPdf) !== report.mergedPdfSha256) throw new Error('merged PDF changed after verification');

await mkdir(root, { recursive: true });
const destination = resolve(root, report.courseId, '已验收成品');
await mkdir(destination, { recursive: true });
const canonicalRoot = await realpath(root);
const destinationRelative = relative(canonicalRoot, await realpath(destination));
if (!destinationRelative || destinationRelative === '..' || destinationRelative.startsWith(`..${sep}`) || isAbsolute(destinationRelative)) throw new Error('publication target escaped the desktop output root');
const publish = async (path) => {
  const target = resolve(destination, basename(path));
  const sourceHash = await hash(path);
  if (await stat(target).then(() => true, () => false)) {
    if (await hash(target) === sourceHash) return target;
    const history = resolve(destination, '历史成品', new Date().toISOString().replace(/[:.]/g, '-'));
    await mkdir(history, { recursive: true });
    await copyFile(target, resolve(history, basename(target)));
  }
  const temporary = `${target}.${randomUUID()}.tmp`;
  await copyFile(path, temporary);
  await commitFile(temporary, target);
  if (await hash(target) !== sourceHash) throw new Error('published file checksum mismatch');
  return target;
};
const lessons = [];
for (const row of report.lessons) {
  const path = await publish(row.pdf);
  lessons.push({ lessonId: row.lessonId, path: relative(root, path).split(sep).join('/'), displayName: basename(path), pages: row.pages });
}
const merged = await publish(report.mergedPdf);
await publish(report.lessonArchive);
await publish(resolve(source, '验收记录.json'));
await publish(resolve(source, '源录像核验.json'));
if (await stat(resolve(source, '源视频时长说明.json')).then(() => true, () => false)) await publish(resolve(source, '源视频时长说明.json'));
const manifestPath = resolve(root, 'published-courses.json');
const manifest = await readFile(manifestPath, 'utf8').then(JSON.parse, () => ({ version: 1, courses: [] }));
manifest.courses = manifest.courses.filter((course) => String(course.courseId) !== report.courseId);
manifest.courses.push({ courseId: report.courseId, title: report.courseTitle || `课程-${report.courseId}`, status: 'verified', expectedLessons: expected.length, totalPages: report.totalPages, lessons, mergedPath: relative(root, merged).split(sep).join('/'), verifiedAt: new Date().toISOString() });
const temporary = `${manifestPath}.${randomUUID()}.tmp`;
await writeFile(temporary, JSON.stringify(manifest, null, 2), 'utf8');
await commitFile(temporary, manifestPath);
console.log(JSON.stringify({ publishedLessons: lessons.length, totalPages: report.totalPages, directory: destination, merged }, null, 2));
