/** Capture authorized XJTU MP4 requests from a user-owned CDP browser tab. */

import { listTargets } from '../storyboard/browser-time.js';
import { groupXjtuMediaUrls, parseXjtuMediaUrl } from './xjtu-media.js';

const SECRET = /^(?:cookie|authorization|proxy-authorization|x-api-key)$/i;

export function safeRequestHeaders(headers = {}) {
  return Object.fromEntries(Object.entries(headers)
    .filter(([name]) => !SECRET.test(name))
    .map(([name, value]) => [name, String(value)]));
}

/** Select a media candidate without guessing from request order. */
export function selectXjtuMediaCandidate(candidates = [], requestedTrack = '2') {
  const track = String(requestedTrack ?? '2').toLowerCase();
  if (track === 'auto') return candidates.find((item) => item.track === '2') || candidates.find((item) => item.track === '1') || candidates.find((item) => item.track === '0') || candidates[0] || null;
  return candidates.find((item) => String(item.track) === track) || null;
}

function targetScore(target, pattern) {
  const url = String(target?.url ?? '');
  if (pattern && !pattern.test(url)) return -Infinity;
  let score = 0;
  if (/rms-v5\.xjtu\.edu\.cn/i.test(url)) score += 4;
  if (/lms\.xjtu\.edu\.cn/i.test(url)) score += 3;
  if (/player|activity|lesson/i.test(url)) score += 2;
  return score;
}

export function pickCdpTarget(targets, pattern = /xjtu\.edu\.cn/i) {
  return (targets ?? [])
    .filter((target) => target.type === 'page' && target.webSocketDebuggerUrl)
    .map((target) => ({ target, score: targetScore(target, pattern) }))
    .filter((x) => x.score > -Infinity)
    .sort((a, b) => b.score - a.score)[0]?.target ?? null;
}

function command(ws, id, method, params = {}) {
  ws.send(JSON.stringify({ id, method, params }));
}

function request(ws, id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const handler = (event) => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.id !== id) return;
      ws.removeEventListener?.('message', handler);
      if (message.error) reject(new Error(message.error.message ?? method));
      else resolve(message.result ?? {});
    };
    ws.addEventListener?.('message', handler);
    command(ws, id, method, params);
  });
}

/** Read currentSrc values from the RMS player iframe, without persisting them. */
export async function readCurrentXjtuVideoUrls(target, { WebSocketImpl = WebSocket, timeoutMs = 3000 } = {}) {
  if (!target?.webSocketDebuggerUrl) return [];
  let ws;
  try { ws = new WebSocketImpl(target.webSocketDebuggerUrl); } catch { return []; }
  try {
    await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('CDP timeout')), timeoutMs); ws.onopen = () => { clearTimeout(timer); resolve(); }; ws.onerror = reject; });
    const tree = await request(ws, 1, 'Page.getFrameTree');
    const frames = [];
    const walk = (node) => { if (/rms-v5\.xjtu\.edu\.cn/i.test(node?.frame?.url ?? '')) frames.push(node.frame); for (const child of node?.childFrames ?? []) walk(child); };
    walk(tree.frameTree);
    const urls = [];
    for (const frame of frames) {
      const world = await request(ws, 2 + urls.length, 'Page.createIsolatedWorld', { frameId: frame.id, worldName: 'dsh-capture', grantUniveralAccess: true });
      const value = await request(ws, 3 + urls.length, 'Runtime.evaluate', { contextId: world.executionContextId, returnByValue: true,
        // Network.enable may start after the player requested its media. Keep a
        // memory-only fallback from the player DOM and the resource timing
        // buffer; signed query strings are never persisted or logged.
        expression: "JSON.stringify([...new Set([...document.querySelectorAll('video')].flatMap(v => [v.currentSrc, v.src]).filter(Boolean).concat(performance.getEntriesByType('resource').map(e => e.name).filter(u => /rms-v5\\.xjtu\\.edu\\.cn/i.test(u) && (/\\/captures\\/[^/]+\\/videos\\/\\d+\\/preview(?:\\?|$)/i.test(u) || /\\.(?:mp4|m4v)(?:\\?|$)/i.test(u)))))])" });
      try { urls.push(...JSON.parse(value.result?.value ?? '[]')); } catch { /* ignore malformed page data */ }
    }
    return [...new Set(urls)];
  } catch { return []; }
  finally { try { ws.close(); } catch { /* ignore */ } }
}

/** Read the player's authorized metadata, preserving actual track identities.
 * The RMS response identifies previews by video ID and the original 0-/2-
 * file_key. Request order and the number of previews are not track evidence.
 * Credentials stay inside the existing page's HTTP client.
 */
