#!/usr/bin/env node

/**
 * Build a self-contained local ASR component directory.
 *
 * The repository deliberately does not download an ASR model.  A release
 * machine supplies a prepared sherpa/FunASR directory, then this command
 * validates the manifest, copies it atomically, and records the exact build
 * metadata that was shipped.
 */

import { cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import {
  ASR_COMPONENT_MANIFEST,
  inspectAsrComponent,
} from '../src/storyboard/asr-component.js';

const args = process.argv.slice(2);
const value = (flag, fallback = null) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : fallback;
};

const source = value('--source');
const out = value('--out');
const force = args.includes('--force');

if (!source || !out) {
  throw new Error('用法：node scripts/build-asr-component.mjs --source <组件目录> --out <输出目录> [--force]');
}

const sourceRoot = resolve(source);
const outputRoot = resolve(out);
if (sourceRoot === outputRoot || outputRoot.startsWith(`${sourceRoot}\\`) || outputRoot.startsWith(`${sourceRoot}/`)) {
  throw new Error('输出目录不能位于组件源目录内');
}

const status = await inspectAsrComponent(sourceRoot);
if (!status.ready) throw new Error(`组件源目录不可发布：${status.error || (status.missing || []).join('、')}`);

if (!force) {
  try {
    await stat(outputRoot);
    throw new Error(`输出目录已存在：${outputRoot}（如需覆盖请加 --force）`);
  } catch (error) {
    if (error?.message?.startsWith('输出目录已存在')) throw error;
  }
}

await mkdir(dirname(outputRoot), { recursive: true });
const staging = `${outputRoot}.staging-${randomUUID()}`;
try {
  await cp(sourceRoot, staging, { recursive: true, force: true });
  const staged = await inspectAsrComponent(staging);
  if (!staged.ready) throw new Error(`复制后的组件校验失败：${staged.error || (staged.missing || []).join('、')}`);

  const build = {
    format: 1,
    builtAt: new Date().toISOString(),
    platform: staged.manifest.platform,
    component: staged.manifest,
    sourceManifest: `${ASR_COMPONENT_MANIFEST}`,
  };
  await writeFile(resolve(staging, 'ASR-COMPONENT-BUILD.json'), `${JSON.stringify(build, null, 2)}\n`, 'utf8');

  if (force) await rm(outputRoot, { recursive: true, force: true });
  await rename(staging, outputRoot);
  console.log(JSON.stringify({ out: outputRoot, manifest: staged.manifest, metadata: resolve(outputRoot, 'ASR-COMPONENT-BUILD.json') }, null, 2));
} catch (error) {
  await rm(staging, { recursive: true, force: true }).catch(() => {});
  throw error;
}
