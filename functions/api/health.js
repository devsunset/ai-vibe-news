// GET /api/health — 공개 최소 상태
//  * 소스별 오류·배치 상세 등 민감한 운영 정보는 /api/admin/status(관리자 전용)로 분리했다.
import { json, jsonError } from "./_lib/http.js";

export async function onRequestGet(context) {
  const { env } = context;
  if (!env.DB) return jsonError(503, "db_unavailable", "D1 바인딩이 없습니다.");

  return json(
    {
      status: "ok",
      turnstile_site_key: env.TURNSTILE_SITE_KEY || "",
    },
    200,
    { "Cache-Control": "public, max-age=30" }
  );
}
