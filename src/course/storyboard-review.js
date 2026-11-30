import { dirname, extname, resolve, sep } from 'node:path';
export { reviewCellLabel } from './storyboard-review-label.js';

export const REVIEW_ASSET_EXTENSIONS = Object.freeze(new Set(['.json', '.png', '.jpg', '.jpeg', '.webp']));

function comparable(value) {
  const text = resolve(String(value));
  return process.platform === 'win32' ? text.toLowerCase() : text;
}

/** Resolve a review asset while keeping it below the configured output root. */
export function resolveReviewAsset(root, candidate, { extension = null } = {}) {
  const output = comparable(root);
  const target = comparable(candidate);
  if (target !== output && !target.startsWith(`${output}${sep}`)) throw new Error('复核文件必须位于输出目录内');
  const actualExtension = extname(target).toLowerCase();
  const allowed = extension ? new Set([extension.toLowerCase()]) : REVIEW_ASSET_EXTENSIONS;
  if (!allowed.has(actualExtension)) throw new Error('只允许读取 storyboard 复核文件');
  return resolve(String(candidate));
}

export function storyboardSheetPath(manifestPath, sheetNumber) {
  const sheet = Number(sheetNumber);
  if (!Number.isInteger(sheet) || sheet < 1 || sheet > 9999) throw new Error('无效的 storyboard 分镜编号');
  return resolve(dirname(String(manifestPath)), `storyboard-${String(sheet).padStart(2, '0')}.png`);
}

