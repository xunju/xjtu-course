/** Runs in the LMS document. Keep this function self contained for CDP/Electron. */
export function lmsPage(action = {}) {
  const text = (node) => String(node?.innerText || node?.textContent || '').replace(/\s+/g, ' ').trim();
  const absolute = (href) => { try { return href ? new URL(href, location.href).href : ''; } catch { return ''; } };
  const cid = location.pathname.match(/\/course\/(\d+)/)?.[1] || null;
  const kind = /\/user\/courses/.test(location.pathname) ? 'courses' : /\/learning-activity/.test(location.pathname) ? 'activity' : /\/lesson/.test(location.pathname) ? 'lessons' : 'other';
  const visible = (node) => Boolean(node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden');
  const disabled = (node) => Boolean(node.disabled || node.closest('.disabled,[disabled],[aria-disabled="true"]'));
  const controls = [...document.querySelectorAll('.pagination a,.pagination button,.pagination li,.pager-button,[ng-click*="changePage"],[aria-current="page"]')].filter(visible);
  const label = (node) => `${text(node)} ${node.getAttribute('aria-label') || ''} ${node.getAttribute('title') || ''}`.trim();
  const number = (node) => /^\d+$/.test(text(node)) ? Number(text(node)) : Number(node.getAttribute('ng-click')?.match(/changePage\(\s*(\d+)\s*\)/)?.[1]) || null;
  const active = controls.find((node) => node.getAttribute('aria-current') === 'page' || /(?:^|\s)(?:active|current|selected)(?:\s|$)/.test(String(node.className))) || controls.find((node) => node.closest('.active,.current,.selected'));
  const current = number(active || { innerText: '', getAttribute: () => null });
  const next = controls.find((node) => /下一页|下页|next|^[›»>]$/i.test(label(node)) || node.getAttribute('rel') === 'next');
  const previous = controls.find((node) => /上一页|上页|previous|prev|^[‹«<]$/i.test(label(node)) || node.getAttribute('rel') === 'prev');
  const pages = [...new Set(controls.map(number).filter((n) => n > 0))].sort((a, b) => a - b);
  if (action.type === 'page') {
    let node = controls.find((node) => number(node) === action.page && !disabled(node));
    if (!node && action.direction === 'previous') node = previous;
    if (!node && action.direction === 'next') node = next;
    if (!node || disabled(node)) return { clicked: false };
    // Some templates put the click handler on the anchor inside the li.
    (node.matches('li') ? node.querySelector('a,button') || node : node).click();
    return { clicked: true };
  }
  const unique = (items) => [...new Map(items.filter((item) => item.id).map((item) => [item.id, item])).values()];
  const courses = unique([...document.querySelectorAll('a[href*="/course/"],[data-course-id]')].map((node) => {
    const href = absolute(node.getAttribute('href') || node.getAttribute('data-href'));
    const id = href.match(/\/course\/(\d+)/)?.[1] || node.getAttribute('data-course-id');
    return { id, title: text(node.querySelector('.title,.course-title')) || text(node), url: id ? `${location.origin}/course/${id}/lesson#/` : '' };
  }).filter((item) => item.title));
  const lessons = unique([...document.querySelectorAll('.learning-activity,a[href*="learning-activity"],[data-activity-id]')].map((node) => {
    const href = absolute(node.getAttribute('href') || node.getAttribute('data-href'));
    const id = href.match(/\/learning-activity\/?#\/(\d+)/)?.[1]
      || node.id?.match(/^learning-activity-(\d+)$/)?.[1]
      || node.getAttribute('data-activity-id')?.match(/^\d+$/)?.[0]
      || node.getAttribute('data-id')?.match(/^(?:learning-activity-)?(\d+)$/)?.[1];
    return { id, title: text(node.querySelector('a.title,.title,.activity-title')) || text(node), url: cid && id ? `${location.origin}/course/${cid}/learning-activity#/${id}` : href, page: current || 1 };
  }));
  const loading = [...document.querySelectorAll('.loading,.spinner,.is-loading,[aria-busy="true"]')].some(visible);
  const empty = [...document.querySelectorAll('.empty,.empty-state,.no-data,.no-content,[data-empty="true"]')].some((node) => visible(node) && /暂无|没有|no (?:courses|lessons|activities|data)/i.test(text(node)));
  return {
    url: location.href, kind, courseId: cid,
    lessonId: kind === 'activity' ? location.hash.match(/^#\/(\d+)/)?.[1] || null : null,
    title: text(document.querySelector('.course-title,.lesson-title,h1,h2')) || document.title,
    courses, lessons, capturedAt: new Date().toISOString(),
    page: { current, pages, hasNext: Boolean(next && !disabled(next)), hasPrevious: Boolean(previous && !disabled(previous)), loading, empty },
  };
}

export function lmsExpression(action = {}) {
  return `(${lmsPage.toString()})(${JSON.stringify(action)})`;
}

/** Collect every page, confirming changed, stable content after each click. */
export function scanAllLmsPages(evaluate, options) {
  return scanAllLmsSnapshots(() => evaluate(lmsExpression()), (action) => evaluate(lmsExpression(action)), options);
}

// A message-based adapter lets MV3 use exactly the same scanner without eval
// or script injection that violates extension Content Security Policy.
export async function scanAllLmsSnapshots(scan, act, {
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollMs = 300, timeoutMs = 20000, maxPages = 500,
} = {}) {
  const ids = (snapshot) => (snapshot.kind === 'courses' ? snapshot.courses : snapshot.lessons).map((item) => item.id).join(',');
  async function ready(before, target) {
    let last = null;
    for (let elapsed = 0; elapsed < timeoutMs; elapsed += pollMs) {
      const value = await scan();
      if (!['courses', 'lessons'].includes(value.kind)) {
        if (before) throw new Error('LMS 页面已变化，请重新登录或打开课程页面');
        return value;
      }
      if (before && (value.url !== before.url || value.kind !== before.kind)) throw new Error('扫描期间 LMS 页面已变化，请重新扫描');
      const signature = ids(value);
      const markerMatches = !target || !value.page.current || value.page.current === target;
      if (!value.page.loading && (signature || (!before && value.page.empty)) && (!before || signature !== ids(before)) && markerMatches) {
        if (last === signature) return value;
        last = signature;
      } else last = null;
      await sleep(pollMs);
    }
    throw new Error(target ? `第 ${target} 页加载超时：未确认新的稳定内容，扫描未完成` : 'LMS 列表加载超时，请确认登录状态和课程内容');
  }
  let current = await ready();
  if (!['courses', 'lessons'].includes(current.kind)) return current;
  // A scan may start on the second page or in a condensed page-number window.
  const rewound = new Set();
  while ((current.page.current || 1) > 1 || current.page.hasPrevious) {
    const signature = ids(current);
    if (rewound.has(signature) || rewound.size >= maxPages) throw new Error('无法返回列表首页，扫描未完成');
    rewound.add(signature);
    const exactFirst = current.page.pages.includes(1);
    const target = exactFirst ? 1 : current.page.current ? current.page.current - 1 : null;
    const result = await act({ type: 'page', page: target, direction: 'previous' });
    if (!result.clicked) throw new Error('无法返回列表首页，扫描未完成');
    current = await ready(current, target);
  }
  const items = new Map(); const visited = []; const signatures = new Set();
  while (true) {
    const signature = ids(current);
    if (signatures.has(signature)) throw new Error('分页内容重复，扫描未完成');
    signatures.add(signature);
    const pageNumber = current.page.current || visited.length + 1;
    visited.push(pageNumber);
    for (const item of current.kind === 'courses' ? current.courses : current.lessons) items.set(item.id, { ...item, page: pageNumber });
    const maximum = Math.max(pageNumber, ...current.page.pages);
    if (!current.page.hasNext && maximum <= pageNumber) break;
    if (visited.length >= maxPages) throw new Error(`分页超过 ${maxPages} 页，扫描未完成`);
    const target = pageNumber + 1;
    const result = await act({ type: 'page', page: target, direction: 'next' });
    if (!result.clicked) throw new Error(`找不到第 ${target} 页分页按钮，扫描未完成`);
    current = await ready(current, target);
  }
  return { ...current, [current.kind === 'courses' ? 'courses' : 'lessons']: [...items.values()], page: { ...current.page, pages: visited, totalPages: visited.length, total: items.size, complete: true, hasNext: false } };
}
