/**
 * Page-level manual review state for a course export.
 *
 * `course.json` is an export result and must remain reproducible.  This file
 * stores the user's review decisions separately: pages can be added, hidden,
 * reordered, and selected for a later export without changing course.json.
 */

import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import * as filesystem from 'node:fs/promises';

import { commitFile } from './file-commit.js';

export const REVIEW_MANIFEST_VERSION = 1;

function text(value, fallback = '') {
  const result = String(value ?? '').trim();
  return result || fallback;
}

function finite(value, fallback = null) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function pageId(page, chapter, chapterIndex, pageIndex) {
  const explicit = text(page?.id || page?.pageId);
  if (explicit) return explicit;
  const directory = text(chapter?.directory, `chapter-${chapterIndex + 1}`)
    .replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  const image = text(page?.image, `page-${pageIndex + 1}`)
    .replaceAll('\\', '/').replace(/^\/+/, '');
  return `${directory}/${image}`;
}

function normalizePage(page, { chapter = '', chapterIndex = 0, pageIndex = 0, order = pageIndex } = {}) {
  if (!page || typeof page !== 'object') throw new TypeError('review page must be an object');
  const id = pageId(page, { directory: chapter }, chapterIndex, pageIndex);
  if (!id) throw new Error('review page requires an id or image path');
  return {
    id,
    chapter: text(page.chapter, chapter),
    chapterIndex: finite(page.chapterIndex, chapterIndex),
    order: finite(page.order, order),
    slideId: page.slideId == null ? null : String(page.slideId),
    versionId: page.versionId == null ? null : String(page.versionId),
    image: text(page.image, id),
    firstSeen: finite(page.firstSeen),
    occurrences: Array.isArray(page.occurrences) ? clone(page.occurrences) : [],
    ocrText: text(page.ocrText),
    included: page.included !== false,
    excluded: page.excluded === true || page.included === false,
    excludeReason: page.excludeReason == null ? null : text(page.excludeReason),
    added: page.added === true,
  };
}

function normalizeManifest(value) {
  if (!value || typeof value !== 'object') throw new TypeError('review manifest must be an object');
  if (Number(value.version) !== REVIEW_MANIFEST_VERSION) throw new Error(`unsupported review manifest version: ${value.version}`);
  if (!Array.isArray(value.pages)) throw new Error('review manifest pages must be an array');
  const pages = value.pages.map((page, index) => normalizePage(page, { order: index }));
  const ids = new Set();
  for (const page of pages) {
    if (ids.has(page.id)) throw new Error(`duplicate review page id: ${page.id}`);
    ids.add(page.id);
  }
  const selected = value.exportSelection == null ? null : value.exportSelection.map(String);
  if (selected && selected.some((id) => !ids.has(id) || !pages.find((page) => page.id === id)?.included)) {
    throw new Error('review export selection contains an unknown or excluded page');
  }
  if (selected && new Set(selected).size !== selected.length) throw new Error('review export selection contains duplicates');
  return {
    version: REVIEW_MANIFEST_VERSION,
    source: value.source == null ? null : String(value.source),
    courseId: value.courseId == null ? null : String(value.courseId),
    title: text(value.title),
    createdAt: text(value.createdAt, new Date().toISOString()),
    updatedAt: text(value.updatedAt, new Date().toISOString()),
    revision: Math.max(0, Math.floor(Number(value.revision) || 0)),
    pages,
    exportSelection: selected,
  };
}

function changed(manifest, patch) {
  const next = normalizeManifest({ ...manifest, ...patch });
  next.updatedAt = new Date().toISOString();
  next.revision = (Number(manifest.revision) || 0) + 1;
  return next;
}

/** Build a stable review manifest from the exporter-produced course.json. */
export function createReviewManifest(course, { source = null, courseId = null, title = null, now = new Date().toISOString() } = {}) {
  if (!course || typeof course !== 'object') throw new TypeError('course.json data must be an object');
  const chapters = Array.isArray(course.chapters) ? course.chapters : [];
  const pages = [];
  for (const [chapterIndex, chapter] of chapters.entries()) {
    const chapterTitle = text(chapter?.chapter, `第 ${chapterIndex + 1} 章`);
    for (const [pageIndex, page] of (Array.isArray(chapter?.pages) ? chapter.pages : []).entries()) {
      // Retained evidence is outside the exported chapter. The desktop can
      // restore it even after the cached recording has been removed.
      for (const alt of page.alternatives ?? []) {
        if (!/^scan\/frame-\d{6,}\.jpg$/.test(alt.image)) throw new Error('Invalid slide evidence path');
        pages.push(normalizePage({ id: alt.image, image: alt.image, chapter: chapterTitle,
          chapterIndex, order: pages.length, firstSeen: alt.firstSeen, occurrences: alt.occurrences,
          included: false, excludeReason: '渐进动画，已保留后续完整页' }));
      }
      pages.push(normalizePage({ ...page, chapter: chapterTitle, chapterIndex, order: pages.length }, { chapter: chapter?.directory || chapterTitle, chapterIndex, pageIndex, order: pages.length }));
    }
  }
  return normalizeManifest({
    version: REVIEW_MANIFEST_VERSION,
    source: source ?? course.source ?? null,
    courseId: courseId ?? course.courseId ?? null,
    title: title ?? course.title ?? '',
    createdAt: now,
    updatedAt: now,
    revision: 0,
    pages,
    exportSelection: null,
  });
}

