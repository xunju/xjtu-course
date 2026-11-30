#!/usr/bin/env node

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import {
  ASR_COMPONENT_MANIFEST,
  asrConfigFromComponent,
  formatAsrComponentStatus,
  inspectAsrComponent,
  installAsrComponent,
  readAsrComponentManifest,
  uninstallAsrComponent,
} from '../src/storyboard/asr-component.js';

const args = process.argv.slice(2);
const value = (flag, fallback = null) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : fallback; };
const target = resolve(value('--target', join(homedir(), '.dsh', 'asr-component')));
const command = args.find((arg) => !arg.startsWith('-')) || 'status';

if (command === 'status') {
  const report = await inspectAsrComponent(target);
  console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : formatAsrComponentStatus(report));
} else if (command === 'install' || command === 'upgrade') {
  const source = value('--source');
  if (!source) throw new Error(`usage: asr-component ${command} --source <组件目录> [--target <安装目录>]`);
  const result = await installAsrComponent(source, target);
  console.log(JSON.stringify(result, null, 2));
} else if (command === 'uninstall') {
  const result = await uninstallAsrComponent(target);
  console.log(JSON.stringify(result, null, 2));
} else if (command === 'config') {
  const status = await inspectAsrComponent(target);
  if (!status.ready) throw new Error(formatAsrComponentStatus(status));
  const configPath = resolve(value('--out', join(homedir(), '.dsh', 'asr.json')));
  await mkdir(resolve(configPath, '..'), { recursive: true });
  await writeFile(configPath, JSON.stringify(asrConfigFromComponent(target, status.manifest), null, 2), 'utf8');
  console.log(`已写入 ${configPath}`);
} else if (command === 'manifest') {
  const manifest = await readAsrComponentManifest(target);
  console.log(JSON.stringify({ file: resolve(target, ASR_COMPONENT_MANIFEST), manifest }, null, 2));
} else {
  throw new Error('命令必须是 status、install、upgrade、config、manifest 或 uninstall');
}
