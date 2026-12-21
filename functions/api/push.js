// /api/push — Web Push 구독 관리 (v3.1 하드닝 ①)
// Cloudflare Functions 는 구독 정보를 D1 에 저장만 한다.
// VAPID(ECDSA P-256) + AES-GCM 암호화가 필요한 실제 발송은 GitHub Actions 의
// Python pywebpush(scripts/pipeline/push_notify.py)가 담당한다 → 엣지 CPU 0ms.

import { json, jsonError, readJsonBody, sha256Hex } from "./_lib/http.js";

function isValidPushEndpoint(endpoint) {
  if (typeof endpoint !== "string" || endpoint.length < 20 || endpoint.length > 1200) return false;
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch (err) {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  return true;
}

function isBase64UrlKey(value, maxLen) {
  return typeof value === "string" && value.length >= 8 && value.length <= maxLen && /^[A-Za-z0-9_-]+=*$/.test(value);
}

export async function onRequestGet(context) {
  const { env } = context;
  return json(
    {
      enabled: Boolean(env.VAPID_PUBLIC_KEY),
      publicKey: env.VAPID_PUBLIC_KEY || "",
    },
    200,
    { "Cache-Control": "public, max-age=300" }
  );
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.DB) return jsonError(503, "db_unavailable", "D1 바인딩이 없습니다.");

  const body = await readJsonBody(request, 4096);
  if (!body.ok) return jsonError(400, body.error, "요청 본문이 올바르지 않습니다.");
  const subscription = body.data.subscription && typeof body.data.subscription === "object"
    ? body.data.subscription
    : body.data;
  const endpoint = subscription.endpoint;
  const keys = subscription.keys || {};
  if (!isValidPushEndpoint(endpoint)) {
    return jsonError(400, "invalid_endpoint", "푸시 구독 endpoint 가 올바르지 않습니다.");
  }
  if (!isBase64UrlKey(keys.p256dh, 200) || !isBase64UrlKey(keys.auth, 100)) {
    return jsonError(400, "invalid_keys", "푸시 구독 키(p256dh/auth)가 올바르지 않습니다.");
  }

  const id = (await sha256Hex(endpoint)).slice(0, 16);
  const userAgent = (request.headers.get("User-Agent") || "").slice(0, 200);
  await env.DB.prepare(
    "INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, user_agent, active) VALUES (?, ?, ?, ?, ?, 1) " +
      "ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, " +
      "user_agent = excluded.user_agent, active = 1, fail_count = 0, last_seen_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')"
  ).bind(id, endpoint, keys.p256dh, keys.auth, userAgent).run();

  return json({ ok: true, id }, 201, { "Cache-Control": "no-store" });
}

export async function onRequestDelete(context) {
  const { request, env } = context;
  if (!env.DB) return jsonError(503, "db_unavailable", "D1 바인딩이 없습니다.");
  const body = await readJsonBody(request, 4096);
  if (!body.ok) return jsonError(400, body.error, "요청 본문이 올바르지 않습니다.");
  const endpoint = typeof body.data.endpoint === "string" ? body.data.endpoint : "";
  if (!isValidPushEndpoint(endpoint)) {
    return jsonError(400, "invalid_endpoint", "푸시 구독 endpoint 가 올바르지 않습니다.");
  }
  await env.DB.prepare("UPDATE push_subscriptions SET active = 0 WHERE endpoint = ?").bind(endpoint).run();
  return json({ ok: true }, 200, { "Cache-Control": "no-store" });
}
