/**
 * Review helpers that only *suggest* work for the user.
 *
 * Similar-page candidates and review gaps never change the review manifest by
 * themselves: the desktop shows each candidate and the user confirms it
 * individually, so an unconfirmed decision cannot silently alter the PDF.
 */

import { normalizeOcrText } from './slide-versions.js';

function bigrams(text) {
  const value = normalizeOcrText(String(text ?? '')).replace(/\s+/g, '');
  const grams = new Map();
  for (let index = 0; index < value.length - 1; index += 1) {
    const gram = value.slice(index, index + 2);
    grams.set(gram, (grams.get(gram) || 0) + 1);
  }
  return { grams, length: Math.max(0, value.length - 1), raw: value };
}

/** Dice coefficient over character bigrams; null when either side has no text. */
export function ocrSimilarity(a, b) {
  const left = bigrams(a);
  const right = bigrams(b);
  if (!left.raw || !right.raw) return null;
  if (left.raw === right.raw) return 1;
  if (!left.length || !right.length) return 0;
  let overlap = 0;
  for (const [gram, count] of left.grams) overlap += Math.min(count, right.grams.get(gram) || 0);
  return (2 * overlap) / (left.length + right.length);
}

/** Hamming distance between two 64-bit hex hashes; null if either is missing. */
export function hashDistance(a, b) {
  if (!/^[0-9a-f]{16}$/i.test(String(a ?? '')) || !/^[0-9a-f]{16}$/i.test(String(b ?? ''))) return null;
  let value = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let distance = 0;
  while (value) { distance += Number(value & 1n); value >>= 1n; }
  return distance;
}

/**
 * Compare each included page with the previous included page.
 *
 * A pair is suggested when the images are near-identical, or when the OCR is
 * nearly identical and the images are not clearly different. The later page
 * is proposed for exclusion because the earlier one is the first appearance.
 */
export function findSimilarPages(pages, hashes = {}, { maxHashDistance = 6, minOcrSimilarity = 0.9, ocrHashGuard = 16, minTextForVisual = 0.6 } = {}) {
  const ordered = (pages || []).filter((page) => page.included !== false).slice().sort((a, b) => a.order - b.order);
  const candidates = [];
  for (let index = 1; index < ordered.length; index += 1) {
    const keep = ordered[index - 1];
    const drop = ordered[index];
    const distance = hashDistance(hashes[keep.id], hashes[drop.id]);
    const similarity = ocrSimilarity(keep.ocrText, drop.ocrText);
    // Slides sharing one template hash closely even when their text differs;
    // with OCR on both sides, a clearly different text overrides the image.
    const visual = distance !== null && distance <= maxHashDistance && (similarity === null || similarity >= minTextForVisual);
    const textual = similarity !== null && similarity >= minOcrSimilarity && (distance === null || distance <= ocrHashGuard);
    if (!visual && !textual) continue;
    candidates.push({
      keepId: keep.id,
      dropId: drop.id,
      hashDistance: distance,
      ocrSimilarity: similarity === null ? null : Number(similarity.toFixed(3)),
      reason: visual && textual ? '画面与文字均高度相似' : visual ? '画面高度相似' : '文字高度相似',
    });
  }
  return candidates;
}

/**
 * Suggest time ranges worth a closer look: long stretches with no detected
 * page change, and the stretch before the first page.
 */
export function suggestReviewGaps(pages, { minGapSeconds = 180, duration = null } = {}) {
  const times = (pages || [])
    .filter((page) => page.included !== false && Number.isFinite(Number(page.firstSeen)))
    .map((page) => Number(page.firstSeen))
    .sort((a, b) => a - b);
  const gaps = [];
  let previous = 0;
  for (const time of times) {
    if (time - previous >= minGapSeconds) gaps.push({ from: previous, to: time });
    previous = Math.max(previous, time);
  }
  if (Number.isFinite(Number(duration)) && Number(duration) - previous >= minGapSeconds) gaps.push({ from: previous, to: Number(duration) });
  return gaps;
}

/** Evenly spaced sample times for a fine check, inclusive of both ends. */
export function fineCheckTimes(from, to, count = 12) {
  const start = Math.max(0, Number(from));
  const end = Number(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error('细查时间段无效：结束时间必须大于开始时间');
  const n = Math.max(2, Math.min(24, Math.floor(Number(count) || 12)));
  return Array.from({ length: n }, (_, index) => Number((start + ((end - start) * index) / (n - 1)).toFixed(2)));
}
