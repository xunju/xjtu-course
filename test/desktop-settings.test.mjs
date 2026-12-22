import test from 'node:test';
import { EventEmitter } from 'node:events';
import { SERVICE_REVISION, jobBusy, jobInFlight, waitForService } from '../src/desktop/service-lifecycle.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve, join, delimiter, basename, sep } from 'node:path';
import { runInNewContext, runInContext, createContext } from 'node:vm';
import { samplingFields, samplingPresets, validateSampling } from '../src/course/sampling.js';
import { normalizeParallel } from '../src/course/parallel.js';
import { parseSystemProxy, redactProxy } from '../src/course/network.js';

const withoutImports = (source) => source.split('\n').filter((line) => !line.startsWith('import ')).join('\n');
const mainSource = withoutImports(await readFile(new URL('../desktop/main.mjs', import.meta.url), 'utf8')).replaceAll('import.meta.url', JSON.stringify(import.meta.url));
const rendererSource = withoutImports(await readFile(new URL('../desktop/renderer.js', import.meta.url), 'utf8')).replace('run(init);', '');
const html = await readFile(new URL('../desktop/index.html', import.meta.url), 'utf8');

function mainHarness() {
  const handlers = new Map();
  const files = new Map();
  const directories = [];
  const state = { desktopPid: process.pid, jobsPath: join('desktop-test-data', 'data', 'jobs.json'), root: resolve('desktop-test-data', 'data', 'output'), cache: resolve('desktop-test-data', 'data', 'cache'), jobs: [], shutdowns: 0, failNextStartup: false };
  const settingsPath = join('desktop-test-data', 'data', 'settings.json');
  const response = (body) => ({ ok: true, json: async () => body });
  const entrypoints = runInNewContext(mainSource + '\n({ startService, api })', {
    app: { isPackaged: true, getAppPath: () => 'desktop-test-app', getPath: () => 'desktop-test-data', requestSingleInstanceLock: () => true, on() {}, commandLine: { appendSwitch() {} }, whenReady: () => ({ then() {} }) },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    createRequire: () => () => { throw new Error('optional keytar unavailable'); },
    SERVICE_REVISION, jobBusy, waitForService, DEFAULT_CDP_PORTS: [9344], pickFreePortSync: () => ({ port: 9344, probed: true }), parseSystemProxy, redactProxy,
    process: { ...process, resourcesPath: 'desktop-test-resources' }, resolve, join, delimiter, basename, sep, Buffer, AbortSignal,
    existsSync: () => false,
    readFile: async (path) => { if (!files.has(path)) throw new Error('ENOENT'); return files.get(path); },
    writeFile: async (path, value) => { files.set(path, value); },
    mkdir: async (path) => { directories.push(path); },
    commitFile: async (source, target) => { files.set(target, files.get(source)); files.delete(source); },
    validateSampling, samplingPresets, normalizeParallel,
    setTimeout: (fn) => { fn(); },
    fetch: async (url) => {
      if (state.fetch) return state.fetch(url);
      if (url.endsWith('/health')) {
        if (state.root === null) throw new Error('ECONNREFUSED');
        return response({ service: state.foreign ? 'foreign' : 'xjtu-extension-server', desktopPid: state.legacy ? undefined : state.desktopPid, desktopConnected: state.desktopConnected, jobsPath: state.jobsPath, cdpPort: state.badPort ? 1 : 9344, outputRoot: state.root, ...(state.legacy ? {} : { cacheRoot: state.cache, serviceRevision: SERVICE_REVISION, runtimeLayout: state.runtimeLayout || 'portable-v1' }) });
      }
      if (url.endsWith('/v1/jobs')) return response({ jobs: state.jobs });
      if (url.endsWith('/shutdown')) { state.shutdowns++; state.root = null; return response({}); }
      throw new Error('unexpected request');
    },
    spawn: (_node, args) => {
      state.root = args[args.indexOf('--out') + 1];
      state.cache = args[args.indexOf('--cache') + 1];
      state.legacy = false;
      state.desktopPid = process.pid;
      state.runtimeLayout = 'portable-v1';
      state.badPort = state.failNextStartup; state.failNextStartup = false;
      return Object.assign(new EventEmitter(), { unref() {} });
    },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  });
  return { state, directories, handlers, start: entrypoints.startService, api: entrypoints.api, saved: () => JSON.parse(files.get(settingsPath) || '{}'), write: (settings) => handlers.get('settings-write')(null, { parallel: 2, sampling: samplingPresets.balanced, ...settings }) };
}

