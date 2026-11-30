/**
 * Network helpers for cloud API calls made by the local backend.
 *
 * The backend is a plain Node process: unlike the Electron window it does not
 * follow the Windows system proxy. On machines where the API is only reachable
 * through that proxy, Node's fetch fails with the opaque "fetch failed".
 * `createProxyFetch` provides a fetch-compatible transport through an HTTP
 * proxy (CONNECT tunnel for HTTPS) so callers can retry through the proxy the
 * browser already uses, and `describeNetworkError` turns undici's error into
 * an actionable Chinese message.
 */

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

/** Parse a Chromium proxy rule ("PROXY host:port; DIRECT") into an http:// URL. */
export function parseSystemProxy(rule) {
  for (const part of String(rule || '').split(';')) {
    const match = part.trim().match(/^(PROXY|HTTPS|HTTP)\s+([^\s;]+)$/i);
    if (!match) continue;
    const hostPort = match[2];
    try {
      const url = new URL(`http://${hostPort}`);
      if (url.hostname && url.port) return `http://${url.hostname}:${url.port}`;
    } catch { /* ignore malformed rules */ }
  }
  return null;
}

/** Display form of a proxy URL without credentials. */
export function redactProxy(proxyUrl) {
  if (!proxyUrl) return null;
  try { const url = new URL(proxyUrl); return `${url.protocol}//${url.hostname}:${url.port}`; } catch { return null; }
}

function abortError(signal) {
  const error = new Error(signal?.reason?.message || 'This operation was aborted');
  error.name = 'AbortError';
  return error;
}

function proxyAuthorization(proxy) {
  if (!proxy.username) return {};
  const token = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64');
  return { 'proxy-authorization': `Basic ${token}` };
}

function wrapTransportError(error, stage) {
  if (error?.name === 'AbortError') return error;
  const wrapped = new TypeError('fetch failed');
  wrapped.cause = error;
  wrapped.viaProxy = true;
  wrapped.proxyStage = stage;
  return wrapped;
}

/** Return a minimal fetch(url, { method, headers, body, signal }) that uses `proxyUrl`. */
export function createProxyFetch(proxyUrl, { tlsOptions = {}, connectTimeoutMs = 15_000 } = {}) {
  const proxy = new URL(proxyUrl);
  return (input, init = {}) => new Promise((resolveFetch, rejectFetch) => {
    const target = new URL(String(input));
    const signal = init.signal;
    if (signal?.aborted) { rejectFetch(abortError(signal)); return; }
    const method = String(init.method || 'GET').toUpperCase();
    const headers = { ...(init.headers || {}) };
    const body = init.body == null ? null : Buffer.from(typeof init.body === 'string' ? init.body : init.body);
    if (body) headers['content-length'] = String(body.length);
    let request = null;
    let tunnel = null;
    let settled = false;
    const fail = (error) => { if (settled) return; settled = true; cleanup(); rejectFetch(error); };
    const onAbort = () => { const error = abortError(signal); request?.destroy(error); tunnel?.destroy(); fail(error); };
    const cleanup = () => signal?.removeEventListener?.('abort', onAbort);
    signal?.addEventListener?.('abort', onAbort, { once: true });

    const handleResponse = (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', (error) => fail(wrapTransportError(error, 'response')));
      response.on('end', () => {
        if (settled) return;
        settled = true; cleanup();
        const buffer = Buffer.concat(chunks);
        const status = response.statusCode || 0;
        resolveFetch({
          ok: status >= 200 && status < 300,
          status,
          headers: { get: (name) => { const value = response.headers[String(name).toLowerCase()]; return value == null ? null : Array.isArray(value) ? value.join(', ') : String(value); } },
          text: async () => buffer.toString('utf8'),
          json: async () => JSON.parse(buffer.toString('utf8')),
        });
      });
    };

    if (target.protocol === 'http:') {
      // Plain HTTP: send the absolute URL to the proxy.
      request = http.request({ host: proxy.hostname, port: Number(proxy.port) || 80, method, path: target.href, headers: { ...headers, host: target.host, ...proxyAuthorization(proxy) } }, handleResponse);
      request.on('error', (error) => fail(wrapTransportError(error, 'request')));
      request.end(body || undefined);
      return;
    }

    const port = Number(target.port) || 443;
    const connect = http.request({ host: proxy.hostname, port: Number(proxy.port) || 80, method: 'CONNECT', path: `${target.hostname}:${port}`, headers: { host: `${target.hostname}:${port}`, ...proxyAuthorization(proxy) } });
    const connectTimer = setTimeout(() => connect.destroy(Object.assign(new Error(`连接代理 ${redactProxy(proxyUrl)} 超时`), { code: 'PROXY_CONNECT_TIMEOUT' })), connectTimeoutMs);
    connect.on('error', (error) => { clearTimeout(connectTimer); fail(wrapTransportError(error, 'connect')); });
    connect.on('connect', (response, socket) => {
      clearTimeout(connectTimer);
      tunnel = socket;
      if (response.statusCode !== 200) {
        socket.destroy();
        fail(wrapTransportError(Object.assign(new Error(`代理拒绝建立隧道：HTTP ${response.statusCode}`), { code: 'PROXY_TUNNEL_REFUSED' }), 'connect'));
        return;
      }
      request = https.request({
        host: target.hostname, port, method, path: `${target.pathname}${target.search}`, headers: { ...headers, host: target.host },
        // No agent: with createConnection Node uses the tunnelled socket directly
        // (agent: false would open a new direct connection instead).
        createConnection: () => tls.connect({ socket, servername: target.hostname, ...tlsOptions }),
      }, handleResponse);
      request.on('error', (error) => fail(wrapTransportError(error, 'tls')));
      request.end(body || undefined);
    });
    connect.end();
  });
}

