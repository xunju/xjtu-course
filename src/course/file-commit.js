import * as filesystem from 'node:fs/promises';

/** Commit a staged file, including Windows redirected/synchronised folders.
 * Rename remains the normal atomic path. Copy is a non-atomic compatibility
 * fallback; keep the staged source if copying fails so recovery is possible.
 */
export async function commitFile(source, destination, { fs = filesystem } = {}) {
  try {
    await fs.rename(source, destination);
  } catch (error) {
    if (!['EXDEV', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
    await fs.copyFile(source, destination);
    await fs.unlink(source).catch(() => {});
  }
}
