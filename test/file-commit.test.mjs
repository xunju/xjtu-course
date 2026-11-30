import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitFile } from '../src/course/file-commit.js';

for (const code of [null, 'EXDEV', 'EPERM', 'EACCES', 'EBUSY']) {
  test(`staged files commit using ${code || 'normal atomic rename'}`, async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'xjtu-commit-'));
    const source = join(dir, 'state.json.tmp'), target = join(dir, 'state.json');
    try {
      await fs.writeFile(target, '{"old":true}');
      await fs.writeFile(source, '{"new":true}');
      const injected = code ? { ...fs, rename: async () => { throw Object.assign(new Error(code), { code }); } } : fs;
      await commitFile(source, target, { fs: injected });
      assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), { new: true });
      await assert.rejects(fs.access(source), { code: 'ENOENT' });
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
}

test('commit propagates disk errors and preserves the staged source', async () => {
  let copied = false, removed = false;
  const renameError = Object.assign(new Error('disk I/O'), { code: 'EIO' });
  await assert.rejects(commitFile('source', 'target', { fs: {
    rename: async () => { throw renameError; },
    copyFile: async () => { copied = true; },
    unlink: async () => { removed = true; },
  } }), (error) => error === renameError);
  assert.equal(copied, false);
  assert.equal(removed, false);
  const copyError = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  await assert.rejects(commitFile('source', 'target', { fs: {
    rename: async () => { throw Object.assign(new Error('redirected'), { code: 'EXDEV' }); },
    copyFile: async () => { throw copyError; },
    unlink: async () => { removed = true; },
  } }), (error) => error === copyError);
  assert.equal(removed, false);
});
