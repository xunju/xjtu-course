#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { extractEmbeddedTranscript, parseSrt, transcribeCourse, transcriptStatus } from '../src/course/transcript.js';
import { canTranscribe, effectiveAsrKey, resolveAsrConfig } from '../src/storyboard/asr.js';
import { ensureAsr, isOwned, scheduleStop } from '../src/storyboard/asr-lifecycle.js';
import { probeLocalAudio } from '../src/course/audio-extract.js';

const [input, ...args] = process.argv.slice(2);
if (!input) throw new Error('usage: course-transcript <video.mp4> --out transcript.json [--transcript-file cues.srt|cues.json]');
const i = args.indexOf('--out');
if (i < 0 || !args[i + 1]) throw new Error('--out transcript.json is required');
const output = resolve(args[i + 1]);
const ti = args.indexOf('--transcript-file');
let result;
if (ti >= 0 && args[ti + 1]) {
  const transcriptFile = resolve(args[ti + 1]);
  const raw = await readFile(transcriptFile, 'utf8');
  if (transcriptFile.toLowerCase().endsWith('.srt')) {
    result = { source: 'file', segments: parseSrt(raw), reason: null, file: transcriptFile };
  } else {
    const parsed = JSON.parse(raw);
    const segments = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.segments) ? parsed.segments : []);
    result = { source: 'file', segments, reason: segments.length ? null : 'transcript file contained no segments', file: transcriptFile };
  }
} else {
  result = await extractEmbeddedTranscript(resolve(input));
}
// Use the same ASR configuration as storyboard and the optional local
// component.  The old CLI only checked DSH_ASR_BASE_URL, which meant an
// installed component configured through ~/.dsh/asr.json was silently ignored
// by the course-PDF transcript step.
// A video without any audio stream cannot be transcribed; say so plainly
// instead of surfacing ffmpeg's "Output file does not contain any stream".
const inputHasAudio = result.segments.length ? true : probeLocalAudio(resolve(input));
if (!result.segments.length && inputHasAudio === false) {
  result = { source: 'no-audio', segments: [], reason: '该视频文件没有音轨（通常是只有画面的 PPT/屏幕轨道），需要改用有声音的轨道' };
}
if (!result.segments.length && result.source !== 'no-audio') {
  const asr = resolveAsrConfig();
  const apiKey = effectiveAsrKey(asr);
  if (canTranscribe(asr, apiKey)) {
    let lifecycle = null;
    try {
      lifecycle = await ensureAsr({ baseUrl: asr.baseUrl, config: asr });
      result = await transcribeCourse(resolve(input), {
        baseUrl: asr.baseUrl,
        model: asr.model,
        apiKey,
        language: asr.language,
      });
    } catch (error) {
      result = { source: 'asr-failed', segments: [], reason: String(error?.message ?? error).slice(-500) };
    } finally {
      if (lifecycle?.owned || isOwned()) scheduleStop({ owned: true, config: asr, baseUrl: asr.baseUrl });
    }
  }
}
const asrConfig = resolveAsrConfig();
const payload = { input: resolve(input), ...result, status: transcriptStatus(result, { asrConfigured: canTranscribe(asrConfig, effectiveAsrKey(asrConfig)) }) };
await writeFile(output, JSON.stringify(payload, null, 2), 'utf8');
console.log(JSON.stringify({ output, ...payload.status }, null, 2));
