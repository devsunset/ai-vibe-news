// GET /api/search?q=&category=&from=&to=&limit=
// 하이브리드 검색: D1 FTS5 top15 + Vectorize top15 → RRF 병합 (엣지 CPU 1~2ms)

import { json, jsonError, clampInt, isValidIsoDate } from "./_lib/http.js";
import { hybridRetrieve, parseDateBound } from "./_lib/retrieval.js";
import { normalizeCategoryKey } from "./_lib/dates.js";

const CATEGORIES = new Set(["llm", "opensource", "coding", "agent", "infra", "local", "security", "cases", "youtube"]);

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return jsonError(400, "missing_query", "검색어(q)가 필요합니다.");
  if (q.length > 200) return jsonError(400, "query_too_long", "검색어는 200자 이내여야 합니다.");

  const categoryRaw = (url.searchParams.get("category") || "").trim();
  // 과거 models / tools / mcp 카테고리 링크·요청도 9종(llm / coding / agent … / youtube)으로 정규화한다.
  const categoryNorm = normalizeCategoryKey(categoryRaw);
  const category = CATEGORIES.has(categoryNorm) ? categoryNorm : "";
  const fromRaw = (url.searchParams.get("from") || "").trim();
  const toRaw = (url.searchParams.get("to") || "").trim();
  if ((fromRaw && !isValidIsoDate(fromRaw)) || (toRaw && !isValidIsoDate(toRaw))) {
    return jsonError(400, "invalid_date", "from/to 는 YYYY-MM-DD 형식이어야 합니다.");
  }
  const limit = clampInt(url.searchParams.get("limit"), 1, 30, 20);

  const result = await hybridRetrieve(env, q, {
    category,
    fromTs: parseDateBound(fromRaw, false),
    toTs: parseDateBound(toRaw, true),
    limit,
  });

  return json(
    {
      query: q,
      filter: { category: category || null, from: fromRaw || null, to: toRaw || null },
      mode: result.mode,
      semantic: result.semantic,
      counts: result.counts,
      items: result.items,
    },
    200,
    { "Cache-Control": "public, max-age=30, s-maxage=60" }
  );
}
