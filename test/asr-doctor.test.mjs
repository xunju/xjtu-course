import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ASR_COMPONENT_MANIFEST,
  asrComponentManifest,
  doctorAsr,
  formatAsrDoctor,
} from '../src/storyboard/asr-doctor.js';

test('ASR manifest: exposes a stable standalone component list', () => {
  const manifest = asrComponentManifest();
  assert.deepEqual(manifest.map((item) => item.id), ['client', 'config', 'endpoint', 'model', 'launcher']);
  assert.equal(manifest.find((item) => item.id === 'client').required, true);
  assert.equal(manifest.find((item) => item.id === 'launcher').required, false);
  assert.notEqual(manifest, ASR_COMPONENT_MANIFEST, 'consumer gets a copy');
});

test('doctorAsr: local endpoint reachable without exposing a key', async () => {
  const calls = [];
  const report = await doctorAsr({
    config: {
      enabled: true,
      baseUrl: 'http://127.0.0.1:8123/v1',
      model: 'paraformer-zh',
      language: 'zh',
      source: 'file',
      fileKey: 'super-secret',
      manage: { start: 'python server.py' },
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return url.endsWith('/health') ? { ok: true, status: 200 } : { ok: false, status: 404 };
    },
  });
  assert.equal(report.ok, true);
  assert.equal(report.mode, 'local');
  assert.equal(report.components.find((x) => x.id === 'endpoint').status, 'ok');
  assert.equal(report.components.find((x) => x.id === 'launcher').status, 'ok');
  assert.ok(calls[0].url.endsWith('/health'));
  assert.equal(JSON.stringify(report).includes('super-secret'), false);
});

test('doctorAsr: cloud endpoint without key is a hard failure and does not probe', async () => {
  let calls = 0;
  const report = await doctorAsr({
    config: {
      enabled: true,
      baseUrl: 'https://api.example.test/v1',
      model: 'cloud-model',
      source: 'file',
    },
    fetchImpl: async () => { calls += 1; return { ok: true, status: 200 }; },
  });
  assert.equal(report.ok, false);
  assert.equal(calls, 0);
  const endpoint = report.components.find((x) => x.id === 'endpoint');
  assert.equal(endpoint.status, 'error');
  assert.equal(endpoint.reason, 'missing-key');
});

test('doctorAsr: missing absolute launcher path is reported without starting anything', async () => {
  const report = await doctorAsr({
    config: {
      enabled: true,
      baseUrl: 'http://localhost:8123/v1',
      model: 'local-model',
      source: 'file',
      manage: { start: [join(tmpdir(), 'does-not-exist', 'python.exe'), join(tmpdir(), 'does-not-exist', 'server.py')] },
    },
    fetchImpl: async () => ({ ok: true, status: 200 }),
  });
  const launcher = report.components.find((x) => x.id === 'launcher');
  assert.equal(launcher.status, 'error');
  assert.equal(launcher.missing.length, 2);
  assert.match(report.actions.join('\n'), /修正 manage\.start/);
});

test('doctorAsr: disabled ASR is a clean, intentionally skipped state', async () => {
  const report = await doctorAsr({ config: { enabled: false, baseUrl: 'http://127.0.0.1:8000/v1', source: 'file' } });
  assert.equal(report.ok, true);
  assert.equal(report.mode, 'disabled');
  assert.ok(report.components.every((item) => item.status === 'ok' || item.status === 'skipped'));
});

test('doctorAsr: local launcher script path can be checked with a temporary file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-asr-doctor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, 'server.py');
  await writeFile(script, '# local test server\n');
  const report = await doctorAsr({
    config: {
      enabled: true,
      baseUrl: 'http://127.0.0.1:8123/v1',
      model: 'local-model',
      source: 'file',
      manage: { start: script },
    },
    probe: false,
  });
  assert.equal(report.components.find((x) => x.id === 'launcher').status, 'ok');
  assert.equal(report.components.find((x) => x.id === 'endpoint').status, 'warn');
});

test('formatAsrDoctor: renders a human-readable report', () => {
  const text = formatAsrDoctor({
    ok: false,
    mode: 'local',
    target: 'http://127.0.0.1:8000/v1 · model local · config file',
    components: [{ id: 'endpoint', label: 'endpoint', status: 'error', detail: 'down', required: true }],
    actions: ['start service'],
  });
  assert.match(text, /needs attention/);
  assert.match(text, /❌ endpoint: down/);
  assert.match(text, /start service/);
});

