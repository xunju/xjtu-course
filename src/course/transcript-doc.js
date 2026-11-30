/**
 * Human-readable lecture transcript ("讲解逐字稿"), grouped by PPT page.
 *
 * Each page owns the speech from its first appearance until the next page
 * appears (the same windows the summary uses), so reading the document side
 * by side with the PDF shows what the teacher said while each slide was up.
 * No model is involved: the text is the ASR output verbatim.
 */
import { normalizeOcrText } from './slide-versions.js';

export const TRANSCRIPT_DOC_NAME = '讲解逐字稿.md';

export function formatClock(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(value / 3600); const m = Math.floor((value % 3600) / 60); const s = value % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const start = (segment) => Number(segment.start ?? segment.from ?? 0);
const end = (segment) => Number(segment.end ?? segment.to ?? start(segment));
const text = (segment) => String(segment.text ?? segment.content ?? '').replace(/\s+/g, ' ').trim();

/** Ordered page list with [from, to) windows covering the whole lecture. */
export function pageWindows(course) {
  const rows = [];
  for (const chapter of course?.chapters ?? []) {
    for (const page of chapter?.pages ?? chapter?.slides ?? []) rows.push({ chapter: chapter.chapter || '未分类', page });
  }
  const first = (row) => { const value = Number(row.page.firstSeen); return Number.isFinite(value) ? value : null; };
  return rows.map((row, index) => {
    const from = index === 0 ? 0 : (first(row) ?? 0);
    const next = rows.slice(index + 1).map(first).find((value) => value !== null && value >= from);
    return { ...row, number: index + 1, from, to: next ?? Infinity };
  });
}

// ASR emits many filler-only segments ("嗯。", "。"); they carry no content.
const FILLER = /^[\s\p{P}嗯啊哦呃额唉诶欸噢喔哈呀吧嘛呢的]*$/u;
export function isFiller(value) { return FILLER.test(String(value ?? '')); }

/** Join consecutive sentences said without a pause into one readable line. */
export function mergeSpeech(segments, { maxGap = 1.5, maxChars = 150 } = {}) {
  const merged = [];
  for (const segment of segments) {
    const last = merged.at(-1);
    if (last && start(segment) - last.end <= maxGap && last.text.length + text(segment).length <= maxChars) {
      last.text += text(segment); last.end = end(segment);
    } else merged.push({ start: start(segment), end: end(segment), text: text(segment) });
  }
  return merged;
}

export function buildTranscriptDocument(course, transcript, { title = null } = {}) {
  const segments = (transcript || []).filter((segment) => text(segment) && !isFiller(text(segment))).slice().sort((a, b) => start(a) - start(b));
  const windows = pageWindows(course);
  const lines = [`# ${title || course?.title || '课程'} · 讲解逐字稿`, '', '> 由语音转录自动生成，未经人工校对，可能有错别字或同音字错误；按 PPT 页面出现的时间分组。', ''];
  if (!segments.length) return `${lines.join('\n')}\n（本节没有可用的讲解转录。）\n`;
  if (!windows.length) {
    lines.push(...mergeSpeech(segments).map((item) => `- [${formatClock(item.start)}] ${item.text}`));
    return `${lines.join('\n')}\n`;
  }
  let chapter = null;
  let used = 0;
  for (const window of windows) {
    if (window.chapter !== chapter && new Set(windows.map((item) => item.chapter)).size > 1) { lines.push(`## ${window.chapter}`, ''); }
    chapter = window.chapter;
    const speech = segments.filter((segment) => { const mid = (start(segment) + end(segment)) / 2; return mid >= window.from && mid < window.to; });
    used += speech.length;
    const range = Number.isFinite(window.to) ? `${formatClock(window.from)} – ${formatClock(window.to)}` : `${formatClock(window.from)} 起`;
    lines.push(`### 第 ${window.number} 页 · ${range}`, '');
    const ocr = normalizeOcrText(window.page.ocrText ?? '').replace(/\s+/g, ' ').trim();
    if (ocr) lines.push(`> PPT：${ocr.length > 120 ? `${ocr.slice(0, 120)}…` : ocr}`, '');
    if (speech.length) lines.push(...mergeSpeech(speech).map((item) => `- [${formatClock(item.start)}] ${item.text}`));
    else lines.push('（这一页显示期间没有识别到讲解）');
    lines.push('');
  }
  if (used !== segments.length) lines.push(`（另有 ${segments.length - used} 句无法对应到页面）`, '');
  return `${lines.join('\n')}\n`;
}