export async function readCurrentXjtuVideoMetadata(target, { WebSocketImpl = WebSocket, timeoutMs = 7000, records = null, includeMediaUrls = false } = {}) {
  if (!target?.webSocketDebuggerUrl) return [];
  let ws;
  let timer;
  try {
    ws = new WebSocketImpl(target.webSocketDebuggerUrl);
    if (typeof ws.addEventListener !== 'function') return [];
    const operation = (async () => {
      await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
      const contexts = [];
      ws.addEventListener('message', (event) => {
        try { const message = JSON.parse(String(event.data)); if (message.method === 'Runtime.executionContextCreated') contexts.push(message.params.context); } catch {}
      });
      await request(ws, 1, 'Runtime.enable');
      const tree = await request(ws, 2, 'Page.getFrameTree');
      const frames = [];
      const walk = (node) => { if (/^https:\/\/rms-v5\.xjtu\.edu\.cn\//i.test(node?.frame?.url ?? '')) frames.push(node.frame); for (const child of node?.childFrames ?? []) walk(child); };
      walk(tree.frameTree);
      const results = [];
      for (const frame of frames) {
        const context = contexts.find((item) => item.auxData?.frameId === frame.id && item.auxData?.isDefault);
        if (!context) continue;
        const expression = `(async () => {
          const currentCapture = location.pathname.match(/\\/lesson-activity\\/([^/]+)\\/detail/)?.[1];
          const sources = performance.getEntriesByType('resource').map(item => item.name).filter(url => /\\/api\\/embed\\/lesson-activities\\/captures\\//.test(url));
          const source = sources.slice().reverse().find(url => !currentCapture || new URL(url).pathname.endsWith('/' + currentCapture)) || sources.at(-1);
          const asset = [...document.scripts].map(item => item.src).filter(Boolean).find(url => { const u = new URL(url, location.href); return u.origin === location.origin && /^\\/assets\\/.+\\.js$/i.test(u.pathname); });
          if (!source || !asset) return [];
          const endpoint = new URL(source);
          if (endpoint.origin !== location.origin) return [];
          const exports = await import(asset);
          const client = Object.values(exports).find(value => value?.interceptors && typeof value.get === 'function');
          if (!client) return [];
          const records = ${JSON.stringify(records)};
          const requests = records || [{ captureCode: endpoint.pathname.split('/').pop(), lessonId: endpoint.searchParams.get('lesson_activity_id') }];
          const rows = [];
          for (const item of requests) {
            if (!/^[a-zA-Z0-9_-]+$/.test(item.captureCode) || !/^\\d+$/.test(String(item.lessonId))) continue;
            const response = await client.get('/api/embed/lesson-activities/captures/' + item.captureCode, { params: { lesson_activity_id: item.lessonId }, timeout: 5000 });
            const envelope = response.data;
            if (envelope.error?.code) throw new Error('RMS metadata request failed: ' + envelope.error.code);
            const data = envelope.data || envelope;
            const mediaUrls = [];
            const collectMediaUrls = (value, depth = 0) => {
              if (depth > 8 || value == null || mediaUrls.length >= 100) return;
              if (typeof value === 'string') {
                if (/^https?:\\/\\/rms-v5\\.xjtu\\.edu\\.cn\\//i.test(value) && (/(?:\\/preview)(?:\\?|$)/i.test(value) || /\\.(?:mp4|m4v)(?:\\?|$)/i.test(value))) mediaUrls.push(value);
                return;
              }
              if (Array.isArray(value)) { for (const child of value.slice(0, 200)) collectMediaUrls(child, depth + 1); return; }
              if (typeof value === 'object') for (const child of Object.values(value).slice(0, 200)) collectMediaUrls(child, depth + 1);
            };
            collectMediaUrls(data);
            for (const video of data.lesson_videos || data.videos || []) {
              const videoId = String(video.id);
              const direct = [video.play_url, video.preview_url, video.previewUrl, video.video_url, video.videoUrl, video.download_url, video.downloadUrl, video.url].find(value => typeof value === 'string');
              const playUrl = direct || mediaUrls.find(value => { try { return new URL(value).pathname.includes('/videos/' + videoId + '/'); } catch { return false; } });
              rows.push({ lessonId: String(item.lessonId), captureCode: data.code || item.captureCode, videoId, fileKey: video.file_key, label: video.label, bytes: Number(video.size), ...(${JSON.stringify(includeMediaUrls)} && playUrl ? { playUrl } : {}) });
            }
          }
          return rows;
        })()`;
        const value = await request(ws, 3 + results.length, 'Runtime.evaluate', { contextId: context.id, expression, returnByValue: true, awaitPromise: true });
        if (value.exceptionDetails) throw new Error('RMS metadata evaluation failed');
        if (Array.isArray(value.result?.value)) results.push(...value.result.value);
      }
      return results;
    })();
    return await Promise.race([operation, new Promise((resolve) => { timer = setTimeout(() => resolve([]), timeoutMs); })]);
  } catch { return []; }
  finally { clearTimeout(timer); try { ws?.close(); } catch {} }
}

/** Read cookies from the selected browser profile without persisting them. */
export async function readCdpCookieHeader(target, { host, WebSocketImpl = WebSocket, timeoutMs = 3000 } = {}) {
  if (!target?.webSocketDebuggerUrl) return '';
  return new Promise((resolve) => {
    let ws;
    let done = false;
    const finish = (value = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws?.close(); } catch { /* ignore */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    try { ws = new WebSocketImpl(target.webSocketDebuggerUrl); } catch { finish(); return; }
    ws.onopen = () => command(ws, 1, 'Storage.getCookies');
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.id !== 1) return;
        const cookies = msg.result?.cookies ?? [];
        const wanted = host ? String(host).toLowerCase() : null;
        finish(cookies.filter((c) => c.name && c.value && (!wanted || !c.domain
          || wanted === c.domain.replace(/^\./, '').toLowerCase()
          || wanted.endsWith(c.domain.toLowerCase())))
          .map((c) => `${c.name}=${c.value}`).join('; '));
      } catch { finish(); }
    };
    ws.onerror = () => finish();
    ws.onclose = () => finish();
  });
}

