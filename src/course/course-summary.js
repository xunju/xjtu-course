/** Build and optionally send evidence-grounded chapter summary prompts. */

import { normalizeOcrText } from './slide-versions.js';
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { dirname, relative, resolve, sep, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runStoryboard } from '../storyboard/index.js';
import { isLoopback } from '../storyboard/asr.js';
import { loadReviewManifest, selectReviewExport } from './review-manifest.js';
import { TRANSCRIPT_DOC_NAME, buildTranscriptDocument } from './transcript-doc.js';
import { describeHttpStatus, describeNetworkError, isTransportError } from './network.js';

// Room for a chunk's PPT text plus roughly 10-15 minutes of lecture speech;
// well inside the context window and the latency budget of common gateways.
export const DEFAULT_MAX_PROMPT_CHARS = 12000;
const SUMMARY_PDF_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), 'summary_pdf.py');

export function normalizeSummaryConfig(value = {}) {
  const endpoint = String(value.endpoint ?? '').trim().replace(/\/$/, '');
  const model = String(value.model ?? 'deepseek-chat').trim() || 'deepseek-chat';
  const wireApi = String(value.wireApi ?? 'chat').toLowerCase();
  if (!['chat', 'responses'].includes(wireApi)) throw new Error('summary wire API must be chat or responses');
  const temperature = Number(value.temperature ?? 0.1);
  const maxOutputTokens = Number(value.maxOutputTokens ?? 4096);
  const includePdf = Boolean(value.includePdf);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) throw new Error('summary temperature must be between 0 and 2');
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 256 || maxOutputTokens > 32768) throw new Error('summary maxOutputTokens must be between 256 and 32768');
  return { endpoint, model, wireApi, temperature: Number(temperature.toFixed(3)), maxOutputTokens, includePdf };
}

export function chapterEvidence(chapter) {
  return (chapter?.pages ?? chapter?.slides ?? []).map((page) => ({
    id: page.versionId ?? page.slideId,
    time: page.firstSeen,
    occurrences: page.occurrences ?? [],
    text: normalizeOcrText(page.ocrText ?? ''),
  }));
}

function chapterTimeBounds(chapter) {
  const evidence = chapterEvidence(chapter);
  // Earliest appearance of the chunk's pages. (Previously this was clamped to
  // 0, so every chunk pulled in the whole transcript since the lecture start.)
  const times = evidence.map((item) => Number(item.time)).filter(Number.isFinite);
  const lo = times.length ? Math.min(...times) : 0;
  const hi = Math.max(lo, ...evidence.flatMap((item) => [item.time, ...(item.occurrences || [])]).map(Number).filter(Number.isFinite));
  return { lo, hi };
}

/** Accept either a segment array or course-transcript's JSON wrapper. */
export function normalizeTranscriptPayload(payload) {
  if (Array.isArray(payload)) return payload;
  return Array.isArray(payload?.segments) ? payload.segments : [];
}

export function storyboardEvidence(payload) {
  const sheets = Array.isArray(payload?.sheets) ? payload.sheets : [];
  return sheets.flatMap((sheet) => (sheet?.cells ?? []).map((cell) => ({
    sheet: Number(sheet.sheet),
    from: Number(cell.t_start),
    to: Number(cell.t_end),
    frame: Number(cell.t_frame),
  }))).filter((cell) => Number.isFinite(cell.from) && Number.isFinite(cell.to));
}

function candidateTrack2Videos(media, lessonDir) {
  const output = media?.outputs ?? {};
  const cache = output.cachePath ? resolve(output.cachePath) : null;
  const selectedTrack = String(media?.selected?.track ?? '');
  const candidates = [];
  // A track-2 lesson processed with the legacy PDF strategy still has a local
  // video, but no storyboard manifest. It is safe to reuse that file directly.
  if (selectedTrack === '2' && output.videoPath) candidates.push(resolve(lessonDir, output.videoPath));
  // When the PDF used track 1/0, captureTrackTwoEvidence stores the optional
  // second video under this cache directory. Older outputs may have the video
  // without the manifest, so discover it and build the manifest on demand.
  if (cache) {
    const dir = resolve(cache, 'visual-track-2');
    for (const name of ['video.mp4', 'track-2.mp4', 'track-2.m4v', 'video.m4v']) candidates.push(resolve(dir, name));
  }
  return [...new Set(candidates)];
}

