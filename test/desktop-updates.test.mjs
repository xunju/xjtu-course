import test from 'node:test';
import assert from 'node:assert/strict';
import { checkForDesktopUpdate, compareVersions, trustedReleaseUrl } from '../desktop/updates.mjs';
import { compilerCandidates, innoArguments } from '../scripts/desktop-installer.mjs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const release = (overrides = {}) => ({ tag_name: 'v0.7.0', draft: false, prerelease: false,
  html_url: 'https://github.com/xunju/xjtu-course/releases/tag/v0.7.0',
  assets: [{ name: 'XJTU-Course-PDF-Setup-0.7.0.exe', digest: 'sha256:' + 'a'.repeat(64) }], ...overrides });
const fetchRelease = (value) => async () => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

test('desktop version comparisons include numeric prerelease identifiers', () => {
  assert.equal(compareVersions('v0.7.0', '0.6.5'), 1);
  assert.equal(compareVersions('0.7.0', '0.7.0'), 0);
  assert.equal(compareVersions('0.7.0-beta.10', '0.7.0-beta.2'), 1);
  assert.equal(compareVersions('0.7.0-rc.1', '0.7.0'), -1);
  assert.equal(compareVersions('0.7.0-1', '0.7.0-alpha'), -1);
  assert.throws(() => compareVersions('nightly', '0.7.0'), /版本号/);
});

test('desktop updates require a stable release with the exact Windows installer', async () => {
  const update = await checkForDesktopUpdate('0.6.5', { fetchImpl: fetchRelease(release()) });
  assert.equal(update.available, true);
  assert.equal(update.latestVersion, '0.7.0');
  assert.equal(update.sha256, 'a'.repeat(64));
  assert.match(update.releaseUrl, /^https:\/\/github.com\/xunju\/xjtu-course\/releases\/tag\//);
  for (const changes of [{ assets: [] }, { prerelease: true }, { draft: true }]) {
    assert.equal((await checkForDesktopUpdate('0.6.5', { fetchImpl: fetchRelease(release(changes)) })).available, false);
  }
  assert.equal((await checkForDesktopUpdate('0.7.0', { fetchImpl: fetchRelease(release()) })).available, false);
});

test('desktop updates accept the matching portable build', async () => {
  const name = 'XJTU-Course-PDF-0.7.0-portable.exe';
  const update = await checkForDesktopUpdate('0.6.8', { fetchImpl: fetchRelease(release({ assets: [{ name }] })) });
  assert.equal(update.available, true);
  assert.equal(update.installerName, name);
});

test('update checks handle missing releases, HTTP errors, and untrusted release links', async () => {
  assert.equal((await checkForDesktopUpdate('0.6.5', { fetchImpl: async () => new Response('', { status: 404 }) })).available, false);
  await assert.rejects(checkForDesktopUpdate('0.6.5', { fetchImpl: async () => new Response('', { status: 403 }) }), /HTTP 403/);
  await assert.rejects(checkForDesktopUpdate('0.6.5', { fetchImpl: fetchRelease(release({ html_url: 'https://example.com/setup.exe' })) }), /正式发布页/);
  for (const url of ['file:///E:/setup.exe', 'https://github.com.evil.test/xunju/xjtu-course/releases/tag/v1', 'https://github.com/other/repository/releases/tag/v1', 'https://user:password@github.com/xunju/xjtu-course/releases/tag/v1']) {
    assert.throws(() => trustedReleaseUrl(url));
  }
});

test('Inno build arguments preserve Unicode paths and use an explicit compiler', () => {
  const args = innoArguments({ version: '0.6.5', unpacked: '测试 构建/win-unpacked', output: 'dist', script: 'installer/XJTU-Course-PDF.iss' });
  assert.ok(args.includes('/DSourceDir=' + resolve('测试 构建/win-unpacked')));
  assert.ok(args.includes('/DAppVersion=0.6.5'));
  assert.equal(compilerCandidates({ INNO_SETUP_ISCC: 'custom-compiler.exe', PATH: '' })[0], 'custom-compiler.exe');
  assert.throws(() => innoArguments({ version: 'bad', unpacked: 'a', output: 'b', script: 'c' }));
});

test('Inno installs the complete Electron build without command-line or plugin setup', async () => {
  const script = await readFile(new URL('../installer/XJTU-Course-PDF.iss', import.meta.url), 'utf8');
  assert.match(script, /PrivilegesRequired=lowest/);
  assert.match(script, /Source: "\{#SourceDir\}\\\*"/);
  assert.match(script, /AppExeName "XJTU Course PDF\.exe"/);
  assert.match(script, /CloseApplications=no/);
  assert.match(script, /PrepareToInstall/);
  assert.doesNotMatch(script, /powershell\.exe|start-xjtu|install-xjtu|\.cmd|UninstallDelete/);
});

test('Windows release workflow restores a verified runtime and builds the actual desktop installer', async () => {
  const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.match(workflow, /run: npm ci\s/);
  assert.doesNotMatch(workflow, /npm ci --omit=dev|build-installer\.ps1.*-Version|release\/\*\.exe/);
  assert.match(workflow, /SHA-256 mismatch/);
  assert.match(workflow, /Unsafe runtime ZIP entry/);
  assert.match(workflow, /npm run verify-runtime/);
  assert.match(workflow, /npm run desktop:package/);
  assert.match(workflow, /dist\/XJTU-Course-PDF-Setup-\*\.exe/);
});
