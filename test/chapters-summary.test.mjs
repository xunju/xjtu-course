import test from 'node:test';
import assert from 'node:assert/strict';
import { assignChapters, chapterHeading } from '../src/course/chapters.js';
import { buildSummaryPrompt, buildCourseIndex, callSummaryModel, generateSummaryArtifacts, normalizeSummaryConfig, normalizeTranscriptPayload, storyboardEvidence } from '../src/course/course-summary.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { normalizeOcrText } from '../src/course/slide-versions.js';

test('cleans recorder overlays from exported OCR text', () => {
  assert.equal(normalizeOcrText('2026年09月14日星期一 14:33:21 dongyi1_d301 课程内容'), '课程内容');
  assert.equal(normalizeOcrText('6年09月14日星期一15：27：21 第1章 造概述 dongyil_d3o1'), '第1章 造概述');
});

test('normalizes wrapped transcript output from course-transcript', () => {
  const segments = [{ start: 1, end: 2, text: '内容' }];
  assert.deepEqual(normalizeTranscriptPayload({ segments, status: { state: 'ready' } }), segments);
  assert.deepEqual(normalizeTranscriptPayload(segments), segments);
  assert.deepEqual(normalizeTranscriptPayload({ status: { state: 'not-configured' } }), []);
});

test('detects chapter headings and carries them forward', () => {
  assert.equal(chapterHeading('课程内容：第 2 章 词法分析'), '第2章 词法分析');
  assert.equal(chapterHeading('第1章 造概述'), '第1章 概述');
  const out = assignChapters([
    { firstSeen: 0, versions: [{ ocrText: '课程介绍' }] },
    { firstSeen: 5, versions: [{ ocrText: '第1章 概述' }] },
    { firstSeen: 10, versions: [{ ocrText: '基本概念' }] },
  ]);
  assert.deepEqual(out.map((x) => x.chapter), ['未分类', '第1章 概述', '第1章 概述']);
});

test('builds evidence prompt and calls an OpenAI-compatible endpoint', async () => {
  const prompt = buildSummaryPrompt({ chapter: '第1章', pages: [{ versionId: 's1-v1', firstSeen: 1, occurrences: [1], ocrText: '定义' }] }, {
    transcript: [{ start: 0, end: 4, text: '老师讲定义' }],
  });
  assert.match(prompt, /PPT 页面证据/);
  assert.match(prompt, /老师讲定义/);
  assert.match(buildSummaryPrompt({ chapter: '第1章', pages: [] }, { audio: { audioWarning: 'no-audio' } }), /无音频/);
  const result = await callSummaryModel(prompt, {
    endpoint: 'https://summary.test/v1', apiKey: 'secret',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://summary.test/v1/chat/completions');
      assert.equal(init.headers.authorization, 'Bearer secret');
      return new Response(JSON.stringify({ choices: [{ message: { content: '摘要' } }] }), { status: 200 });
    },
  });
  assert.equal(result, '摘要');
});

test('supports the OpenAI Responses wire API used by compatible gateways', async () => {
  const result = await callSummaryModel('请总结', {
    endpoint: 'https://gateway.test/v1', model: 'gpt-5.5', wireApi: 'responses',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://gateway.test/v1/responses');
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'gpt-5.5');
      assert.equal(body.input[0].content[0].text, '请总结');
      return new Response(JSON.stringify({ output_text: '响应摘要' }), { status: 200 });
    },
  });
  assert.equal(result, '响应摘要');
});

test('retries rate limits and network timeouts without changing the request contract', async () => {
  let calls = 0;
  const delays = [];
  const result = await callSummaryModel('请重试', {
    endpoint: 'https://gateway.test/v1', apiKey: 'secret', retries: 2, retryBaseMs: 7,
    sleepImpl: async (ms) => { delays.push(ms); },
    fetchImpl: async (_url, init) => {
      calls += 1;
      assert.equal(init.headers.authorization, 'Bearer secret');
      if (calls < 3) return new Response('', { status: 429, headers: { 'retry-after': '0' } });
      return new Response(JSON.stringify({ choices: [{ message: { content: '重试成功' } }] }), { status: 200 });
    },
  });
  assert.equal(result, '重试成功');
  assert.equal(calls, 3);
  assert.deepEqual(delays, [0, 0]);
});