test('service startup waits for delayed readiness without treating media probes as startup failure', async () => {
  const child = new EventEmitter();
  let now = 0;
  let checks = 0;
  await waitForService(child, async () => ++checks >= 4, {
    timeoutMs: 1000,
    now: () => now,
    sleep: async (milliseconds) => { now += milliseconds; },
  });
  assert.equal(checks, 4);
  assert.equal(now, 750);
});

test('a slow cold start can wait on the same child or cancel, never assuming readiness', async () => {
  const child = new EventEmitter();
  let elapsed = 0;
  const clock = { timeoutMs: 500, now: () => elapsed, sleep: async (ms) => { elapsed += ms; } };
  let prompts = 0;
  const ready = await waitForService(child, async () => elapsed >= 750, {
    ...clock, onTimeout: async () => { prompts++; return true; },
  });
  assert.equal(ready, true);
  assert.equal(prompts, 1);
  assert.equal(elapsed, 750);
  assert.equal(await waitForService(child, async () => false, { ...clock, onTimeout: async () => false }), false);
  assert.equal(elapsed, 1250);
  await assert.rejects(waitForService(child, async () => false, {
    ...clock, onTimeout: async () => { child.emit('exit', 2, null); return true; },
  }), /启动时退出.*退出码 2/);
  assert.equal(child.listenerCount('exit'), 0);
  assert.equal(child.listenerCount('error'), 0);
});

test('service startup reports an early child error immediately', async () => {
  const child = new EventEmitter();
  const pending = waitForService(child, async () => false, {
    timeoutMs: 1000,
    sleep: async () => { child.emit('error', Object.assign(new Error('spawn failed'), { code: 'ENOENT' })); },
  });
  await assert.rejects(pending, /无法启动本地 Node 后台（ENOENT）/);
});

test('startup distinguishes an early exit from service timeout and releases its listeners', async () => {
  const child = new EventEmitter();
  await assert.rejects(waitForService(child, async () => {
    child.emit('exit', 1, null);
    return true;
  }), /启动时退出.*退出码 1/);
  let now = 0;
  await assert.rejects(waitForService(child, async () => false, {
    now: () => now, timeoutMs: 1250, sleep: async (ms) => { now += ms; },
  }), /等待本地后台响应超时/);
  assert.equal(now, 1250);
  assert.equal(child.listenerCount('exit'), 0);
  assert.equal(child.listenerCount('error'), 0);
});

test('only transient network failures on reads are retried during a restart', async () => {
  const { state, api } = mainHarness();
  let calls = 0;
  state.fetch = async () => {
    if (++calls === 1) throw new Error('network', { cause: { code: 'ECONNRESET' } });
    return { ok: true, json: async () => 'ready' };
  };
  assert.equal(await api('/health'), 'ready');
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(api('/shutdown', { method: 'POST' }), /network/);
  assert.equal(calls, 1);
  state.fetch = async () => { calls++; return { ok: false, status: 409, json: async () => ({ error: 'busy' }) }; };
  await assert.rejects(api('/v1/jobs'), /busy/);
  assert.equal(calls, 2);
  state.fetch = async () => { calls++; throw new Error('permanent'); };
  await assert.rejects(api('/v1/jobs'), /permanent/);
  assert.equal(calls, 3);
});

test('job busy detection includes queued course-note work', () => {
  assert.equal(jobBusy({ status: 'queued' }), true);
  assert.equal(jobInFlight({ status: 'queued' }), false);
  assert.equal(jobInFlight({ status: 'running' }), true);
  assert.equal(jobInFlight({ status: 'completed', summaries: [{ status: 'queued' }] }), true);
  assert.equal(jobInFlight({ status: 'completed', siyuan: { status: 'queued' } }), true);
  assert.equal(jobBusy({ status: 'completed', summaries: [{ status: 'queued' }] }), true);
  assert.equal(jobBusy({ status: 'completed', summaries: [{ status: 'completed' }] }), false);
  assert.equal(jobBusy({ status: 'completed', siyuan: { status: 'running' } }), true);
});

