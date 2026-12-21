// 하이브리드 검색 헬퍼 — D1 FTS5 top15 + Vectorize top15 → RRF 경량 병합.
// search.js 와 chat.js(RAG) 가 공유한다.

import { embedQuery } from "./embed.js";
import { rrfMerge, rankOf } from "./rrf.js";
import { rowToCard } from "./serialize.js";

export const FTS_LIMIT = 15;
export const VECTOR_LIMIT = 15;

export function tokenizeQuery(q) {
  const found = String(q || "").toLowerCase().match(/[a-z0-9]+|[\uac00-\ud7a3]+/g) || [];
  const unique = [];
  for (let i = 0; i < found.length; i++) {
    const token = found[i];
    if (token.length >= 1 && unique.indexOf(token) === -1) unique.push(token);
    if (unique.length >= 6) break;
  }
  return unique;
}

function buildFtsMatch(tokens, operator) {
  const parts = tokens.map((token) => '"' + token.replace(/"/g, "") + '"*');
  return parts.join(operator === "OR" ? " OR " : " ");
}

export function parseDateBound(value, endOfDay) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  return value + (endOfDay ? "T23:59:59Z" : "T00:00:00Z");
}

export async function ftsSearch(env, q, opts = {}) {
  if (!env.DB) return { ids: [], tokens: [] };
  const tokens = tokenizeQuery(q);
  if (!tokens.length) return { ids: [], tokens: [] };
  const category = opts.category || "";
  const fromTs = opts.fromTs || "";
  const toTs = opts.toTs || "";
  const limit = opts.limit || FTS_LIMIT;

  async function run(operator) {
    let sql =
      "SELECT articles.id AS id FROM articles_fts " +
      "JOIN articles ON articles.rowid = articles_fts.rowid " +
      "WHERE articles_fts MATCH ? AND articles.summary_status != 'pending'";
    const params = [buildFtsMatch(tokens, operator)];
    if (category) {
      sql += " AND articles.category = ?";
      params.push(category);
    }
    if (fromTs) {
      sql += " AND articles.published_at >= ?";
      params.push(fromTs);
    }
    if (toTs) {
      sql += " AND articles.published_at <= ?";
      params.push(toTs);
    }
    sql += " ORDER BY bm25(articles_fts) LIMIT ?";
    params.push(limit);
    const res = await env.DB.prepare(sql).bind(...params).all();
    return (res.results || []).map((row) => row.id);
  }

  let ids = await run("AND");
  if (!ids.length && tokens.length > 1) {
    // AND 로 결과가 없을 때만 OR 로 완화한다.
    ids = await run("OR");
  }
  return { ids, tokens };
}

export function buildVectorFilter(category, fromTs, toTs) {
  const filter = {};
  let hasCondition = false;
  if (category) {
    filter.category = { $eq: category };
    hasCondition = true;
  }
  const gte = fromTs ? Math.floor(Date.parse(fromTs) / 1000) : NaN;
  const lte = toTs ? Math.floor(Date.parse(toTs) / 1000) : NaN;
  if (!Number.isNaN(gte) || !Number.isNaN(lte)) {
    const range = {};
    if (!Number.isNaN(gte)) range.$gte = gte;
    if (!Number.isNaN(lte)) range.$lte = lte;
    filter.published_at_ts = range;
    hasCondition = true;
  }
  return hasCondition ? filter : null;
}

export async function vectorSearch(env, q, opts = {}) {
  if (!env.VECTORIZE) return { ids: [], status: "disabled" };
  try {
    const embedded = await embedQuery(env, q);
    const filter = buildVectorFilter(opts.category, opts.fromTs, opts.toTs);
    const queryOptions = { topK: opts.limit || VECTOR_LIMIT, returnMetadata: "none" };
    if (filter) queryOptions.filter = filter;
    const res = await env.VECTORIZE.query(embedded.vector, queryOptions);
    const ids = (res.matches || []).map((match) => match.id);
    return { ids, status: "ok", provider: embedded.provider, dim: embedded.dim };
  } catch (err) {
    // 임베딩/Vectorize 실패 시 FTS 단독으로 폴백한다(검색이 죽지 않는다).
    return { ids: [], status: "unavailable", error: String((err && err.message) || err).slice(0, 160) };
  }
}

export async function hybridRetrieve(env, q, opts = {}) {
  const limit = opts.limit || 20;
  const fts = await ftsSearch(env, q, opts);
  const vec = await vectorSearch(env, q, opts);
  const merged = rrfMerge(fts.ids || [], vec.ids || [], 60);
  const top = merged.slice(0, limit);
  let items = [];
  if (top.length && env.DB) {
    const ids = top.map((m) => m.id);
    const placeholders = ids.map(() => "?").join(",");
    const res = await env.DB.prepare(
      `SELECT * FROM articles WHERE id IN (${placeholders}) AND summary_status != 'pending'`
    ).bind(...ids).all();
    const byId = new Map();
    for (const row of res.results || []) byId.set(row.id, rowToCard(row));
    for (const m of top) {
      const card = byId.get(m.id);
      if (!card) continue;
      card.rrf_score = Number(m.score.toFixed(6));
      card.fts_rank = rankOf(fts.ids || [], m.id);
      card.vec_rank = rankOf(vec.ids || [], m.id);
      items.push(card);
    }
  }
  return {
    items,
    counts: { fts: (fts.ids || []).length, vector: (vec.ids || []).length },
    semantic: {
      status: vec.status,
      provider: vec.provider || null,
      error: vec.error || null,
    },
    mode: vec.ids && vec.ids.length ? "hybrid" : "fts",
  };
}
