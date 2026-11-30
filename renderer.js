import { samplingFields, samplingPresets, validateSampling } from '../src/course/sampling.js';
import { reviewCellLabel } from '../src/course/storyboard-review-label.js';

const $ = (id) => document.getElementById(id);
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
let scan = null, selectedCourse = null, busy = false;
let selectedLessonIds = new Set();
let selectionCourseId = null;
let settings = { parallel: 2, deleteVideo: false, videoTrack: '2', strategy: 'legacy', roi: '', outputDir: '', cacheDir: '', sampling: samplingPresets.balanced, summary: { endpoint: '', model: 'deepseek-chat', wireApi: 'chat', temperature: 0.1, maxOutputTokens: 4096, includePdf: false, apiKeyConfigured: false } };
let summaryJobs = [];
let roiImage = null, roiPoints = [];
let storyboardReview = null;
let pageReview = null;
function toast(message) { $('toast').textContent = message; $('toast').classList.add('show'); setTimeout(() => $('toast').classList.remove('show'), 4000); }
function statusText(status) { return ({ queued: '等待中', running: '处理中', completed: '已完成', partial: '部分完成', failed: '失败', cancelled: '已取消', interrupted: '已中断', skipped: '已跳过', discovered: '等待中', pending: '等待中', opening: '打开页面', capturing: '捕获视频', downloading: '下载视频', processing: '抽帧 / OCR', auditing: '审计' })[status] || status || '未知'; }
function lessonProgressText(lesson) {
  if (lesson.status === 'skipped') return '已跳过';
  if (lesson.status === 'downloading' && lesson.downloadTotalBytes > 0) return `下载 ${Math.min(100, Math.floor(100 * Number(lesson.downloadBytes || 0) / lesson.downloadTotalBytes))}%`;
  if (['processing', 'auditing'].includes(lesson.status)) return '处理中';
  return `${Number(lesson.percent || 0)}%（阶段）`;
}
function lessonStageText(lesson) {
  if (lesson.status === 'skipped') return '已跳过';
  const running = Object.entries(lesson.stages || {}).find(([, status]) => status === 'running')?.[0];
  const names = { scan: '扫描课次', open: '打开页面', capture: '捕获视频', download: '下载视频', frames: '抽取视频帧', ocr: 'OCR', pdf: '生成 PDF', audit: '审计' };
  const failed = Object.entries(lesson.stages || {}).find(([, status]) => status === 'failed')?.[0];
  if (lesson.status === 'failed' && failed) return `失败（${names[failed] || failed}）`;
  return ['processing', 'auditing', 'capturing', 'downloading', 'opening'].includes(lesson.status) && (running || lesson.status) ? names[running] || statusText(lesson.status) : statusText(lesson.status);
}
function lessonAudioText(lesson) {
  const audio = lesson?.audio;
  if (!audio) return '';
  if (audio.audioWarning === 'no-audio') return '音频：无音频，无法生成课堂讲解转录';
  if (audio.audioSourceTrack) return `音频：轨道 ${audio.audioSourceTrack}${audio.audioFallback ? '（自动回退）' : ''}`;
  return '';
}
function showView(name) {
  document.querySelectorAll('.view').forEach((node) => node.classList.toggle('active', node.id === `view-${name}`));
  document.querySelectorAll('.nav').forEach((node) => node.classList.toggle('active', node.dataset.view === name));
  $('viewTitle').textContent = ({ home: '概览', courses: '课程与课次', tasks: '任务管理', downloads: 'PDF 下载中心', settings: '设置', summary: '课程笔记总结', asr: '本地 ASR 组件' })[name];
  if (name === 'tasks') run(refreshTasks); if (name === 'downloads') run(refreshFiles); if (name === 'summary') run(refreshSummaryList);
}
async function run(action) { try { return await action(); } catch (error) { toast(error.message); } }
function buttons(selector, action) { document.querySelectorAll(selector).forEach((node) => node.addEventListener('click', () => run(() => action(node)))); }
function sampling() {
  for (const key of samplingFields) if (!$(`sampling-${key}`).reportValidity()) throw new Error('请检查采样参数');
  return validateSampling(Object.fromEntries(samplingFields.map((key) => [key, Number($(`sampling-${key}`).value)])));
}
function fillSampling(values) { for (const key of samplingFields) $(`sampling-${key}`).value = values[key]; }
function configureParallelOptions() {
  const select = $('parallel');
  if (!select) return;
  select.innerHTML = [['auto', '自动推荐'], ['1', '1 · 稳定'], ['2', '2 · 推荐'], ['3', '3 · 高速'], ['5', '5 · 高性能'], ['8', '8 · 专用处理'], ['10', '10 · 极限']]
    .map(([value, label]) => `<option value="${value}">${label}</option>`).join('');
}
function parallelValueText(value) { return value === 'auto' ? '自动' : Number.isFinite(Number(value)) ? String(Number(value)) : ''; }
function parallelText(job) {
  const status = job.parallel ?? job.progress?.parallel;
  const requested = status?.requested ?? job.progress?.requestedParallel ?? job.request?.parallel;
  const effective = status?.effective ?? job.progress?.effectiveParallel;
  if (requested === undefined && effective === undefined) return '';
  const requestText = parallelValueText(requested);
  return effective === undefined || effective === null ? `并行 ${requestText}` : `并行 ${requestText || '自动'} → 实际 ${effective}`;
}
function selectionStorageKey(courseId) { return `xjtu-course-selected-lessons:${String(courseId)}`; }
function loadLessonSelection(courseId, lessons) {
  const all = lessons.map((lesson) => String(lesson.id));
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(selectionStorageKey(courseId)) || 'null'); } catch { saved = null; }
  const known = new Set(all);
  const chosen = Array.isArray(saved) ? saved.map(String).filter((id) => known.has(id)) : all;
  selectedLessonIds = new Set(chosen.length ? chosen : all);
  selectionCourseId = String(courseId);
}
function persistLessonSelection() {
  if (!selectionCourseId) return;
  localStorage.setItem(selectionStorageKey(selectionCourseId), JSON.stringify([...selectedLessonIds]));
  updateLessonSelectionHint();
}
function updateLessonSelectionHint() {
  const total = document.querySelectorAll('.lesson-select').length;
  const count = selectedLessonIds.size;
  $('lessonSelectionHint').textContent = total ? `已选择 ${count}/${total} 节；未选择的课次不会下载或阻塞整课合并` : '';
  $('startCourse').disabled = busy || !count || !scan?.page?.complete;
}
function renderLessonPageOptions(lessons = []) {
  const select = $('lessonPageSelect');
  if (!select) return;
  const pages = [...new Set(lessons.map((lesson) => Number(lesson.page)).filter(Number.isFinite))].sort((a, b) => a - b);
  select.innerHTML = '<option value="all">选择课次页</option>' + pages.map((page) => `<option value="${page}">第 ${page} 页（${lessons.filter((lesson) => Number(lesson.page) === page).length} 节）</option>`).join('');
}
function closeStoryboardReview() {
  storyboardReview?.remove(); storyboardReview = null;
}
function renderStoryboardReview(payload) {
  const sheets = payload.sheets || [];
  const details = payload.data?.storyboard?.cellDetails || [];
  const current = storyboardReview?.querySelector('select')?.value || String(sheets[0]?.sheet || '');
  const selected = sheets.find((sheet) => String(sheet.sheet) === String(current)) || sheets[0];
  const cells = details.filter((cell) => Number(cell.sheet) === Number(selected?.sheet));
  storyboardReview.innerHTML = `<div class="review-card"><div class="review-head"><div><h2>Storyboard 分镜复核</h2><p class="muted">${escape(payload.data?.title || '当前课次')} · 可按时间和代表帧定位</p></div><button class="secondary review-close">关闭</button></div><div class="review-toolbar"><label>分镜图<select class="review-sheet">${sheets.map((sheet) => `<option value="${sheet.sheet}" ${Number(sheet.sheet) === Number(selected?.sheet) ? 'selected' : ''}>第 ${sheet.sheet} 张 · ${sheet.width}×${sheet.height}</option>`).join('')}</select></label><button class="secondary review-zoom" data-scale="1">100%</button><button class="secondary review-zoom" data-scale="1.5">150%</button><button class="secondary review-zoom" data-scale="2">200%</button><button class="secondary review-open" data-path="${escape(selected?.path || '')}">系统打开</button></div>${selected ? `<div class="review-image-wrap"><img class="review-image" src="${selected.dataUrl}" alt="Storyboard 第 ${selected.sheet} 张"></div>` : '<p class="empty">没有可用分镜图</p>'}<div class="review-cells">${cells.map((cell) => `<button class="review-cell" title="${escape(reviewCellLabel(cell))}">${escape(reviewCellLabel(cell))}</button>`).join('') || '<span class="muted">没有格子定位信息</span>'}</div></div>`;
  storyboardReview.querySelector('.review-close')?.addEventListener('click', closeStoryboardReview);
  storyboardReview.querySelector('.review-sheet')?.addEventListener('change', () => renderStoryboardReview(payload));
  storyboardReview.querySelectorAll('.review-zoom').forEach((button) => button.addEventListener('click', () => {
    const image = storyboardReview.querySelector('.review-image'); if (image) image.style.width = `${Number(button.dataset.scale) * 100}%`;
  }));
  storyboardReview.querySelector('.review-open')?.addEventListener('click', () => run(() => window.xjtu.openAsset(storyboardReview.querySelector('.review-open').dataset.path)));
  storyboardReview.querySelectorAll('.review-cell').forEach((button, index) => button.addEventListener('click', () => { storyboardReview.querySelector('.review-cells')?.scrollIntoView({ block: 'nearest' }); toast(button.title); }));
}
async function showStoryboardReview(manifestPath) {
  const payload = await window.xjtu.readStoryboard(manifestPath);
  if (!storyboardReview) { storyboardReview = document.createElement('div'); storyboardReview.className = 'review-overlay'; document.body.append(storyboardReview); }
  renderStoryboardReview(payload);
}
function closePageReview() { pageReview?.remove(); pageReview = null; }
function renderPageReview(payload, jobId, lessonId) {
  const manifest = payload.manifest || payload;
  const chosen = new Set(manifest.exportSelection || manifest.pages.filter((page) => page.included).map((page) => page.id));
  const rows = (manifest.pages || []).slice().sort((a, b) => a.order - b.order).map((page, index) => `<div class="review-page-row"><span>${index + 1}. ${escape(page.chapter || '')} · ${escape(page.image || page.id)}</span><label><input class="review-page-select" type="checkbox" data-id="${escape(page.id)}" ${chosen.has(page.id) && page.included ? 'checked' : ''} ${page.included ? '' : 'disabled'}>导出</label><button class="link review-page-move" data-index="${index}" data-direction="-1">↑</button><button class="link review-page-move" data-index="${index}" data-direction="1">↓</button><button class="link review-page-toggle" data-id="${escape(page.id)}">${page.included ? '排除' : '恢复'}</button></div>`).join('');
  pageReview.innerHTML = `<div class="review-card"><div class="review-head"><div><h2>页面校对 · ${escape(manifest.title || lessonId)}</h2><p class="muted">当前清单 ${manifest.pages.length} 页；勾选后可作为最终导出页序。</p></div><button class="secondary review-page-close">关闭</button></div><div class="review-page-list">${rows || '<div class="empty">没有页面</div>'}</div><div class="settings-actions"><input class="review-page-time" type="number" min="0" step="0.1" placeholder="补页时间（秒）"><button class="secondary review-page-add">按时间保存当前帧</button><button class="primary review-page-save">保存导出选择</button><button class="secondary review-page-reset">恢复全部已包含页面</button><button class="secondary review-page-export" data-layout="original">导出原比例 PDF</button><button class="secondary review-page-export" data-layout="a4">导出 A4 讲义 PDF</button></div></div>`;
  pageReview.querySelector('.review-page-close')?.addEventListener('click', closePageReview);
  pageReview.querySelector('.review-page-save')?.addEventListener('click', () => run(async () => {
    const ids = [...pageReview.querySelectorAll('.review-page-select:checked')].map((node) => node.dataset.id);
    await window.xjtu.writeReview(jobId, lessonId, { op: 'select', pageIds: ids });
    toast('校对导出选择已保存'); await showPageReview(jobId, lessonId);
  }));
  pageReview.querySelector('.review-page-add')?.addEventListener('click', () => run(async () => {
    const time = Number(pageReview.querySelector('.review-page-time')?.value);
    if (!Number.isFinite(time) || time < 0) throw new Error('请输入补页时间（秒）');
    await window.xjtu.writeReview(jobId, lessonId, { op: 'add-from-video', time });
    toast(`已保存 ${time} 秒处的补充页`); await showPageReview(jobId, lessonId);
  }));
  pageReview.querySelector('.review-page-reset')?.addEventListener('click', () => run(async () => {
    await window.xjtu.writeReview(jobId, lessonId, { op: 'restore', pageIds: manifest.pages.filter((page) => !page.included).map((page) => page.id) });
    await showPageReview(jobId, lessonId);
  }));
  pageReview.querySelectorAll('.review-page-export').forEach((button) => button.addEventListener('click', () => run(async () => {
    const result = await window.xjtu.writeReview(jobId, lessonId, { op: 'export', layout: button.dataset.layout });
    toast(`${button.dataset.layout === 'a4' ? 'A4 讲义' : '原比例'} PDF 已生成`);
    if (result.path) await window.xjtu.openFile(result.path);
  })));
  pageReview.querySelectorAll('.review-page-toggle').forEach((button) => button.addEventListener('click', () => run(async () => {
    const page = manifest.pages.find((item) => item.id === button.dataset.id);
    await window.xjtu.writeReview(jobId, lessonId, { op: page?.included ? 'exclude' : 'restore', pageIds: [button.dataset.id], reason: '用户校对排除' });
    await showPageReview(jobId, lessonId);
  })));
  pageReview.querySelectorAll('.review-page-move').forEach((button) => button.addEventListener('click', () => run(async () => {
    const pages = manifest.pages.slice().sort((a, b) => a.order - b.order).map((page) => page.id);
    const index = Number(button.dataset.index); const target = index + Number(button.dataset.direction);
    if (target < 0 || target >= pages.length) return;
    [pages[index], pages[target]] = [pages[target], pages[index]];
    await window.xjtu.writeReview(jobId, lessonId, { op: 'reorder', orderedIds: pages }); await showPageReview(jobId, lessonId);
  })));
}
async function showPageReview(jobId, lessonId) {
  const payload = await window.xjtu.readReview(jobId, lessonId);
  if (!pageReview) { pageReview = document.createElement('div'); pageReview.className = 'review-overlay'; document.body.append(pageReview); }
  renderPageReview(payload, jobId, lessonId);
}
function parseRoi(value) {
  const values = String(value || '').split(',').map(Number);
  return values.length === 8 && values.every((item) => Number.isFinite(item) && item >= 0 && item <= 1)
    ? [0, 1, 2, 3].map((index) => ({ x: values[index * 2], y: values[index * 2 + 1] })) : [];
}
function syncRoiInput() {
  settings.roi = roiPoints.length === 4 ? roiPoints.flatMap(({ x, y }) => [x, y]).map((value) => Number(value.toFixed(6))).join(',') : '';
  $('roi').value = settings.roi;
}
function drawRoi() {
  const canvas = $('roiCanvas');
  if (!roiImage) { canvas.hidden = true; return; }
  const scale = Math.min(1, 640 / roiImage.width);
  canvas.width = Math.max(1, Math.round(roiImage.width * scale));
  canvas.height = Math.max(1, Math.round(roiImage.height * scale));
  const ctx = canvas.getContext('2d'); ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.drawImage(roiImage, 0, 0, canvas.width, canvas.height);
  if (roiPoints.length) {
    const points = roiPoints.map(({ x, y }) => ({ x: x * canvas.width, y: y * canvas.height }));
    ctx.save(); ctx.strokeStyle = '#2d67e6'; ctx.fillStyle = '#2d67e6'; ctx.lineWidth = 3; ctx.beginPath();
    points.forEach((point, index) => index ? ctx.lineTo(point.x, point.y) : ctx.moveTo(point.x, point.y));
    if (points.length === 4) ctx.closePath(); ctx.stroke();
    points.forEach((point, index) => { ctx.beginPath(); ctx.arc(point.x, point.y, 6, 0, Math.PI * 2); ctx.fill(); ctx.fillStyle = '#fff'; ctx.font = 'bold 12px sans-serif'; ctx.fillText(String(index + 1), point.x + 8, point.y - 8); ctx.fillStyle = '#2d67e6'; }); ctx.restore();
  }
  canvas.hidden = false;
  $('roiHint').textContent = roiPoints.length === 4 ? '已完成四点框选；保存设置后对轨道 0/1 抽帧执行透视校正。' : `请继续点击第 ${roiPoints.length + 1} 个角（左上、右上、右下、左下）。`;
}
function ensureRoiEditor() {
  if ($('roiCanvas')) return;
  const input = $('roi'); const editor = document.createElement('div'); editor.className = 'roi-editor';
  editor.innerHTML = '<div class="settings-actions"><button id="chooseRoiImage" type="button" class="secondary">选择参考帧并框选四角…</button><button id="clearRoi" type="button" class="secondary">清除框选</button></div><canvas id="roiCanvas" width="640" height="360" hidden></canvas><p id="roiHint" class="muted">轨道 0/1 画面中屏幕有透视变形时，选择一张截图后依次点击左上、右上、右下、左下四个角。</p>';
  input.closest('label').insertAdjacentElement('afterend', editor);
  $('roiCanvas').addEventListener('click', (event) => {
    if (!roiImage) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (roiPoints.length === 4) roiPoints = [];
    roiPoints.push({ x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) });
    syncRoiInput(); drawRoi();
  });
  $('chooseRoiImage').addEventListener('click', () => run(async () => {
    const selected = await window.xjtu.chooseRoiImage(); if (!selected) return;
    const image = new Image(); image.onload = () => { roiImage = image; roiPoints = parseRoi($('roi').value); drawRoi(); }; image.src = selected.dataUrl;
  }));
  $('clearRoi').addEventListener('click', () => { roiPoints = []; syncRoiInput(); drawRoi(); });
  $('roi').addEventListener('change', () => { roiPoints = parseRoi($('roi').value); drawRoi(); });
}
function renderSummary(jobs) {
  const counts = jobs.reduce((map, job) => { map[job.status] = (map[job.status] || 0) + 1; return map; }, {});
  $('summaryCards').innerHTML = [['总任务', jobs.length], ['处理中', (counts.running || 0) + (counts.queued || 0)], ['已完成', counts.completed || 0], ['失败', counts.failed || 0]].map(([label, count]) => `<div class="stat"><strong>${count}</strong><span>${label}</span></div>`).join('');
  $('recentTasks').innerHTML = jobs.slice(-5).reverse().map((job) => `<div class="task"><div><div class="task-title">${escape(job.request?.page?.title || job.request?.courseId)}${job.request?.lessonId ? ' · 单节' : ' · 整门课程'}</div><div class="muted">${escape(new Date(job.createdAt).toLocaleString())}</div></div><span class="status ${escape(job.status)}">${statusText(job.status)}</span></div>`).join('') || '<div class="empty">还没有任务</div>';
}
function summaryStatusText(status) { return ({ queued: '等待中', running: '处理中', completed: '已完成', failed: '失败' })[status] || status || '未知'; }
function summaryConfigFromUi() {
  return { endpoint: $('summaryEndpoint').value.trim(), model: $('summaryModel').value.trim(), wireApi: $('summaryWireApi').value, temperature: Number($('summaryTemperature').value), maxOutputTokens: Number($('summaryMaxOutputTokens').value), includePdf: $('summaryIncludePdf').checked };
}
async function saveSummarySettings() {
  const config = summaryConfigFromUi();
  $('saveSummarySettings').disabled = true;
  try {
    settings = await window.xjtu.writeSettings({ ...settings, summary: config });
    const apiKey = $('summaryApiKey').value.trim();
    if (apiKey) { await window.xjtu.writeSummaryKey(apiKey); $('summaryApiKey').value = ''; settings.summary.apiKeyConfigured = true; }
    $('summarySettingsHint').textContent = settings.summary.apiKeyConfigured ? '总结设置已保存，API Key 已安全保存。' : '总结设置已保存，当前未配置 API Key。';
  } finally { $('saveSummarySettings').disabled = false; }
}
async function clearSummaryKey() {
  await window.xjtu.clearSummaryKey();
  settings.summary.apiKeyConfigured = false;
  $('summaryApiKey').value = '';
  $('summarySettingsHint').textContent = 'API Key 已清除；仍可生成只包含证据提示词的笔记。';
}
async function startSummaryForJob(jobId, scope, lessonId = null) {
  const request = { scope, lessonIds: lessonId ? [lessonId] : undefined, config: summaryConfigFromUi() };
  await window.xjtu.generateSummary(jobId, request);
  toast('课程笔记总结任务已创建');
  await refreshTasks();
  await refreshSummaryList();
}
async function retrySummary(summaryId) {
  await window.xjtu.retrySummary(summaryId, { config: summaryConfigFromUi() });
  toast('已重新提交总结任务');
  await refreshSummaryList();
}
async function refreshSummaryList() {
  const { jobs = [] } = await window.xjtu.listJobs();
  summaryJobs = jobs.flatMap((job) => (job.summaries || []).map((summary) => ({ ...summary, jobId: job.id, title: job.request?.page?.title || job.request?.courseId || job.id })));
  $('summaryList').innerHTML = summaryJobs.slice().reverse().map((summary) => `<div class="task"><div class="task-body"><div class="task-title">${escape(summary.title)} · ${escape(summary.scope)}</div><div class="task-meta">${escape(summary.lessonIds?.join(', ') || '')} · ${summaryStatusText(summary.status)}</div>${summary.error ? `<p class="error">${escape(summary.error)}</p>` : ''}</div><div class="file-actions">${summary.files?.map((file) => `<button class="link open-summary" data-path="${escape(file)}">打开笔记</button>`).join('') || ''}${summary.status === 'failed' ? `<button class="link retry-summary" data-id="${escape(summary.id)}">重试</button>` : ''}</div></div>`).join('') || '<div class="empty">还没有课程笔记任务</div>';
  buttons('.open-summary', (node) => window.xjtu.openSummary(node.dataset.path));
  buttons('.retry-summary', (node) => retrySummary(node.dataset.id));
}
async function runAsrDoctor() {
  $('asrDoctorResult').textContent = '正在检查…';
  const report = await window.xjtu.asrDoctor();
  $('asrDoctorResult').textContent = [`状态：${report.ok ? '可用' : '需要处理'}`, `目标：${report.target}`, ...(report.components || []).map((item) => `${item.status} · ${item.label}：${item.detail}`), ...(report.actions?.length ? ['', '建议：', ...report.actions.map((item) => `- ${item}`)] : [])].join('\n');
}
async function showAsrManifest() {
  const items = await window.xjtu.asrManifest();
  $('asrDoctorResult').textContent = items.map((item) => `${item.id} · ${item.label} · ${item.kind} · ${item.required ? '必需' : '可选'}\n${item.install}`).join('\n\n');
}
async function showAsrComponent() {
  const status = await window.xjtu.asrComponentStatus();
  $('asrDoctorResult').textContent = status.installed
    ? [`本地组件：${status.ready ? '已就绪' : status.status}`, `目录：${status.root}`, status.manifest ? `版本：${status.manifest.id} ${status.manifest.version}` : '', status.missing?.length ? `缺少：${status.missing.join('、')}` : ''].filter(Boolean).join('\n')
    : `本地 ASR 组件：未安装\n目录：${status.root}`;
}
async function installAsrComponent() {
  const source = await window.xjtu.chooseAsrComponent();
  if (!source) return;
  const result = await window.xjtu.installAsrComponent(source);
  $('asrDoctorResult').textContent = `${result.hint}\n\n${result.status.ready ? '本地组件已就绪' : '组件安装后仍缺少文件'}\n目录：${result.status.root}`;
  toast('本地 ASR 组件已安装/升级');
}
async function uninstallAsrComponent() {
  if (!window.confirm('卸载本地 ASR 组件？已安装目录会先改名保留，之后仍可恢复。')) return;
  const result = await window.xjtu.uninstallAsrComponent();
  $('asrDoctorResult').textContent = result.removed ? `本地 ASR 组件已卸载，备份目录：${result.backup}` : '本地 ASR 组件尚未安装';
}
let refreshingTasks = false;
async function refreshTasks() {
  if (refreshingTasks) return;
  refreshingTasks = true;
  try {
    const { jobs = [] } = await window.xjtu.listJobs(); renderSummary(jobs);
    $('taskList').innerHTML = jobs.slice().reverse().map((job) => {
      const hasFailedLessons = (job.lessons || []).some((lesson) => lesson.status === 'failed');
      const hasSkippedLessons = (job.lessons || []).some((lesson) => lesson.status === 'skipped');
      const action = ['running','queued'].includes(job.status) ? `<button class="link cancel" data-id="${escape(job.id)}">取消</button>` : (['failed','cancelled','interrupted'].includes(job.status) || hasFailedLessons) ? `<button class="link retry" data-id="${escape(job.id)}">重试失败课次</button>` : '';
      const mergeAction = hasSkippedLessons && !['running','queued'].includes(job.status) ? `<button class="link merge-course" data-id="${escape(job.id)}">合并已完成课次</button>` : '';
      const progress = job.progress || {};
      const canRetryLesson = !['running', 'queued'].includes(job.status);
      const lessons = (job.lessons || []).map((lesson) => { const audioText = lessonAudioText(lesson); const audioClass = lesson?.audio?.audioWarning === 'no-audio' ? 'error' : 'muted'; return `<div class="lesson"><div>${escape(lesson.title || lesson.lessonId)}${lesson.videoBytes || lesson.downloadBytes ? `<div class="muted">视频 ${((lesson.videoBytes || lesson.downloadBytes) / 1048576).toFixed(1)} MB</div>` : ''}${audioText ? `<div class="${audioClass}">${escape(audioText)}</div>` : ''}</div><div class="lesson-actions"><span class="status ${escape(lesson.status)}">${lessonStageText(lesson)} · ${lessonProgressText(lesson)}</span>${lesson.status === 'completed' ? `<button class="link page-review" data-job-id="${escape(job.id)}" data-lesson-id="${escape(lesson.lessonId)}">页面校对</button><button class="link summary-lesson" data-job-id="${escape(job.id)}" data-lesson-id="${escape(lesson.lessonId)}">总结本节</button>` : ''}${lesson.storyboardManifest ? `<button class="link review-storyboard" data-path="${escape(lesson.storyboardManifest)}">查看分镜</button>` : ''}${canRetryLesson && lesson.status === 'failed' ? `<button class="link retry-lesson" data-job-id="${escape(job.id)}" data-lesson-id="${escape(lesson.lessonId)}">重试本节</button><button class="link skip-lesson" data-job-id="${escape(job.id)}" data-lesson-id="${escape(lesson.lessonId)}">跳过本节</button>` : ''}${canRetryLesson && lesson.status === 'skipped' ? `<button class="link unskip-lesson" data-job-id="${escape(job.id)}" data-lesson-id="${escape(lesson.lessonId)}">取消跳过</button>` : ''}${lesson.status === 'failed' && lesson.error ? `<details class="lesson-error"><summary>查看失败原因</summary><pre>${escape(lesson.error)}</pre></details>` : ''}</div></div>`; }).join('');
      const parallelInfo = parallelText(job);
      const summaryAction = (job.lessons || []).some((lesson) => lesson.status === 'completed') && !['running', 'queued'].includes(job.status) ? `<button class="link summary-selected" data-id="${escape(job.id)}">总结已完成课次</button><button class="link summary-course" data-id="${escape(job.id)}">总结整门课程</button>` : '';
      return `<div class="task"><div class="task-body"><div class="task-title">${escape(job.request?.page?.title || job.request?.courseId)} · ${job.request?.lessonId ? '单节课' : '整门课程'}</div><div class="task-meta">${escape(job.current?.stage || '任务队列')} · 总体 ${progress.percent || 0}% · 共 ${progress.total || 0} 节 · ${progress.completed || 0} 完成 · ${progress.skipped || 0} 跳过 · ${progress.processing || 0} 处理中 · ${progress.waiting || 0} 等待 · ${progress.failed || 0} 失败${parallelInfo ? ` · ${escape(parallelInfo)}` : ''}</div>${job.partialMerge?.skipped?.length ? `<p class="muted">已跳过 ${job.partialMerge.skipped.length} 节，本 PDF 不含这些课次</p>` : ''}${job.error ? `<p class="error">${escape(job.error)}</p>` : ''}<div class="lesson-list">${lessons}</div></div><div><span class="status ${escape(job.status)}">${statusText(job.status)}</span>${action}${mergeAction}${summaryAction}</div></div>`;
    }).join('') || '<div class="empty">还没有任务</div>';
    buttons('.cancel', async (node) => { await window.xjtu.cancelJob(node.dataset.id); await refreshTasks(); });
    buttons('.retry', async (node) => { await window.xjtu.retryJob(node.dataset.id); await refreshTasks(); });
    buttons('.retry-lesson', async (node) => { await window.xjtu.retryLesson(node.dataset.jobId, node.dataset.lessonId); toast('已创建本节重试任务'); await refreshTasks(); });
    buttons('.skip-lesson', async (node) => { await window.xjtu.skipLesson(node.dataset.jobId, node.dataset.lessonId); toast('已跳过本节，可合并剩余课次'); await refreshTasks(); });
    buttons('.unskip-lesson', async (node) => { await window.xjtu.unskipLesson(node.dataset.jobId, node.dataset.lessonId); toast('已取消跳过，请重新尝试本节'); await refreshTasks(); });
    buttons('.merge-course', async (node) => { await window.xjtu.mergeCourse(node.dataset.id); toast('已合并已完成课次'); await refreshTasks(); });
    buttons('.summary-lesson', (node) => startSummaryForJob(node.dataset.jobId, 'lesson', node.dataset.lessonId));
    buttons('.summary-selected', (node) => startSummaryForJob(node.dataset.id, 'selected'));
    buttons('.summary-course', (node) => startSummaryForJob(node.dataset.id, 'course'));
    buttons('.page-review', (node) => showPageReview(node.dataset.jobId, node.dataset.lessonId));
    buttons('.review-storyboard', (node) => showStoryboardReview(node.dataset.path));
  } finally { refreshingTasks = false; }
}
async function refreshFiles() {
  const { files = [] } = await window.xjtu.listFiles();
  const groups = new Map();
  files.forEach((file, index) => {
    const courseId = String(file.path || '').split('/')[0] || '其他';
    if (!groups.has(courseId)) groups.set(courseId, []);
    groups.get(courseId).push({ file, index });
  });
  const groupHtml = [...groups].map(([courseId, entries]) => {
    const verified = courseId === '32324' && entries.filter(({ file }) => file.kind === 'lesson').length === 30 && entries.some(({ file }) => file.kind === 'course');
    const title = verified ? '计算神经工程（已验收发布）' : `课程 ${escape(courseId)}`;
    const hint = verified ? '30 个课次最终 PDF + 1 个整课 PDF' : `${entries.length} 个 PDF，包含历史输出`;
    const items = entries.map(({ file, index }) => {
      const type = file.kind === 'course' ? '整课 PDF' : file.kind === 'lesson' ? '课次最终 PDF' : 'PDF';
      return `<div class="file"><div><div class="task-title">${escape(file.displayName || file.name)} <span class="file-kind">${type}</span></div><div class="muted">${escape(file.path)}</div></div><div class="file-actions"><button class="link save-file" data-index="${index}">另存为</button><button class="link open-file" data-index="${index}">打开</button><button class="link show-file" data-index="${index}">所在文件夹</button><button class="link copy-path" data-index="${index}">复制路径</button><button class="link copy-url" data-index="${index}">复制链接</button></div></div>`;
    }).join('');
    return `<section class="file-group"><div class="file-group-head"><div><h3>${title}</h3><p class="muted">${hint}</p></div><span class="muted">${entries.length} 个文件</span></div>${items}</section>`;
  }).join('');
  $('fileList').innerHTML = groupHtml || '<div class="empty">还没有生成最终 PDF</div>';
  buttons('.save-file', (node) => window.xjtu.saveFile(files[node.dataset.index].absolutePath));
  buttons('.open-file', (node) => window.xjtu.openFile(files[node.dataset.index].absolutePath));
  buttons('.show-file', (node) => window.xjtu.showFile(files[node.dataset.index].absolutePath));
  buttons('.copy-path', async (node) => { await window.xjtu.copyText(files[node.dataset.index].absolutePath); toast('路径已复制'); });
  buttons('.copy-url', async (node) => { await window.xjtu.copyText(files[node.dataset.index].url); toast('链接已复制'); });
}
function renderLessons(data) {
  $('lessonPanel').hidden = !selectedCourse;
  if (!selectedCourse) return;
  $('lessonTitle').textContent = selectedCourse.title;
  const lessons = data?.kind === 'lessons' && data.courseId === selectedCourse.id ? data.lessons : [];
  if (lessons.length && selectionCourseId !== String(selectedCourse.id)) loadLessonSelection(selectedCourse.id, lessons);
  renderLessonPageOptions(lessons);
  $('lessonList').innerHTML = lessons.map((lesson, i) => `<div class="lesson"><label class="lesson-main"><input class="lesson-select" type="checkbox" data-page="${escape(lesson.page)}" data-lesson-id="${escape(lesson.id)}" ${selectedLessonIds.has(String(lesson.id)) ? 'checked' : ''}><div><div class="lesson-title">${escape(lesson.title || '未命名课次')}</div><div class="muted">课次 ${escape(lesson.id)} · 第 ${lesson.page} 页</div></div></label><button class="secondary lesson-start" data-index="${i}">生成本节 PDF</button></div>`).join('') || '<div class="empty">打开录播教材后读取全部课次。</div>';
  document.querySelectorAll('.lesson-select').forEach((input) => input.addEventListener('change', () => {
    const id = String(input.dataset.lessonId);
    if (input.checked) selectedLessonIds.add(id); else selectedLessonIds.delete(id);
    updateLessonSelectionHint();
  }));
  updateLessonSelectionHint();
  buttons('.lesson-start', (node) => startLesson(lessons[node.dataset.index]));
}
function renderCourses(data) {
  scan = data;
  $('startCurrent').hidden = data.kind !== 'activity';
  $('scanHint').textContent = data.kind === 'lessons' ? `已确认 ${data.page.totalPages} 页，共 ${data.lessons.length} 节课` : data.kind === 'courses' ? `已确认 ${data.page.totalPages} 页，共 ${data.courses.length} 门课程` : data.kind === 'activity' ? `当前课次 ${data.lessonId}` : '请完成登录后读取课程';
  if (data.kind === 'courses') {
    selectedCourse = null;
    selectionCourseId = null;
    selectedLessonIds = new Set();
    $('courseGrid').innerHTML = data.courses.map((course, i) => `<button class="course" data-index="${i}"><h3>${escape(course.title)}</h3><small>课程 ID：${escape(course.id)}</small></button>`).join('');
    buttons('.course', (node) => selectCourse(data.courses[node.dataset.index]));
  } else if (data.courseId) {
    if (!selectedCourse || selectedCourse.id !== data.courseId) selectedCourse = { id: data.courseId, title: data.title, url: `https://lms.xjtu.edu.cn/course/${data.courseId}/lesson#/` };
  }
  renderLessons(data);
}
async function scanLms() {
  if (busy) return;
  busy = true; $('scan').disabled = true; $('scanHint').textContent = '正在逐页读取，请保持 LMS 窗口打开…';
  try { const data = await window.xjtu.scanLmsAll(); busy = false; renderCourses(data); showView('courses'); return data; }
  finally { busy = false; $('scan').disabled = false; }
}
async function selectCourse(course) {
  if (busy) return;
  selectedCourse = course; renderLessons(null);
  await window.xjtu.openLms(`https://lms.xjtu.edu.cn/course/${course.id}/lesson#/`);
  await scanLms();
}
async function startRequest(page, allPages, selectedIds = null) {
  const parameters = sampling();
  settings = await window.xjtu.writeSettings({ ...settings, sampling: parameters });
  const job = await window.xjtu.startJob({ mode: allPages ? 'course' : 'activity', page, allPages, selectedLessonIds: selectedIds, reviewMode: $('reviewMode')?.value || 'fast', deleteVideo: settings.deleteVideo, videoTrack: settings.videoTrack, strategy: settings.strategy, roi: settings.roi, sampling: parameters, parallel: settings.parallel });
  toast(`任务已创建：${job.jobId}`); showView('tasks'); await refreshTasks();
}
async function startCourse() {
  if (!selectedCourse || scan?.kind !== 'lessons' || scan?.courseId !== selectedCourse.id || !scan.page.complete) throw new Error('请先打开录播教材并完成全部分页扫描');
  const selectedIds = [...selectedLessonIds];
  if (!selectedIds.length) throw new Error('请至少选择一节课');
  persistLessonSelection();
  await window.xjtu.openLms(`https://lms.xjtu.edu.cn/course/${selectedCourse.id}/lesson#/`);
  await startRequest({ ...scan, title: selectedCourse.title }, true, selectedIds);
}
async function startLesson(lesson) {
  if (!selectedCourse) throw new Error('请先选择课程');
  await window.xjtu.openLms(lesson.url);
  await startRequest({ kind: 'activity', courseId: selectedCourse.id, lessonId: lesson.id, title: lesson.title, url: lesson.url }, false);
}
async function saveSettings() {
  const next = { ...settings, outputDir: $('outputDir').value.trim(), cacheDir: $('cacheDir').value.trim(), parallel: $('parallel').value === 'auto' ? 'auto' : Number($('parallel').value), deleteVideo: $('deleteVideo').checked, videoTrack: $('videoTrack').value, strategy: $('strategy').value, roi: $('roi').value.trim(), sampling: sampling(), summary: summaryConfigFromUi() };
  $('saveSettings').disabled = true;
  $('settingsHint').textContent = '正在保存设置…';
  try {
    settings = await window.xjtu.writeSettings(next);
    $('outputDir').value = settings.outputDir;
    $('cacheDir').value = settings.cacheDir;
    $('settingsHint').textContent = '设置已保存，后续任务使用这些参数；已有文件不会自动搬迁';
  } catch (error) {
    $('settingsHint').textContent = `保存失败：${error.message}`;
    throw error;
  } finally { $('saveSettings').disabled = false; }
}
async function saveCredential() {
  const studentId = $('credentialStudentId').value.trim();
  const password = $('credentialPassword').value;
  const rememberPassword = $('rememberCredential').checked;
  if (!studentId) throw new Error('请输入学号');
  await window.xjtu.saveCredential({ studentId, password, rememberPassword });
  $('credentialHint').textContent = rememberPassword ? '凭据已加密保存；现在打开 LMS 完成登录。' : '学号已记录，密码未保存；现在打开 LMS 完成登录。';
  await window.xjtu.openLogin();
}
async function clearCredential() {
  await window.xjtu.clearCredential();
  $('credentialStudentId').value = ''; $('credentialPassword').value = ''; $('rememberCredential').checked = false;
  $('credentialHint').textContent = '已清除保存的凭据';
}
async function init() {
  ensureRoiEditor();
  configureParallelOptions();
  settings = await window.xjtu.readSettings();
  $('outputDir').value = settings.outputDir || '';
  $('cacheDir').value = settings.cacheDir || '';
  $('videoTrack').value = settings.videoTrack || '2'; $('strategy').value = settings.strategy || 'legacy'; $('roi').value = settings.roi || '';
  roiPoints = parseRoi(settings.roi);
  $('parallel').value = String(settings.parallel || 2); $('deleteVideo').checked = Boolean(settings.deleteVideo); fillSampling(settings.sampling || samplingPresets.balanced);
  const summary = settings.summary || {};
  $('summaryEndpoint').value = summary.endpoint || '';
  $('summaryModel').value = summary.model || 'deepseek-chat';
  $('summaryWireApi').value = summary.wireApi || 'chat';
  $('summaryTemperature').value = String(summary.temperature ?? 0.1);
  $('summaryMaxOutputTokens').value = String(summary.maxOutputTokens ?? 4096);
  $('summaryIncludePdf').checked = Boolean(summary.includePdf);
  $('summarySettingsHint').textContent = summary.apiKeyConfigured ? '已配置总结 API Key。' : '尚未配置总结 API Key。';
  const credential = await window.xjtu.loadCredential();
  if (credential) { $('credentialStudentId').value = credential.studentId || ''; $('credentialPassword').value = credential.password || ''; $('rememberCredential').checked = Boolean(credential.rememberPassword); $('credentialHint').textContent = '已读取本机加密凭据'; }
  const health = await window.xjtu.health();
  const missing = Object.entries(health.dependencies || {}).filter(([, ok]) => !ok).map(([name]) => name);
  $('serviceState').textContent = missing.length ? `缺少 ${missing.join(', ')}` : '后台服务正常';
  await refreshTasks(); setInterval(() => run(refreshTasks), 2500);
  await refreshSummaryList();
  void checkUpdates();
}
async function checkUpdates() {
  $('checkUpdate').disabled = true;
  $('updateHint').textContent = '正在检查正式版本…';
  $('openUpdate').hidden = true;
  try {
    const update = await window.xjtu.checkUpdate();
    $('updateHint').textContent = `当前版本 ${update.currentVersion}${update.latestVersion ? ` · 发布版本 ${update.latestVersion}` : ''}：${update.reason}${update.sha256 ? `；安装包 SHA-256：${update.sha256}` : ''}`;
    $('openUpdate').hidden = !update.available;
  } catch (error) { $('updateHint').textContent = `检查更新失败：${error.message}；不影响本地任务`; }
  finally { $('checkUpdate').disabled = false; }
}
buttons('.nav', (node) => showView(node.dataset.view)); buttons('[data-view-jump]', (node) => showView(node.dataset.viewJump));
for (const id of ['login','heroLogin']) $(id).addEventListener('click', () => run(() => window.xjtu.openLogin()));
$('scan').addEventListener('click', () => run(scanLms)); $('refresh').addEventListener('click', () => run(scanLms));
$('openCourse').addEventListener('click', () => run(() => selectedCourse && selectCourse(selectedCourse)));
$('startCourse').addEventListener('click', () => run(startCourse));
$('startCurrent').addEventListener('click', () => run(async () => { const page = await window.xjtu.scanLms(); if (page.kind !== 'activity' || !page.lessonId) throw new Error('请打开具体课次播放页面'); await startRequest(page, false); }));
$('selectAllLessons').addEventListener('click', () => { document.querySelectorAll('.lesson-select').forEach((input) => { input.checked = true; selectedLessonIds.add(String(input.dataset.lessonId)); }); persistLessonSelection(); });
$('invertLessons').addEventListener('click', () => { document.querySelectorAll('.lesson-select').forEach((input) => { input.checked = !input.checked; const id = String(input.dataset.lessonId); if (input.checked) selectedLessonIds.add(id); else selectedLessonIds.delete(id); }); persistLessonSelection(); });
$('selectLessonPage').addEventListener('click', () => { const page = $('lessonPageSelect').value; if (!/^\d+$/.test(page)) { toast('请先选择课次页'); return; } document.querySelectorAll(`.lesson-select[data-page="${CSS.escape(page)}"]`).forEach((input) => { input.checked = true; selectedLessonIds.add(String(input.dataset.lessonId)); }); persistLessonSelection(); });
$('saveLessonSelection').addEventListener('click', () => { if (!selectedLessonIds.size) { toast('至少选择一节课'); return; } persistLessonSelection(); toast(`已保存 ${selectedLessonIds.size} 节课的选择`); });
$('refreshTasks').addEventListener('click', () => run(refreshTasks)); $('refreshFiles').addEventListener('click', () => run(refreshFiles)); $('saveSettings').addEventListener('click', () => run(saveSettings));
$('saveSummarySettings').addEventListener('click', () => run(saveSummarySettings)); $('clearSummaryKey').addEventListener('click', () => run(clearSummaryKey)); $('refreshSummaries').addEventListener('click', () => run(refreshSummaryList));
$('chooseOutputDir').addEventListener('click', () => run(async () => { const selected = await window.xjtu.chooseOutputDir(); if (selected) $('outputDir').value = selected; }));
$('chooseCacheDir').addEventListener('click', () => run(async () => { const selected = await window.xjtu.chooseCacheDir(); if (selected) $('cacheDir').value = selected; }));
$('checkUpdate').addEventListener('click', () => run(checkUpdates));
$('openUpdate').addEventListener('click', () => run(() => window.xjtu.openUpdate()));
$('saveCredential').addEventListener('click', () => run(saveCredential)); $('clearCredential').addEventListener('click', () => run(clearCredential));
$('runAsrDoctor').addEventListener('click', () => run(runAsrDoctor)); $('showAsrManifest').addEventListener('click', () => run(showAsrManifest));
$('showAsrComponent').addEventListener('click', () => run(showAsrComponent)); $('installAsrComponent').addEventListener('click', () => run(installAsrComponent)); $('uninstallAsrComponent').addEventListener('click', () => run(uninstallAsrComponent));
$('samplingPreset').addEventListener('change', () => { const preset = samplingPresets[$('samplingPreset').value]; if (preset) fillSampling(preset); });
for (const key of samplingFields) $(`sampling-${key}`).addEventListener('input', () => { $('samplingPreset').value = 'custom'; });
run(init);