test('reduces the output budget once when a gateway returns a Cloudflare 504', async () => {
  let calls = 0;
  const budgets = [];
  const result = await callSummaryModel('请处理较慢的总结', {
    endpoint: 'https://gateway.test/v1', apiKey: 'secret', maxOutputTokens: 4096, retries: 1, retryBaseMs: 0,
    sleepImpl: async () => {},
    fetchImpl: async (_url, init) => {
      calls += 1;
      const body = JSON.parse(init.body);
      budgets.push(body.max_tokens);
      if (calls === 1) return new Response('<html><title>504 Gateway Time-out</title>cloudflare</html>', { status: 504 });
      return new Response(JSON.stringify({ choices: [{ message: { content: '降级预算后成功' } }] }), { status: 200 });
    },
  });
  assert.equal(result, '降级预算后成功');
  assert.equal(calls, 2);
  assert.deepEqual(budgets, [2048, 1024]);
});

test('calls a local OpenAI-compatible summary endpoint without an API key', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xjtu-summary-local-'));
  try {
    const courseFile = join(root, 'course.json');
    await writeFile(courseFile, JSON.stringify({
      title: '本地网关课程',
      chapters: [{ chapter: '第一节', directory: '01-第一节', pages: [{ slideId: 's1', firstSeen: 1, occurrences: [2], ocrText: '定义' }] }],
    }), 'utf8');
    let calls = 0;
    const result = await generateSummaryArtifacts(courseFile, {
      endpoint: 'http://127.0.0.1:8765/v1',
      outputDir: join(root, 'notes'),
      fetchImpl: async (url, init) => {
        calls += 1;
        assert.equal(url, 'http://127.0.0.1:8765/v1/chat/completions');
        assert.equal(init.headers.authorization, undefined);
        return new Response(JSON.stringify({ choices: [{ message: { content: '# 本地模型摘要' } }] }), { status: 200 });
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.configured, true);
    assert.equal(await readFile(result.entries[0].path, 'utf8'), '# 本地模型摘要');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('recognizes a loopback summary endpoint without a port or path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xjtu-summary-local-root-'));
  try {
    const courseFile = join(root, 'course.json');
    await writeFile(courseFile, JSON.stringify({ title: '本地根端点', chapters: [] }), 'utf8');
    const result = await generateSummaryArtifacts(courseFile, { endpoint: 'http://localhost' });
    assert.equal(result.configured, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('still rejects a cloud summary endpoint without an API key', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xjtu-summary-cloud-'));
  try {
    const courseFile = join(root, 'course.json');
    await writeFile(courseFile, JSON.stringify({ title: '课程', chapters: [] }), 'utf8');
    await assert.rejects(
      generateSummaryArtifacts(courseFile, { endpoint: 'https://api.deepseek.com/v1' }),
      /没有可用 API Key/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('normalizes DeepSeek and gateway summary settings without retaining a key', () => {
  assert.deepEqual(normalizeSummaryConfig({ endpoint: 'https://api.deepseek.com/', model: 'deepseek-chat', wireApi: 'chat', temperature: 0.2, maxOutputTokens: 2048 }), {
    endpoint: 'https://api.deepseek.com', model: 'deepseek-chat', wireApi: 'chat', temperature: 0.2, maxOutputTokens: 2048, includePdf: false,
  });
  assert.equal(normalizeSummaryConfig({ includePdf: true }).includePdf, true);
  assert.doesNotMatch(JSON.stringify(normalizeSummaryConfig({ endpoint: 'https://gateway.test', apiKey: 'secret' })), /secret/);
  assert.match(buildCourseIndex({ title: '课程', entries: [{ title: '第一节', path: '01/summary.md' }] }), /第一节/);
});

test('course indexes convert absolute output paths to portable relative links', () => {
  const index = buildCourseIndex({
    title: '课程',
    baseDir: join(tmpdir(), '课程输出', 'notes'),
    entries: [{ title: '第一节', path: join(tmpdir(), '课程输出', 'notes', '01-未分类', 'summary.md') }],
  });
  assert.match(index, /\[第一节\]\(01-未分类\/summary\.md\)/);
  assert.ok(!index.includes(tmpdir()), 'absolute output paths must not leak into the index');
});

test('summary prompt accepts reusable track-2 storyboard timing evidence', () => {
  const evidence = storyboardEvidence({ sheets: [{ sheet: 1, cells: [{ t_start: 12, t_end: 18, t_frame: 14 }] }] });
  assert.deepEqual(evidence, [{ sheet: 1, from: 12, to: 18, frame: 14 }]);
  const prompt = buildSummaryPrompt({ chapter: '第1章', pages: [{ firstSeen: 12, occurrences: [18], ocrText: '定义' }] }, { visualEvidence: evidence });
  assert.match(prompt, /轨道 2 分镜时间证据/);
  assert.match(prompt, /"from": 12/);
});
