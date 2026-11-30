import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { pickFreePortSync } from '../desktop/cdp-port.mjs';

const listen = (port) => new Promise((resolve, reject) => { const server = createServer(); server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server)); });
// Let the OS pick the busy port so parallel test files never collide.
const busyPort = async () => { const server = await listen(0); return { server, port: server.address().port }; };

test('debugging port falls forward when the preferred port is taken', async () => {
  const base = 39400 + Math.floor(Math.random() * 500);
  const busy = await listen(base);
  try {
    const choice = pickFreePortSync([base, base + 1, base + 2]);
    assert.equal(choice.probed, true);
    assert.equal(choice.port, base + 1);
  } finally { busy.close(); }
  assert.equal(pickFreePortSync([base, base + 1]).port, base);
});

test('debugging port keeps the preferred port when every candidate is busy', async () => {
  const { server: busy, port: base } = await busyPort();
  try { assert.deepEqual(pickFreePortSync([base]), { port: base, probed: true, allBusy: true }); } finally { busy.close(); }
});
