import test from 'node:test';
import assert from 'node:assert/strict';
import { pickCdpTarget, safeRequestHeaders, captureXjtuMedia, readCurrentXjtuVideoUrls, selectXjtuMediaCandidate } from '../src/course/cdp-media.js';

test('CDP target selection prefers XJTU player pages and redacts secret headers', () => {
  const target = pickCdpTarget([
    { type: 'page', url: 'https://example.com', webSocketDebuggerUrl: 'ws://a' },
    { type: 'page', url: 'https://rms-v5.xjtu.edu.cn/player', webSocketDebuggerUrl: 'ws://b' },
  ]);
  assert.equal(target.url, 'https://rms-v5.xjtu.edu.cn/player');
  assert.deepEqual(safeRequestHeaders({ Cookie: 'x', Authorization: 'y', Referer: 'z' }), { Referer: 'z' });
});

// Deliver fake open and network events asynchronously but before the capture
// timer, even when a loaded runner resumes with multiple timers already due.
test('captures MP4 requests and groups tracks without persisting secrets', async () => {
  const events = [];
  class FakeWS {
    constructor() { this.sent = []; queueMicrotask(() => this.onopen?.()); }
    send(message) {
      this.sent.push(JSON.parse(message));
      if (this.sent.at(-1).method === 'Network.enable') queueMicrotask(() => {
        this.onmessage?.({ data: JSON.stringify({ method: 'Network.requestWillBeSent', params: { request: {
          url: 'https://rms-v5.xjtu.edu.cn/media/2-21301-202609141430-202609141530.mp4?token=secret',
          headers: { Cookie: 'secret', Referer: 'https://lms.xjtu.edu.cn/' },
        } } }) });
      });
    }
    close() { this.onclose?.(); }
  }
  const result = await captureXjtuMedia({
    targetsFn: async () => [{ type: 'page', url: 'https://rms-v5.xjtu.edu.cn/player', webSocketDebuggerUrl: 'ws://fake' }],
    WebSocketImpl: FakeWS, timeoutMs: 20,
    onProgress: (p) => events.push(p),
  });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].headers.Cookie, undefined);
  assert.equal(result.groups[0].tracks[0].track, '2');
  assert.ok(events.some((x) => x.phase === 'media'));
});

test('selects an explicitly requested track and auto prefers PPT then track 1', () => {
  const candidates = [{ track: '0' }, { track: '1' }, { track: '2' }];
  assert.equal(selectXjtuMediaCandidate(candidates, '1').track, '1');
  assert.equal(selectXjtuMediaCandidate(candidates, 'auto').track, '2');
  assert.equal(selectXjtuMediaCandidate([{ track: '1' }], 'auto').track, '1');
  assert.equal(selectXjtuMediaCandidate(candidates, '9'), null);
});

test('maps RMS previews using original file metadata even when request order is reversed', async () => {
  class FakeWS {
    constructor() { this.sent = []; queueMicrotask(() => this.onopen?.()); }
    send(message) {
      this.sent.push(JSON.parse(message));
      if (this.sent.at(-1).method === 'Network.enable') queueMicrotask(() => {
        for (const id of ['915110', '915107']) this.onmessage?.({ data: JSON.stringify({ method: 'Network.requestWillBeSent', params: { request: {
          url: `https://rms-v5.xjtu.edu.cn/api/base/orgs/xjtu/captures/cap/videos/${id}/preview?previewToken=secret`, headers: {},
        } } }) });
      });
    }
    close() { this.onclose?.(); }
  }
  const result = await captureXjtuMedia({
    targetsFn: async () => [{ type: 'page', url: 'https://rms-v5.xjtu.edu.cn/player', webSocketDebuggerUrl: 'ws://fake' }],
    WebSocketImpl: FakeWS, timeoutMs: 20,
    metadataFn: async () => [
      { videoId: '915107', captureCode: 'cap', fileKey: 'room/0-room-202609141430-202609141530.mp4', bytes: 100 },
      { videoId: '915110', captureCode: 'cap', fileKey: 'room/2-room-202609141430-202609141530.mp4', bytes: 200 },
    ],
  });
  assert.deepEqual(result.candidates.map(x => x.track), ['2', '0']);
  assert.equal(result.candidates[0].originalTrack, 'preview-915110');
  assert.equal(result.candidates[0].expectedBytes, 200);
});

test('reads preview URLs from resource timing when Network events started late', async () => {
  class FakeWS {
    constructor() { setTimeout(() => this.onopen?.(), 0); }
    addEventListener(type, handler) { if (type === 'message') this.messageHandler = handler; }
    removeEventListener(type, handler) { if (type === 'message' && this.messageHandler === handler) this.messageHandler = null; }
    send(message) {
      const request = JSON.parse(message);
      const sendResult = (result) => setTimeout(() => this.messageHandler?.({ data: JSON.stringify({ id: request.id, result }) }), 0);
      if (request.method === 'Page.getFrameTree') sendResult({ frameTree: { frame: { id: 'rms-frame', url: 'https://rms-v5.xjtu.edu.cn/embed/player' }, childFrames: [] } });
      if (request.method === 'Page.createIsolatedWorld') sendResult({ executionContextId: 42 });
      if (request.method === 'Runtime.evaluate') sendResult({ result: { value: JSON.stringify(['https://rms-v5.xjtu.edu.cn/api/base/orgs/xjtu/captures/cap/videos/915110/preview?previewToken=late']) } });
    }
    close() { this.onclose?.(); }
  }
  const urls = await readCurrentXjtuVideoUrls({ webSocketDebuggerUrl: 'ws://fake' }, { WebSocketImpl: FakeWS });
  assert.deepEqual(urls, ['https://rms-v5.xjtu.edu.cn/api/base/orgs/xjtu/captures/cap/videos/915110/preview?previewToken=late']);
});

test('uses authorized API previews when the player has not mounted video elements', async () => {
  class FakeWS {
    constructor() { setTimeout(() => this.onopen?.(), 0); }
    send() {}
    close() { this.onclose?.(); }
  }
  const result = await captureXjtuMedia({
    targetsFn: async () => [{ type: 'page', url: 'https://lms.xjtu.edu.cn/course/1/learning-activity#/2', webSocketDebuggerUrl: 'ws://fake' }],
    WebSocketImpl: FakeWS, timeoutMs: 20,
    metadataFn: async () => [{ videoId: '101', captureCode: 'cap', fileKey: 'room/2-room-202609141430-202609141530.mp4', bytes: 200,
      playUrl: 'https://rms-v5.xjtu.edu.cn/api/base/orgs/xjtu/captures/cap/videos/101/preview?previewToken=private' }],
  });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].track, '2');
  assert.equal(result.candidates[0].trackEvidence, 'player-metadata');
  assert.equal(result.candidates[0].expectedBytes, 200);
});
