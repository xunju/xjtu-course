/** Explicit legacy NSIS build; the default installer now uses Inno Setup. */
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const packageJson = JSON.parse(await (await import('node:fs/promises')).readFile(join(root, 'package.json'), 'utf8'));
const dist = join(root, 'dist');
const unpacked = join(dist, 'win-unpacked');
const artifact = join(dist, `XJTU-Course-PDF-Setup-${packageJson.version}.exe`);
const nsisCandidates = [process.env.NSIS_DIR, 'C:\\Program Files (x86)\\NSIS', 'C:\\Program Files\\NSIS'].filter(Boolean);
const nsisDir = nsisCandidates.find((candidate) => existsSync(join(candidate, 'makensis.exe')) || existsSync(join(candidate, 'Bin', 'makensis.exe')));
if (!nsisDir) throw new Error('找不到 makensis.exe；请安装 NSIS 3.x，或设置 NSIS_DIR');
const makensis = existsSync(join(nsisDir, 'makensis.exe')) ? join(nsisDir, 'makensis.exe') : join(nsisDir, 'Bin', 'makensis.exe');

function run(command, args, options = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit', windowsHide: true, ...options });
    child.once('error', reject);
    child.once('close', (code, signal) => code === 0 ? resolveRun() : reject(new Error(`${command} exited ${code ?? signal}`)));
  });
}

if (!process.argv.includes('--skip-package')) {
  await run(process.execPath, ['scripts/desktop-package.mjs', '--win', '--x64', '--dir', '--publish', 'never']);
}
if (!existsSync(join(unpacked, 'XJTU Course PDF.exe')) || !existsSync(join(unpacked, 'resources', 'app', 'desktop', 'main.mjs'))) {
  throw new Error('缺少可用的 win-unpacked 构建目录；请先运行不带 --skip-package 的打包命令');
}
if (process.argv.includes('--skip-package')) {
  const appRoot = join(unpacked, 'resources', 'app');
  for (const directory of ['desktop', 'bin', 'src', 'lib', 'extension', 'docs', 'THIRD_PARTY_LICENSES']) {
    await cp(join(root, directory), join(appRoot, directory), { recursive: true, force: true });
  }
  await copyFile(join(root, 'package.json'), join(appRoot, 'package.json'));
}
// Keep third-party notices in the installer even when an offline rebuild uses
// an already prepared win-unpacked directory.
const noticesSource = join(root, 'THIRD_PARTY_LICENSES');
const noticesTarget = join(unpacked, 'resources', 'app', 'THIRD_PARTY_LICENSES');
await mkdir(noticesTarget, { recursive: true });
for (const name of ['README.md', 'dsh-video-storyboard-Apache-2.0.txt', 'XJTU-PPT-Capture-Extension-MIT.txt']) {
  await copyFile(join(noticesSource, name), join(noticesTarget, name));
}
await cp(join(root, 'docs'), join(unpacked, 'resources', 'app', 'docs'), { recursive: true, force: true });
const tempRoot = join(tmpdir(), `xjtu-course-pdf-${process.pid}`);
const tempScript = join(tempRoot, 'installer.nsi');
const tempArtifact = join(tempRoot, `XJTU-Course-PDF-Setup-${packageJson.version}.exe`);
await rm(tempRoot, { recursive: true, force: true });
await mkdir(tempRoot, { recursive: true });
const outputName = `XJTU-Course-PDF-Setup-${packageJson.version}.exe`;
const sourceGlob = `${unpacked}\\*.*`;
const script = `!include \"MUI2.nsh\"\n\n!define APP_NAME \"XJTU Course PDF\"\n\nName \"${'${APP_NAME}'}\"\nOutFile \"${outputName}\"\nInstallDir \"$LOCALAPPDATA\\Programs\\XJTU Course PDF\"\nRequestExecutionLevel user\nShowInstDetails show\n\n!insertmacro MUI_PAGE_WELCOME\n!insertmacro MUI_PAGE_DIRECTORY\n!insertmacro MUI_PAGE_INSTFILES\n!insertmacro MUI_PAGE_FINISH\n!insertmacro MUI_UNPAGE_CONFIRM\n!insertmacro MUI_UNPAGE_INSTFILES\n\n!insertmacro MUI_LANGUAGE \"English\"\n\nSection \"Install\"\n  SetOutPath \"$INSTDIR\"\n  File /r \"${sourceGlob}\"\n  CreateShortcut \"$DESKTOP\\XJTU Course PDF.lnk\" \"$INSTDIR\\XJTU Course PDF.exe\"\n  WriteUninstaller \"$INSTDIR\\Uninstall.exe\"\nSectionEnd\n\nSection \"Uninstall\"\n  Delete \"$DESKTOP\\XJTU Course PDF.lnk\"\n  RMDir /r \"$INSTDIR\"\nSectionEnd\n`;
await writeFile(tempScript, `\ufeff${script}`, 'utf8');
try {
  await run(makensis, ['/V2', tempScript], { cwd: tempRoot });
  await copyFile(tempArtifact, artifact);
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
console.log(`installer ready: ${artifact}`);