test('desktop reuses only its own current service', async () => {
  const same = mainHarness();
  await same.start();
  assert.equal(same.state.shutdowns, 0);

  for (const [state, reason] of [
    [{ foreign: true }, /其他服务占用/],
    [{ desktopPid: null }, /独立启动/],
    [{ desktopPid: process.pid + 10000 }, /另一个桌面实例/],
    [{ desktopConnected: false }, /保存进度/],
    [{ legacy: true, jobsPath: resolve('other', 'jobs.json') }, /其他任务目录/],
  ]) {
    const different = mainHarness();
    Object.assign(different.state, state);
    await assert.rejects(different.start(), reason);
    assert.equal(different.state.shutdowns, 0);
  }
});

test('desktop output directory is editable and has an explicit folder picker', () => {
  const input = html.match(/<input\b[^>]*id="outputDir"[^>]*>/)?.[0];
  assert.ok(input);
  assert.doesNotMatch(input, /\b(?:readonly|disabled)\b/i);
  assert.match(html, /id="chooseOutputDir"/);
});

test('desktop exposes automatic and per-task Siyuan hand-off actions', () => {
  assert.match(html, /id="siyuanAuto"/);
  assert.match(html, /自动导出思源课堂笔记素材/);
  assert.match(rendererSource, /function siyuanActions\(job\)/);
  assert.ok(rendererSource.includes('export-siyuan'), 'completed task view exposes an export action');
  assert.match(mainSource, /ipcMain\.handle\('export-siyuan'/);
});

test('desktop exposes and persists the selected video track', async () => {
  assert.match(html, /id="videoTrack"/);
  assert.match(html, /value="1">轨道 1/);
  const harness = mainHarness();
  const saved = await harness.write({ videoTrack: '1' });
  assert.equal(saved.videoTrack, '1');
  assert.equal(harness.saved().videoTrack, '1');
  assert.equal((await harness.handlers.get('settings-read')()).videoTrack, '1');
});

test('desktop exposes and persists the storyboard processing strategy', async () => {
  assert.match(html, /id="strategy"/);
  const harness = mainHarness();
  const saved = await harness.write({ strategy: 'storyboard' });
  assert.equal(saved.strategy, 'storyboard');
  assert.equal(harness.saved().strategy, 'storyboard');
  assert.equal((await harness.handlers.get('settings-read')()).strategy, 'storyboard');
});

test('desktop output path is persisted and supplied to the restarted service', async () => {
  const harness = mainHarness();
  const outputDir = resolve('new-pdf-output');
  const saved = await harness.write({ outputDir });
  assert.equal(saved.outputDir, outputDir);
  assert.equal(harness.saved().outputDir, outputDir);
  assert.equal(harness.state.root, outputDir);
  assert.equal(harness.state.shutdowns, 1);
  assert.equal((await harness.handlers.get('settings-read')()).outputDir, outputDir);
});

test('desktop output switch cannot persist or restart active tasks', async () => {
  const harness = mainHarness();
  const originalRoot = harness.state.root;
  harness.state.jobs = [{ status: 'running' }];
  await assert.rejects(harness.write({ outputDir: resolve('do-not-create') }), /任务运行期间不能切换输出目录/);
  assert.deepEqual(harness.saved(), {});
  assert.equal(harness.state.root, originalRoot);
  assert.equal(harness.state.shutdowns, 0);
  assert.equal(harness.directories.length, 0);
});

test('desktop rolls back failed output service changes and accepts the next save', async () => {
  const harness = mainHarness();
  const originalRoot = harness.state.root;
  await harness.write({ outputDir: originalRoot, parallel: 1 });
  harness.state.failNextStartup = true;
  await assert.rejects(harness.write({ outputDir: resolve('failed-output') }), /8765/);
  assert.equal(harness.saved().outputDir, originalRoot);
  assert.equal(harness.saved().parallel, 1);
  assert.equal(harness.state.root, originalRoot);
  await harness.write({ outputDir: resolve('recovered-output') });
  assert.equal(harness.state.root, resolve('recovered-output'));
});

test('desktop cache directory is saved and passed to the backend without changing output', async () => {
  const harness = mainHarness();
  const originalRoot = harness.state.root;
  const cacheDir = resolve('new-video-cache');
  const saved = await harness.write({ outputDir: originalRoot, cacheDir });
  assert.equal(saved.cacheDir, cacheDir);
  assert.equal(harness.saved().cacheDir, cacheDir);
  assert.equal(harness.state.cache, cacheDir);
  assert.equal(harness.state.root, originalRoot);
  assert.equal((await harness.handlers.get('settings-read')()).cacheDir, cacheDir);
});

test('desktop rejects cache changes while queued tasks exist', async () => {
  const harness = mainHarness();
  harness.state.jobs = [{ status: 'queued' }];
  await assert.rejects(harness.write({ outputDir: harness.state.root, cacheDir: resolve('blocked-cache') }), /缓存目录/);
  assert.equal(harness.state.shutdowns, 0);
  assert.equal(harness.directories.length, 0);
  assert.deepEqual(harness.saved(), {});
});

test('desktop restores old cache after failed startup and preserves it for older clients', async () => {
  const harness = mainHarness();
  const originalRoot = harness.state.root;
  const cacheDir = resolve('original-video-cache');
  await harness.write({ outputDir: originalRoot, cacheDir });
  harness.state.failNextStartup = true;
  await assert.rejects(harness.write({ outputDir: originalRoot, cacheDir: resolve('failed-cache') }), /8765/);
  assert.equal(harness.saved().cacheDir, cacheDir);
  assert.equal(harness.state.cache, cacheDir);
  await harness.write({ outputDir: originalRoot, parallel: 1 });
  assert.equal(harness.saved().cacheDir, cacheDir);
  assert.equal(harness.state.cache, cacheDir);
});

test('desktop upgrades an idle legacy service but never interrupts its live tasks', async () => {
  const idle = mainHarness();
  idle.state.legacy = true;
  await idle.start();
  assert.equal(idle.state.shutdowns, 1);
  assert.equal(idle.state.legacy, false);
  for (const job of [{ status: 'running' }, { status: 'completed', summaries: [{ status: 'queued' }] }]) {
    const busy = mainHarness();
    busy.state.legacy = true;
    busy.state.jobs = [job];
    await assert.rejects(busy.start(), /旧版后台仍有任务运行/);
    assert.equal(busy.state.shutdowns, 0);
  }
});

test('desktop upgrades an idle service with an incompatible portable runtime', async () => {
  const idle = mainHarness();
  idle.state.runtimeLayout = 'conda-v0';
  await idle.start();
  assert.equal(idle.state.shutdowns, 1);
  assert.equal(idle.state.runtimeLayout, 'portable-v1');
  const busy = mainHarness();
  busy.state.runtimeLayout = 'conda-v0';
  busy.state.jobs = [{ status: 'running' }];
  await assert.rejects(busy.start(), /旧版后台仍有任务运行/);
  assert.equal(busy.state.shutdowns, 0);
});

test('desktop replaces an idle service that points at different output and cache roots', async () => {
  const idle = mainHarness();
  idle.state.root = resolve('old-output-root');
  idle.state.cache = resolve('old-cache-root');
  await idle.start();
  assert.equal(idle.state.shutdowns, 1);
  assert.equal(idle.state.root, join('desktop-test-data', 'data', 'output'));
  assert.equal(idle.state.cache, join('desktop-test-data', 'data', 'cache'));

  const busy = mainHarness();
  busy.state.root = resolve('old-output-root');
  busy.state.cache = resolve('old-cache-root');
  busy.state.jobs = [{ status: 'running' }];
  await assert.rejects(busy.start(), /旧版后台仍有任务运行/);
  assert.equal(busy.state.shutdowns, 0);
});

function rendererHarness(writeSettings) {
  const nodes = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, { value: '', checked: false, disabled: false, textContent: '', dataset: {}, addEventListener() {}, reportValidity: () => true, classList: { add() {}, remove() {}, toggle() {} } }]));
  const original = { outputDir: resolve('original-output'), cacheDir: resolve('original-cache'), parallel: 2, deleteVideo: false, sampling: samplingPresets.balanced };
  nodes.get('outputDir').value = resolve('requested-output');
  nodes.get('cacheDir').value = resolve('requested-cache');
  nodes.get('parallel').value = '2';
  for (const field of samplingFields) nodes.get('sampling-' + field).value = String(samplingPresets.balanced[field]);
  const context = createContext({
    document: { getElementById: (id) => nodes.get(id), querySelectorAll: () => [] },
    window: { xjtu: { writeSettings, health: async () => ({ dependencies: { node: true } }) } }, samplingFields, samplingPresets, validateSampling, setTimeout() {},
  });
  runInContext(rendererSource, context);
  context.originalSettings = original;
  runInContext('settings = originalSettings', context);
  return { nodes, context, save: () => runInContext('saveSettings()', context) };
}