/** True for transport failures (no HTTP response), as opposed to HTTP errors. */
export function isTransportError(error) {
  if (!error || error.name === 'AbortError' || error.code === 'SUMMARY_CANCELLED') return false;
  return error instanceof TypeError || Boolean(error.cause) || /fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket|network/i.test(String(error.message));
}

const CAUSE_HINTS = [
  [/ENOTFOUND|EAI_AGAIN/, '域名解析失败：请检查网络或 DNS'],
  [/ECONNREFUSED/, '连接被拒绝：目标地址或端口不可用'],
  [/ECONNRESET|EPIPE|socket hang up|other side closed/i, '连接被中断：网络或代理不稳定'],
  [/CONNECT_TIMEOUT|ETIMEDOUT|PROXY_CONNECT_TIMEOUT/, '连接超时：当前网络无法直连该地址，可能需要代理'],
  [/CERT|certificate|self[- ]signed|UNABLE_TO_VERIFY/i, '证书校验失败：HTTPS 被代理或安全软件替换了证书，而该证书的根证书不在 Windows 受信任列表中'],
  [/PROXY_TUNNEL_REFUSED/, '代理拒绝转发该地址'],
];

/** Turn a fetch/undici error into one readable line. */
export function describeNetworkError(error, { endpoint = '', proxy = null } = {}) {
  if (error?.name === 'AbortError') return `请求超时（${endpoint || '总结 API'} 长时间没有返回）`;
  const cause = error?.cause;
  const code = cause?.code || cause?.errno || error?.code || '';
  const detail = [code, cause?.message].filter(Boolean).join(' ');
  const raw = `${code} ${cause?.message || ''} ${error?.message || ''}`;
  const hint = CAUSE_HINTS.find(([pattern]) => pattern.test(raw))?.[1] || '网络请求失败';
  const host = (() => { try { return new URL(endpoint).host; } catch { return endpoint; } })();
  const route = error?.viaProxy ? `经系统代理 ${redactProxy(proxy) || ''}`.trim() : '直连';
  return `${hint}（${route}访问 ${host || '总结 API'}${detail ? `：${detail}` : ''}）`;
}

const HTTP_HINTS = {
  400: '请求参数被拒绝：检查模型名和接口协议',
  401: 'API Key 无效或已失效',
  402: '账户余额不足',
  403: '没有权限访问该模型',
  404: 'Endpoint 或模型名不存在',
  408: '服务端等待超时',
  413: '单次请求过大',
  429: '请求过于频繁或额度受限',
  500: '服务端内部错误',
  502: '网关错误：服务端或中转站暂时不可用',
  503: '服务暂时不可用',
  504: '网关超时：服务端或中转站处理过慢',
};

export function describeHttpStatus(status) {
  return HTTP_HINTS[Number(status)] || (Number(status) >= 500 ? '服务端错误' : '');
}
