/**
 * Choose the remote-debugging port before Chromium starts.
 *
 * Chromium does not fall back when its devtools port is taken: it logs
 * "Cannot start http server for devtools" and every course job later fails to
 * find the LMS page. The switch must be set synchronously before `ready`, so
 * probe the candidates in a short child process (Electron in Node mode).
 */
import { spawnSync } from 'node:child_process';

export const DEFAULT_CDP_PORTS = Array.from({ length: 20 }, (_, index) => 9344 + index);

const PROBE = `
const net = require('net');
const ports = JSON.parse(process.argv[1]);
(function next(index) {
  if (index >= ports.length) return;
  const server = net.createServer();
  server.once('error', () => next(index + 1));
  server.listen(ports[index], '127.0.0.1', () => server.close(() => process.stdout.write(String(ports[index]))));
})(0);
`;

export function pickFreePortSync(candidates = DEFAULT_CDP_PORTS, { execPath = process.execPath, env = process.env, timeoutMs = 5000 } = {}) {
  const ports = candidates.map(Number).filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
  if (!ports.length) throw new Error('no candidate ports');
  try {
    const result = spawnSync(execPath, ['-e', PROBE, JSON.stringify(ports)], { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
    const port = Number(String(result.stdout || '').trim());
    if (ports.includes(port)) return { port, probed: true };
    if (result.status === 0 && !result.error) return { port: ports[0], probed: true, allBusy: true };
  } catch { /* fall through to the default port */ }
  return { port: ports[0], probed: false };
}
