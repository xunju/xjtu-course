import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxyFetch, describeNetworkError, isTransportError, parseSystemProxy, redactProxy } from '../src/course/network.js';
import { callSummaryModel } from '../src/course/course-summary.js';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

function tunnelProxy() {
  const stats = { tunnels: 0, forwards: 0 };
  const server = http.createServer((req, res) => {
    stats.forwards += 1;
    const target = new URL(req.url);
    const upstream = http.request({ host: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers: req.headers }, (response) => { res.writeHead(response.statusCode, response.headers); response.pipe(res); });
    req.pipe(upstream);
  });
  server.on('connect', (req, client, head) => {
    stats.tunnels += 1;
    const [host, port] = req.url.split(':');
    // Resolve every host to loopback so tests need no DNS or internet.
    const upstream = net.connect(Number(port), host === 'localhost' ? host : '127.0.0.1', () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); upstream.write(head); upstream.pipe(client); client.pipe(upstream); });
    upstream.on('error', () => client.destroy());
  });
  return { server, stats };
}

test('system proxy rules are parsed like Chromium reports them', () => {
  assert.equal(parseSystemProxy('PROXY 127.0.0.1:7897; DIRECT'), 'http://127.0.0.1:7897');
  assert.equal(parseSystemProxy('DIRECT'), null);
  assert.equal(parseSystemProxy('SOCKS5 127.0.0.1:1080'), null);
  assert.equal(parseSystemProxy('HTTPS proxy.example:8443'), 'http://proxy.example:8443');
  assert.equal(redactProxy('http://user:pass@127.0.0.1:7897'), 'http://127.0.0.1:7897');
});

test('proxy fetch forwards plain HTTP and preserves status, headers and body', async (t) => {
  const origin = http.createServer((req, res) => { let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { res.writeHead(201, { 'content-type': 'application/json', 'retry-after': '3' }); res.end(JSON.stringify({ method: req.method, body })); }); });
  const originPort = await listen(origin);
  const { server, stats } = tunnelProxy();
  const proxyPort = await listen(server);
  t.after(() => { origin.close(); server.close(); });
  const response = await createProxyFetch(`http://127.0.0.1:${proxyPort}`)(`http://127.0.0.1:${originPort}/x`, { method: 'POST', body: '{"a":1}', headers: { 'content-type': 'application/json' } });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('Retry-After'), '3');
  assert.deepEqual(await response.json(), { method: 'POST', body: '{"a":1}' });
  assert.equal(stats.forwards, 1);
});

const hasOpenssl = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;
test('proxy fetch tunnels HTTPS through CONNECT', { skip: !hasOpenssl && 'openssl unavailable' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'proxy-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=api.proxy-test.invalid', '-addext', 'subjectAltName=DNS:api.proxy-test.invalid'], { stdio: 'ignore' }).status, 0);
  const cert = await readFile(join(dir, 'cert.pem'));
  const origin = https.createServer({ key: await readFile(join(dir, 'key.pem')), cert }, (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] })); });
  const originPort = await listen(origin);
  const { server, stats } = tunnelProxy();
  const proxyPort = await listen(server);
  t.after(() => { origin.close(); server.close(); });
  const proxyFetch = createProxyFetch(`http://127.0.0.1:${proxyPort}`, { tlsOptions: { ca: cert } });
  const failingDirect = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) }); };
  const events = [];
  const text = await callSummaryModel('p', { endpoint: `https://api.proxy-test.invalid:${originPort}/v1`, apiKey: 'k', retries: 0, fetchImpl: failingDirect, fallbackFetchImpl: proxyFetch, onTransport: (event) => events.push(event.transport) });
  assert.equal(text, 'OK');
  assert.deepEqual(events, ['proxy']);
  assert.equal(stats.tunnels, 1);
});

test('network failures become readable messages; HTTP errors never leak the key', async () => {
  const error = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.example'), { code: 'ENOTFOUND' }) });
  assert.equal(isTransportError(error), true);
  assert.match(describeNetworkError(error, { endpoint: 'https://api.example/v1' }), /域名解析失败.*直连访问 api\.example.*ENOTFOUND/);
  await assert.rejects(callSummaryModel('p', { endpoint: 'https://api.example/v1', apiKey: 'k', retries: 0, fetchImpl: async () => { throw error; } }), /域名解析失败/);
  const echo = async () => ({ ok: false, status: 401, text: async () => '{"error":{"message":"Your api key: sk-abcdef1234567890 is invalid"}}', headers: { get: () => null } });
  await assert.rejects(callSummaryModel('p', { endpoint: 'https://api.example/v1', apiKey: 'sk-abcdef1234567890', retries: 0, fetchImpl: echo }), (thrown) => /HTTP 401（API Key 无效/.test(thrown.message) && !thrown.message.includes('abcdef1234567890'));
  // A loopback endpoint is never sent to the proxy.
  let proxied = false;
  await assert.rejects(callSummaryModel('p', { endpoint: 'http://127.0.0.1:9/v1', retries: 0, fetchImpl: async () => { throw error; }, fallbackFetchImpl: async () => { proxied = true; throw error; } }));
  assert.equal(proxied, false);
});
