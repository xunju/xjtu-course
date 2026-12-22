function validateRoster(roster, lessons, keyFor) {
  if (!Array.isArray(roster) || roster.length === 0) throw new Error('尚未扫描整门课程的课次名单');
  const ids = roster.map((item) => String(item.lessonId));
  if (ids.some((id) => !/^\d+$/.test(id)) || new Set(ids).size !== ids.length) throw new Error('课程课次名单包含无效或重复课次');
  const rows = ids.map((id) => {
    const key = keyFor(id);
    return key == null ? undefined : lessons[key];
  });
  return { ids, rows };
}

/** Build an ordered merge input, allowing explicitly skipped lessons. */
export function mergeableCourseLessons(roster, lessons, keyFor, { allowSkipped = false } = {}) {
  const { ids, rows } = validateRoster(roster, lessons, keyFor);
  const accepted = allowSkipped ? new Set(['completed', 'skipped']) : new Set(['completed']);
  const incomplete = ids.filter((id, index) => !rows[index] || !accepted.has(rows[index].status) || (rows[index].status === 'completed' && !rows[index].out));
  if (incomplete.length) throw new Error(`整课尚未完成：${incomplete.length}/${ids.length} 节未通过审计（${incomplete.join(', ')}）`);
  const completed = rows.filter((row) => row.status === 'completed');
  if (!completed.length) throw new Error('没有可合并的已完成课次');
  if (new Set(completed.map((row) => row.out)).size !== completed.length) throw new Error('不同课次指向同一个导出目录');
  return { rows, completed, skipped: rows.filter((row) => row.status === 'skipped') };
}

/** Build a complete, ordered merge input from a scanned course roster. */
export function completeCourseLessons(roster, lessons, keyFor) {
  return mergeableCourseLessons(roster, lessons, keyFor).completed;
}
