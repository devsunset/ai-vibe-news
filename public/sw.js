/* AI·바이브 코딩 데일리 뉴스 — Service Worker
 *  - 앱 셸 오프라인 캐시(정적 자산 cache-first, 내비게이션 network-first)
 *  - API(/api/*) 는 network-only (D1/KV 가 원본, 민감한 캐시 금지)
 *  - Web Push 수신(push) / 알림 클릭(notificationclick) / 구독 갱신(pushsubscriptionchange)
 *    ※ 실제 푸시 암호화·발송은 GitHub Actions 의 Python pywebpush 가 담당한다.
 */
const VERSION = "v3.1.0";
const CACHE_NAME = "ai-vibe-news-" + VERSION;
const APP_SHELL = [
  "/",
  "/index.html",
  "/css/style.css",
  "/js/app.js",
  "/js/api.js",
  "/js/bookmarks.js",
  "/js/audio.js",
  "/js/chat.js",
  "/js/push.js",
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

function safeNotificationUrl(rawUrl) {
  const value = typeof rawUrl === "string" ? rawUrl : "/";
  if (value.charAt(0) === "/" && value.charAt(1) !== "/") return value;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "https:") return parsed.href;
  } catch (err) {
    // fall through
  }
  return "/";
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

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((resp) => {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put("/index.html", copy));
          return resp;
        })
        .catch(() => caches.match("/index.html").then((cached) => cached || caches.match("/")))
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((resp) => {
        if (
          resp &&
          resp.ok &&
          (url.pathname.indexOf("/css/") === 0 ||
            url.pathname.indexOf("/js/") === 0 ||
            url.pathname.indexOf("/icons/") === 0 ||
            url.pathname === "/manifest.json")
        ) {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return resp;
      });
    })
  );
});

self.addEventListener("push", (event) => {
  let payload = {
    title: "AI·바이브 코딩 데일리 뉴스",
    body: "새 브리핑이 업데이트되었습니다.",
    url: "/",
    tag: "daily-top5",
    data: {},
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        payload = Object.assign(payload, parsed);
      }
    } catch (err) {
      try {
        payload.body = event.data.text();
      } catch (e) {
        // ignore
      }
    }
  }
  const options = {
    body: payload.body || "",
    icon: "/icons/icon.svg",
    badge: "/icons/icon.svg",
    tag: payload.tag || "ai-vibe-news",
    renotify: true,
    vibrate: [80, 40, 80],
    data: Object.assign({ url: safeNotificationUrl(payload.url) }, payload.data || {}),
  };
  event.waitUntil(self.registration.showNotification(payload.title || "AI·바이브 코딩 데일리 뉴스", options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = safeNotificationUrl(event.notification.data && event.notification.data.url);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (let i = 0; i < clientList.length; i++) {
        const client = clientList[i];
        if ("focus" in client) {
          if ("navigate" in client) {
            client.navigate(targetUrl).catch(() => undefined);
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const resp = await fetch("/api/push");
        const cfg = await resp.json();
        if (!cfg || !cfg.enabled || !cfg.publicKey) return;
        const subscription = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(cfg.publicKey),
        });
        await fetch("/api/push", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ subscription }),
        });
      } catch (err) {
        // 다음 방문 시 재구독을 시도한다.
      }
    })()
  );
});
