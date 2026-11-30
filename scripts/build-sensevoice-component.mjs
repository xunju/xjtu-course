#!/usr/bin/env node

/** Build the optional Windows SenseVoice ASR component from a Windows Sherpa-ONNX installation. */

import { createHash } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const run = promisify(execFile);
const args = process.argv.slice(2);
const value = (flag, fallback = '') => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] ?? fallback : fallback;
};
const source = value('--source') ? resolve(value('--source')) : null;
const defaultPackageRoot = source ? join(source, 'resources', 'app.asar.unpacked', 'dsh') : join(repo, '.tmp', 'asr-vendor');
let packageRoot = resolve(value('--package-root', defaultPackageRoot));
const licenses = value('--licenses') ? resolve(value('--licenses')) : null;
const out = resolve(value('--out', join(repo, '.tmp', 'xjtu-local-asr')));
const modelCache = resolve(value('--model-cache', join(repo, '.tmp', 'sensevoice-model-cache')));
const force = args.includes('--force');
const skipDownload = args.includes('--skip-download');

const assets = [
  {
    name: 'model.int8.onnx',
    path: 'models/model.int8.onnx',
    bytes: 239233841,
    sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
    urls: [
      'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/model.int8.onnx',
      'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/model.int8.onnx',
    ],
  },
  {
    name: 'tokens.txt',
    path: 'models/tokens.txt',
    bytes: 315894,
    sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
    urls: [
      'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/tokens.txt',
      'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/tokens.txt',
    ],
  },
  {
    name: 'silero_vad.onnx',
    path: 'models/silero_vad.onnx',
    bytes: 1807522,
    sha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28',
    urls: [
      'https://hf-mirror.com/csukuangfj/vad/resolve/fba88cd2e921609e7675c3aaf51e0b9b295da4bc/silero_vad.onnx',
      'https://huggingface.co/csukuangfj/vad/resolve/fba88cd2e921609e7675c3aaf51e0b9b295da4bc/silero_vad.onnx',
    ],
  },
];

async function exists(path) { try { await access(path); return true; } catch { return false; } }