test('the renderer separates pending checks, real failures and stale responses', async () => {
  const { context, nodes } = rendererHarness();
  const refresh = () => runInContext('refreshServiceState()', context);
  const state = nodes.get('serviceState');
  const api = context.window.xjtu;
  context.setTimeout = (fn) => { context.poll = fn; };
  api.health = async () => ({ dependencyChecks: { node: 'ready', ffprobe: 'checking' } });
  await refresh();
  assert.equal(state.textContent, 'ffprobe 检测中');
  assert.equal(typeof context.poll, 'function');
  let resolveOld;
  api.health = () => new Promise((resolve) => { resolveOld = resolve; });
  const old = refresh();
  api.health = async () => ({ dependencyChecks: { ffprobe: 'timeout', python: 'missing', ffmpeg: 'failed' } });
  await refresh();
  assert.equal(state.textContent, 'ffprobe 检测超时、python 未找到、ffmpeg 检测失败');
  api.health = async () => ({ dependencyChecks: { node: 'ready', ffprobe: 'ready' } });
  await refresh();
  resolveOld({ dependencies: { ffprobe: false } });
  await old;
  assert.equal(state.textContent, '后台服务正常');
});

test('desktop renderer preserves saved settings and reports a failed save inline', async () => {
  const harness = rendererHarness(async () => { throw new Error('任务运行期间不能切换输出目录'); });
  await assert.rejects(harness.save(), /任务运行期间/);
  assert.equal(runInContext('settings.outputDir', harness.context), resolve('original-output'));
  assert.equal(runInContext('settings.cacheDir', harness.context), resolve('original-cache'));
  assert.match(harness.nodes.get('settingsHint').textContent, /保存失败/);
  assert.equal(harness.nodes.get('saveSettings').disabled, false);
});

