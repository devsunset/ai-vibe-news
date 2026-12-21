// /api/* 공통 미들웨어
//  * Rate Limit: Cloudflare Cache API(caches.default) IP 버킷 — KV 쓰기 한도 보존 (v3.1 하드닝 ②)
//    1차 방어인 Cloudflare WAF 무료 규칙 5개는 대시보드에서 설정한다(docs/ARCHITECTURE.md).
//  * 보안 헤더 부착, 내부 오류 마스킹.

import { jsonError } from "./_lib/http.js";
import { checkRateLimit } from "./_lib/rate_limit.js";

const RULES = {
  "/api/vote": { name: "vote", limit: 10, window: 60 },
  "/api/push": { name: "push", limit: 20, window: 300 },
  "/api/search": { name: "search", limit: 60, window: 60 },
  "/api/translate": { name: "translate", limit: 30, window: 60 },
  "/api/auth/login": { name: "login", limit: 20, window: 60 },
  "/api/auth/register": { name: "register", limit: 10, window: 300 },
  "/api/bookmarks": { name: "bookmarks", limit: 120, window: 60 },
};

function shouldApplyRule(pathname, method) {
  const rule = RULES[pathname];
  if (!rule) return null;
  if (pathname === "/api/push" && method === "GET") return null;
  return rule;
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        Allow: "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, cf-turnstile-response",
        "Access-Control-Max-Age": "86400",
      },
    });
  }

  let rateInfo = null;
  const rule = shouldApplyRule(pathname, request.method);
  if (rule) {
    try {
      rateInfo = await checkRateLimit(request, env, rule);
    } catch (err) {
      rateInfo = null; // 레이트 리밋 저장소 장애가 API 장애로 번지지 않게 한다.
    }
    if (rateInfo && !rateInfo.success) {
      const retryAfter = Math.max(1, rateInfo.resetAt - Math.floor(Date.now() / 1000));
      return jsonError(429, "rate_limited", "요청이 너무 많습니다. 잠시 후 다시 시도하세요.", {
        "Retry-After": String(retryAfter),
        "X-RateLimit-Limit": String(rateInfo.limit),
        "X-RateLimit-Remaining": "0",
      });
    }
  }

  let response;
  try {
    response = await next();
  } catch (err) {
    response = jsonError(500, "internal_error", "서버 오류가 발생했습니다.");
  }

  // 스트리밍 응답의 body 는 건드리지 않고 헤더만 복사해 보안 헤더를 붙인다.
  const headers = new Headers(response.headers);
  if (!headers.has("X-Content-Type-Options")) headers.set("X-Content-Type-Options", "nosniff");
  if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  if (!headers.has("Cross-Origin-Resource-Policy")) headers.set("Cross-Origin-Resource-Policy", "same-origin");
  if (rateInfo) {
    headers.set("X-RateLimit-Limit", String(rateInfo.limit));
    headers.set("X-RateLimit-Remaining", String(rateInfo.remaining));
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
