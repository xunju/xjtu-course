import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trustSystemCertificates } from '../src/course/system-ca.js';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('system roots are added to the default trust store and inherited by children', () => {
  let installed = null;
  const tlsImpl = { getCACertificates: (type) => type === 'system' ? ['SYS'] : ['BUNDLED'], setDefaultCACertificates: (list) => { installed = list; } };
  const env = { NODE_OPTIONS: '--max-old-space-size=4096' };
  const result = trustSystemCertificates({ env, tlsImpl, allowedFlags: new Set(['--use-system-ca']) });
  assert.deepEqual(installed, ['BUNDLED', 'SYS']);
  assert.equal(result.applied, true);
  assert.equal(env.NODE_OPTIONS, '--max-old-space-size=4096 --use-system-ca');
  trustSystemCertificates({ env, tlsImpl, allowedFlags: new Set(['--use-system-ca']) });
  assert.equal(env.NODE_OPTIONS, '--max-old-space-size=4096 --use-system-ca', 'flag is added once');
  const old = {};
  assert.deepEqual(trustSystemCertificates({ env: old, tlsImpl: {}, allowedFlags: new Set() }), { applied: false, inherited: false, count: 0 });
  assert.equal(old.NODE_OPTIONS, undefined, 'an unsupported flag must never be injected');
});

const linuxStore = process.platform === 'linux' && spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;
test('an HTTPS-inspecting proxy root trusted by the OS is accepted, an untrusted one is not', { skip: !linuxStore && 'needs Linux OpenSSL store override' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'system-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ssl = (args) => assert.equal(spawnSync('openssl', args, { cwd: dir, stdio: 'ignore' }).status, 0, args.join(' '));
  ssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Proxy MITM Root', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign']);
  ssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'srv.key', '-out', 'srv.csr', '-subj', '/CN=localhost']);
  await writeFile(join(dir, 'ext'), 'subjectAltName=DNS:localhost\n');
  ssl(['x509', '-req', '-in', 'srv.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'srv.pem', '-days', '1', '-extfile', 'ext']);
  const script = `
    import https from 'node:https'; import { readFileSync } from 'node:fs';
    import { trustSystemCertificates } from ${JSON.stringify(new URL('../src/course/system-ca.js', import.meta.url).href)};
    const server = https.createServer({ key: readFileSync('srv.key'), cert: readFileSync('srv.pem') }, (q, r) => r.end('ok'));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const get = () => fetch('https://localhost:' + server.address().port + '/').then((r) => r.status, (e) => e.cause?.code || e.message);
    const before = await get(); trustSystemCertificates(); const after = await get();
    console.log(JSON.stringify({ before, after })); server.close();`;
  await writeFile(join(dir, 'probe.mjs'), script);
  const env = { ...process.env }; delete env.NODE_OPTIONS;
  const run = (extra) => JSON.parse(spawnSync(process.execPath, ['probe.mjs'], { cwd: dir, env: { ...env, ...extra }, encoding: 'utf8' }).stdout.trim());
  const trusted = run({ SSL_CERT_FILE: join(dir, 'ca.pem') });
  assert.notEqual(trusted.before, 200);
  assert.equal(trusted.after, 200);
  const untrusted = run({});
  assert.notEqual(untrusted.after, 200);
});
