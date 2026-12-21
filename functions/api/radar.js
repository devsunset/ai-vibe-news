// GET /api/radar?week=YYYY-Www
// 주간 기술 레이더 — KV 핫 캐시(tech_radar) 우선, 없으면 D1 tech_radar + weekly_digests.

import { json, jsonError, isValidWeekKey } from "./_lib/http.js";
import { parseJson } from "./_lib/serialize.js";

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const week = (url.searchParams.get("week") || "").trim();
  if (week && !isValidWeekKey(week)) {
    return jsonError(400, "invalid_week", "week 는 YYYY-Www 형식이어야 합니다.");
  }

  if (!week && env.KV) {
    const cached = await env.KV.get("tech_radar", { type: "json" });
    if (cached && Array.isArray(cached.items)) {
      return json(cached, 200, { "Cache-Control": "public, max-age=60, s-maxage=300" });
    }
  }

  if (!env.DB) return jsonError(503, "db_unavailable", "D1 바인딩이 없습니다.");

  let weekKey = week;
  if (!weekKey) {
    const latest = await env.DB.prepare(
      "SELECT week_key FROM tech_radar ORDER BY week_key DESC LIMIT 1"
    ).all();
    const first = latest.results && latest.results[0];
    weekKey = first ? first.week_key : null;
  }
  if (!weekKey) {
    return json({ week_key: null, items: [], digest: null }, 200, { "Cache-Control": "public, max-age=60" });
  }

  const results = await Promise.all([
    env.DB.prepare(
      "SELECT tool_name, ring, delta, reason, score, mention_count, url FROM tech_radar WHERE week_key = ? ORDER BY score DESC"
    ).bind(weekKey).all(),
    env.DB.prepare(
      "SELECT week_key, title, report_md, top_tools_json, created_at FROM weekly_digests WHERE week_key = ?"
    ).bind(weekKey).all(),
  ]);

  const digestRow = results[1].results && results[1].results[0];
  const digest = digestRow
    ? {
        week_key: digestRow.week_key,
        title: digestRow.title,
        report_md: digestRow.report_md,
        top_tools: parseJson(digestRow.top_tools_json, []),
        created_at: digestRow.created_at,
      }
    : null;

  return json(
    { week_key: weekKey, items: results[0].results || [], digest },
    200,
    { "Cache-Control": "public, max-age=60, s-maxage=300" }
  );
}
