/**
 * ASR component manifest and health check.
 *
 * This module deliberately has no side effects: it never starts or stops an
 * ASR server and it does not change the storyboard pipeline.  It gives the
 * desktop installer, a standalone CLI, and future UI code the same small
 * contract for answering "what is installed and what is missing?".
 */

import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import {
  canTranscribe,
  describeAsrTarget,
  effectiveAsrKey,
  isLoopback,
  resolveAsrConfig,
} from './asr.js';
import { lifecycleConfig, probeEndpoint } from './asr-lifecycle.js';

/**
 * Declarative list consumed by installers and doctor UIs.
 *
 * The project ships the client itself.  A local service and its model remain
 * user-provided because they can be FunASR, sherpa, whisper-server, or any
 * other server implementing docs/asr-contract.md.
 */
export const ASR_COMPONENT_MANIFEST = Object.freeze([
  Object.freeze({
    id: 'client',
    kind: 'bundled',
    required: true,
    label: 'OpenAI-compatible ASR client',
    install: 'Bundled with XJTU Course PDF',
  }),
  Object.freeze({
    id: 'config',
    kind: 'config',
    required: true,
    label: 'ASR configuration',
    install: 'Create $DSH_HOME/asr.json (or ~/.dsh/asr.json)',
  }),
  Object.freeze({
    id: 'endpoint',
    kind: 'service',
    required: true,
    label: 'OpenAI-compatible transcription endpoint',
    install: 'Run a local service or configure a cloud endpoint',
  }),
  Object.freeze({
    id: 'model',
    kind: 'model',
    required: true,
    label: 'Transcription model',
    install: 'Install the model required by the selected ASR service',
  }),
  Object.freeze({
    id: 'launcher',
    kind: 'lifecycle',
    required: false,
    label: 'Managed local-service launcher',
    install: 'Optional: set manage.start in asr.json',
  }),
]);

const STATUS = Object.freeze({ ok: 'ok', warn: 'warn', error: 'error', skipped: 'skipped' });

function component(id) {
  return ASR_COMPONENT_MANIFEST.find((item) => item.id === id);
}

function result(id, status, detail, extra = {}) {
  const meta = component(id);
  return {
    id,
    kind: meta?.kind,
    label: meta?.label ?? id,
    required: Boolean(meta?.required),
    status,
    detail,
    ...extra,
  };
}

function redactedConfig(cfg) {
  return {
    enabled: cfg.enabled !== false,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    language: cfg.language,
    source: cfg.source,
    ...(cfg.configPath ? { configPath: cfg.configPath } : {}),
    ...(cfg.manage ? {
      manage: {
        start: cfg.manage.start,
        ...(cfg.manage.stop ? { stop: cfg.manage.stop } : {}),
        ...(Number.isFinite(cfg.manage.waitMs) ? { waitMs: cfg.manage.waitMs } : {}),
        ...(Number.isFinite(cfg.manage.idleMs) ? { idleMs: cfg.manage.idleMs } : {}),
      },
    } : {}),
  };
}

function launcherPaths(start) {
  if (Array.isArray(start)) return start;
  if (typeof start === 'string' && start.trim()) return [start];
  return [];
}

function checkLauncher(config) {
  const life = lifecycleConfig(config);
  if (!life) {
    return result('launcher', STATUS.skipped, '没有配置 manage.start；需要时可由用户手动启动服务', {
      configured: false,
    });
  }

  const paths = launcherPaths(life.start);
  const absolute = paths.filter((p) => isAbsolute(String(p)));
  const missing = absolute.filter((p) => !existsSync(p));
  if (missing.length) {
    return result('launcher', STATUS.error, `启动命令引用了不存在的文件：${missing.join('、')}`, {
      configured: true,
      start: life.start,
      missing,
    });
  }
  const detail = absolute.length
    ? '启动命令已配置，引用的本地文件存在'
    : '启动命令已配置（裸命令由 PATH 解析）';
  return result('launcher', STATUS.ok, detail, { configured: true, start: life.start });
}

function rootUrl(baseUrl) {
  return String(baseUrl ?? '').replace(/\/v1\/?$/, '').replace(/\/$/, '');
}