async function ensureTrack2Storyboard(media, lessonDir, onBuild = null) {
  const existing = [
    media?.storyboardTrack2?.manifest,
    media?.storyboard?.sourceTrack === '2' ? media.storyboard.manifest : null,
    // Built by an earlier summary run: reuse instead of decoding the video again.
    'storyboard-track-2/manifest.json',
  ].filter(Boolean);
  for (const candidate of existing) {
    const existingPath = resolve(lessonDir, candidate);
    try {
      if ((await stat(existingPath)).isFile()) return existingPath;
    } catch {
      // Continue to the local video candidates when a prior manifest was
      // removed or moved during a retry.
    }
  }
  for (const input of candidateTrack2Videos(media, lessonDir)) {
    try { if (!(await stat(input)).isFile()) continue; } catch { continue; }
    const output = resolve(lessonDir, 'storyboard-track-2');
    await mkdir(output, { recursive: true });
    const manifestPath = resolve(output, 'manifest.json');
    try {
      if (typeof onBuild === 'function') await onBuild();
      const storyboard = await runStoryboard({ input, encode: true, transcript: 'off', audioStrip: false, cache: true, strategy: 'compact', maxFrames: 96 });
      for (const sheet of storyboard.sheets ?? []) {
        if (sheet.png) await writeFile(resolve(output, `storyboard-${String(sheet.sheet).padStart(2, '0')}.png`), Buffer.from(sheet.png));
      }
      await writeFile(manifestPath, JSON.stringify({
        ...storyboard,
        sourceTrack: '2',
        sourceVideo: input,
        sheets: (storyboard.sheets ?? []).map(({ buffer, png, ...sheet }) => sheet),
      }, null, 2), 'utf8');
      return manifestPath;
    } catch {
      // A missing or corrupt local cache must not prevent PDF notes from being
      // generated; the prompt will simply report that track-2 evidence is absent.
    }
  }
  return null;
}

/**
 * Apply the user's page review to course.json evidence. Pages the user
 * excluded never reach the model, manually added frames do, and the order
 * follows the reviewed page order. Without a review manifest the exporter's
 * course.json is already the confirmed evidence.
 */
export function reviewedCourseEvidence(course, manifest) {
  if (!manifest) return course;
  const directories = new Map((course?.chapters ?? []).map((chapter) => [String(chapter.chapter ?? ''), chapter.directory]));
  const chapters = [];
  for (const page of selectReviewExport(manifest)) {
    const title = page.chapter || '未分类';
    let chapter = chapters.at(-1);
    if (!chapter || chapter.chapter !== title) {
      const repeat = chapters.filter((item) => item.chapter === title).length;
      const base = directories.get(title) || `${String(chapters.length + 1).padStart(2, '0')}-${title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')}`;
      chapter = { chapter: title, directory: repeat ? `${base}-续${repeat}` : base, pages: [] };
      chapters.push(chapter);
    }
    chapter.pages.push({ slideId: page.slideId ?? page.id, versionId: page.versionId ?? page.id, firstSeen: page.firstSeen, occurrences: page.occurrences, ocrText: page.ocrText, ...(page.added ? { added: true } : {}) });
  }
  return { ...course, chapters, reviewed: { revision: manifest.revision, pages: chapters.reduce((sum, item) => sum + item.pages.length, 0) } };
}

/** Transcript lines whose midpoint falls inside [from, to). */
function speechInWindow(transcript, from, to) {
  return transcript.filter((s) => {
    const start = Number(s.start ?? s.from ?? 0); const end = Number(s.end ?? s.to ?? start);
    const mid = (start + end) / 2;
    return mid >= from && mid < to;
  });
}

