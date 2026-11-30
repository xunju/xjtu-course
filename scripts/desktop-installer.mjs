import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

export function compilerCandidates(env = process.env) {
  return [env.INNO_SETUP_ISCC, env.INNO_SETUP_DIR && join(env.INNO_SETUP_DIR, 'ISCC.exe'),
    'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe', 'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
    ...(env.PATH || '').split(delimiter).filter(Boolean).map((dir) => join(dir, 'ISCC.exe'))].filter(Boolean);
}

export function innoArguments({ version, unpacked, output, script }) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error('Invalid desktop installer version');
  for (const value of [unpacked, output, script]) if (!value || /["\r\n]/.test(value)) throw new Error('Invalid installer path');
  return ['/Qp', '/DAppVersion=' + version, '/DSourceDir=' + resolve(unpacked), '/DOutputDir=' + resolve(output), resolve(script)];
}

function run(command, args) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('close', (code, signal) => code === 0 ? resolveRun() : reject(new Error(command + ' exited ' + (code ?? signal))));
  });
}

export async function buildDesktopInstaller() {
  if (process.platform !== 'win32') throw new Error('Windows installer must be built on Windows');
  const compiler = compilerCandidates().find((candidate) => existsSync(candidate));
  if (!compiler) throw new Error('找不到 Inno Setup 6 的 ISCC.exe，请安装编译器或设置 INNO_SETUP_ISCC；不会自动回退成其他安装器');
  const metadata = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  // Keep installer rebuilds away from the live win-unpacked application.
  const buildDirectory = join(root, 'dist', 'inno-build');
  const output = join(root, 'dist');
  const unpacked = join(buildDirectory, 'win-unpacked');
  const script = join(root, 'installer', 'XJTU-Course-PDF.iss');
  const compilerArgs = innoArguments({ version: metadata.version, unpacked, output, script });
  await mkdir(output, { recursive: true });
  await run(process.execPath, ['scripts/desktop-package.mjs', '--win', '--x64', '--dir', '--publish', 'never', '--config.directories.output=' + buildDirectory]);
  for (const file of ['XJTU Course PDF.exe', 'resources/app/desktop/main.mjs', 'resources/runtime/node.exe']) {
    if (!existsSync(join(unpacked, file))) throw new Error('Incomplete packaged app: ' + file);
  }
  await run(compiler, compilerArgs);
  const artifact = join(output, 'XJTU-Course-PDF-Setup-' + metadata.version + '.exe');
  if (!existsSync(artifact)) throw new Error('Inno Setup returned without producing the installer');
  console.log('Inno Setup installer ready: ' + artifact);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildDesktopInstaller().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
