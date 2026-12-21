// GET /api/dates — 날짜별(KST) · 카테고리별 기사 건수 아카이브 인덱스.
// 응답: { timezone, today, dates: [{ date, total, categories: {llm, opensource, coding, agent, infra, local, security, cases} }] }

import { json, jsonError } from "./_lib/http.js";
import { listArticleDates } from "./_lib/dates.js";

export async function onRequestGet(context) {
  const { env } = context;
  if (!env.DB) return jsonError(503, "db_unavailable", "D1 바인딩이 없습니다.");
  const data = await listArticleDates(env);
  return json(data, 200, { "Cache-Control": "public, max-age=60, s-maxage=300" });
}