export function buildSummaryPrompt(chapter, { transcript = [], audio = null, visualEvidence = [], window = null } = {}) {
  const evidence = chapterEvidence(chapter);
  const bounds = chapterTimeBounds(chapter);
  // A window assigns each transcript line to exactly one chunk: the speech
  // from this chunk's first page until the next chunk's first page.
  const lo = window ? window.from : bounds.lo;
  const hi = window ? window.to : bounds.hi;
  const speech = (window ? speechInWindow(transcript, lo, hi) : transcript.filter((s) => Number(s.start ?? s.from ?? 0) <= hi
    && Number(s.end ?? s.to ?? 0) >= lo))
    .map((s) => `[${s.start ?? s.from}-${s.end ?? s.to}] ${s.text ?? s.content ?? ''}`).join('\n');
  return [
    '你是课程笔记整理助手。只根据给出的 PPT OCR 和老师转录回答；证据不足时明确写“未能从材料确认”，不要补写。',
    `章节：${chapter.chapter ?? '未分类'}`,
    '', 'PPT 页面证据：', JSON.stringify(evidence, null, 2),
    '', '轨道 2 分镜时间证据（只用于核对时间，不代表额外文字内容）：', JSON.stringify(visualEvidence, null, 2),
    '', '音频状态：', audio?.audioWarning === 'no-audio' ? '无音频，无法生成课堂讲解转录。' : audio?.audioSourceTrack ? `使用轨道 ${audio.audioSourceTrack}${audio.audioFallback ? '（自动回退）' : ''}。` : '未确认音频来源。',
    '', '老师讲解转录：', speech || '(无转录；当前仅能根据 PPT/OCR 总结，不要推断老师未提供的讲解)',
    '', '请输出：',
    '1. 本章概要（3-6句）', '2. 知识点列表（按 PPT 顺序）',
    '3. 老师强调或布置的内容', '4. 仍需人工核对的术语、公式或 OCR 错误',
  ].join('\n');
}

// Some gateways accept the same OpenAI-compatible request but enforce a much
// shorter upstream timeout than the model's context window. Keep a large
// chapter from becoming one long request; splitting by evidence pages lets
// the caller finish the note even when a lesson contains dozens of slides.
export function splitSummaryChapter(chapter, { maxPromptChars = DEFAULT_MAX_PROMPT_CHARS, transcript = [], audio = null, visualEvidence = [], from = null, to = Infinity } = {}) {
  const key = Array.isArray(chapter?.pages) ? 'pages' : 'slides';
  const pages = Array.isArray(chapter?.[key]) ? chapter[key] : [];
  if (pages.length === 0) return [{ ...chapter, [key]: [], window: { from: from ?? 0, to } }];
  const limit = Number.isFinite(maxPromptChars) && maxPromptChars >= 800 ? Math.floor(maxPromptChars) : DEFAULT_MAX_PROMPT_CHARS;
  const startOf = (page) => { const value = Number(page?.firstSeen); return Number.isFinite(value) ? value : null; };
  // Window of a run of pages: from its first page (or the chapter start) to
  // the first page of the next run (or the chapter end).
  const windowFor = (index, length) => {
    const begin = index === 0 && from !== null ? from : (startOf(pages[index]) ?? from ?? 0);
    const next = pages.slice(index + length).map(startOf).find((value) => value !== null);
    return { from: begin, to: next ?? to };
  };
  const chunks = [];
  let first = 0;
  let count = 0;
  for (let index = 0; index < pages.length; index += 1) {
    const candidate = { ...chapter, [key]: pages.slice(first, index + 1) };
    const size = buildSummaryPrompt(candidate, { transcript, audio, visualEvidence, window: windowFor(first, count + 1) }).length;
    if (count && size > limit) {
      chunks.push({ ...chapter, [key]: pages.slice(first, first + count), window: windowFor(first, count) });
      first = index; count = 1;
    } else count += 1;
  }
  if (count) chunks.push({ ...chapter, [key]: pages.slice(first, first + count), window: windowFor(first, count) });
  return chunks;
}

/** Ask the model to merge per-segment notes of one chapter into one note. */
export function buildMergePrompt(chapterTitle, parts) {
  return [
    '你是课程笔记整理助手。下面是同一节课按时间顺序分段整理的笔记。请合并成一份完整、不重复的笔记。',
    '只使用分段笔记中已有的内容，不要补写新事实；分段笔记里标注“未能从材料确认”的内容保持原样。',
    `章节：${chapterTitle}`,
    '',
    ...parts.map((text, index) => `===== 第 ${index + 1}/${parts.length} 段 =====\n${text}`),
    '',
    '请输出（Markdown）：',
    '1. 本节概要（5-10句）', '2. 知识点列表（按讲课顺序，合并重复项，保留时间点）',
    '3. 老师强调或布置的内容', '4. 仍需人工核对的术语、公式或 OCR/转录错误（去重）',
  ].join('\n');
}

