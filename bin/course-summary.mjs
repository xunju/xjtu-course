#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { generateSummaryArtifacts, normalizeTranscriptPayload } from '../src/course/course-summary.js';

const [courseFile, ...args] = process.argv.slice(2);
if (!courseFile) {
  throw new Error('usage: course-summary <course.json> [--transcript transcript.json] [--endpoint URL] [--model MODEL] [--wire-api chat|responses] [--output-dir DIR] [--include-pdf] [--timeout-ms N] [--retries N] [--retry-base-ms N]');
}

const value = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : fallback;
};
const transcriptFile = value('--transcript', null);
const transcriptPayload = transcriptFile ? JSON.parse(await readFile(resolve(transcriptFile), 'utf8')) : null;
const endpoint = value('--endpoint', process.env.COURSE_SUMMARY_ENDPOINT || null);
const model = value('--model', process.env.COURSE_SUMMARY_MODEL || 'gpt-4o-mini');
const wireApi = value('--wire-api', process.env.COURSE_SUMMARY_WIRE_API || 'chat');
const outputDir = value('--output-dir', null);
const temperature = Number(value('--temperature', process.env.COURSE_SUMMARY_TEMPERATURE || '0.1'));
const maxOutputTokens = Number(value('--max-output-tokens', process.env.COURSE_SUMMARY_MAX_OUTPUT_TOKENS || '4096'));
const timeoutMs = Number(value('--timeout-ms', process.env.COURSE_SUMMARY_TIMEOUT_MS || '120000'));
const retries = Number(value('--retries', process.env.COURSE_SUMMARY_RETRIES || '2'));
const retryBaseMs = Number(value('--retry-base-ms', process.env.COURSE_SUMMARY_RETRY_BASE_MS || '2000'));
const apiKey = process.env.COURSE_SUMMARY_KEY;

const result = await generateSummaryArtifacts(resolve(courseFile), {
  endpoint,
  model,
  apiKey,
  wireApi,
  temperature,
  maxOutputTokens,
  timeoutMs,
  retries,
  retryBaseMs,
  includePdf: args.includes('--include-pdf'),
  transcript: transcriptPayload == null ? null : normalizeTranscriptPayload(transcriptPayload),
  outputDir,
});
console.log(JSON.stringify(result, null, 2));
