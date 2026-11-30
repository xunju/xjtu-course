/** Normalize a course roster and a user-selected lesson id list. */

export function normalizeLessonRoster(roster = []) {
  if (!Array.isArray(roster)) throw new Error('课程课次名单必须是数组');
  const rows = roster.map((lesson) => ({
    lessonId: String(lesson?.lessonId ?? lesson?.id ?? ''),
    title: String(lesson?.title ?? lesson?.text ?? ''),
    page: Number.isFinite(Number(lesson?.page)) ? Number(lesson.page) : null,
    url: lesson?.url ? String(lesson.url) : null,
  }));
  if (!rows.length) throw new Error('课程课次名单不能为空');
  if (rows.some((lesson) => !/^\d+$/.test(lesson.lessonId))) throw new Error('课程课次名单包含无效课次');
  if (new Set(rows.map((lesson) => lesson.lessonId)).size !== rows.length) throw new Error('课程课次名单包含重复课次');
  return rows;
}

export function normalizeSelectedLessonIds(roster, selectedLessonIds = null) {
  const rows = normalizeLessonRoster(roster);
  if (selectedLessonIds == null || selectedLessonIds === '') {
    return { roster: rows, selectedIds: rows.map((lesson) => lesson.lessonId), excludedIds: [] };
  }
  const raw = Array.isArray(selectedLessonIds)
    ? selectedLessonIds
    : String(selectedLessonIds).split(',').map((value) => value.trim()).filter(Boolean);
  const selectedIds = [...new Set(raw.map((value) => String(value)))];
  const known = new Set(rows.map((lesson) => lesson.lessonId));
  const unknown = selectedIds.filter((id) => !known.has(id));
  if (unknown.length) throw new Error(`选择了不存在的课次：${unknown.join(', ')}`);
  if (!selectedIds.length) throw new Error('至少选择一节课');
  const selected = new Set(selectedIds);
  return {
    roster: rows,
    selectedIds: rows.filter((lesson) => selected.has(lesson.lessonId)).map((lesson) => lesson.lessonId),
    excludedIds: rows.filter((lesson) => !selected.has(lesson.lessonId)).map((lesson) => lesson.lessonId),
  };
}

export function selectedLessonRoster(roster, selectedLessonIds = null) {
  const selection = normalizeSelectedLessonIds(roster, selectedLessonIds);
  const selected = new Set(selection.selectedIds);
  return {
    ...selection,
    selectedRoster: selection.roster.filter((lesson) => selected.has(lesson.lessonId)),
  };
}

export function selectionMode(value = 'fast') {
  const mode = String(value ?? 'fast').toLowerCase();
  if (!['fast', 'review'].includes(mode)) throw new Error('处理模式必须选择快速生成或生成后校对');
  return mode;
}
