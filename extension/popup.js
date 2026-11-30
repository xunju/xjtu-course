import { samplingPresets, samplingFields, validateSampling } from './shared/sampling.js';
const $ = (id) => document.getElementById(id);
let current = null;
let pollTimer = null;
let currentJobId = null;
function sampling() {
  return validateSampling({ interval: Number($('interval').value), threshold: Number($('threshold').value), versionVisual: Number($('visual').value), versionText: Number($('text').value), slideVisual: Number($('slideVisual').value), slideText: Number($('slideText').value) });
}
function show(value) { $('result').textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2); }
async function message(type, extra = {}) { const result = await chrome.runtime.sendMessage({ type, ...extra }); if (!result?.ok) throw new Error(result?.error || '插件请求失败'); return result.data; }
function button(label, onClick) { const b = document.createElement('button'); b.textContent = label; b.addEventListener('click', onClick); return b; }
function render(data) {
  current = data;
  $('context').textContent = `${data.kind}：${data.title || data.url}；课程 ${data.courses?.length || 0}，课次 ${data.lessons?.length || 0}，第 ${data.page?.current || 1} 页`;
  const courseList = $('courseList'); courseList.replaceChildren();
  if (data.courses?.length) { $('courses').hidden = false; for (const course of data.courses) courseList.append(button(`${course.title}（${course.id}）`, () => message('OPEN_URL', { url: course.url || `https://lms.xjtu.edu.cn/course/${course.id}/lesson#/` }).catch((e) => show(e.message)))); } else $('courses').hidden = true;
  const lessonList = $('lessonList'); lessonList.replaceChildren();
  if (data.lessons?.length) { $('lessons').hidden = false; for (const lesson of data.lessons) lessonList.append(button(`${lesson.title || '未命名课次'}（${lesson.id}）`, () => message('OPEN_URL', { url: lesson.url }).catch((e) => show(e.message)))); } else $('lessons').hidden = true;
  $('start').disabled = data.kind !== 'activity'; $('startAll').disabled = data.kind !== 'lessons' || !data.page?.complete || !data.lessons?.length; show(data);
}
function fillSampling(p) { [$('interval').value, $('threshold').value, $('visual').value, $('text').value, $('slideVisual').value, $('slideText').value] = samplingFields.map((key) => p[key]); }
function applyPreset(name) { const p = samplingPresets[name]; if (p) fillSampling(p); }
async function scan() { $('scan').disabled = true; $('start').disabled = true; $('startAll').disabled = true; $('context').textContent = '正在确认全部分页，请保持当前标签页打开…'; try { render(await message('SCAN_ACTIVE')); } catch (e) { current = null; $('context').textContent = e.message; show(e.message); } finally { $('scan').disabled = false; } }
async function start(allPages) { try { if (!current) await scan(); if (!current) return; const job = await message('START_JOB', { mode: allPages ? 'course' : 'activity', allPages, deleteVideo: $('delete').checked, sampling: sampling() }); currentJobId = job.jobId; $('cancel').hidden = false; show(job); poll(job.jobId); } catch (e) { show(e.message); } }
async function poll(jobId) { clearTimeout(pollTimer); try { const job = await message('GET_JOB', { jobId }); show(job); $('cancel').hidden = !['queued', 'running'].includes(job.status); $('retry').hidden = !['failed', 'interrupted', 'cancelled'].includes(job.status); if (['queued', 'running'].includes(job.status)) pollTimer = setTimeout(() => poll(jobId), 1000); } catch (e) { show(e.message); } }
$('preset').addEventListener('change', () => applyPreset($('preset').value)); $('scan').addEventListener('click', scan);
$('health').addEventListener('click', async () => { try { show(await message('HEALTH')); } catch (e) { show(`本地服务不可用：${e.message}`); } });
$('start').addEventListener('click', () => start(false)); $('startAll').addEventListener('click', () => start(true));
$('cancel').addEventListener('click', async () => { try { show(await message('CANCEL_JOB', { jobId: currentJobId })); } catch (e) { show(e.message); } });
$('retry').addEventListener('click', async () => { try { const job = await message('RETRY_JOB', { jobId: currentJobId }); currentJobId = job.jobId; await chrome.storage.local.set({ currentJobId }); poll(currentJobId); } catch (e) { show(e.message); } });
$('files').addEventListener('click', async () => { try { const { files } = await message('LIST_FILES'); $('fileList').replaceChildren(); for (const file of files) { const a = document.createElement('a'); a.href = file.url; a.textContent = file.path; a.target = '_blank'; a.rel = 'noopener'; $('fileList').append(a, document.createElement('br')); } if (!files.length) show('还没有生成 PDF'); } catch (e) { show(e.message); } });
for (const id of ['interval', 'threshold', 'visual', 'text', 'slideVisual', 'slideText']) $(id).addEventListener('change', () => { $('preset').value = 'custom'; });
const saved = await chrome.storage.local.get(['sampling', 'deleteVideo', 'currentJobId']);
if (saved.sampling) { fillSampling(validateSampling(saved.sampling)); $('preset').value = 'custom'; }
$('delete').checked = Boolean(saved.deleteVideo);
currentJobId = saved.currentJobId;
await scan();
if (currentJobId) poll(currentJobId);
