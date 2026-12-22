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
  if (audio.audioWarning === 'unknown') return '音频：未找到可用音频（可点“补抓音频”）';
  return '';
}
function showView(name) {
  document.querySelectorAll('.view').forEach((node) => node.classList.toggle('active', node.id === `view-${name}`));
  document.querySelectorAll('.nav').forEach((node) => node.classList.toggle('active', node.dataset.view === name));
  $('viewTitle').textContent = ({ home: '概览', courses: '课程与课次', tasks: '任务管理', downloads: 'PDF 下载中心', settings: '设置', summary: '课程笔记总结', asr: '本地 ASR 组件' })[name];
  if (name === 'tasks') run(refreshTasks); if (name === 'downloads') run(refreshFiles); if (name === 'summary') run(refreshSummaryList); if (name === 'asr') run(refreshAsrOverview);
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
function closePageReview() { pageReview?.remove(); pageReview = null; reviewState = null; }
function formatClock(seconds) {
  const value = Math.max(0, Number(seconds) || 0);
  const h = Math.floor(value / 3600); const m = Math.floor((value % 3600) / 60); const s = Math.floor(value % 60);
  return `${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(s).padStart(2, '0')}`;
}
function reviewPagesInOrder(manifest) { return (manifest?.pages || []).slice().sort((a, b) => a.order - b.order); }
// Review state survives re-renders (thumbnail cache, viewer time, suggestions)
// so each save does not reset the user's place in a long lesson.
let reviewState = null;
async function reviewCall(request) { return window.xjtu.writeReview(reviewState.jobId, reviewState.lessonId, request); }
async function loadReviewThumbs(ids) {
  const missing = ids.filter((id) => !reviewState.thumbs.has(id));
  for (let index = 0; index < missing.length; index += 24) {
    const { thumbs = [] } = await reviewCall({ op: 'thumbs', pageIds: missing.slice(index, index + 24) });
    for (const thumb of thumbs) reviewState.thumbs.set(thumb.id, thumb.dataUrl);
    for (const thumb of thumbs) pageReview?.querySelectorAll(`img[data-thumb="${CSS.escape(thumb.id)}"]`).forEach((img) => { img.src = thumb.dataUrl; });
  }
}
async function showReviewFrame(time) {
  const value = Math.max(0, Number(time) || 0);
  reviewState.viewerTime = value;
  const box = pageReview.querySelector('.review-viewer');
  box.querySelector('.review-viewer-time').value = value.toFixed(1);
  box.querySelector('.review-viewer-label').textContent = `视频 ${formatClock(value)}（${value.toFixed(1)} 秒）`;
  const result = await reviewCall({ op: 'frame', time: value });
  box.querySelector('.review-viewer-image').src = result.dataUrl;
  box.hidden = false;
}
async function runFineCheck(from, to) {
  const box = pageReview.querySelector('.review-fine');
  box.innerHTML = `<p class="muted">正在细查 ${formatClock(from)} – ${formatClock(to)}…</p>`;
  const { frames = [] } = await reviewCall({ op: 'fine-check', from, to, count: 12 });
  box.innerHTML = `<p class="muted">细查 ${formatClock(from)} – ${formatClock(to)}：点击画面在上方查看大图，再决定是否保存为补充页。</p><div class="review-fine-grid">${frames.map((frame) => `<button class="review-fine-frame" data-time="${frame.time}"><img src="${frame.dataUrl}" alt=""><span>${formatClock(frame.time)}</span></button>`).join('') || '<span class="muted">该时间段没有可用画面</span>'}</div>`;
  box.querySelectorAll('.review-fine-frame').forEach((button) => button.addEventListener('click', () => run(() => showReviewFrame(Number(button.dataset.time)))));
}
function renderReviewSuggestions() {
  const box = pageReview.querySelector('.review-suggest');
  const data = reviewState.suggestions;
  if (!data) { box.innerHTML = ''; return; }
  const byId = new Map(reviewState.manifest.pages.map((page) => [page.id, page]));
  const pending = data.similar.filter((item) => byId.get(item.dropId)?.included && byId.get(item.keepId)?.included && !reviewState.dismissed.has(item.dropId));
  const thumb = (id) => `<img class="review-thumb" data-thumb="${escape(id)}" src="${reviewState.thumbs.get(id) || ''}" alt="">`;
  box.innerHTML = `<h3>相似页清理（逐项确认，未确认的不会被排除）</h3>${pending.length ? pending.map((item) => `<div class="review-similar"><div>${thumb(item.keepId)}<span class="muted">保留 · ${formatClock(byId.get(item.keepId)?.firstSeen)}</span></div><div>${thumb(item.dropId)}<span class="muted">候选排除 · ${formatClock(byId.get(item.dropId)?.firstSeen)}</span></div><div><p class="muted">${escape(item.reason)}${item.ocrSimilarity != null ? ` · 文字相似度 ${Math.round(item.ocrSimilarity * 100)}%` : ''}${item.hashDistance != null ? ` · 画面差异 ${item.hashDistance}` : ''}</p><button class="secondary review-similar-confirm" data-id="${escape(item.dropId)}">确认排除</button><button class="link review-similar-keep" data-id="${escape(item.dropId)}">保留两页</button></div></div>`).join('') : '<p class="muted">没有待确认的相似页。</p>'}<h3>待复核时间段</h3>${data.gaps.length ? `<div class="review-gaps">${data.gaps.map((gap) => `<button class="secondary review-gap" data-from="${gap.from}" data-to="${gap.to}">细查 ${formatClock(gap.from)} – ${formatClock(gap.to)}</button>`).join('')}</div>` : '<p class="muted">没有超过 3 分钟未出现新页面的时间段。</p>'}`;
  void loadReviewThumbs(pending.flatMap((item) => [item.keepId, item.dropId])).catch(() => {});
  box.querySelectorAll('.review-similar-confirm').forEach((button) => button.addEventListener('click', () => run(async () => {
    await reviewCall({ op: 'exclude', pageIds: [button.dataset.id], reason: '相似页（人工确认）' });
    toast('已排除该相似页'); await showPageReview(reviewState.jobId, reviewState.lessonId);
  })));
  box.querySelectorAll('.review-similar-keep').forEach((button) => button.addEventListener('click', () => { reviewState.dismissed.add(button.dataset.id); renderReviewSuggestions(); }));
  box.querySelectorAll('.review-gap').forEach((button) => button.addEventListener('click', () => run(() => runFineCheck(Number(button.dataset.from), Number(button.dataset.to)))));
}
function renderPageReview(payload, jobId, lessonId) {
  const manifest = payload.manifest || payload;
  if (!reviewState || reviewState.jobId !== jobId || reviewState.lessonId !== lessonId) reviewState = { jobId, lessonId, thumbs: new Map(), viewerTime: null, suggestions: null, dismissed: new Set() };
  reviewState.manifest = manifest;
  const ordered = reviewPagesInOrder(manifest);
  const chosen = new Set(manifest.exportSelection || ordered.filter((page) => page.included).map((page) => page.id));
  const exportCount = (payload.exportPages || []).length;
  const rows = ordered.map((page, index) => `<div class="review-page-row${page.included ? '' : ' excluded'}" draggable="true" data-index="${index}" data-id="${escape(page.id)}"><span class="review-drag" title="拖动调整顺序">⋮⋮</span><img class="review-thumb" data-thumb="${escape(page.id)}" src="${reviewState.thumbs.get(page.id) || ''}" alt=""><span class="review-page-info">${index + 1}. ${escape(page.chapter || '')}${page.added ? ' · <b>人工补页</b>' : ''}${page.included ? '' : ` · 已排除${page.excludeReason ? `（${escape(page.excludeReason)}）` : ''}`}<br><button class="link review-page-time-jump" data-time="${Number(page.firstSeen) || 0}" ${Number.isFinite(Number(page.firstSeen)) ? '' : 'disabled'}>▶ ${Number.isFinite(Number(page.firstSeen)) ? formatClock(page.firstSeen) : '无时间'}</button><span class="muted">${escape(String(page.ocrText || '').slice(0, 80))}</span></span><label><input class="review-page-select" type="checkbox" data-id="${escape(page.id)}" ${chosen.has(page.id) && page.included ? 'checked' : ''} ${page.included ? '' : 'disabled'}>导出</label><button class="link review-page-move" data-index="${index}" data-direction="-1">↑</button><button class="link review-page-move" data-index="${index}" data-direction="1">↓</button><button class="link review-page-toggle" data-id="${escape(page.id)}">${page.included ? '排除' : '恢复'}</button></div>`).join('');
  pageReview.innerHTML = `<div class="review-card"><div class="review-head"><div><h2>页面校对 · ${escape(manifest.title || lessonId)}</h2><p class="muted">清单 ${manifest.pages.length} 页，将导出 ${exportCount} 页（第 ${manifest.revision} 次修改）。所有修改立即原子保存，重启后可继续校对。</p></div><button class="secondary review-page-close">关闭</button></div>
<div class="review-viewer" ${reviewState.viewerTime == null ? 'hidden' : ''}><div class="review-viewer-bar"><strong class="review-viewer-label"></strong><button class="secondary review-step" data-step="-5">−5 秒</button><button class="secondary review-step" data-step="-1">−1 秒</button><button class="secondary review-step" data-step="1">+1 秒</button><button class="secondary review-step" data-step="5">+5 秒</button><input class="review-viewer-time" type="number" min="0" step="0.1"><button class="secondary review-viewer-go">跳转</button><button class="primary review-viewer-save">保存当前帧为补充页</button><button class="secondary review-viewer-fine">细查前后 30 秒</button></div><img class="review-viewer-image" alt="视频画面"></div>
<div class="review-fine"></div>
<div class="settings-actions"><button class="secondary review-suggest-run">查找相似页 / 待复核时间段</button><input class="review-page-time" type="number" min="0" step="0.1" placeholder="定位时间（秒）"><button class="secondary review-page-open-time">定位视频画面</button></div>
<div class="review-suggest"></div>
<div class="review-page-list">${rows || '<div class="empty">没有页面</div>'}</div>
<div class="settings-actions"><button class="primary review-page-save">保存导出选择</button><button class="secondary review-page-reset">恢复全部已排除页面</button><button class="secondary review-page-export" data-layout="original">导出原比例 PDF + 图片包</button><button class="secondary review-page-export" data-layout="a4">导出 A4 讲义 PDF + 图片包</button></div><p class="muted">整门课程合并只使用已导出的校对结果；校对后有未导出的修改时，合并会被拒绝并提示先导出。</p></div>`;
  pageReview.querySelector('.review-page-close')?.addEventListener('click', closePageReview);
  if (reviewState.viewerTime != null) void showReviewFrame(reviewState.viewerTime).catch((error) => toast(error.message));
  // Thumbnails load lazily as rows scroll into view.
  const observer = new IntersectionObserver((entries) => {
    const ids = entries.filter((entry) => entry.isIntersecting).map((entry) => entry.target.dataset.thumb).filter((id) => !reviewState.thumbs.has(id));
    entries.forEach((entry) => { if (entry.isIntersecting) observer.unobserve(entry.target); });
    if (ids.length) void loadReviewThumbs(ids).catch(() => {});
  }, { root: pageReview.querySelector('.review-page-list') });
  pageReview.querySelectorAll('.review-page-list img[data-thumb]').forEach((img) => { if (!reviewState.thumbs.has(img.dataset.thumb)) observer.observe(img); });
  renderReviewSuggestions();
  pageReview.querySelector('.review-suggest-run')?.addEventListener('click', () => run(async () => {
    reviewState.suggestions = await reviewCall({ op: 'suggest' });
    renderReviewSuggestions();
    toast(`找到 ${reviewState.suggestions.similar.length} 组相似页候选、${reviewState.suggestions.gaps.length} 个待复核时间段`);
  }));
  pageReview.querySelector('.review-page-open-time')?.addEventListener('click', () => run(async () => {
    const time = Number(pageReview.querySelector('.review-page-time')?.value);
    if (!Number.isFinite(time) || time < 0) throw new Error('请输入定位时间（秒）');
    await showReviewFrame(time);
  }));
  pageReview.querySelectorAll('.review-page-time-jump').forEach((button) => button.addEventListener('click', () => run(() => showReviewFrame(Number(button.dataset.time)))));
  pageReview.querySelectorAll('.review-step').forEach((button) => button.addEventListener('click', () => run(() => showReviewFrame((reviewState.viewerTime || 0) + Number(button.dataset.step)))));
  pageReview.querySelector('.review-viewer-go')?.addEventListener('click', () => run(() => showReviewFrame(Number(pageReview.querySelector('.review-viewer-time').value))));
  pageReview.querySelector('.review-viewer-fine')?.addEventListener('click', () => run(() => runFineCheck(Math.max(0, reviewState.viewerTime - 30), reviewState.viewerTime + 30)));
  pageReview.querySelector('.review-viewer-save')?.addEventListener('click', () => run(async () => {
    const time = reviewState.viewerTime;
    await reviewCall({ op: 'add-from-video', time });
    toast(`已保存 ${formatClock(time)} 处的补充页，并按时间插入页序`); await showPageReview(jobId, lessonId);
  }));
  pageReview.querySelector('.review-page-save')?.addEventListener('click', () => run(async () => {
    const ids = [...pageReview.querySelectorAll('.review-page-select:checked')].map((node) => node.dataset.id);
    await reviewCall({ op: 'select', pageIds: ids });
    toast('校对导出选择已保存'); await showPageReview(jobId, lessonId);
  }));
  pageReview.querySelector('.review-page-reset')?.addEventListener('click', () => run(async () => {
    const ids = manifest.pages.filter((page) => !page.included).map((page) => page.id);
    if (!ids.length) { toast('没有已排除的页面'); return; }
    await reviewCall({ op: 'restore', pageIds: ids });
    await showPageReview(jobId, lessonId);
  }));
  pageReview.querySelectorAll('.review-page-export').forEach((button) => button.addEventListener('click', () => run(async () => {
    const result = await reviewCall({ op: 'export', layout: button.dataset.layout });
    toast(`${button.dataset.layout === 'a4' ? 'A4 讲义' : '原比例'} PDF 和图片包已生成`);
    if (result.path) await window.xjtu.openFile(result.path);
  })));
  pageReview.querySelectorAll('.review-page-toggle').forEach((button) => button.addEventListener('click', () => run(async () => {
    const page = manifest.pages.find((item) => item.id === button.dataset.id);
    await reviewCall({ op: page?.included ? 'exclude' : 'restore', pageIds: [button.dataset.id], reason: '用户校对排除' });
    await showPageReview(jobId, lessonId);
  })));
  const reorder = async (from, to) => {
    const ids = ordered.map((page) => page.id);
    if (from === to || to < 0 || to >= ids.length) return;
    const [moved] = ids.splice(from, 1); ids.splice(to, 0, moved);
    await reviewCall({ op: 'reorder', orderedIds: ids }); await showPageReview(jobId, lessonId);
  };
  pageReview.querySelectorAll('.review-page-move').forEach((button) => button.addEventListener('click', () => run(() => reorder(Number(button.dataset.index), Number(button.dataset.index) + Number(button.dataset.direction)))));
  let dragFrom = null;
  pageReview.querySelectorAll('.review-page-row').forEach((row) => {
    row.addEventListener('dragstart', (event) => { dragFrom = Number(row.dataset.index); row.classList.add('dragging'); event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', row.dataset.id); });
    row.addEventListener('dragend', () => row.classList.remove('dragging'));
    row.addEventListener('dragover', (event) => { event.preventDefault(); row.classList.add('drop-target'); });
    row.addEventListener('dragleave', () => row.classList.remove('drop-target'));
    row.addEventListener('drop', (event) => { event.preventDefault(); row.classList.remove('drop-target'); const to = Number(row.dataset.index); if (dragFrom !== null) run(() => reorder(dragFrom, to)); dragFrom = null; });
  });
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
function summaryStatusText(status) { return ({ queued: '等待中', running: '处理中', completed: '已完成', failed: '失败', cancelled: '已取消' })[status] || status || '未知'; }
function summaryProgressText(summary) {
  const progress = summary.progress;
  if (!progress || !['queued', 'running'].includes(summary.status)) return '';
  const lesson = progress.currentLessonTitle ? ` · ${progress.currentLessonTitle}` : '';
  if (progress.phase === 'track2-storyboard') return ` · ${progress.currentLessonTitle || ''} 正在从本地视频生成轨道 2 时间证据（首次较慢）`;
  if (progress.phase === 'transport') return ` · 直连失败，已切换系统代理`;
  if (progress.phase === 'merge') return ` · ${progress.currentLessonTitle || ''} 正在合并 ${progress.chunkCount} 段笔记`;
  if (progress.phase === 'transcribe') return ` · ${progress.currentLessonTitle || ''} 正在补充老师讲解转录`;
  const chunk = progress.chunkCount ? ` · 第 ${(progress.chapterIndex || 0) + 1}/${progress.chapterCount || 1} 章 ${(progress.chunkIndex || 0) + 1}/${progress.chunkCount} 段` : '';
  return ` · ${progress.completedLessons || 0}/${progress.totalLessons || summary.lessonIds?.length || 0} 节${lesson}${chunk}`;
}
function summaryTranscriptText(summary) {
  const reasons = { 'no-asr': '未启用语音转录，仅根据 PPT', 'missing-media': '原视频已删除，无法补充转录', 'no-audio': '缓存的视频没有声音（可在任务管理中点“补抓音频”）', failed: '转录失败', empty: '没有识别到语音' };
  return (summary.lessons || []).filter((lesson) => lesson.transcript?.state).map((lesson) => {
    const state = lesson.transcript.state;
    if (state === 'ready') return `${lesson.title}：已使用老师讲解转录（${lesson.transcript.segments || 0} 句）`;
    const detail = state === 'failed' && lesson.transcript.reason ? `：${lesson.transcript.reason.split('\n')[0].slice(0, 120)}` : '';
    return `${lesson.title}：${reasons[state] || state}${detail}`;
  }).join('\n');
}
function summaryFileLabel(path) {
  const parts = String(path).split(/[\\/]/);
  const name = parts.at(-1) || '';
  const parent = parts.at(-2) || '';
  const pdf = /\.pdf$/i.test(name);
  if (/^course-summary\.(?:md|pdf)$/i.test(name)) return parent === 'course-notes' ? `整门课程目录${pdf ? ' PDF' : ''}` : `本节目录${pdf ? ' PDF' : ''}`;
  return `笔记：${parent.replace(/^\d+-/, '') || name}${pdf ? '（PDF）' : ''}`;
}
// One primary "打开笔记" per lesson/chapter note. Index files only matter when
// a lesson has several chapters or the summary covers several lessons.
function summaryButtons(summary) {
  if (summary.status !== 'completed') return '';
  const files = [...new Set(summary.files || [])];
  const isTranscript = (file) => /讲解逐字稿\.(?:md|pdf)$/.test(file);
  const notes = files.filter((file) => !/course-summary\.(?:md|pdf)$/i.test(file) && !isTranscript(file));
  const md = notes.filter((file) => /\.md$/i.test(file));
  const pdfs = new Set(files.filter((file) => /\.pdf$/i.test(file)));
  const several = md.length > 1;
  const name = (file) => { const parts = String(file).split(/[\\/]/); return (parts.at(-2) || '').replace(/^\d+-/, ''); };
  const buttons = md.map((file) => {
    const pdf = file.replace(/\.md$/i, '.pdf');
    const label = several ? `打开笔记：${name(file)}` : '打开笔记';
    return `<button class="link open-summary" title="${escape(file)}" data-path="${escape(file)}">${escape(label)}</button>${pdfs.has(pdf) ? `<button class="link open-summary" title="${escape(pdf)}" data-path="${escape(pdf)}">${several ? 'PDF' : '打开 PDF'}</button>` : ''}`;
  });
  const transcripts = files.filter((file) => isTranscript(file) && /\.md$/i.test(file));
  for (const file of transcripts) {
    const pdf = file.replace(/\.md$/i, '.pdf');
    const lesson = transcripts.length > 1 ? (String(file).split(/[\\/]/).at(-3) || '').replace(/^\d+-/, '').slice(0, 24) : '';
    buttons.push(`<button class="link open-summary" title="老师讲解原文，按 PPT 页分组、带时间点；未经 AI 改写" data-path="${escape(file)}">${escape(lesson ? `逐字稿：${lesson}` : '打开逐字稿')}</button>${pdfs.has(pdf) ? `<button class="link open-summary" data-path="${escape(pdf)}">逐字稿 PDF</button>` : ''}`);
  }
  const courseIndex = files.find((file) => /course-notes[\\/]course-summary\.md$/i.test(file));
  if (courseIndex) buttons.unshift(`<button class="link open-summary" data-path="${escape(courseIndex)}">整门课程目录</button>`);
  const missingPdf = [...md, ...transcripts].some((file) => !pdfs.has(file.replace(/\.md$/i, '.pdf')));
  if (missingPdf) buttons.push(`<button class="link summary-pdf" data-id="${escape(summary.id)}" title="把已生成的 Markdown 笔记转成 PDF，不会再次调用模型">生成 PDF</button>`);
  if (md[0]) buttons.push(`<button class="link show-summary" data-path="${escape(md[0])}">打开文件夹</button>`);
  return buttons.join('');
}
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
async function testSummaryConnection() {
  const hint = $('summarySettingsHint');
  hint.className = 'muted'; hint.textContent = '正在测试连接（最多约 1 分钟）…';
  const result = await window.xjtu.testSummary({ config: summaryConfigFromUi() });
  const route = result.transport === 'proxy' ? `经系统代理 ${result.systemProxy || ''}` : '直连';
  if (result.ok) { hint.className = ''; hint.textContent = `连接成功：${route}，耗时 ${(result.latencyMs / 1000).toFixed(1)} 秒，模型回复“${result.reply}”。`; return; }
  hint.className = 'error';
  const browser = result.browserReachable === true ? '。对比：桌面窗口（浏览器内核）可以访问该地址，问题只出在后台连接，请把这段文字反馈给维护者'
    : result.browserReachable === false ? `。对比：浏览器内核也无法访问（${result.browserError || '网络错误'}），请检查网络或代理软件` : '';
  hint.textContent = `连接失败：${result.error}${browser}${result.systemProxy || result.browserReachable !== undefined ? '' : '。未检测到系统代理'}`;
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
  $('summaryList').innerHTML = summaryJobs.slice().reverse().map((summary) => `<div class="task"><div class="task-body"><div class="task-title">${escape(summary.title)} · ${escape(summary.scope)}</div><div class="task-meta">${escape(summary.lessonIds?.join(', ') || '')} · ${summaryStatusText(summary.status)}${escape(summaryProgressText(summary))}</div>${summary.error ? `<p class="error">${escape(summary.error)}</p>` : ''}${summaryTranscriptText(summary) ? `<p class="muted summary-transcript">${escape(summaryTranscriptText(summary))}</p>` : ''}</div><div class="file-actions">${summaryButtons(summary)}${['failed', 'cancelled'].includes(summary.status) ? `<button class="link retry-summary" data-id="${escape(summary.id)}">重试</button>` : ''}${['queued', 'running'].includes(summary.status) ? `<button class="link cancel-summary" data-id="${escape(summary.id)}">取消</button>` : ''}</div></div>`).join('') || '<div class="empty">还没有课程笔记任务</div>';
  buttons('.open-summary', (node) => window.xjtu.openSummary(node.dataset.path));
  buttons('.show-summary', (node) => window.xjtu.showSummary(node.dataset.path));
  buttons('.summary-pdf', async (node) => { node.disabled = true; node.textContent = '正在生成 PDF…'; const result = await window.xjtu.summaryPdf(node.dataset.id); toast(`已生成 ${result.created} 个 PDF`); await refreshSummaryList(); });
  buttons('.retry-summary', (node) => retrySummary(node.dataset.id));
  buttons('.cancel-summary', async (node) => { await window.xjtu.cancelSummary(node.dataset.id); toast('已请求取消课程笔记任务'); await refreshSummaryList(); });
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
let asrLastTest = null;
function asrBadge(kind, text) { return `<span class="asr-badge ${kind}">${escape(text)}</span>`; }
async function refreshAsrOverview() {
  const overview = await window.xjtu.asrOverview();
  const { component, service } = overview;
  const componentText = !component.installed ? `${asrBadge('off', '未安装')}<span class="asr-sub">点击下方“在线下载并安装”或“从压缩包安装”。</span>`
    : component.ready ? `${asrBadge('ok', '已安装')}${escape(component.id || '')} ${escape(component.version || '')} · 模型 ${escape(component.model || '')}<span class="asr-sub">${escape(component.root)}</span>`
      : `${asrBadge('bad', '不完整')}${escape(component.error || component.status || '')}<span class="asr-sub">请重新安装组件。</span>`;
  const switchInput = $('asrEnabled');
  switchInput.checked = service.enabled;
  switchInput.disabled = service.mode === 'error' || service.envOverride;
  $('asrEnabledHint').textContent = service.envOverride ? '已被环境变量 DSH_ASR_ENABLED=0 关闭，无法在这里打开'
    : !service.enabled ? '已关闭：生成 PDF 和笔记时不转录，只根据 PPT 内容；本地服务不会被启动'
      : service.mode === 'none' ? '已打开，但还没有可用的转录服务：请先安装本地组件'
        : `已打开：生成 PDF 和课程笔记时自动转录老师讲解${service.running ? '（本地服务正在运行）' : ''}`;
  const serviceText = !service.enabled && service.mode !== 'error' ? `${asrBadge('off', '已关闭')}打开上方开关后使用${({ component: '本地组件', local: `本机服务 ${service.baseUrl}`, cloud: `云端接口 ${service.baseUrl}`, none: '（尚未安装组件）' })[service.mode] || ''}` : ({
    component: `${asrBadge('ok', '本地组件')}${service.running ? '正在运行，' : ''}按需自动启动，空闲后自动退出${service.fallback ? `<span class="asr-sub">本地失败时改用云端：${escape(service.fallback)}</span>` : ''}`,
    local: `${asrBadge('ok', '本机服务')}${escape(service.baseUrl)}<span class="asr-sub">使用你自己配置的本机服务${component.ready ? '；如需改用本组件，点“改用本地组件”' : ''}。</span>`,
    cloud: `${asrBadge('ok', '云端接口')}${escape(service.baseUrl)}<span class="asr-sub">${component.ready ? '已安装本地组件但仍使用云端；点“改用本地组件”可切换，云端会保留为备用。' : '使用云端兼容接口转录。'}</span>`,
    none: `${asrBadge('off', '未配置')}生成的 PDF 和笔记不含老师讲解转录<span class="asr-sub">安装本地组件后自动启用。</span>`,
    error: `${asrBadge('bad', '配置错误')}无法读取 ${escape(service.configPath || 'asr.json')}`,
  })[service.mode] || escape(service.mode);
  const testText = !asrLastTest ? `${asrBadge('off', '未测试')}<span class="asr-sub">安装后点“测试转录”确认可用。</span>`
    : asrLastTest.ok ? `${asrBadge('ok', '转录可用')}${asrLastTest.startedService ? `本地服务启动 ${(asrLastTest.startupMs / 1000).toFixed(1)} 秒，` : ''}识别耗时 ${(asrLastTest.latencyMs / 1000).toFixed(1)} 秒`
      : `${asrBadge('bad', '不可用')}${escape(asrLastTest.error || '')}`;
  $('asrStatusCard').innerHTML = `<div class="asr-row"><strong>组件</strong><span class="asr-value">${componentText}</span></div><div class="asr-row"><strong>转录服务</strong><span class="asr-value">${serviceText}</span></div><div class="asr-row"><strong>测试结果</strong><span class="asr-value">${testText}</span></div>`;
  $('asrUseComponent').hidden = !(component.ready && service.mode !== 'component');
  $('uninstallAsrComponent').hidden = !component.installed;
  $('asrTest').disabled = !service.enabled || !['component', 'local', 'cloud'].includes(service.mode);
  $('asrDownloadInstall').textContent = component.ready ? '检查并更新组件' : '在线下载并安装';
  return overview;
}
async function setAsrEnabled(enabled) {
  const result = await window.xjtu.asrSetEnabled(enabled);
  asrLastTest = null;
  toast(result.enabled ? '已打开语音转录' : `已关闭语音转录${result.stopped ? '，本地服务已停止' : ''}`);
  await refreshAsrOverview();
}
async function runAsrTest() {
  $('asrProgress').textContent = '正在测试：首次需要启动本地服务并加载模型，约 10–60 秒…';
  $('asrTest').disabled = true;
  try { asrLastTest = await window.xjtu.asrTest(); } finally { $('asrTest').disabled = false; $('asrProgress').textContent = ''; }
  await refreshAsrOverview();
  toast(asrLastTest.ok ? '转录可用' : `转录不可用：${asrLastTest.error}`);
}
async function afterAsrInstall(result) {
  if (!result) return;
  asrLastTest = null;
  $('asrProgress').textContent = `${result.hint}${result.asset ? `（${result.asset.name}${result.asset.verified ? '，已校验' : ''}）` : ''}`;
  const overview = await refreshAsrOverview();
  if (!overview.service.enabled) { toast('本地 ASR 组件已安装；打开“使用语音转录”开关后即可使用'); return; }
  toast('本地 ASR 组件已安装，正在测试…');
  await runAsrTest();
}
async function installAsrComponent() {
  const source = await window.xjtu.chooseAsrComponent();
  if (!source) return;
  await afterAsrInstall(await window.xjtu.installAsrComponent(source));
}
async function installAsrZip() { await afterAsrInstall(await window.xjtu.asrInstallZip()); }
async function downloadAsr() {
  $('asrDownloadInstall').disabled = true;
  $('asrProgress').textContent = '正在查询发布页…';
  try { await afterAsrInstall(await window.xjtu.asrDownloadInstall()); }
  catch (error) { $('asrProgress').textContent = error.message; throw error; }
  finally { $('asrDownloadInstall').disabled = false; }
}
async function useAsrComponent() {
  const result = await window.xjtu.asrUseComponent();
  toast(result.movedToFallback ? '已改用本地组件，原云端接口保留为备用' : '已改用本地组件');
  asrLastTest = null; await refreshAsrOverview();
}
async function uninstallAsrComponent() {
  if (!window.confirm('卸载本地 ASR 组件？已安装目录会先改名保留，之后仍可恢复。')) return;
  const result = await window.xjtu.uninstallAsrComponent();
  $('asrDoctorResult').textContent = result.removed ? `本地 ASR 组件已卸载，备份目录：${result.backup}` : '本地 ASR 组件尚未安装';
  asrLastTest = null; await refreshAsrOverview();
}
let refreshingTasks = false;
function siyuanActions(job) {
  const record = job.siyuan;
  const id = escape(job.id);
  if (!record) return '';
  if (['queued', 'running'].includes(record.status)) return `<p class="muted">思源素材${record.status === 'queued' ? '等待导出' : '导出中'} · ${record.processed}/${record.total} 节</p>`;
  if (record.status === 'failed') return `<p class="error">思源导出失败 · ${escape(record.error)}</p>`;
  const errors = (record.failures || []).map((failure) => `<p class="error">课次 ${escape(failure.id)} · ${escape(failure.message)}</p>`).join('');
  return `<div class="siyuan-result"><span>思源素材 · ${record.count} 节已导出 · ${record.audio} 节可回听 · ${record.transcripts} 节有逐字稿</span>
    <button class="link open-siyuan" data-id="${id}" data-action="read">打开学习页</button>
    <button class="link open-siyuan" data-id="${id}" data-action="folder">定位文件</button>
    <button class="link open-siyuan" data-id="${id}" data-action="copy" title="复制含导出路径的本地处理指令，粘贴给已安装 siyuan-class-notes 的 AI 助手">复制给 AI</button>${errors}</div>`;
}

async function refreshTasks() {
  if (refreshingTasks) return;
  refreshingTasks = true;
  try {
    const { jobs = [] } = await window.xjtu.listJobs(); renderSummary(jobs);
    $('taskList').innerHTML = jobs.slice().reverse().map((job) => {
      const hasFailedLessons = (job.lessons || []).some((lesson) => lesson.status === 'failed');
      const hasSkippedLessons = (job.lessons || []).some((lesson) => lesson.status === 'skipped');
      const action = ['running','queued'].includes(job.status) ? `<button class="link cancel" data-id="${escape(job.id)}">取消</button>` : (['failed','cancelled','interrupted'].includes(job.status) || hasFailedLessons) ? `<button class="link retry" data-id="${escape(job.id)}">重试失败课次</button>` : '';
      const isCourseJob = job.request?.mode === 'course' || (!job.request?.lessonId && job.request?.allPages);
      const hasCompletedLessons = (job.lessons || []).some((lesson) => lesson.status === 'completed');
      const mergeLabel = job.mergeDeferred ? '校对完成后合并整课 PDF' : hasSkippedLessons ? '合并已完成课次' : '重新合并整课 PDF';
      const mergeAction = (hasSkippedLessons || (isCourseJob && hasCompletedLessons)) && !['running','queued'].includes(job.status) ? `<button class="link merge-course" data-id="${escape(job.id)}">${mergeLabel}</button>` : '';
      const progress = job.progress || {};
      const canRetryLesson = !['running', 'queued'].includes(job.status);
      const canExport = canRetryLesson && !['queued', 'running'].includes(job.siyuan?.status);
      const exportButton = (lessonId) => canExport ? `<button class="link export-siyuan" data-id="${escape(job.id)}" ${lessonId ? `data-lesson-id="${escape(lessonId)}"` : ''} title="保存校对后的课件、已有笔记、转录和可用本地音频，生成离线学习页">${lessonId ? '导出思源素材' : '批量导出思源素材'}</button>` : '';
      const lessons = (job.lessons || []).map((lesson) => { const audioText = lessonAudioText(lesson); const audioClass = lesson?.audio?.audioWarning === 'no-audio' ? 'error' : 'muted'; return `<div class="lesson"><div>${escape(lesson.title || lesson.lessonId)}${lesson.videoBytes || lesson.downloadBytes ? `<div class="muted">视频 ${((lesson.videoBytes || lesson.downloadBytes) / 1048576).toFixed(1)} MB</div>` : ''}${audioText ? `<div class="${audioClass}">${escape(audioText)}</div>` : ''}</div><div class="lesson-actions"><span class="status ${escape(lesson.status)}">${lessonStageText(lesson)} · ${lessonProgressText(lesson)}</span>${lesson.status === 'completed' ? `<button class="link page-review" data-job-id="${escape(job.id)}" data-lesson-id="${escape(lesson.lessonId)}">页面校对</button><button class="link summary-lesson" data-job-id="${escape(job.id)}" data-lesson-id="${escape(lesson.lessonId)}">总结本节</button>${exportButton(lesson.lessonId)}${!lesson.audioPath && !lesson.audio?.audioSourceTrack ? `<button class="link refresh-audio" title="本节视频没有可用音频，重新打开课次页抓取有声音的轨道并转录（不会重做 PDF）" data-job-id="${escape(job.id)}" data-lesson-id="${escape(lesson.lessonId)}" data-course-id="${escape(lesson.courseId || job.request?.courseId || '')}">补抓音频</button>` : ''}` : ''}${lesson.storyboardManifest ? `<button class="link review-storyboard" data-path="${escape(lesson.storyboardManifest)}">查看分镜</button>` : ''}${canRetryLesson && lesson.status === 'failed' ? `<button class="link retry-lesson" data-job-id="${escape(job.id)}" data-lesson-id="${escape(lesson.lessonId)}">重试本节</button><button class="link skip-lesson" data-job-id="${escape(job.id)}" data-lesson-id="${escape(lesson.lessonId)}">跳过本节</button>` : ''}${canRetryLesson && lesson.status === 'skipped' ? `<button class="link unskip-lesson" data-job-id="${escape(job.id)}" data-lesson-id="${escape(lesson.lessonId)}">取消跳过</button>` : ''}${lesson.status === 'failed' && lesson.error ? `<details class="lesson-error"><summary>查看失败原因</summary><pre>${escape(lesson.error)}</pre></details>` : ''}</div></div>`; }).join('');
      const parallelInfo = parallelText(job);
      const summaryAction = (job.lessons || []).some((lesson) => lesson.status === 'completed') && !['running', 'queued'].includes(job.status) ? `<button class="link summary-selected" data-id="${escape(job.id)}">总结已完成课次</button><button class="link summary-course" data-id="${escape(job.id)}">总结整门课程</button>` : '';
      return `<div class="task"><div class="task-body"><div class="task-title">${escape(job.request?.page?.title || job.request?.courseId)} · ${job.request?.audioOnly ? '补抓音频' : job.request?.lessonId ? '单节课' : '整门课程'}</div><div class="task-meta">${escape(job.current?.stage || '任务队列')} · 总体 ${progress.percent || 0}% · 共 ${progress.total || 0} 节 · ${progress.completed || 0} 完成 · ${progress.skipped || 0} 跳过 · ${progress.processing || 0} 处理中 · ${progress.waiting || 0} 等待 · ${progress.failed || 0} 失败${parallelInfo ? ` · ${escape(parallelInfo)}` : ''}</div>${job.partialMerge?.skipped?.length ? `<p class="muted">已跳过 ${job.partialMerge.skipped.length} 节，本 PDF 不含这些课次</p>` : ''}${job.mergeDeferred ? '<p class="muted">生成后校对模式：整课 PDF 尚未合并。请逐节“页面校对”并导出，再点击合并。</p>' : ''}${job.error ? `<p class="error">${escape(job.error)}</p>` : ''}${siyuanActions(job)}<div class="lesson-list">${lessons}</div></div><div><span class="status ${escape(job.status)}">${statusText(job.status)}</span>${action}${mergeAction}${summaryAction}${hasCompletedLessons && isCourseJob ? exportButton() : ''}</div></div>`;
    }).join('') || '<div class="empty">还没有任务</div>';
    buttons('.cancel', async (node) => { await window.xjtu.cancelJob(node.dataset.id); await refreshTasks(); });
    buttons('.retry', async (node) => { await window.xjtu.retryJob(node.dataset.id); await refreshTasks(); });
    buttons('.retry-lesson', async (node) => { await window.xjtu.retryLesson(node.dataset.jobId, node.dataset.lessonId); toast('已创建本节重试任务'); await refreshTasks(); });
    buttons('.skip-lesson', async (node) => { await window.xjtu.skipLesson(node.dataset.jobId, node.dataset.lessonId); toast('已跳过本节，可合并剩余课次'); await refreshTasks(); });
    buttons('.unskip-lesson', async (node) => { await window.xjtu.unskipLesson(node.dataset.jobId, node.dataset.lessonId); toast('已取消跳过，请重新尝试本节'); await refreshTasks(); });
    buttons('.merge-course', async (node) => { const result = await window.xjtu.mergeCourse(node.dataset.id); toast(`整课 PDF 已合并：${result?.merge?.completed?.length ?? ''} 节`); await refreshTasks(); });
    buttons('.refresh-audio', async (node) => {
      await window.xjtu.openLms(`https://lms.xjtu.edu.cn/course/${node.dataset.courseId}/learning-activity#/${node.dataset.lessonId}`);
      await window.xjtu.refreshLessonAudio(node.dataset.jobId, node.dataset.lessonId);
      toast('已创建补抓音频任务：需要保持 LMS 登录，可能要下载较大的教室录像轨道');
      await refreshTasks();
    });
    buttons('.export-siyuan', async (node) => {
      await window.xjtu.exportSiyuan(node.dataset.id, node.dataset.lessonId);
      toast('已加入思源素材导出队列'); await refreshTasks();
    });
    buttons('.open-siyuan', async (node) => {
      await window.xjtu.openSiyuan(node.dataset.id, node.dataset.action);
      if (node.dataset.action === 'copy') toast('已复制处理指令，可粘贴给装有 siyuan-class-notes 的 AI 助手');
    });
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
    // Persist every change so a restart restores exactly what the user ticked.
    if (selectedLessonIds.size) persistLessonSelection(); else updateLessonSelectionHint();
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
  const job = await window.xjtu.startJob({ mode: allPages ? 'course' : 'activity', page, allPages, exportSiyuan: Boolean($('siyuanAuto')?.checked), selectedLessonIds: selectedIds, reviewMode: $('reviewMode')?.value || 'fast', deleteVideo: settings.deleteVideo, videoTrack: settings.videoTrack, strategy: settings.strategy, roi: settings.roi, sampling: parameters, parallel: settings.parallel });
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
  await startRequest({ kind: 'activity', courseId: selectedCourse.id, lessonId: lesson.id, courseTitle: selectedCourse.title, title: lesson.title, url: lesson.url }, false);
}
async function saveSettings() {
  const next = { ...settings, outputDir: $('outputDir').value.trim(), cacheDir: $('cacheDir').value.trim(), parallel: $('parallel').value === 'auto' ? 'auto' : Number($('parallel').value), deleteVideo: $('deleteVideo').checked, videoTrack: $('videoTrack').value, strategy: $('strategy').value, roi: $('roi').value.trim(), sampling: sampling(), summary: summaryConfigFromUi() };
  $('saveSettings').disabled = true;
  $('settingsHint').textContent = '正在保存设置…';
  try {
    const was = settings;
    settings = await window.xjtu.writeSettings(next);
    if (was.outputDir !== settings.outputDir || was.cacheDir !== settings.cacheDir) run(refreshServiceState);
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
  try {
    await window.xjtu.saveCredential({ studentId, password, rememberPassword });
  } finally {
    // Do not keep the plaintext password in the renderer DOM after the IPC
    // handoff, including when secure-storage persistence fails.
    $('credentialPassword').value = '';
  }
  $('credentialHint').textContent = rememberPassword ? '凭据已加密保存；LMS 窗口会自动填充并尝试登录，验证码或统一认证请在窗口内完成。若跳转到一网通办，请再次点击“打开 LMS 登录”返回课程系统。' : '学号已记录，密码未保存；请在 LMS 窗口内手动登录。若跳转到一网通办，请再次点击“打开 LMS 登录”返回课程系统。';
  await window.xjtu.openLogin();
}
async function clearCredential() {
  await window.xjtu.clearCredential();
  $('credentialStudentId').value = ''; $('credentialPassword').value = ''; $('rememberCredential').checked = false;
  $('credentialHint').textContent = '已清除保存的凭据';
}
let serviceRefresh = 0;
async function refreshServiceState() {
  const generation = ++serviceRefresh;
  const { dependencyChecks, dependencies } = await window.xjtu.health();
  if (generation !== serviceRefresh) return;
  const checks = dependencyChecks || Object.fromEntries(Object.entries(dependencies || {}).map(([key, ok]) => [key, ok ? 'ready' : 'missing']));
  const labels = { checking: '检测中', missing: '未找到', timeout: '检测超时', failed: '检测失败' };
  const issues = Object.entries(checks).filter(([, status]) => status !== 'ready');
  $('serviceState').textContent = issues.map(([name, status]) => `${name} ${labels[status] || status}`).join('、') || '后台服务正常';
  if (issues.some(([, status]) => status === 'checking')) setTimeout(() => { if (generation === serviceRefresh) run(refreshServiceState); }, 1000);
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
  if (credential?.credentialError) {
    $('credentialHint').textContent = '之前保存的凭据无法解密，请重新输入并保存；旧密码不会显示或导出。';
  } else if (credential) {
    $('credentialStudentId').value = credential.studentId || '';
    // Passwords stay in the main process and Windows secure storage. Do not
    // copy them into the renderer DOM; auto-login reads them privately.
    $('credentialPassword').value = '';
    $('rememberCredential').checked = Boolean(credential.hasPassword || credential.rememberPassword);
    $('credentialHint').textContent = credential.hasPassword ? '已读取本机加密凭据；密码不会显示在页面中，打开 LMS 后由主进程安全尝试自动登录。' : '已读取学号；密码未保存';
  }
  await refreshServiceState();
  await refreshTasks(); setInterval(() => run(refreshTasks), 2500);
  setInterval(() => { if ($('view-summary')?.classList.contains('active') && summaryJobs.some((item) => ['queued', 'running'].includes(item.status))) run(refreshSummaryList); }, 3000);
  await refreshSummaryList();
  void checkUpdates();
}
async function checkUpdates() {
  $('checkUpdate').disabled = true;
  $('updateHint').textContent = '正在检查正式版本…';
  $('openUpdate').hidden = true;
  try {
    const update = await window.xjtu.checkUpdate();
    $('updateHint').textContent = `当前版本 ${update.currentVersion}${update.latestVersion ? ` · 发布版本 ${update.latestVersion}` : ''}：${update.reason}${update.sha256 ? `；下载文件 SHA-256：${update.sha256}` : ''}`;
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
$('testSummaryConnection')?.addEventListener('click', () => run(testSummaryConnection));
$('runAsrDoctor').addEventListener('click', () => run(runAsrDoctor)); $('showAsrManifest').addEventListener('click', () => run(showAsrManifest));
$('showAsrComponent').addEventListener('click', () => run(showAsrComponent)); $('installAsrComponent').addEventListener('click', () => run(installAsrComponent)); $('uninstallAsrComponent').addEventListener('click', () => run(uninstallAsrComponent));
$('asrInstallZip').addEventListener('click', () => run(installAsrZip)); $('asrDownloadInstall').addEventListener('click', () => run(downloadAsr));
$('asrTest').addEventListener('click', () => run(runAsrTest));
$('asrEnabled').addEventListener('change', (event) => run(async () => { try { await setAsrEnabled(event.target.checked); } catch (error) { event.target.checked = !event.target.checked; throw error; } })); $('asrUseComponent').addEventListener('click', () => run(useAsrComponent));
$('asrOpenReleases').addEventListener('click', () => run(() => window.xjtu.asrOpenReleases()));
window.xjtu.onAsrProgress?.((progress) => {
  if (progress.phase === 'install') { $('asrProgress').textContent = `正在安装 ${progress.name}…`; return; }
  const mb = (value) => (value / 1048576).toFixed(0);
  $('asrProgress').textContent = `正在下载 ${progress.name}：${mb(progress.received || 0)}${progress.total ? ` / ${mb(progress.total)}` : ''} MB`;
});
$('samplingPreset').addEventListener('change', () => { const preset = samplingPresets[$('samplingPreset').value]; if (preset) fillSampling(preset); });
for (const key of samplingFields) $(`sampling-${key}`).addEventListener('input', () => { $('samplingPreset').value = 'custom'; });
run(init);
