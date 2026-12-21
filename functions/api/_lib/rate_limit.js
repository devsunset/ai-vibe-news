// Cloudflare Cache API(caches.default) 기반 IP 버킷 레이트 리밋 (v3.1 하드닝 ②)
// KV 를 쓰지 않는다 — KV 쓰기 한도(일 1,000회)를 보존하기 위해 캐시 쓰기(무료·무제한)를 사용한다.
// 1차 방어는 Cloudflare WAF 무료 규칙 5개(대시보드 설정, docs/ARCHITECTURE.md 참고).

import { getClientIp } from "./http.js";

const memoryBuckets = new Map();

function memoryFallback(key, windowSeconds, limit) {
  const now = Date.now();
  const existing = memoryBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    memoryBuckets.set(key, { count: 1, resetAt: now + windowSeconds * 1000 });
    return { success: true, remaining: limit - 1, limit };
  }
  existing.count += 1;
  if (memoryBuckets.size > 2000) {
    // 오래된 버킷 정리(아이솔레이트 메모리 보호)
    memoryBuckets.forEach((bucket, k) => {
      if (bucket.resetAt <= now) memoryBuckets.delete(k);
    });
  }
  return { success: existing.count <= limit, remaining: Math.max(0, limit - existing.count), limit };
}

export async function checkRateLimit(request, env, rule) {
  const ip = getClientIp(request);
  const windowSeconds = rule.window || 60;
  const bucket = Math.floor(Date.now() / 1000 / windowSeconds);
  const key = `https://ratelimit.ai-vibe-news.internal/${rule.name}/${encodeURIComponent(ip)}/${bucket}`;

  const hasCacheApi = typeof caches !== "undefined" && caches && caches.default;
  if (!hasCacheApi) {
    const mem = memoryFallback(key, windowSeconds, rule.limit);
    return { ...mem, resetAt: (bucket + 1) * windowSeconds };
  }

  const cache = caches.default;
  const cacheKey = new Request(key, { method: "GET" });
  let count = 0;
  try {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const text = await hit.text();
      count = parseInt(text, 10) || 0;
    }
  } catch (err) {
    count = 0;
  }
  count += 1;
  if (count > rule.limit) {
    return { success: false, remaining: 0, limit: rule.limit, resetAt: (bucket + 1) * windowSeconds };
  }
  try {
    const cached = new Response(String(count), {
      headers: {
        "Content-Type": "text/plain",
        "Cache-Control": `max-age=${windowSeconds}`,
      },
    });
    await cache.put(cacheKey, cached);
  } catch (err) {
    // 캐시 쓰기 실패는 치명적이지 않다(다음 요청에서 재시도).
  }
  return { success: true, remaining: rule.limit - count, limit: rule.limit, resetAt: (bucket + 1) * windowSeconds };
}