/** Probe a cloud endpoint with its key, while keeping the key out of results. */
async function probeConfiguredEndpoint(cfg, { fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  const root = rootUrl(cfg.baseUrl);
  if (!root) return false;
  const key = effectiveAsrKey(cfg);
  const headers = key ? { authorization: `Bearer ${key}` } : {};
  const paths = [cfg.manage?.healthPath || '/health', '/v1/models', '/models'];
  for (const path of [...new Set(paths)]) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${root}${path}`, { signal: ctrl.signal, headers });
      if (response?.ok || (response?.status >= 200 && response?.status < 500)) return true;
    } catch {
      // Try the next conventional endpoint.
    } finally {
      clearTimeout(timer);
    }
  }
  return false;
}

/**
 * Run a read-only ASR health check.
 *
 * @returns {Promise<{
 *   ok:boolean, mode:'disabled'|'local'|'cloud', target:string,
 *   config:object, components:Array<object>, actions:Array<string>
 * }>}
 */
export async function doctorAsr({
  config = resolveAsrConfig(),
  fetchImpl = fetch,
  probe = true,
  timeoutMs = 1500,
} = {}) {
  const cfg = config ?? resolveAsrConfig();
  const mode = cfg.enabled === false ? 'disabled' : (isLoopback(cfg.baseUrl) ? 'local' : 'cloud');
  const components = [
    result('client', STATUS.ok, '客户端随应用打包，无需另行安装', { bundled: true }),
  ];

  if (cfg.enabled === false) {
    components.push(result('config', STATUS.skipped, 'ASR 已通过配置关闭'));
    components.push(result('endpoint', STATUS.skipped, 'ASR 已关闭，不探测服务端'));
    components.push(result('model', STATUS.skipped, 'ASR 已关闭，不需要模型'));
    components.push(result('launcher', STATUS.skipped, 'ASR 已关闭，不管理本地服务'));
  } else {
    const configStatus = cfg.source === 'default' && !isLoopback(cfg.baseUrl)
      ? STATUS.warn
      : STATUS.ok;
    components.push(result('config', configStatus,
      configStatus === STATUS.warn
        ? '仍在使用内置云端默认值；若要启用 ASR，请配置 baseUrl 和 key'
        : `配置已解析（来源：${cfg.source}）`,
      { path: cfg.configPath }));

    const modelStatus = typeof cfg.model === 'string' && cfg.model.trim() ? STATUS.ok : STATUS.error;
    components.push(result('model', modelStatus,
      modelStatus === STATUS.ok ? `已配置模型：${cfg.model}` : '缺少 model 配置'));

    const launcher = checkLauncher(cfg);
    const transcribe = canTranscribe(cfg);
    if (!transcribe) {
      components.push(result('endpoint', STATUS.error,
        '云端 ASR 缺少 key；本机地址不需要 key', { reachable: false, reason: 'missing-key' }));
    } else if (!probe) {
      components.push(result('endpoint', STATUS.warn, '已跳过网络探测（probe=false）', { reachable: null }));
    } else {
      const reachable = mode === 'local'
        ? await probeEndpoint(cfg.baseUrl, { fetchImpl, timeoutMs, healthPath: cfg.manage?.healthPath })
        : await probeConfiguredEndpoint(cfg, { fetchImpl, timeoutMs });
      // A managed local service is started on demand and stopped when idle, so
      // "not running right now" is the normal state, not an error.
      const onDemand = !reachable && mode === 'local' && launcher.status === STATUS.ok && launcher.configured;
      components.push(result('endpoint', reachable || onDemand ? STATUS.ok : STATUS.error,
        reachable ? `端点可达：${cfg.baseUrl}` : onDemand ? `本地服务按需启动：当前未运行（正常，转录时自动启动，空闲后自动退出）` : `端点不可达：${cfg.baseUrl}`,
        { reachable, onDemand }));
    }
    components.push(launcher);
  }

  const errors = components.filter((item) => item.status === STATUS.error && item.required);
  const actions = [];
  for (const item of components) {
    if (item.status === STATUS.error || item.status === STATUS.warn) {
      if (item.id === 'config') actions.push('在 $DSH_HOME/asr.json 配置 baseUrl、model；云端服务还需要 key');
      if (item.id === 'endpoint') actions.push('启动本地 ASR 服务，或检查 asr.json 中的 baseUrl 和端口');
      if (item.id === 'model') actions.push('安装 ASR 服务所需模型，并将模型名写入 asr.json');
      if (item.id === 'launcher') actions.push('修正 manage.start 路径，或删除它后手动启动服务');
    }
  }

  return {
    ok: errors.length === 0,
    mode,
    target: mode === 'disabled' ? 'ASR disabled by configuration' : describeAsrTarget(cfg),
    config: redactedConfig(cfg),
    components,
    actions: [...new Set(actions)],
  };
}

/** Stable JSON-safe manifest for installer/doctor consumers. */
export function asrComponentManifest() {
  return ASR_COMPONENT_MANIFEST.map((item) => ({ ...item }));
}

export function formatAsrDoctor(report) {
  const lines = [
    `ASR doctor · ${report.ok ? 'ready' : 'needs attention'} · mode=${report.mode}`,
    `target: ${report.target}`,
  ];
  for (const item of report.components) {
    const icon = item.status === STATUS.ok ? '✅' : item.status === STATUS.warn ? '⚠️' : item.status === STATUS.skipped ? '⏭️' : '❌';
    lines.push(`${icon} ${item.label}: ${item.detail}`);
  }
  if (report.actions.length) {
    lines.push('', 'Actions:');
    for (const action of report.actions) lines.push(`  - ${action}`);
  }
  return lines.join('\n');
}

