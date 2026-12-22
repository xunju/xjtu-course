// A portable application can be unpacked into a different directory on every
// launch. Do not reuse a server from an expired desktop session.
export const SERVICE_REVISION = '2026-12-22-r15';

const active = (item) => ['queued', 'running'].includes(item?.status);

// Queued captures can resume with the next desktop. Exports and notes have
// already been handed to workers and must drain before their service exits.
export function jobInFlight(job) {
  return job?.status === 'running' || active(job?.siyuan) || (Array.isArray(job?.summaries) && job.summaries.some(active));
}

export function jobBusy(job) {
  return job?.status === 'queued' || jobInFlight(job);
}

// The deadline applies to the server itself, not optional version probes.
// Stop waiting immediately if the child fails to spawn or exits early.
export async function waitForService(child, check, {
  timeoutMs = 120_000, onTimeout, now = Date.now, sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
} = {}) {
  let deadline = now() + timeoutMs;
  let failure;
  const failed = (error) => { failure = new Error(`无法启动本地 Node 后台（${error.code || '未知错误'}），请检查程序文件和运行权限。`); };
  const exited = (code, signal) => { failure = new Error(`本地后台在启动时退出（${signal || '退出码 ' + code}），请检查端口 8765 和程序文件。`); };
  child.once('error', failed);
  child.once('exit', exited);
  try {
    for (;;) {
      if (failure) throw failure;
      const ready = await check();
      if (failure) throw failure;
      if (ready) return true;
      const left = deadline - now();
      if (left <= 0) {
        if (!onTimeout) throw new Error(`等待本地后台响应超时（${Math.ceil(timeoutMs / 1000)} 秒），请稍后重试并检查端口 8765。`);
        // An unusually slow cold start need not discard the child or spawn a
        // competing instance. Only a fresh, matching health response is ready.
        if (!await onTimeout()) return false;
        deadline = now() + timeoutMs;
        continue;
      }
      await sleep(Math.min(250, left));
    }
  } finally {
    child.off('error', failed);
    child.off('exit', exited);
  }
}
