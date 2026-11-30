/** Build and optionally send evidence-grounded chapter summary prompts. */

import { normalizeOcrText } from './slide-versions.js';
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { dirname, relative, resolve, sep, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runStoryboard } from '../storyboard/index.js';
import { isLoopback } from '../storyboard/asr.js';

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
  const lo = Math.min(...evidence.map((item) => Number(item.time)).filter(Number.isFinite), 0);
  const hi = Math.max(...evidence.flatMap((item) => item.occurrences).filter(Number.isFinite), lo);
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

async function ensureTrack2Storyboard(media, lessonDir) {
  const existing = media?.storyboardTrack2?.manifest
    || (media?.storyboard?.sourceTrack === '2' ? media.storyboard.manifest : null);
  if (existing) {
    const existingPath = resolve(lessonDir, existing);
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

export function buildSummaryPrompt(chapter, { transcript = [], audio = null, visualEvidence = [] } = {}) {
  const evidence = chapterEvidence(chapter);
  const { lo, hi } = chapterTimeBounds(chapter);
  const speech = transcript.filter((s) => Number(s.start ?? s.from ?? 0) <= hi
    && Number(s.end ?? s.to ?? 0) >= lo)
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
export function splitSummaryChapter(chapter, { maxPromptChars = 1000, transcript = [], audio = null, visualEvidence = [] } = {}) {
  const key = Array.isArray(chapter?.pages) ? 'pages' : 'slides';
  const pages = Array.isArray(chapter?.[key]) ? chapter[key] : [];
  if (pages.length === 0) return [{ ...chapter, [key]: [] }];
  const limit = Number.isFinite(maxPromptChars) && maxPromptChars >= 800 ? Math.floor(maxPromptChars) : 1000;
  const chunks = [];
  let current = [];
  for (const page of pages) {
    const candidate = { ...chapter, [key]: [...current, page] };
    const size = buildSummaryPrompt(candidate, { transcript, audio, visualEvidence }).length;
    if (current.length && size > limit) {
      chunks.push({ ...chapter, [key]: current });
      current = [page];
    } else {
      current.push(page);
    }
  }
  if (current.length) chunks.push({ ...chapter, [key]: current });
  return chunks;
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

export async function callSummaryModel(prompt, {
  endpoint, model = 'gpt-4o-mini', apiKey, wireApi = 'chat', temperature = 0.1,
  maxOutputTokens = 4096, fetchImpl = fetch, timeoutMs = 120_000,
  retries = 2, retryBaseMs = 2_000, sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!endpoint) throw new Error('summary endpoint is required');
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
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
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
          detail = raw.replace(/\s+/g, ' ').trim().slice(0, 300);
        } catch { /* Some test doubles only expose json(). */ }
        const retryable = status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
        if (!retryable || attempt >= retries) throw new Error(`summary model HTTP ${response.status}${detail ? `：${detail}` : ''}`);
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
      const retryable = error?.name === 'AbortError' || /(?:fetch|network|timeout|socket|ECONNRESET|ETIMEDOUT)/i.test(String(error?.message ?? error));
      if (!retryable || attempt >= retries) throw error;
      await sleepImpl(retryBaseMs * (2 ** attempt));
    } finally {
      if (timer) clearTimeout(timer);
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
  maxPromptChars = 1000,
} = {}) {
  const coursePath = resolve(courseFile);
  const course = JSON.parse(await readFile(coursePath, 'utf8'));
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
  let visualEvidence = [];
  try {
    const media = JSON.parse(await readFile(resolve(dirname(coursePath), 'lesson-media-manifest.json'), 'utf8'));
    const track2Manifest = await ensureTrack2Storyboard(media, dirname(coursePath));
    if (track2Manifest) visualEvidence = storyboardEvidence(JSON.parse(await readFile(track2Manifest, 'utf8')));
  } catch { visualEvidence = []; }
  const entries = [];
  const reportProgress = async (payload) => {
    if (typeof onProgress !== 'function') return;
    try { await onProgress(payload); } catch { /* progress persistence must not fail the summary */ }
  };
  const chapterCount = (course.chapters ?? []).length;
  for (const chapter of course.chapters ?? []) {
    const chapterIndex = entries.length;
    const chapterDir = resolve(root, chapter.directory || '01-未分类');
    await mkdir(chapterDir, { recursive: true });
    const chunks = splitSummaryChapter(chapter, { maxPromptChars, transcript: normalizedTranscript, audio: audioState, visualEvidence });
    const texts = [];
    for (const [index, chunk] of chunks.entries()) {
      await reportProgress({ phase: 'chunk-start', chapter: chapter.chapter || '未分类', chapterIndex, chapterCount, chunkIndex: index, chunkCount: chunks.length });
      const { lo, hi } = chapterTimeBounds(chunk);
      const chapterEvidenceTimes = visualEvidence.filter((item) => item.to >= lo && item.from <= hi);
      const prompt = buildSummaryPrompt(chunk, { transcript: normalizedTranscript, audio: audioState, visualEvidence: chapterEvidenceTimes });
      const text = usableEndpoint
        ? await callSummaryModel(prompt, { ...config, apiKey, fetchImpl, timeoutMs, retries, retryBaseMs, sleepImpl })
        : `# ${chapter.chapter || '未分类'}${chunks.length > 1 ? `（第 ${index + 1}/${chunks.length} 部分）` : ''}\n\n> 未配置可用总结模型。以下是基于已确认证据生成的提示词，未进行事实补写。\n\n~~~text\n${prompt}\n~~~\n`;
      texts.push(chunks.length > 1 ? `## ${chapter.chapter || '未分类'}（第 ${index + 1}/${chunks.length} 部分）\n\n${text}` : text);
      await reportProgress({ phase: 'chunk-complete', chapter: chapter.chapter || '未分类', chapterIndex, chapterCount, chunkIndex: index, chunkCount: chunks.length });
    }
    const text = texts.join('\n\n---\n\n');
    const target = resolve(chapterDir, 'summary.md');
    await writeFile(target, text, 'utf8');
    const pdfPath = config.includePdf ? await writeSummaryPdf(target, resolve(chapterDir, 'summary.pdf'), { title: chapter.chapter || course.title || '课程笔记' }) : null;
    entries.push({ chapter: chapter.chapter, path: target, pdfPath, status: 'completed' });
    await reportProgress({ phase: 'chapter-complete', chapter: chapter.chapter || '未分类', chapterIndex, chapterCount, chunkCount: chunks.length, path: target });
  }
  const index = resolve(root, 'course-summary.md');
  await writeFile(index, buildCourseIndex({ title: course.title || '课程笔记', entries, baseDir: root }), 'utf8');
  const pdf = config.includePdf ? await writeSummaryPdf(index, resolve(root, 'course-summary.pdf'), { title: course.title || '课程笔记' }) : null;
  await writeFile(resolve(root, 'summary-index.json'), JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), entries }, null, 2), 'utf8');
  return { courseFile: coursePath, index, pdf, entries, configured: usableEndpoint };
}
