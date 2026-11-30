import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asrAssetName, downloadFile, extractZip, findAsrAsset, findComponentRoot } from '../desktop/asr-package.mjs';
import { testAsr } from '../src/storyboard/asr-selftest.js';
import { doctorAsr } from '../src/storyboard/asr-doctor.js';
import { inspectAsrComponent, installAsrComponent } from '../src/storyboard/asr-component.js';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
const hasFfmpeg = spawnSync(process.env.FFMPEG || 'ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

async function component(dir, version = '1.0.0') {
  await mkdir(join(dir, 'models'), { recursive: true });
  await writeFile(join(dir, 'server.exe'), 'fake');
  await writeFile(join(dir, 'models', 'm.onnx'), 'model');
  await writeFile(join(dir, 'asr-component.json'), JSON.stringify({ format: 1, id: 'sensevoice-local', version, platform: 'any', baseUrl: 'http://127.0.0.1:8766/v1', model: 'sensevoice-int8', start: ['server.exe'], files: ['server.exe', 'models/m.onnx'] }));
}

test('release asset lookup only accepts the published component zip from GitHub', () => {
  assert.equal(asrAssetName({ id: 'sensevoice-local', version: '1.0.0', platform: 'win32-x64' }), 'XJTU-Course-PDF-ASR-sensevoice-local-1.0.0-win32-x64.zip');
  const release = { assets: [
    { name: 'XJTU-Course-PDF-Setup-0.6.7.exe', browser_download_url: 'https://github.com/a/b/releases/download/v/x.exe' },
    { name: 'XJTU-Course-PDF-ASR-sensevoice-local-1.0.0-win32-x64.zip', size: 10, digest: 'sha256:' + 'a'.repeat(64), browser_download_url: 'https://github.com/a/b/releases/download/v/asr.zip' },
    { name: 'XJTU-Course-PDF-ASR-evil-9.0.0-win32-x64.zip', browser_download_url: 'https://evil.example/asr.zip' },
  ] };
  assert.deepEqual(findAsrAsset(release), { name: 'XJTU-Course-PDF-ASR-sensevoice-local-1.0.0-win32-x64.zip', url: 'https://github.com/a/b/releases/download/v/asr.zip', size: 10, sha256: 'a'.repeat(64) });
  assert.equal(findAsrAsset({ assets: [] }), null);
});

test('component zip packs, extracts and installs from a nested folder', { skip: !hasPython && 'python unavailable' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'asr-dist-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await component(join(dir, 'built'));
  const packed = spawnSync(process.execPath, ['scripts/pack-asr-component.mjs', '--source', join(dir, 'built'), '--out', join(dir, 'dist')], { cwd: root, encoding: 'utf8' });
  assert.equal(packed.status, 0, packed.stderr);
  const zip = join(dir, 'dist', 'XJTU-Course-PDF-ASR-sensevoice-local-1.0.0-any.zip');
  const digest = createHash('sha256').update(await readFile(zip)).digest('hex');
  assert.match(await readFile(`${zip}.sha256`, 'utf8'), new RegExp(`^${digest}  `));
  // A zip that wraps the component in one folder is also accepted.
  const nested = join(dir, 'nested'); await mkdir(join(nested, 'inner'), { recursive: true });
  await extractZip(zip, join(nested, 'inner'), { platform: 'linux' });
  const located = await findComponentRoot(nested);
  assert.equal(located, join(nested, 'inner'));
  await installAsrComponent(located, join(dir, 'installed'));
  assert.equal((await inspectAsrComponent(join(dir, 'installed'))).ready, true);
  const empty = join(dir, 'empty'); await mkdir(empty);
  await assert.rejects(findComponentRoot(empty), /不是 XJTU Course PDF 的本地 ASR 组件包/);
});

test('component download streams to disk and rejects a checksum mismatch', async (t) => {
  const payload = Buffer.alloc(300_000, 7);
  const server = createServer((req, res) => { res.writeHead(200, { 'content-length': payload.length }); res.end(payload); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = await mkdtemp(join(tmpdir(), 'asr-dl-'));
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.address().port}/asr.zip`;
  const progress = [];
  const good = createHash('sha256').update(payload).digest('hex');
  const result = await downloadFile(url, join(dir, 'a.zip'), { expectedSha256: good, onProgress: (p) => progress.push(p) });
  assert.equal(result.bytes, payload.length);
  assert.equal(progress.at(-1).done, true);
  await assert.rejects(downloadFile(url, join(dir, 'b.zip'), { expectedSha256: '0'.repeat(64) }), /校验失败/);
  assert.deepEqual((await readdir(dir)).sort(), ['a.zip']);
});

test('doctor treats a stopped on-demand local service as healthy', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'asr-doc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'server.exe'), 'x');
  const report = await doctorAsr({ config: { enabled: true, baseUrl: 'http://127.0.0.1:9/v1', model: 'm', source: 'file', manage: { start: [join(dir, 'server.exe')], cwd: dir } }, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  const endpoint = report.components.find((item) => item.id === 'endpoint');
  assert.equal(endpoint.status, 'ok');
  assert.equal(endpoint.onDemand, true);
  assert.equal(report.ok, true);
  const manual = await doctorAsr({ config: { enabled: true, baseUrl: 'http://127.0.0.1:9/v1', model: 'm', source: 'file' }, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.equal(manual.components.find((item) => item.id === 'endpoint').status, 'error');
});

test('ASR self test starts the on-demand service, transcribes a clip and reports failures plainly', { skip: !hasFfmpeg && 'ffmpeg unavailable' }, async () => {
  const config = { enabled: true, baseUrl: 'http://127.0.0.1:9/v1', model: 'sensevoice-int8', language: 'zh', source: 'file', manage: { start: ['server.exe'] } };
  const calls = [];
  const ok = await testAsr({ config, ensure: async () => { calls.push('ensure'); return { owned: false, started: true }; }, transcribeImpl: async ({ input }) => { calls.push(input.endsWith('.wav') ? 'wav' : input); return { segments: [], model: 'sensevoice-int8' }; } });
  assert.equal(ok.ok, true);
  assert.equal(ok.startedService, true);
  assert.deepEqual(calls, ['ensure', 'wav']);
  const down = await testAsr({ config, ensure: async () => ({ owned: false, started: false }), transcribeImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.equal(down.ok, false);
  assert.match(down.error, /无法连接本地 ASR 服务/);
  assert.match((await testAsr({ config: { ...config, enabled: false } })).error, /已在配置中关闭/);
  assert.match((await testAsr({ config: { enabled: true, baseUrl: 'https://cloud.example/v1', model: 'm' } })).error, /缺少 API Key/);
});
