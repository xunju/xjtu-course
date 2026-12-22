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

// Keep the original deadline for all Chromium and batch assertions. Windows
// can take much longer to reap Electron after it has closed its window/server.
const acceptanceMs = 90_000;
const exitMs = process.platform === 'win32' ? 180_000 : 15_000;

test('LMS pagination confirms actual Chromium DOM updates across every page', { timeout: acceptanceMs + exitMs + 5000, skip: electronUnavailable }, async (t) => {
  const result = await new Promise((resolve, reject) => {
    const env = { ...process.env, XJTU_TEST_NODE: process.execPath }; delete env.ELECTRON_RUN_AS_NODE;
    // GitHub's Linux runner blocks Chromium's normal sandbox. This flag is
    // only for the isolated fixture, which serves synthetic local pages.
    const args = process.platform === 'linux' && env.XJTU_TEST_ELECTRON_NO_SANDBOX === '1' ? ['--no-sandbox'] : [];
    const child = spawn(electron, [...args, 'scripts/fixtures/lms-browser.mjs'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', accepted = false;
    const started = Date.now();
    const deadline = (phase, ms) => setTimeout(() => reject(new Error(`LMS ${phase} timed out after ${ms}ms: ${stdout}${stderr}`)), ms);
    let timer = deadline('acceptance', acceptanceMs);
    t.after(() => {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill();
    });
    child.stdout.setEncoding('utf8').on('data', (data) => {
      stdout += data;
      if (!accepted && stdout.includes('LMS_BROWSER_ACCEPTANCE_OK')) {
        accepted = true;
        clearTimeout(timer);
        t.diagnostic(`LMS assertions and fixture cleanup: ${Date.now() - started}ms`);
        timer = deadline('process exit', exitMs);
      }
    });
    child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, accepted, output: stdout + stderr }));
  });
  assert.equal(result.code, 0, result.output);
  assert.ok(result.accepted, result.output || 'LMS fixture exited without confirming acceptance');
});

