// The backend runs detached without a console on Windows. Any child process
// started without windowsHide gets its own console window, so every ffmpeg,
// ffprobe or Python call would flash a black window (observed while
// generating course notes). Guard all process launches statically.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const allowed = new Set([
  // Launches Edge itself, a GUI application, on purpose.
  'src/storyboard/browser-time.js:spawn(edge',
]);

async function files(dir) {
  const result = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) result.push(...await files(path));
    else if (/\.(?:m?js|cjs)$/.test(entry.name)) result.push(path);
  }
  return result;
}

test('every child process launched by the app hides its console window', async () => {
  const offenders = [];
  for (const dir of ['src', 'bin', 'desktop']) {
    for (const file of await files(join(root, dir))) {
      const source = await readFile(file, 'utf8');
      const pattern = /\b(spawn|spawnSync|execFile|execFileSync)\(\s*([^,\s)]*)/g;
      let match;
      while ((match = pattern.exec(source))) {
        const before = source.slice(Math.max(0, match.index - 20), match.index);
        if (/function\s+$|\.\s*$/.test(before) && !/child_process|\)\s*\.\s*$/.test(before)) continue;
        const call = source.slice(match.index, match.index + 1200);
        // Find the end of this call by bracket balance.
        let depth = 0; let end = 0;
        for (let i = call.indexOf('('); i < call.length; i += 1) {
          if ('([{'.includes(call[i])) depth += 1;
          else if (')]}'.includes(call[i])) { depth -= 1; if (depth === 0) { end = i; break; } }
        }
        const body = call.slice(0, end || call.length);
        const name = `${relative(root, file).replaceAll('\\', '/')}:${match[1]}(${match[2]}`;
        if (/windowsHide/.test(body) || allowed.has(name)) continue;
        // Wrapper helpers that forward caller options are checked at their call sites.
        if (/^(?:opts|options)$/.test(body.split(',').at(-1)?.trim().replace(/\)$/, '') || '')) continue;
        offenders.push(name);
      }
    }
  }
  assert.deepEqual(offenders, []);
});
