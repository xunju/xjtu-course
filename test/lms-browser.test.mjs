import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let electron = null;
try { electron = require('electron'); } catch { /* electron is a dev dependency */ }
// node_modules installed on Windows ships electron.exe; it cannot run elsewhere.
const electronUnavailable = !electron ? 'electron is not installed'
  : process.platform !== 'win32' && /\.exe$/i.test(String(electron)) ? 'electron in node_modules was installed for Windows' : false;

test('LMS pagination confirms actual Chromium DOM updates across every page', { timeout: 90000, skip: electronUnavailable }, async (t) => {
  const result = await new Promise((resolve, reject) => {
    const env = { ...process.env, XJTU_TEST_NODE: process.execPath }; delete env.ELECTRON_RUN_AS_NODE;
    // GitHub's Linux runner blocks Chromium's normal sandbox. This flag is
    // only for the isolated fixture, which serves synthetic local pages.
    const args = process.platform === 'linux' && env.XJTU_TEST_ELECTRON_NO_SANDBOX === '1' ? ['--no-sandbox'] : [];
    const child = spawn(electron, [...args, 'scripts/fixtures/lms-browser.mjs'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let output = '';
    child.stdout.on('data', (data) => { output += data; }); child.stderr.on('data', (data) => { output += data; });
    child.on('error', reject); child.on('close', (code) => resolve({ code, output }));
  });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /LMS_BROWSER_ACCEPTANCE_OK/);
});

