import { scanAllLmsSnapshots } from './shared/lms-page.js';
import { validateSampling } from './shared/sampling.js';
const API = 'http://127.0.0.1:8765';
const scans = new Map();

async function local(path, init = {}) {
  const response = await fetch(`${API}${path}`, { ...init, headers: { 'content-type': 'application/json', ...(init.headers || {}) } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `本地服务 HTTP ${response.status}`);
  return body;
}

async function activeTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tabs[0]?.id) throw new Error('没有找到当前标签页');
  return tabs[0];
}

async function scanTab(tab) {
  try { const result = await chrome.tabs.sendMessage(tab.id, { type: 'SCAN_PAGE' }); if (!result?.ok) throw new Error(result?.error); return result.data; }
  catch { throw new Error('当前页面不是支持的 LMS 页面，或页面尚未加载完成'); }
}
async function scanAll(tab) {
  if (scans.has(tab.id)) return scans.get(tab.id);
  const work = scanAllLmsSnapshots(() => scanTab(tab), async (action) => {
    const result = await chrome.tabs.sendMessage(tab.id, { type: 'SELECT_PAGE', action });
    if (!result?.ok) throw new Error(result?.error || '分页操作失败');
    return result.data;
  }, { timeoutMs: 60000 });
  scans.set(tab.id, work);
  try { const result = await work; await chrome.storage.local.set({ [`scan:${tab.id}`]: result }); return result; }
  finally { scans.delete(tab.id); }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.type === 'SCAN_ACTIVE') {
      const tab = await activeTab();
      return { ok: true, data: await scanAll(tab) };
    }
    if (message?.type === 'HEALTH') return { ok: true, data: await local('/health') };
    if (message?.type === 'OPEN_URL') {
      const tab = await activeTab();
      const url = String(message.url || '');
      if (!/^https:\/\/lms\.xjtu\.edu\.cn\//i.test(url)) throw new Error('只允许打开 XJTU LMS 页面');
      await chrome.tabs.update(tab.id, { url });
      return { ok: true, data: { url } };
    }
    if (message?.type === 'START_JOB') {
      const tab = await activeTab();
      const page = await scanTab(tab);
      if (scans.has(tab.id)) throw new Error('分页扫描正在进行，请等待完成');
      const sampling = validateSampling(message.sampling);
      if (message.allPages && page.kind !== 'lessons') throw new Error('请从录播教材页面启动整门课程任务');
      const job = await local('/v1/jobs', { method: 'POST', body: JSON.stringify({
        source: 'browser-extension', mode: message.mode || page.kind, page, sampling,
        allPages: Boolean(message.allPages), deleteVideo: Boolean(message.deleteVideo),
        parallel: Number(message.parallel || 2),
      }) });
      await chrome.storage.local.set({ currentJobId: job.jobId, sampling, deleteVideo: Boolean(message.deleteVideo) });
      return { ok: true, data: job };
    }
    if (message?.type === 'GET_JOB') return { ok: true, data: await local(`/v1/jobs/${encodeURIComponent(message.jobId)}`) };
    if (message?.type === 'LIST_JOBS') return { ok: true, data: await local('/v1/jobs') };
    if (message?.type === 'LIST_FILES') return { ok: true, data: await local('/v1/files') };
    if (message?.type === 'RETRY_JOB') return { ok: true, data: await local(`/v1/jobs/${encodeURIComponent(message.jobId)}/retry`, { method: 'POST' }) };
    if (message?.type === 'CANCEL_JOB') {
      if (!message.jobId) throw new Error('没有可取消的任务');
      return { ok: true, data: await local(`/v1/jobs/${encodeURIComponent(message.jobId)}/cancel`, { method: 'POST' }) };
    }
    throw new Error('未知插件消息');
  })().then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message })).catch(() => {});
  return true;
});