test('desktop renderer reflects the normalized output path returned after saving', async () => {
  const harness = rendererHarness(async (incoming) => ({ ...incoming, outputDir: resolve('normalized-output') }));
  await harness.save();
  assert.equal(harness.nodes.get('outputDir').value, resolve('normalized-output'));
  assert.equal(runInContext('settings.outputDir', harness.context), resolve('normalized-output'));
  assert.equal(harness.nodes.get('cacheDir').value, resolve('requested-cache'));
  assert.match(harness.nodes.get('settingsHint').textContent, /设置已保存/);
  assert.equal(harness.nodes.get('saveSettings').disabled, false);
});

test('desktop shows frame extraction, OCR, and PDF export as distinct active stages', () => {
  const harness = rendererHarness(async (value) => value);
  for (const [stage, expected] of [['frames', '抽取视频帧'], ['ocr', 'OCR'], ['pdf', '生成 PDF']]) {
    harness.context.stageLesson = { status: 'processing', stages: { [stage]: 'running' } };
    assert.equal(runInContext('lessonStageText(stageLesson)', harness.context), expected);
    assert.equal(runInContext('lessonProgressText(stageLesson)', harness.context), '处理中');
  }
});

test('desktop names the failed lesson stage instead of hiding it in a generic badge', () => {
  const harness = rendererHarness(async (value) => value);
  for (const [stage, expected] of [['capture', '捕获视频'], ['frames', '抽取视频帧'], ['ocr', 'OCR'], ['pdf', '生成 PDF']]) {
    harness.context.stageLesson = { status: 'failed', stages: { [stage]: 'failed' } };
    assert.equal(runInContext('lessonStageText(stageLesson)', harness.context), `失败（${expected}）`);
  }
});

test('desktop replaces an idle backend that drives a different debugging port', async () => {
  const harness = mainHarness();
  harness.state.badPort = true;
  await harness.start();
  assert.equal(harness.state.shutdowns, 1);
  assert.equal(harness.state.badPort, false);
});

test('stable processing is opt-in and survives desktop settings reload', async () => {
  const harness = mainHarness();
  assert.equal((await harness.handlers.get('settings-read')()).strategy, 'legacy');
  for (const strategy of ['smart', 'full', 'legacy']) {
    assert.ok(html.includes(`option value="${strategy}"`));
    await harness.write({ strategy });
    assert.equal((await harness.handlers.get('settings-read')()).strategy, strategy);
  }
  await assert.rejects(harness.write({ strategy: 'other' }), /无效的画面处理策略/);
});
