/** Open the file requested by blame first, even in commits larger than the diff preload limit. */
export function initialDiffFiles(files, path, limit) {
  const requested = files.find(f => f.path === path);
  const batch = files.slice(0, limit);
  if (!requested || requested === batch[0]) return batch;
  return [requested, ...batch.filter(f => f !== requested)].slice(0, limit);
}

/** File history has no ref labels. A blank filter preserves the original graph order. */
export function filterCommits(commits, query) {
  const term = query.trim().toLowerCase();
  return term ? commits.filter(c => [c.hash, c.subject, c.author, ...(c.refs || [])]
    .some(value => value?.toLowerCase().includes(term))) : commits;
}

/** Search both sides of a rename without changing the commit selection. */
export function filterFiles(files, query) {
  const term = query.trim().toLowerCase();
  return term ? files.filter(f => f.path.toLowerCase().includes(term) || f.from?.toLowerCase().includes(term)) : files;
}

export function lineTotals(files, stats) {
  let add = 0, del = 0, loaded = 0;
  for (const { path } of files) {
    const lines = stats.get(path);
    if (!lines) continue;
    add += lines.add;
    del += lines.del;
    loaded++;
  }
  return { add, del, loaded };
}

/** Bulk selection replaces partial picks only for the rows in view. */
export function pickVisible(files, unpicked, hunks, include) {
  const next = new Set(unpicked);
  const partial = { ...hunks };
  for (const { path } of files) {
    if (include) next.delete(path);
    else next.add(path);
    delete partial[path];
  }
  return { unpicked: next, hunks: partial };
}
