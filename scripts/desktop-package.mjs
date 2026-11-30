import { copyFile, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { path7za } from '7zip-bin';

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const rceditRoot = dirname(dirname(require.resolve('rcedit')));
const rceditSource = join(rceditRoot, 'bin');
const rceditTemp = join(tmpdir(), `xjtu-rcedit-${process.pid}`);
const builder = require.resolve('electron-builder/cli.js');

await mkdir(rceditTemp, { recursive: true });
await copyFile(join(rceditSource, process.arch === 'x64' ? 'rcedit-x64.exe' : 'rcedit.exe'), join(rceditTemp, 'rcedit-x64.exe'));
await copyFile(join(rceditSource, 'rcedit.exe'), join(rceditTemp, 'rcedit-x86.exe'));
await copyFile(join(rceditSource, 'rcedit.exe'), join(rceditTemp, 'rcedit-ia32.exe'));

try {
  const child = spawn(process.execPath, [builder, ...process.argv.slice(2)], {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, ELECTRON_BUILDER_7ZIP_PATH: path7za, ELECTRON_BUILDER_RCEDIT_PATH: rceditTemp },
  });
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (exitCode, signal) => resolve(exitCode ?? (signal ? 1 : 0)));
  });
  process.exitCode = code;
} finally {
  await rm(rceditTemp, { recursive: true, force: true });
}
