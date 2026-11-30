/**
 * End-to-end ASR self test used by the desktop "测试转录" button.
 *
 * It answers the question users actually have after installing the component:
 * "will lecture audio be transcribed?" It starts the on-demand local service
 * when needed, sends a short generated clip to /audio/transcriptions and then
 * schedules the service to stop again, exactly as the PDF pipeline does.
 */

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canTranscribe, describeAsrTarget, effectiveAsrKey, isLoopback, resolveAsrConfig, transcribe } from './asr.js';
import { ensureAsr, isOwned, scheduleStop } from './asr-lifecycle.js';

function makeClip(path, ffmpeg) {
  return new Promise((resolveRun, rejectRun) => {
    // Two short tones separated by silence: a valid 16 kHz speech-like clip
    // that every OpenAI-compatible ASR server accepts.
    const child = spawn(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=1.2:sample_rate=16000', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-filter_complex', '[0][1]concat=n=2:v=0:a=1[a]', '-map', '[a]', '-t', '3', '-ac', '1', path], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', rejectRun);
    child.on('close', (code) => code === 0 ? resolveRun() : rejectRun(new Error(`生成测试音频失败：${stderr.slice(-300)}`)));
  });
}

export async function testAsr({ config = resolveAsrConfig(), ffmpeg = process.env.FFMPEG || 'ffmpeg', ensure = ensureAsr, transcribeImpl = transcribe } = {}) {
  const target = describeAsrTarget(config);
  if (config.enabled === false) return { ok: false, mode: 'disabled', target, error: 'ASR 已在配置中关闭' };
  if (!config.baseUrl) return { ok: false, mode: 'none', target, error: '尚未配置转录服务：请安装本地 ASR 组件，或在 asr.json 配置云端兼容接口' };
  const apiKey = effectiveAsrKey(config);
  if (!canTranscribe(config, apiKey)) return { ok: false, mode: 'cloud', target, error: '云端 ASR 缺少 API Key' };
  const mode = isLoopback(config.baseUrl) ? 'local' : 'cloud';
  const dir = await mkdtemp(join(tmpdir(), 'xjtu-asr-test-'));
  let lifecycle = null;
  const started = Date.now();
  try {
    lifecycle = mode === 'local' ? await ensure({ baseUrl: config.baseUrl, config }) : null;
    const startupMs = Date.now() - started;
    if (lifecycle?.timedOut) return { ok: false, mode, target, startedService: true, startupMs, error: '本地 ASR 服务启动超时：可能模型较大或被安全软件拦截，请稍后重试' };
    const clip = join(dir, 'asr-test.wav');
    await makeClip(clip, ffmpeg);
    const requestStarted = Date.now();
    const result = await transcribeImpl({ input: clip, baseUrl: config.baseUrl, model: config.model, apiKey, language: config.language, timeoutMs: 120_000 });
    if (!result) return { ok: false, mode, target, startedService: Boolean(lifecycle?.started), startupMs, error: '转录服务没有返回结果' };
    return {
      ok: true, mode, target, model: result.model || config.model,
      startedService: Boolean(lifecycle?.started), startupMs, latencyMs: Date.now() - requestStarted,
      // The clip has no words; any recognised text is only shown for transparency.
      text: (result.segments || []).map((segment) => segment.text).join(' ').slice(0, 80),
    };
  } catch (error) {
    const message = String(error?.message ?? error);
    const unreachable = /fetch failed|ECONNREFUSED|ENOTFOUND|timeout/i.test(message);
    return { ok: false, mode, target, startedService: Boolean(lifecycle?.started), error: unreachable && mode === 'local' ? `无法连接本地 ASR 服务（${config.baseUrl}）：${message.slice(0, 200)}` : message.slice(0, 300) };
  } finally {
    if (lifecycle?.owned || (mode === 'local' && isOwned())) scheduleStop({ owned: true, config, baseUrl: config.baseUrl });
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
