/* AI·바이브 코딩 데일리 뉴스 — Service Worker
 *  - 앱 셸 오프라인 캐시 — 정적 자산(/css/, /js/, /icons/, /manifest.json, /, /index.html)과
 *    내비게이션 모두 **Network-First**: 네트워크 성공 시 캐시 갱신, 오프라인 실패 시에만 캐시 폴백
 *  - API(/api/*) 는 network-only (D1/KV 가 원본, 민감한 캐시 금지)
 *  - Web Push 기능은 제거됨 (2026-12-21)
 */
const VERSION = "v1.0.0";
const CACHE_NAME = "ai-vibe-news-" + VERSION;
// index.html 의 자산 링크·JS 모듈 import 에 붙인 버스팅 쿼리와 같은 값
const ASSET_QUERY = "?v=1.0.0-20261222";
const APP_SHELL = [
  "/",
  "/index.html",
  "/css/style.css" + ASSET_QUERY,
  "/js/app.js" + ASSET_QUERY,
  "/js/api.js" + ASSET_QUERY,
  "/js/bookmarks.js" + ASSET_QUERY,
  "/manifest.json",
  "/icons/icon.svg",
  "/icons/icon-maskable.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .catch(() => undefined)
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.indexOf("ai-vibe-news-") === 0 && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

function isStaticAsset(pathname) {
  return (
    pathname.indexOf("/css/") === 0 ||
    pathname.indexOf("/js/") === 0 ||
    pathname.indexOf("/icons/") === 0 ||
    pathname === "/manifest.json"
  );
}

// 네트워크 응답을 성공(ok)했을 때만 요청 URL 그대로 캐시에 갱신한다.
function updateCache(request, resp) {
  if (!resp || !resp.ok) return;
  const copy = resp.clone();
  caches
    .open(CACHE_NAME)
    .then((cache) => cache.put(request, copy))
    .catch(() => undefined);
}

// 정확히 일치하는 캐시가 없으면 쿼리(?v=)를 무시하고 같은 경로의 캐시를 찾는다.
function matchCached(request) {
  return caches
    .match(request)
    .then((cached) => cached || caches.match(request, { ignoreSearch: true }));
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.indexOf("/api/") === 0) {
    event.respondWith(
      fetch(request).catch(
        () =>
          new Response(JSON.stringify({ error: "offline", message: "오프라인 상태입니다." }), {
            status: 503,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          })
      )
    );
    return;
  }

  // 내비게이션(HTML 문서): network-first → 실패 시 캐시된 index.html 로 폴백
  if (request.mode === "navigate" || url.pathname === "/" || url.pathname === "/index.html") {
    event.respondWith(
      fetch(request)
        .then((resp) => {
          if (resp && resp.ok) {
            updateCache(request, resp);
            updateCache("/index.html", resp);
          }
          return resp;
        })
        .catch(() =>
          caches
            .match("/index.html")
            .then((cached) => cached || caches.match(request, { ignoreSearch: true }))
            .then((cached) => cached || caches.match("/"))
        )
    );
    return;
  }

  // 정적 자산(/css/, /js/, /icons/, /manifest.json): Network-First
  //  - 온라인: 항상 네트워크에서 받아 최신 응답을 캐시에 덮어쓴다 (cache-first 금지)
  //  - 오프라인(fetch 실패)일 때만 캐시 폴백
  if (isStaticAsset(url.pathname)) {
    event.respondWith(
      fetch(request)
        .then((resp) => {
          updateCache(request, resp);
          return resp;
        })
        .catch(() =>
          matchCached(request).then(
            (cached) =>
              cached ||
              new Response("오프라인 상태입니다.", {
                status: 503,
                headers: { "Content-Type": "text/plain; charset=utf-8" },
              })
          )
        )
    );
    return;
  }

  // 그 밖의 동일 출처 GET 요청은 그대로 네트워크로 보낸다.
});
