// 공통 HTTP 유틸 (Cloudflare Pages Functions)
// 주의: CPU 10ms 예산을 지키기 위해 큰 직렬화/루프는 피한다.

export const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export function json(data, status = 200, extraHeaders = {}) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    ...SECURITY_HEADERS,
    ...extraHeaders,
  };
  return new Response(JSON.stringify(data), { status, headers });
}

export function jsonError(status, code, message, extraHeaders = {}) {
  return json({ error: code, message }, status, extraHeaders);
}

export function getClientIp(request) {
  const cf = request.headers.get("CF-Connecting-IP");
  if (cf) return cf.trim();
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) return xff.split(",")[0].trim();
  return "unknown";
}

export function clampInt(raw, min, max, fallback) {
  const n = parseInt(raw, 10);
  if (Number.isNaN(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

export function isValidIsoDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function isValidWeekKey(value) {
  return typeof value === "string" && /^\d{4}-W\d{2}$/.test(value);
}

export function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (ch) => "\\" + ch);
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function applySecurityHeaders(response) {
  const headers = new Headers(response.headers);
  const keys = Object.keys(SECURITY_HEADERS);
  for (let i = 0; i < keys.length; i++) {
    if (!headers.has(keys[i])) headers.set(keys[i], SECURITY_HEADERS[keys[i]]);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function readJsonBody(request, maxBytes = 16384) {
  const contentLength = parseInt(request.headers.get("Content-Length") || "0", 10);
  if (contentLength > maxBytes) {
    return { ok: false, error: "payload_too_large" };
  }
  let text = "";
  try {
    text = await request.text();
  } catch (err) {
    return { ok: false, error: "invalid_body" };
  }
  if (!text || text.length > maxBytes) {
    return { ok: false, error: text ? "payload_too_large" : "empty_body" };
  }
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { ok: false, error: "invalid_json_object" };
    }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: "invalid_json" };
  }
}
