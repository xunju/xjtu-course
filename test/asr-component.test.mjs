import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  asrConfigFromComponent,
  inspectAsrComponent,
  installAsrComponent,
  normalizeAsrComponentManifest,
  uninstallAsrComponent,
} from '../src/storyboard/asr-component.js';

// Fixtures target the machine running the tests; the default manifest
// platform (win32-x64) is covered by the unsupported-platform test below.
const HOST_PLATFORM = `${process.platform}-${process.arch}`;
const FOREIGN_PLATFORM = process.platform === 'win32' ? 'linux-x64' : 'win32-x64';

async function component(root, version = '1.0.0') {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'server.exe'), 'fake', 'utf8');
  await writeFile(join(root, 'asr-component.json'), JSON.stringify({
    format: 1, id: 'local-asr', version, platform: HOST_PLATFORM, baseUrl: 'http://127.0.0.1:8766/v1', model: 'sensevoice',
    start: ['server.exe', '--port', '8766'], files: ['server.exe'],
  }), 'utf8');
}

test('ASR component install is staged, inspectable, and configurable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xjtu-asr-'));
  try {
    const source = join(root, 'source'); const target = join(root, 'installed');
    await component(source);
    const result = await installAsrComponent(source, target);
    assert.equal(result.manifest.version, '1.0.0');
    const status = await inspectAsrComponent(target);
    assert.equal(status.ready, true);
    assert.deepEqual(asrConfigFromComponent(target, status.manifest).manage.start.slice(1), ['--port', '8766']);
    assert.match(asrConfigFromComponent(target, status.manifest).manage.start[0], /server\.exe$/i);
    assert.equal(asrConfigFromComponent(target, status.manifest).manage.cwd, target);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('ASR component upgrade preserves the previous package as a backup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xjtu-asr-'));
  try {
    const source1 = join(root, 'source1'); const source2 = join(root, 'source2'); const target = join(root, 'installed');
    await component(source1, '1.0.0'); await component(source2, '1.1.0');
    await installAsrComponent(source1, target);
    const result = await installAsrComponent(source2, target);
    assert.equal((await inspectAsrComponent(target)).manifest.version, '1.1.0');
    assert.ok(result.backup);
    assert.equal((await inspectAsrComponent(result.backup)).manifest.version, '1.0.0');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('ASR component uninstall is recoverable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xjtu-asr-'));
  try {
    const source = join(root, 'source'); const target = join(root, 'installed');
    await component(source); await installAsrComponent(source, target);
    const result = await uninstallAsrComponent(target);
    assert.equal(result.removed, true);
    assert.equal((await inspectAsrComponent(target)).installed, false);
    assert.equal((await inspectAsrComponent(result.backup)).ready, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('ASR component rejects unsupported platforms and path traversal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xjtu-asr-'));
  try {
    await writeFile(join(root, 'asr-component.json'), JSON.stringify({
      format: 1, id: 'local-asr', version: '1.0.0', platform: FOREIGN_PLATFORM,
      baseUrl: 'http://127.0.0.1:8766/v1', model: 'sensevoice', start: ['server.exe'],
    }), 'utf8');
    const status = await inspectAsrComponent(root);
    assert.equal(status.status, 'unsupported-platform');
  } finally { await rm(root, { recursive: true, force: true }); }
  assert.throws(() => normalizeAsrComponentManifest({
    format: 1, id: 'local-asr', version: '1.0.0', platform: 'any',
    baseUrl: 'http://127.0.0.1:8766/v1', model: 'sensevoice', start: ['..\\server.exe'],
  }), /组件目录内|越过组件目录/);
});

test('ASR component keeps only the newest recoverable copy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xjtu-asr-'));
  try {
    const target = join(root, 'installed');
    for (const version of ['1.0.0', '1.1.0', '1.2.0']) { const source = join(root, `source-${version}`); await component(source, version); await installAsrComponent(source, target); }
    let copies = (await readdir(root)).filter((name) => name.startsWith('installed.'));
    assert.equal(copies.length, 1, `expected one backup, got ${copies.join(', ')}`);
    assert.equal((await inspectAsrComponent(join(root, copies[0]))).manifest.version, '1.1.0');
    const removed = await uninstallAsrComponent(target);
    copies = (await readdir(root)).filter((name) => name.startsWith('installed.'));
    assert.deepEqual(copies.map((name) => join(root, name)), [removed.backup]);
    assert.equal((await inspectAsrComponent(removed.backup)).manifest.version, '1.2.0');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('uninstall releases only a component-owned asr.json', async () => {
  const { releaseComponentAsrConfig, isComponentOwnedAsrConfig } = await import('../src/storyboard/asr-component.js');
  const root = join(tmpdir(), 'xjtu-asr-owned');
  const owned = { enabled: true, baseUrl: 'http://127.0.0.1:8766/v1', model: 'sensevoice', language: 'zh', manage: { start: [join(root, 'server.exe')], cwd: root }, fallback: { baseUrl: 'https://asr.example/v1' } };
  assert.equal(isComponentOwnedAsrConfig(owned, root), true);
  assert.deepEqual(releaseComponentAsrConfig(owned, root), { enabled: true, language: 'zh', fallback: { baseUrl: 'https://asr.example/v1' } });
  assert.equal(releaseComponentAsrConfig({ baseUrl: 'https://my-asr.example/v1' }, root), null);
});
