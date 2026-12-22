import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ASR_RELEASE_REPOSITORY, downloadFile, findAsrAsset } from '../desktop/asr-package.mjs';

const healthUrl = 'http://127.0.0.1:8765/health';
const pathMatches = (left, right) => left?.toLowerCase() === right.toLowerCase();

async function get(url, timeout = 20_000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  assert.ok(response.ok, `HTTP ${response.status} from ${url}`);
  return response;
}

async function until(check, description, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function verifyAsset(release, name, directory) {
  const asset = release.assets.find((item) => item.name === name);
  const url = `https://github.com/${ASR_RELEASE_REPOSITORY}/releases/download/${release.tag_name}/${name}`;
  const sha256 = /^sha256:([a-f0-9]{64})$/i.exec(asset?.digest)?.[1]?.toLowerCase();
  assert.equal(asset?.browser_download_url, url);
  assert.ok(sha256, `Missing GitHub SHA-256 for ${name}`);
  const checksum = await (await get(`${url}.sha256`)).text();
  assert.deepEqual(checksum.trim().split(/\s+/), [sha256, name]);
  const target = join(directory, name);
  const download = await downloadFile(url, target, { expectedSha256: sha256, signal: AbortSignal.timeout(300_000) });
  assert.equal(download.bytes, asset.size);
  console.log(`Anonymous download verified: ${name} (${download.bytes} bytes, SHA-256 ${sha256})`);
  return target;
}

async function openRenderer(address) {
  const socket = new WebSocket(address);
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error('Timed out opening the desktop renderer'));
    }, 10_000);
    socket.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('Desktop renderer connection failed')); }, { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const reply = JSON.parse(data);
    pending.get(reply.id)?.(reply);
  });
  socket.addEventListener('close', () => {
    for (const reply of pending.values()) reply({ error: { message: 'Desktop renderer closed' } });
  });
  async function command(method, params = {}, timeoutMs = 10_000) {
    const id = ++nextId;
    let timeout;
    try {
      const reply = await new Promise((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(`Timed out calling ${method}`)), timeoutMs);
        pending.set(id, resolve);
        socket.send(JSON.stringify({ id, method, params }));
      });
      if (reply.error) throw new Error(reply.error.message);
      return reply.result;
    } finally {
      clearTimeout(timeout);
      pending.delete(id);
    }
  }
  return {
    async evaluate(expression, timeout) {
      const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeout);
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    },
    async close() {
      await command('Browser.close', {}, 2500).catch(() => {});
      socket.close();
    },
  };
}

assert.equal(process.platform, 'win32', 'The portable release test requires Windows');
assert.equal(process.arch, 'x64', 'The portable release test requires x64 Node.js');
const release = await (await get(`https://api.github.com/repos/${ASR_RELEASE_REPOSITORY}/releases/latest`)).json();
assert.match(release.tag_name, /^v\d+\.\d+\.\d+$/);
const version = release.tag_name.slice(1);
const asrAsset = findAsrAsset(release);
assert.ok(asrAsset, 'The release is missing its ASR ZIP');
const root = await realpath(tmpdir());
const workspace = await mkdtemp(join(root, 'xjtu-release-check-'));
const profile = join(workspace, 'profile');
const output = join(profile, 'data', 'output');
let launch;
let launchError;
let ownsBackend = false;
let renderer;
try {
  const executable = await verifyAsset(release, `XJTU-Course-PDF-${version}-portable.exe`, workspace);
  await verifyAsset(release, asrAsset.name, workspace);
  const getHealth = () => get(healthUrl, 1500).then((response) => response.json()).catch(() => null);
  assert.equal(await getHealth(), null, 'Close the desktop application before the smoke test');
  await mkdir(profile);
  const system = process.env.SystemRoot;
  assert.ok(system, 'SystemRoot is required');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:PATH$|PYTHON|NODE_OPTIONS$|VIRTUAL_ENV$|FFMPEG$|FFPROBE$|DSH_|COURSE_SUMMARY_|ELECTRON_)/i.test(name)));
  env.PATH = [join(system, 'System32'), system, join(system, 'System32', 'WindowsPowerShell', 'v1.0')].join(delimiter);
  env.DSH_HOME = join(workspace, 'dsh');
  launch = spawn(executable, [`--user-data-dir=${profile}`], { cwd: workspace, env, windowsHide: true, stdio: 'ignore' });
  launch.on('error', (error) => { launchError = error; });
  const health = await until(async () => {
    if (launchError) throw launchError;
    if (launch.exitCode !== null) throw new Error(`Portable launcher exited with code ${launch.exitCode}`);
    const info = await getHealth();
    return Object.values(info?.dependencyChecks || {}).includes('checking') ? null : info;
  }, 'the portable desktop service', 360_000);
  assert.ok(pathMatches(health.outputRoot, output), 'The backend did not use the blank profile');
  ownsBackend = true;
  assert.equal(health.runtimeLayout, 'portable-v1');
  assert.equal(health.jobs, 0);
  for (const dependency of ['node', 'python', 'ffmpeg', 'ffprobe']) assert.equal(health.dependencies[dependency], true, dependency);
  const host = `http://127.0.0.1:${health.cdpPort}`;
  const page = await until(async () => {
    const targets = await get(`${host}/json/list`, 1500).then((response) => response.json()).catch(() => []);
    return targets.find((target) => target.url?.startsWith('file:') && target.url.endsWith('/desktop/index.html'));
  }, 'the desktop window', 45_000);
  renderer = await openRenderer(page.webSocketDebuggerUrl);
  await until(() => renderer.evaluate('Boolean(document.title && window.xjtu && document.readyState !== "loading")'), 'the desktop interface', 20_000);
  assert.ok(pathMatches((await renderer.evaluate('window.xjtu.readSettings()')).outputDir, output));
  assert.equal((await renderer.evaluate('window.xjtu.checkUpdate()', 45_000)).currentVersion, version);
  assert.equal((await renderer.evaluate('window.xjtu.asrOverview()')).component.ready, false);
  console.log(`Portable desktop ${version} started with its bundled dependencies in a blank profile`);
  const install = await renderer.evaluate('window.xjtu.asrDownloadInstall()', 480_000);
  assert.equal(install.asset.name, asrAsset.name);
  assert.equal(install.asset.verified, true, 'The app must check the published ASR ZIP digest');
  assert.equal(install.status.ready, true);
  const overview = await renderer.evaluate('window.xjtu.asrOverview()');
  assert.equal(overview.service.mode, 'component');
  assert.equal(overview.service.enabled, true);
  const transcription = await renderer.evaluate('window.xjtu.asrTest()', 180_000);
  assert.equal(transcription.ok, true, transcription.error);
  assert.equal(transcription.mode, 'local');
  console.log(`Online installation and real local ASR self-test passed (${overview.component.id} ${overview.component.version})`);
} finally {
  if (renderer && ownsBackend) await renderer.evaluate('window.xjtu.asrSetEnabled(false)', 5000).catch(() => {});
  if (ownsBackend) await fetch('http://127.0.0.1:8765/shutdown', { method: 'POST', signal: AbortSignal.timeout(2000) }).catch(() => {});
  await renderer?.close();
  if (launch?.exitCode === null) launch.kill();
  const resolvedWorkspace = await realpath(workspace);
  const local = relative(root, resolvedWorkspace);
  assert.ok(local.startsWith('xjtu-release-check-') && !isAbsolute(local) && !local.includes(sep));
  await rm(resolvedWorkspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