/**
 * Capture MP4 requests while the user plays the already logged-in tab.
 * Raw signed URLs are returned for immediate in-memory download only.
 */
export async function captureXjtuMedia({
  port = 9333,
  targetId,
  targetPattern = /xjtu\.edu\.cn/i,
  timeoutMs = 30_000,
  targetsFn = listTargets,
  WebSocketImpl = WebSocket,
  onProgress,
  metadataFn = readCurrentXjtuVideoMetadata,
} = {}) {
  const targets = await targetsFn({ port });
  const target = targetId ? targets.find((item) => item.id === targetId && item.webSocketDebuggerUrl) : pickCdpTarget(targets, targetPattern);
  if (!target) throw new Error('no matching logged-in XJTU browser tab found; enable a CDP port and open the player');

  return new Promise((resolve, reject) => {
    const found = new Map();
    let nextId = 1;
    let settled = false;
    let ws;
    let currentPoll;
    const finish = async (error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(currentPoll);
      try { ws?.close(); } catch { /* ignore */ }
      if (error) reject(error);
      else {
        const candidates = [...found.values()];
        const preview = candidates.filter((x) => x.track.startsWith('preview-'));
        if (preview.length || !candidates.length) {
          const metadata = await metadataFn(target, { WebSocketImpl, includeMediaUrls: true }).catch(() => []);
          // The player may have mounted its API data before loading a video.
          // Use only URLs supplied by that authorized response, in memory.
          for (const item of metadata) {
            const media = item.playUrl ? parseXjtuMediaUrl(item.playUrl) : null;
            if (media && !candidates.some((candidate) => candidate.url === media.url)) candidates.push({ ...media, headers: {} });
          }
          const previews = candidates.filter((candidate) => candidate.track.startsWith('preview-'));
          for (const candidate of previews) {
            const originalTrack = candidate.track;
            const videoId = originalTrack.slice('preview-'.length);
            const captureCode = candidate.lesson;
            const details = metadata.find((item) => item.videoId === videoId && item.captureCode === captureCode);
            const track = String(details?.fileKey || '').split('/').pop().match(/^(\d+)-/)?.[1];
            if (track) Object.assign(candidate, { originalTrack, track, expectedBytes: details.bytes, sourceFileKey: details.fileKey, trackEvidence: 'player-metadata' });
          }
        }
        resolve({ target: { url: target.url, title: target.title }, candidates,
          groups: groupXjtuMediaUrls(candidates.map((x) => x.url)) });
      }
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    try { ws = new WebSocketImpl(target.webSocketDebuggerUrl); } catch (error) { finish(error); return; }
    ws.onopen = () => {
      command(ws, nextId++, 'Network.enable');
      command(ws, nextId++, 'Page.enable');
      onProgress?.({ phase: 'listening', target: target.url });
      // Some RMS responses are already buffered before Network.enable. Read
      // currentSrc in the player iframe as a fallback; URLs remain in memory.
      readCurrentXjtuVideoUrls(target, { WebSocketImpl }).then((urls) => {
        for (const url of urls) {
          const media = parseXjtuMediaUrl(url);
          if (media && !found.has(url)) found.set(url, { ...media, headers: {} });
        }
      }).catch(() => {});
      currentPoll = setInterval(() => {
        readCurrentXjtuVideoUrls(target, { WebSocketImpl }).then((urls) => {
          for (const url of urls) {
            const media = parseXjtuMediaUrl(url);
            if (media && !found.has(url)) found.set(url, { ...media, headers: {} });
          }
        }).catch(() => {});
      }, 1000);
    };
    ws.onmessage = (event) => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.method !== 'Network.requestWillBeSent') return;
      const request = message.params?.request;
      const media = parseXjtuMediaUrl(request?.url);
      if (!media) return;
      if (!found.has(request.url)) {
        found.set(request.url, { ...media, headers: safeRequestHeaders(request.headers) });
        onProgress?.({ phase: 'media', url: media.redactedUrl, track: media.track });
      }
    };
    ws.onerror = (error) => finish(new Error(`CDP media capture failed: ${error?.message ?? 'socket error'}`));
    ws.onclose = () => finish();
  });
}
