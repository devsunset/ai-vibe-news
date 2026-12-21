// GET /api/admin/status — 관리자 전용 소스·배치·시스템 상세 상태
//  * 세션 검증 + user.role === 'admin' 필수 (미인증 401, 일반 유저 403)
//  * 기존 /api/health 가 노출하던 source_health · crawler_runs · KV latest_meta 상세 포함
import { json, jsonError } from "../_lib/http.js";
import { getSessionUser } from "../_lib/auth.js";
import { parseJson } from "../_lib/serialize.js";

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
  ]);

  const sources = (results[0].results || []).map((row) => ({
    source_id: row.source_id,
    source_name: row.source_name,
    circuit_state: row.circuit_state,
    consecutive_failures: row.consecutive_failures,
    last_success_at: row.last_success_at,
    last_attempt_at: row.last_attempt_at,
    last_http_status: row.last_http_status,
    last_error: row.last_error,
    total_success: row.total_success,
    total_failure: row.total_failure,
    opened_at: row.opened_at,
  }));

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

  const openCount = sources.filter((s) => s.circuit_state === "OPEN").length;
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