/** Add new pages without duplicating existing IDs. Existing IDs are updated in place. */
export function addReviewPages(manifest, pages, { index = null, chapter = '', chapterIndex = 0 } = {}) {
  const current = normalizeManifest(manifest);
  if (!Array.isArray(pages)) throw new TypeError('pages must be an array');
  const additions = pages.map((page, pageIndex) => normalizePage(page, { chapter, chapterIndex, pageIndex, order: current.pages.length + pageIndex }));
  const byId = new Map(current.pages.map((page) => [page.id, page]));
  const fresh = [];
  for (const page of additions) {
    const existing = byId.get(page.id);
    if (existing) byId.set(page.id, { ...existing, ...page, included: existing.included, excluded: existing.excluded, excludeReason: existing.excludeReason });
    else { byId.set(page.id, page); fresh.push(page); }
  }
  let nextPages = current.pages.map((page) => byId.get(page.id)).concat(fresh);
  if (index !== null && Number.isInteger(Number(index))) {
    const at = Math.max(0, Math.min(nextPages.length, Number(index)));
    const freshIds = new Set(fresh.map((page) => page.id));
    const inserted = nextPages.filter((page) => freshIds.has(page.id));
    nextPages = nextPages.filter((page) => !freshIds.has(page.id));
    nextPages.splice(at, 0, ...inserted);
  }
  nextPages = nextPages.map((page, order) => ({ ...page, order }));
  return changed(current, { pages: nextPages });
}

function idsFrom(value) {
  if (!Array.isArray(value)) throw new TypeError('page IDs must be an array');
  const ids = value.map((id) => text(id));
  if (ids.some((id) => !id)) throw new Error('page IDs cannot be empty');
  if (new Set(ids).size !== ids.length) throw new Error('page IDs contain duplicates');
  return ids;
}

/** Exclude pages while retaining them in the manifest for later restoration. */
export function excludeReviewPages(manifest, pageIds, reason = '') {
  const current = normalizeManifest(manifest);
  const ids = idsFrom(pageIds);
  const wanted = new Set(ids);
  const known = new Set(current.pages.map((page) => page.id));
  for (const id of ids) if (!known.has(id)) throw new Error(`unknown review page: ${id}`);
  return changed(current, { pages: current.pages.map((page) => wanted.has(page.id)
    ? { ...page, included: false, excluded: true, excludeReason: text(reason) || page.excludeReason || null }
    : page), exportSelection: current.exportSelection?.filter((id) => !wanted.has(id)) ?? null });
}

export function restoreReviewPages(manifest, pageIds) {
  const current = normalizeManifest(manifest);
  const ids = idsFrom(pageIds);
  const wanted = new Set(ids);
  const known = new Set(current.pages.map((page) => page.id));
  for (const id of ids) if (!known.has(id)) throw new Error(`unknown review page: ${id}`);
  return changed(current, { pages: current.pages.map((page) => wanted.has(page.id)
    ? { ...page, included: true, excluded: false, excludeReason: null }
    : page) });
}

/** Replace page order with a complete, duplicate-free list of known page IDs. */
export function reorderReviewPages(manifest, orderedIds) {
  const current = normalizeManifest(manifest);
  const ids = idsFrom(orderedIds);
  const known = new Set(current.pages.map((page) => page.id));
  if (ids.length !== current.pages.length || ids.some((id) => !known.has(id))) throw new Error('page order must contain every page exactly once');
  const pages = ids.map((id, order) => ({ ...current.pages.find((page) => page.id === id), order }));
  return changed(current, { pages });
}

/** Set an explicit export selection; null means export every included page. */
export function setReviewExportSelection(manifest, pageIds = null) {
  const current = normalizeManifest(manifest);
  if (pageIds === null || pageIds === undefined) return changed(current, { exportSelection: null });
  const ids = idsFrom(pageIds);
  const pages = new Map(current.pages.map((page) => [page.id, page]));
  if (ids.some((id) => !pages.has(id))) throw new Error('export selection contains an unknown page');
  if (ids.some((id) => !pages.get(id).included)) throw new Error('export selection cannot include an excluded page');
  return changed(current, { exportSelection: ids });
}

/** Return ordered page objects selected for export, excluding hidden pages. */
export function selectReviewExport(manifest) {
  const current = normalizeManifest(manifest);
  const selected = current.exportSelection ? new Set(current.exportSelection) : null;
  return current.pages.filter((page) => page.included && (!selected || selected.has(page.id))).map(clone);
}

export async function saveReviewManifest(filePath, manifest, { fs = filesystem } = {}) {
  const target = resolve(String(filePath));
  const normalized = normalizeManifest(manifest);
  await fs.mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
    await commitFile(temporary, target, { fs });
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
  return normalized;
}

export async function loadReviewManifest(filePath, { fs = filesystem } = {}) {
  const target = resolve(String(filePath));
  return normalizeManifest(JSON.parse(await fs.readFile(target, 'utf8')));
}

