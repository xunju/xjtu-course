#!/usr/bin/env node
/**
 * Pack a built local ASR component into the zip that is published on the
 * release page next to XJTU-Course-PDF-Setup-<version>.exe.
 *
 *   npm run asr:component:sensevoice      # builds .tmp/xjtu-local-asr
 *   npm run asr:component:pack            # -> dist/XJTU-Course-PDF-ASR-<id>-<ver>-<platform>.zip
 *
 * Upload the zip (and the .sha256 file) as assets of the same GitHub release;
 * the desktop "在线下载并安装" button finds it by name.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectAsrComponent } from '../src/storyboard/asr-component.js';
import { asrAssetName } from '../desktop/asr-package.mjs';

const repo = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const value = (flag, fallback) => { const index = args.indexOf(flag); return index >= 0 && args[index + 1] ? args[index + 1] : fallback; };
const source = resolve(value('--source', join(repo, '.tmp', 'xjtu-local-asr')));
const out = resolve(value('--out', join(repo, 'dist')));

const status = await inspectAsrComponent(source);
// A Windows component cannot be "ready" on another OS; only completeness matters here.
if (!status.installed || (status.missing || []).length || (!status.ready && status.status !== 'unsupported-platform')) {
  throw new Error(`组件不完整，不能打包：${status.error || (status.missing || []).join('、') || status.status}`);
}
const name = asrAssetName(status.manifest);
const target = join(out, name);
await mkdir(out, { recursive: true });
await rm(target, { force: true });

const zipped = process.platform === 'win32'
  ? spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-a', '-c', '-f', target, '-C', source, '.'], { stdio: 'inherit', windowsHide: true })
  : spawnSync('python3', ['-c', 'import shutil,sys; shutil.make_archive(sys.argv[1][:-4], "zip", sys.argv[2])', target, source], { stdio: 'inherit' });
if (zipped.status !== 0) throw new Error('压缩组件失败');

const hash = createHash('sha256');
for await (const chunk of createReadStream(target)) hash.update(chunk);
const digest = hash.digest('hex');
await writeFile(`${target}.sha256`, `${digest}  ${name}\n`, 'utf8');
console.log(JSON.stringify({ zip: target, sha256: digest, component: `${status.manifest.id} ${status.manifest.version}` }, null, 2));
