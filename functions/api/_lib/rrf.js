// Reciprocal Rank Fusion (RRF) — D1 FTS5 top15 + Vectorize top15 경량 병합 (CPU 1~2ms)

export function rrfMerge(ftsIds, vectorIds, k = 60) {
  const scores = new Map();
  for (let i = 0; i < ftsIds.length; i++) {
    const id = ftsIds[i];
    scores.set(id, (scores.get(id) || 0) + 1 / (k + i + 1));
  }
  for (let i = 0; i < vectorIds.length; i++) {
    const id = vectorIds[i];
    scores.set(id, (scores.get(id) || 0) + 1 / (k + i + 1));
  }
  const merged = [];
  scores.forEach((score, id) => merged.push({ id, score }));
  merged.sort((a, b) => b.score - a.score);
  return merged;
}

export function rankOf(list, id) {
  const idx = list.indexOf(id);
  return idx >= 0 ? idx + 1 : null;
}
