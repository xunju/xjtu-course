#!/usr/bin/env node
/** Export the pages selected in a review-manifest into a final PDF package. */
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const manifestFile = args[0];
const value = (flag, fallback) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : fallback; };
if (!manifestFile) throw new Error('usage: course-review-export <review-manifest.json> --out DIR [--layout original|a4]');
const manifestPath = resolve(manifestFile);
const out = resolve(value('--out', resolve(dirname(manifestPath), 'review-export')));
const layout = value('--layout', 'original');
if (!['original', 'a4'].includes(layout)) throw new Error('layout must be original or a4');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const selected = (manifest.exportSelection ? new Set(manifest.exportSelection) : null);
const pages = (manifest.pages || []).filter((page) => page.included !== false && (!selected || selected.has(page.id)));
if (!pages.length) throw new Error('校对清单没有可导出的页面');
const root = dirname(manifestPath);
const inside = (target) => { const rel = relative(root, target); return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); };
// Export must follow the manifest order exactly. Grouping only by chapter
// name would pull a later page of a repeated chapter forward (for example a
// manually added page inserted between two pages of the same chapter), so
// consecutive runs of one chapter form one export section instead.
const sections = [];
const usedNames = new Map();
for (const [order, page] of pages.entries()) {
  const candidates = [resolve(root, page.id), resolve(root, page.image)];
  const image = candidates.find((candidate) => inside(candidate) && existsSync(candidate));
  if (!image) throw new Error(`找不到校对页面图像：${page.id}`);
  const chapter = String(page.chapter || '未分类');
  let section = sections.at(-1);
  if (!section || section.chapter !== chapter) {
    const seen = (usedNames.get(chapter) || 0) + 1;
    usedNames.set(chapter, seen);
    section = { chapter, label: seen > 1 ? `${chapter}（续${seen - 1}）` : chapter, slides: [] };
    sections.push(section);
  }
  // Only the outer sort key is positional. Preserve the original capture
  // time and revisits, including restored animation steps, in course.json.
  const firstSeen = page.firstSeen ?? null;
  section.slides.push({ slideId: page.slideId || page.id, firstSeen: order, versions: [{
    versionId: page.versionId || page.id, image, firstSeen,
    occurrences: page.occurrences?.length ? page.occurrences : (firstSeen == null ? [] : [firstSeen]),
    ocrText: page.ocrText || '',
  }] });
}
await mkdir(out, { recursive: true });
const temporarySlides = resolve(out, '.review-slides.json');
await writeFile(temporarySlides, JSON.stringify({ source: manifest.source, slides: sections.flatMap((section) => section.slides.map((slide) => ({ ...slide, chapter: section.label }))) }), 'utf8');
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const python = process.env.PYTHON || 'python';
await new Promise((resolveRun, rejectRun) => {
  // Python prints the entire course JSON. An unread pipe blocks large OCR exports.
  const child = spawn(python, [resolve(rootDir, 'src/course/course_export.py'), temporarySlides, '--out', out, '--layout', layout, '--zip'], { cwd: rootDir, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  child.on('error', rejectRun); child.on('close', (code) => code === 0 ? resolveRun() : rejectRun(new Error(`course review export failed (${code}): ${stderr.slice(-1200)}`)));
});
await rm(temporarySlides, { force: true });
// Record which manifest revision this export reflects. Course merging uses it
// to refuse a stale export instead of silently mixing unexported review edits.
const meta = { version: 1, revision: Number(manifest.revision) || 0, layout, pages: pages.length, pageIds: pages.map((page) => page.id), exportedAt: new Date().toISOString() };
await writeFile(resolve(out, 'review-export.json.tmp'), JSON.stringify(meta, null, 2), 'utf8');
await rename(resolve(out, 'review-export.json.tmp'), resolve(out, 'review-export.json'));
console.log(JSON.stringify({ out, layout, pages: pages.length, pdf: resolve(out, 'course.pdf'), images: resolve(out, 'images.zip') }, null, 2));