function markdownEntryPath(value, baseDir = null) {
  if (!value) return '';
  const raw = String(value);
  if (!baseDir || !isAbsolute(raw)) return raw.replaceAll('\\', '/');
  const rel = relative(resolve(baseDir), resolve(raw));
  // Keep links portable when a note is moved to another machine. A path
  // outside the index directory is still valid Markdown, but never expose
  // the builder's absolute Windows drive path in the generated note.
  return rel.replaceAll(sep, '/');
}

export function buildCourseIndex({ title = '课程笔记', entries = [], baseDir = null } = {}) {
  const lines = [`# ${title}`, '', '本目录只汇总已确认的 PPT/OCR、字幕和 ASR 证据。', ''];
  for (const entry of entries) {
    const label = entry.title || entry.chapter || entry.lessonId || '未命名课次';
    const targetPath = markdownEntryPath(entry.path, baseDir);
    const pdfPath = markdownEntryPath(entry.pdfPath || entry.pdf, baseDir);
    const target = targetPath ? `[${label}](${targetPath})${pdfPath ? ` ([PDF](${pdfPath}))` : ''}` : label;
    lines.push(`- ${target}${entry.status === 'failed' ? `：生成失败（${entry.error || '未知原因'}）` : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Render one Markdown note with the portable Python/Pillow runtime. */
export async function writeSummaryPdf(markdownPath, pdfPath, { title = '课程笔记' } = {}) {
  const python = process.env.PYTHON || 'python';
  const child = spawn(python, [SUMMARY_PDF_SCRIPT, resolve(markdownPath), resolve(pdfPath), '--title', String(title)], {
    cwd: dirname(SUMMARY_PDF_SCRIPT),
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error(`课程笔记 PDF 生成失败${stderr.trim() ? `：${stderr.trim()}` : ''}`);
  return resolve(pdfPath);
}

function redactSecrets(text, apiKey) {
  let value = String(text);
  if (apiKey && String(apiKey).length >= 4) value = value.split(String(apiKey)).join('***');
  return value.replace(/\b(sk-[A-Za-z0-9_-]{2})[A-Za-z0-9_-]{6,}/g, '$1***').replace(/(Bearer\s+)\S+/gi, '$1***');
}

export class SummaryCancelledError extends Error {
  constructor() { super('课程笔记任务已取消'); this.name = 'SummaryCancelledError'; this.code = 'SUMMARY_CANCELLED'; }
}
function throwIfCancelled(signal) {
  if (signal?.aborted) throw new SummaryCancelledError();
}

export async function callSummaryModel(prompt, {
  endpoint, model = 'gpt-4o-mini', apiKey, wireApi = 'chat', temperature = 0.1,
  maxOutputTokens = 4096, fetchImpl = fetch, timeoutMs = 120_000,
  retries = 2, retryBaseMs = 2_000, sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  signal = null, fallbackFetchImpl = null, proxyLabel = null, onTransport = null,
} = {}) {
  if (!endpoint) throw new Error('summary endpoint is required');
  throwIfCancelled(signal);
  // Direct first; on a transport failure switch once to the system proxy
  // (the route the Electron window uses) and keep it for later attempts.
  let transport = 'direct';
  let directReason = null;
  const useFallback = Boolean(fallbackFetchImpl) && !isLoopback(endpoint);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('summary timeoutMs must be positive');
  if (!Number.isInteger(retries) || retries < 0 || retries > 5) throw new Error('summary retries must be between 0 and 5');
  if (!Number.isFinite(retryBaseMs) || retryBaseMs < 0) throw new Error('summary retryBaseMs must be non-negative');
  const base = endpoint.replace(/\/$/, '');
  const responses = String(wireApi).toLowerCase() === 'responses';
  const suffix = responses ? '/responses' : '/chat/completions';
  const url = /\/(?:chat\/completions|responses)$/i.test(base) ? base : `${base}${suffix}`;
  // Cloudflare-backed gateways commonly return 504 after waiting for a slow
  // upstream model. A large output budget makes that timeout more likely, so
  // a retry may lower the budget while preserving the same prompt and model.
  // Keep the caller's value as the first attempt and never mutate its config.
  // Keep every OCR summary within the practical latency envelope of common
  // OpenAI-compatible gateways. The caller's setting remains an upper bound,
  // but this structured note format does not need a 30k-token generation.
  let attemptMaxOutputTokens = Math.min(maxOutputTokens, 2048);
  let reducedAfterGatewayTimeout = false;
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    throwIfCancelled(signal);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const forwardCancel = () => controller?.abort();
    signal?.addEventListener?.('abort', forwardCancel, { once: true });
    try {
      const body = responses
        ? { model, input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }], temperature, max_output_tokens: attemptMaxOutputTokens }
        : { model, temperature, max_tokens: attemptMaxOutputTokens, messages: [{ role: 'user', content: prompt }] };
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(body),
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!response.ok) {
        const status = Number(response.status);
        let detail = '';
        try {
          const raw = typeof response.text === 'function' ? await response.text() : '';
          // Some providers echo the rejected key in the error body; it must not
          // reach the persisted task error.
          detail = redactSecrets(raw.replace(/\s+/g, ' ').trim(), apiKey).slice(0, 300);
        } catch { /* Some test doubles only expose json(). */ }
        const retryable = status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
        if (!retryable || attempt >= retries) {
          const hint = describeHttpStatus(status);
          throw Object.assign(new Error(`summary model HTTP ${response.status}${hint ? `（${hint}${transport === 'proxy' ? '，经系统代理' : ''}）` : ''}${detail ? `：${detail}` : ''}`), { httpStatus: status });
        }
        const gatewayTimeout = status === 504 || /cloudflare|gateway timeout|upstream timeout|upstream connect/i.test(detail);
        if (gatewayTimeout && !reducedAfterGatewayTimeout && attemptMaxOutputTokens > 1024) {
          attemptMaxOutputTokens = Math.max(1024, Math.floor(attemptMaxOutputTokens / 2));
          reducedAfterGatewayTimeout = true;
        }
        const retryAfter = Number(response.headers?.get?.('retry-after'));
        const delay = Number.isFinite(retryAfter) && retryAfter >= 0
          ? retryAfter * 1000
          : retryBaseMs * (2 ** attempt);
        await sleepImpl(delay);
        throwIfCancelled(signal);
        continue;
      }
      const data = await response.json();
      const text = responses
        ? (data?.output_text ?? data?.output?.flatMap((item) => item.content ?? []).map((item) => item.text).filter(Boolean).join('\n'))
        : data?.choices?.[0]?.message?.content;
      if (!text) throw new Error('summary model returned no text');
      return text;
    } catch (error) {
      lastError = error;
      throwIfCancelled(signal);
      if (error?.httpStatus) throw error;
      if (useFallback && transport === 'direct' && isTransportError(error)) {
        transport = 'proxy';
        fetchImpl = fallbackFetchImpl;
        directReason = describeNetworkError(error, { endpoint });
        if (typeof onTransport === 'function') onTransport({ transport, reason: directReason });
        attempt -= 1;
        continue;
      }
      const retryable = error?.name === 'AbortError' || isTransportError(error);
      if (!retryable || attempt >= retries) {
        if (!retryable) throw error;
        throw Object.assign(new Error(`${describeNetworkError(error, { endpoint, proxy: proxyLabel })}${directReason ? `；此前${directReason}` : ''}`), { cause: error, transport });
      }
      await sleepImpl(retryBaseMs * (2 ** attempt));
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', forwardCancel);
    }
  }
  throw lastError || new Error('summary model request failed');
}

/**
 * Generate per-chapter notes from a course.json and write an index next to it.
 * The API key is consumed only in memory and is never written to the result.
 */
export async function generateSummaryArtifacts(courseFile, {
  endpoint,
  model,
  apiKey,
  wireApi,
  temperature,
  maxOutputTokens,
  includePdf = false,
  transcript = null,
  outputDir = null,
  audio = null,
  timeoutMs = 120_000,
  retries = 2,
  retryBaseMs = 2_000,
  fetchImpl = fetch,
  sleepImpl,
  onProgress = null,
  maxPromptChars = DEFAULT_MAX_PROMPT_CHARS,
  signal = null,
  fallbackFetchImpl = null,
  proxyLabel = null,
} = {}) {
  throwIfCancelled(signal);
  const coursePath = resolve(courseFile);
  let course = JSON.parse(await readFile(coursePath, 'utf8'));
  let reviewManifest = null;
  try { reviewManifest = await loadReviewManifest(resolve(dirname(coursePath), 'review-manifest.json')); } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`页面校对清单无法读取：${error.message}`);
  }
  course = reviewedCourseEvidence(course, reviewManifest);
  const config = normalizeSummaryConfig({ endpoint, model, wireApi, temperature, maxOutputTokens, includePdf });
  const localEndpoint = isLoopback(config.endpoint);
  if (config.endpoint && !apiKey && !localEndpoint) throw new Error('总结 API 已配置，但没有可用 API Key');
  // A local OpenAI-compatible gateway is allowed to authenticate through its
  // local process/socket and therefore does not require a cloud API key. Keep
  // the same distinction here as in the validation above so configured local
  // services are actually called instead of silently falling back to the
  // evidence-only prompt.
  const usableEndpoint = Boolean(config.endpoint && (apiKey || localEndpoint));
  const root = resolve(outputDir || dirname(coursePath));
  await mkdir(root, { recursive: true });
  let transcriptPayload = transcript;
  if (transcriptPayload == null) {
    try { transcriptPayload = JSON.parse(await readFile(resolve(dirname(coursePath), 'transcript.json'), 'utf8')); } catch { transcriptPayload = []; }
  }
  const normalizedTranscript = normalizeTranscriptPayload(transcriptPayload);
  let audioState = audio;
  if (audioState == null) {
    try { audioState = JSON.parse(await readFile(resolve(dirname(coursePath), 'lesson-media-manifest.json'), 'utf8')).audio || null; } catch { audioState = null; }
  }
  const reportProgress = async (payload) => {
    if (typeof onProgress !== 'function') return;
    try { await onProgress(payload); } catch { /* progress persistence must not fail the summary */ }
  };
  let visualEvidence = [];
  try {
    const media = JSON.parse(await readFile(resolve(dirname(coursePath), 'lesson-media-manifest.json'), 'utf8'));
    const track2Manifest = await ensureTrack2Storyboard(media, dirname(coursePath), () => reportProgress({ phase: 'track2-storyboard' }));
    if (track2Manifest) visualEvidence = storyboardEvidence(JSON.parse(await readFile(track2Manifest, 'utf8')));
  } catch { visualEvidence = []; }
  const entries = [];
  // Once the direct route failed and the proxy worked, keep using the proxy.
  let activeFetch = fetchImpl;
  const chapterCount = (course.chapters ?? []).length;
  const chapters = course.chapters ?? [];
  const chapterStart = (chapter) => Math.min(...(chapter?.pages ?? chapter?.slides ?? []).map((page) => Number(page.firstSeen)).filter(Number.isFinite));
  const callModel = (prompt) => callSummaryModel(prompt, { ...config, apiKey, fetchImpl: activeFetch, timeoutMs, retries, retryBaseMs, sleepImpl, signal, fallbackFetchImpl: activeFetch === fetchImpl ? fallbackFetchImpl : null, proxyLabel, onTransport: ({ transport, reason }) => { if (transport === 'proxy') { activeFetch = fallbackFetchImpl; void reportProgress({ phase: 'transport', transport, reason }); } } });
  for (const [position, chapter] of chapters.entries()) {
    const chapterIndex = entries.length;
    const chapterDir = resolve(root, chapter.directory || '01-未分类');
    await mkdir(chapterDir, { recursive: true });
    // Chapters split the lecture timeline: speech before the first slide goes
    // to the first chapter, speech after a chapter's last slide stays with it
    // until the next chapter starts.
    const nextStart = chapters.slice(position + 1).map(chapterStart).find(Number.isFinite);
    const chunks = splitSummaryChapter(chapter, { maxPromptChars, transcript: normalizedTranscript, audio: audioState, visualEvidence, from: position === 0 ? 0 : null, to: nextStart ?? Infinity });
    const texts = [];
    for (const [index, chunk] of chunks.entries()) {
      throwIfCancelled(signal);
      await reportProgress({ phase: 'chunk-start', chapter: chapter.chapter || '未分类', chapterIndex, chapterCount, chunkIndex: index, chunkCount: chunks.length });
      const { from: lo, to: hi } = chunk.window;
      const chapterEvidenceTimes = visualEvidence.filter((item) => item.to >= lo && item.from <= hi);
      const prompt = buildSummaryPrompt(chunk, { transcript: normalizedTranscript, audio: audioState, visualEvidence: chapterEvidenceTimes, window: chunk.window });
      const text = usableEndpoint
        ? await callModel(prompt)
        : `# ${chapter.chapter || '未分类'}${chunks.length > 1 ? `（第 ${index + 1}/${chunks.length} 部分）` : ''}\n\n> 未配置可用总结模型。以下是基于已确认证据生成的提示词，未进行事实补写。\n\n~~~text\n${prompt}\n~~~\n`;
      texts.push(text);
      await reportProgress({ phase: 'chunk-complete', chapter: chapter.chapter || '未分类', chapterIndex, chapterCount, chunkIndex: index, chunkCount: chunks.length });
    }
    let merged = null;
    if (usableEndpoint && texts.length > 1) {
      // Keep the per-segment notes, then merge them into one readable note.
      const partsFile = resolve(chapterDir, 'summary-parts.md');
      await writeFile(partsFile, texts.map((text, index) => `## ${chapter.chapter || '未分类'}（第 ${index + 1}/${texts.length} 段）\n\n${text}`).join('\n\n---\n\n'), 'utf8');
      throwIfCancelled(signal);
      await reportProgress({ phase: 'merge', chapter: chapter.chapter || '未分类', chapterIndex, chapterCount, chunkCount: chunks.length });
      try { merged = await callModel(buildMergePrompt(chapter.chapter || '未分类', texts)); }
      catch (error) { if (error?.code === 'SUMMARY_CANCELLED') throw error; merged = null; }
    }
    const text = merged ?? (texts.length > 1 ? texts.map((part, index) => `## ${chapter.chapter || '未分类'}（第 ${index + 1}/${texts.length} 部分）\n\n${part}`).join('\n\n---\n\n') : texts[0] ?? '');
    const target = resolve(chapterDir, 'summary.md');
    await writeFile(target, text, 'utf8');
    const pdfPath = config.includePdf ? await writeSummaryPdf(target, resolve(chapterDir, 'summary.pdf'), { title: chapter.chapter || course.title || '课程笔记' }) : null;
    entries.push({ chapter: chapter.chapter, path: target, pdfPath, status: 'completed' });
    await reportProgress({ phase: 'chapter-complete', chapter: chapter.chapter || '未分类', chapterIndex, chapterCount, chunkCount: chunks.length, path: target });
  }
  // Verbatim lecture transcript grouped by page; written whenever speech exists.
  let transcriptDoc = null;
  let transcriptPdf = null;
  if (normalizedTranscript.some((segment) => String(segment.text ?? segment.content ?? '').trim())) {
    transcriptDoc = resolve(root, TRANSCRIPT_DOC_NAME);
    await writeFile(transcriptDoc, buildTranscriptDocument(course, normalizedTranscript), 'utf8');
    if (config.includePdf) transcriptPdf = await writeSummaryPdf(transcriptDoc, transcriptDoc.replace(/\.md$/i, '.pdf'), { title: `${course.title || '课程'} · 讲解逐字稿` });
  }
  const index = resolve(root, 'course-summary.md');
  await writeFile(index, buildCourseIndex({ title: course.title || '课程笔记', entries, baseDir: root }), 'utf8');
  const pdf = config.includePdf ? await writeSummaryPdf(index, resolve(root, 'course-summary.pdf'), { title: course.title || '课程笔记' }) : null;
  await writeFile(resolve(root, 'summary-index.json'), JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), entries }, null, 2), 'utf8');
  return { courseFile: coursePath, index, pdf, entries, configured: usableEndpoint, transcriptDoc, transcriptPdf };
}
