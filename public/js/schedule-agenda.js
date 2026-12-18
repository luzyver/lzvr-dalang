/** Keep API order for ties. Paused schedules have no next run. */
export function scheduleAgenda(items, filter, query) {
  const term = query.trim().toLowerCase();
  return items.filter(s => {
    if (filter !== 'all' && !!s.enabled !== (filter === 'active')) return false;
    return !term || [s.prompt, s.title, s.project, s.created_by, s.cron].some(value => value?.toLowerCase().includes(term));
  }).sort((a, b) => Number(b.enabled) - Number(a.enabled)
    || (a.next_run_at ?? Infinity) - (b.next_run_at ?? Infinity));
}