async function sha256(path) {
  const hash = createHash('sha256');
  const file = await import('node:fs');
  for await (const chunk of file.createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function verifyAsset(path, asset) {
  if (!(await exists(path))) return false;
  const info = await stat(path);
  if (info.size !== asset.bytes) return false;
  return (await sha256(path)) === asset.sha256;
}

async function downloadAsset(asset, target) {
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.download-${process.pid}`;
  let lastError = null;
  for (const url of asset.urls) {
    try {
      // The Windows runtime used for packaging may not inherit the desktop
      // proxy settings that Node fetch needs. curl follows the same proxy and
      // mirror configuration as the user's shell, and streams large ONNX files
      // without buffering them in memory.
      await run('curl.exe', ['-L', '--fail', '--retry', '3', '--retry-delay', '2', '--connect-timeout', '20', '--output', temporary, url], { timeout: 30 * 60 * 1000, windowsHide: true });
      if (!(await verifyAsset(temporary, asset))) throw new Error('SHA-256 or size mismatch');
      await cp(temporary, target, { force: true });
      await rm(temporary, { force: true });
      return;
    } catch (error) {
      lastError = error;
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
  throw new Error(`无法下载 ${asset.name}：${String(lastError?.message ?? lastError)}`);
}

async function prepareAsset(asset) {
  const cached = join(modelCache, asset.name);
  if (!(await verifyAsset(cached, asset))) {
    if (skipDownload) throw new Error(`模型缓存缺失或校验失败：${cached}`);
    console.log(`下载 ${asset.name}（约 ${(asset.bytes / 1048576).toFixed(1)} MB）`);
    await downloadAsset(asset, cached);
  }
  if (!(await verifyAsset(cached, asset))) throw new Error(`模型缓存校验失败：${cached}`);
  const target = resolve(out, asset.path);
  await mkdir(dirname(target), { recursive: true });
  await cp(cached, target, { force: true });
}

async function copyRequired() {
  const node = source ? join(source, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe') : process.execPath;
  const nativeRoot = source ? join(source, 'resources', 'app.asar.unpacked', 'dsh') : packageRoot;
  const native = join(nativeRoot, 'node_modules', 'sherpa-onnx-win-x64');
  const jsRoot = join(packageRoot, 'node_modules', 'sherpa-onnx-node');
  for (const path of [node, native, jsRoot]) if (!(await exists(path))) throw new Error(`找不到 Windows ASR 运行时文件：${path}。请按 ASR 构建文档安装 Sherpa-ONNX。`);
  await mkdir(out, { recursive: true });
  await cp(node, join(out, 'node.exe'), { force: true });
  await cp(jsRoot, join(out, 'node_modules', 'sherpa-onnx-node'), { recursive: true, force: true });
  await cp(native, join(out, 'node_modules', 'sherpa-onnx-win-x64'), { recursive: true, force: true });
  await cp(join(repo, 'scripts', 'local-sensevoice-server.mjs'), join(out, 'local-sensevoice-server.mjs'), { force: true });
  if (licenses) await cp(licenses, join(out, 'licenses'), { recursive: true });
}

async function ensurePackageRoot() {
  if (await exists(join(packageRoot, 'node_modules', 'sherpa-onnx-node'))) return null;
  if (!source) throw new Error(`找不到 sherpa-onnx-node：${packageRoot}。请按 ASR 构建文档安装依赖。`);
  const asar = join(source, 'resources', 'app.asar');
  if (!(await exists(asar))) throw new Error(`找不到 SenseVoice Node 包或 app.asar：${packageRoot}`);
  const extracted = await mkdtemp(join(repo, '.tmp', 'deepseek-asar-'));
  const npxCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  await run(process.execPath, [npxCli, '--yes', '@electron/asar', 'extract', asar, extracted], { timeout: 10 * 60 * 1000, windowsHide: true });
  packageRoot = join(extracted, 'dsh');
  if (!(await exists(join(packageRoot, 'node_modules', 'sherpa-onnx-node')))) throw new Error(`app.asar 中没有 sherpa-onnx-node：${packageRoot}`);
  return extracted;
}

if ((await exists(out)) && !force) throw new Error(`输出目录已存在：${out}；需要覆盖时加 --force`);
if (force) await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const extractedPackageRoot = await ensurePackageRoot();
await copyRequired();
for (const asset of assets) await prepareAsset(asset);

await writeFile(join(out, 'THIRD-PARTY-NOTICES.txt'), `SenseVoiceSmall / FunAudioLLM (FunASR, Alibaba Group), FunASR Model Open Source License 1.1.
Original: https://huggingface.co/FunAudioLLM/SenseVoiceSmall
ONNX conversion: https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17
Sherpa-ONNX (k2-fsa), Apache License 2.0: https://github.com/k2-fsa/sherpa-onnx
ONNX Runtime (Microsoft), MIT: https://github.com/microsoft/onnxruntime
Silero VAD (Silero Team), MIT: https://github.com/snakers4/silero-vad
Node.js contributors: https://github.com/nodejs/node/blob/${process.version}/LICENSE
`, 'utf8');

const manifest = {
  format: 1,
  id: 'sensevoice-local',
  version: '1.0.1',
  platform: 'win32-x64',
  baseUrl: 'http://127.0.0.1:8766/v1',
  model: 'sensevoice-int8',
  language: 'zh',
  start: [
    'node.exe', 'local-sensevoice-server.mjs',
    '--model', 'models/model.int8.onnx',
    '--tokens', 'models/tokens.txt',
    '--vad', 'models/silero_vad.onnx',
    '--port', '8766',
    '--model-name', 'sensevoice-int8',
  ],
  files: [
    'node.exe',
    'local-sensevoice-server.mjs',
    'node_modules/sherpa-onnx-node',
    'node_modules/sherpa-onnx-win-x64',
    'node_modules/sherpa-onnx-win-x64/onnxruntime.dll',
    'node_modules/sherpa-onnx-win-x64/onnxruntime_providers_shared.dll',
    'node_modules/sherpa-onnx-win-x64/sherpa-onnx-c-api.dll',
    'node_modules/sherpa-onnx-win-x64/sherpa-onnx.node',
    ...assets.map((asset) => asset.path),
  ],
  assets: assets.map(({ name, bytes, sha256, urls }) => ({ name, bytes, sha256, url: urls[0] })),
};
await writeFile(join(out, 'asr-component.json'), JSON.stringify(manifest, null, 2), 'utf8');
await writeFile(join(out, 'ASR-COMPONENT-BUILD.json'), JSON.stringify({ format: 1, builtAt: new Date().toISOString(), assets: manifest.assets }, null, 2), 'utf8');
console.log(JSON.stringify({ out, manifest, sizeBytes: (await stat(join(out, 'models', 'model.int8.onnx'))).size }, null, 2));
if (extractedPackageRoot) await rm(extractedPackageRoot, { recursive: true, force: true }).catch(() => {});

