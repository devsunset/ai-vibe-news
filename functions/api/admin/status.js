// GET /api/admin/status — 관리자 전용 소스·배치·시스템 상세 상태
//  * 세션 검증 + user.role === 'admin' 필수 (미인증 401, 일반 유저 403)
//  * 기존 /api/health 가 노출하던 source_health · crawler_runs · KV latest_meta 상세 포함
//  * 2026-12-21: crawl_sources(동적 소스 관리) 메타(category_hint·source_type·url·enabled·
//    keyword_filter·tier·lang·notes)를 함께 내려 프론트에서 분류별 필터·수정·삭제가 가능하다.
import { json, jsonError } from "../_lib/http.js";
import { getSessionUser } from "../_lib/auth.js";
import { parseJson } from "../_lib/serialize.js";

function parseKeywordFilter(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    return String(raw).split(",").map((part) => part.trim()).filter(Boolean);
  }
}

function healthFields(row) {
  const h = row || {};
  return {
    circuit_state: h.circuit_state || "CLOSED",
    consecutive_failures: h.consecutive_failures || 0,
    last_success_at: h.last_success_at || null,
    last_attempt_at: h.last_attempt_at || null,
    last_http_status: h.last_http_status === undefined ? null : h.last_http_status,
    last_error: h.last_error || null,
    total_success: h.total_success || 0,
    total_failure: h.total_failure || 0,
    opened_at: h.opened_at || null,
  };
}

export async function onRequestGet(context) {
  const { request, env } = context;
  if (!env.DB) return jsonError(503, "db_unavailable", "D1 바인딩이 없습니다.");

  const user = await getSessionUser(request, env);
  if (!user) return jsonError(401, "unauthenticated", "로그인이 필요합니다.");
  if (user.role !== "admin") return jsonError(403, "forbidden", "관리자 권한이 필요합니다.");

  const results = await Promise.all([
    env.DB.prepare(
      "SELECT source_id, source_name, last_success_at, last_attempt_at, last_http_status, " +
        "consecutive_failures, circuit_state, opened_at, last_error, total_success, total_failure " +
        "FROM source_health ORDER BY circuit_state DESC, source_id ASC"
    ).all(),
    env.DB.prepare(
      "SELECT id, started_at, finished_at, status, sources_total, sources_ok, sources_failed, " +
        "sources_skipped, items_fetched, items_new, items_summarized, items_pending, vectors_upserted, notes " +
        "FROM crawler_runs ORDER BY started_at DESC LIMIT 1"
    ).all(),
    env.DB.prepare("SELECT COUNT(*) AS total FROM articles").all(),
    env.DB.prepare(
      "SELECT COUNT(*) AS recent FROM articles WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now','-24 hours')"
    ).all(),
    env.DB.prepare(
      "SELECT id, name, source_type, url, category_hint, tier, lang, enabled, keyword_filter_json, notes " +
        "FROM crawl_sources ORDER BY category_hint ASC, name COLLATE NOCASE ASC"
    ).all(),
  ]);

  const healthRows = results[0].results || [];
  const crawlRows = results[4].results || [];
  const healthById = {};
  for (let i = 0; i < healthRows.length; i++) healthById[healthRows[i].source_id] = healthRows[i];

  const sources = [];
  const seen = new Set();
  for (let i = 0; i < crawlRows.length; i++) {
    const cs = crawlRows[i];
    const h = healthById[cs.id];
    seen.add(cs.id);
    sources.push({
      id: cs.id,
      source_id: cs.id,
      source_name: (h && h.source_name) || cs.name,
      ...healthFields(h),
      source_type: cs.source_type || "rss",
      url: cs.url || "",
      category_hint: cs.category_hint || "",
      tier: cs.tier || "tier2",
      lang: cs.lang || "en",
      enabled: Boolean(cs.enabled),
      keyword_filter: parseKeywordFilter(cs.keyword_filter_json),
      notes: cs.notes || "",
      in_crawl_sources: true,
    });
  }
  // 아직 crawl_sources 에 시드되지 않은 기존 health 행도 누락 없이 보여 준다.
  for (let i = 0; i < healthRows.length; i++) {
    const h = healthRows[i];
    if (seen.has(h.source_id)) continue;
    sources.push({
      id: h.source_id,
      source_id: h.source_id,
      source_name: h.source_name || h.source_id,
      ...healthFields(h),
      source_type: "",
      url: "",
      category_hint: "",
      tier: "",
      lang: "",
      enabled: true,
      keyword_filter: [],
      notes: "",
      in_crawl_sources: false,
    });
  }

  const lastRunRow = results[1].results && results[1].results[0];
  const lastRun = lastRunRow
    ? { ...lastRunRow, notes: parseJson(lastRunRow.notes, lastRunRow.notes) }
    : null;

  let meta = null;
  if (env.KV) {
    try {
      meta = await env.KV.get("latest_meta", { type: "json" });
    } catch (err) {
      meta = null;
    }
  }

  const openCount = sources.filter((s) => s.enabled && s.circuit_state === "OPEN").length;
  let status = "ok";
  if (lastRun && lastRun.status === "failed") status = "down";
  else if (openCount > 0 || (lastRun && lastRun.status === "partial")) status = "degraded";

  return json(
    {
      status,
      time: new Date().toISOString(),
      meta,
      totals: {
        articles: results[2].results && results[2].results[0] ? results[2].results[0].total : 0,
        articles_last_24h: results[3].results && results[3].results[0] ? results[3].results[0].recent : 0,
      },
      circuit_open_count: openCount,
      turnstile_site_key: env.TURNSTILE_SITE_KEY || "",
      sources,
      last_run: lastRun,
    },
    200,
    { "Cache-Control": "private, no-store" }
  );
}
