import { formatClock } from './transcript-doc.js';

const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Only static markup goes into the Skill fragment. Treat model output, OCR and speech as plain text.
export function renderNotes(data, summaries) {
  const body = summaries.map((summary) => `<p>${escape(summary).replaceAll('\n', '<br>')}</p>`).join('');
  return `<h2>${escape(data.title)}</h2>
<p>来自 XJTU Course PDF 的本地素材。逐字稿、公式和动画阶段尚待复核，截图时间为采样轨时间。</p>
${body ? `<h3>已有章节笔记 · 待核对</h3>${body}` : '<p>暂无章节总结，可用思源课堂笔记 Skill 继续整理。</p>'}
<div id="spoken-notes"><h3>讲解整理</h3><p>请结合原声与课件核对后补充。</p></div>
<div id="slide-index"></div>`;
}

function page(title, body, script = '') {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; media-src 'self' file:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escape(title)} · 思源课堂笔记</title><style>
*{box-sizing:border-box}body{margin:auto;padding:32px 5%;max-width:1280px;color:#18314b;background:#f3f6fa;font:16px/1.7 system-ui,'Microsoft YaHei',sans-serif;overflow-wrap:anywhere}
h1,h2,h3,figure,p{margin:0 0 .7em}h1{font-size:clamp(23px,3vw,32px)}h2{font-size:21px}h3{font-size:17px}small,header{color:#4c657c}header{font-size:14px;margin-bottom:12px}
a,button{color:#125e72;font-weight:600;text-decoration:none}a:hover,button:hover{text-decoration:underline}button{background:none;border:0;cursor:pointer;font:inherit;font-variant-numeric:tabular-nums}
.card,article,aside{display:block;border:1px solid #dbe3ec;background:#fff;border-radius:14px;padding:20px;margin:14px 0}a.card:hover{border-color:#207a8b;text-decoration:none}small{display:block;font-weight:400}nav{display:flex;gap:16px;flex-wrap:wrap}nav a{font-size:15px}
main{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);gap:20px}aside{align-self:start;position:sticky;top:12px;max-height:95vh;display:flex;flex-direction:column}#speech{overflow:auto}#speech p{padding:7px;border-radius:8px;margin:0}#speech p.active{background:#dff4ee}audio,input,img{width:100%}audio{flex:none;height:44px}input{padding:10px;font-size:16px;border:1px solid #b5c5d2;border-radius:8px;margin:10px 0}img{display:block;border-radius:6px}summary{cursor:pointer;color:#125e72}figure{margin:20px 0 32px}figcaption{font-weight:600}details p{white-space:pre-wrap}.warning{color:#884c0f}
@media(max-width:760px){main{display:block}aside{position:static;max-height:80vh}body{padding:18px 4%}}
</style></head><body>${body}${script ? `<script>${script}</script>` : ''}</body></html>`;
}

export function renderCatalog(items, failures) {
  const cards = items.map((item) => `<a class="card" href="${item.id}/preview.html">${escape(item.title)}
    <small>${item.slides} 页课件 · ${item.segments} 条转录 · ${item.audio ? '可回听' : '无音频'}</small></a>`).join('');
  const errors = failures.map(({ id, message }) => `<p class="warning">课次 ${escape(id)} 未导出，${escape(message)}</p>`).join('');
  return page('学习目录', `<header>XJTU Course PDF　/　离线学习</header><h1>思源课堂笔记</h1>
    <p>已导出 ${items.length} 节课。点击课次查看课件、搜索逐字稿或回听原声。</p>${cards}${errors}`);
}

const controls = `
const search = document.querySelector('#search');
const rows = Array.from(document.querySelectorAll('#speech p'));
search?.addEventListener('input', () => {
  const query = search.value.trim().toLowerCase();
  for (const row of rows) row.hidden = !row.textContent.toLowerCase().includes(query);
});
const audio = document.querySelector('audio');
if (audio) {
  document.querySelector('#speech')?.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-time]');
    if (button) { audio.currentTime = Number(button.dataset.time); audio.play().catch(() => {}); }
  });
  let current;
  audio.addEventListener('timeupdate', () => {
    const next = rows.find(row => row.dataset.start <= audio.currentTime && row.dataset.end > audio.currentTime);
    if (next === current) return;
    current?.classList.remove('active'); current = next;
    current?.classList.add('active');
  });
}`;

export function renderStudyPage({ data, notes, audio, transcript, warnings }) {
  const slides = data.slides.map((slide) => `<figure><figcaption>${escape(slide.title)}${slide.capture_t == null ? '' : ` · 采样 ${formatClock(slide.capture_t)}`}</figcaption>
    <a href="${slide.image}"><img loading="lazy" src="${slide.image}" alt="${escape(slide.title)}"></a>
    ${slide.ocr ? `<details><summary>识别文字</summary><p>${escape(slide.ocr)}</p></details>` : ''}</figure>`).join('');
  const speech = transcript.map(({ start, end, text }) => `<p data-start="${start}" data-end="${end}">${audio
    ? `<button type="button" data-time="${start}" title="从此处回听">▶ ${formatClock(start)}</button>` : formatClock(start)}　${escape(text)}</p>`).join('');
  return page(data.title, `<header><a href="../study.html">← 学习目录</a>　/　${escape(data.course)}</header>
    <h1>${escape(data.title)}</h1><nav><a href="#slides">课件 ${data.slides.length} 页</a><a href="#listen">讲解 ${transcript.length} 条</a><a href="${data.source}" rel="noreferrer">学校回放 ↗</a></nav>
    <main><article><details><summary>笔记与材料说明</summary>${notes}</details><section id="slides">${slides || '<p>本节暂无课件图片。</p>'}</section></article>
    <aside id="listen"><h2>课堂讲解</h2>${warnings.length ? `<p class="warning">${escape(warnings.join(' · '))}</p>` : ''}
    ${audio ? '<audio src="audio-clear.ogg" controls preload="metadata"></audio>' : ''}
    ${speech ? '<small>机器转录 · 未校对</small><input type="search" id="search" aria-label="搜索逐字稿" placeholder="搜索逐字稿">' : ''}
    <div id="speech">${speech}</div></aside></main>`, controls);
}
