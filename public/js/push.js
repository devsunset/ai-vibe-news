// Web Push 구독 UI — VAPID 공개키(/api/push)로 PushManager 구독 후 D1 에 저장 요청
// 실제 발송은 GitHub Actions 의 Python pywebpush 가 담당한다(v3.1 하드닝 ①).

import { getPushConfig, subscribePush, unsubscribePush } from "./api.js?v=3.3.5";

export function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function isSupported() {
  return (
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

async function refreshButton(button) {
  if (!button || !isSupported()) return;
  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    button.textContent = subscription ? "알림 켬" : "알림";
    button.title = subscription ? "알림 구독 중 (누르면 해제)" : "Web Push 알림 구독";
  } catch (err) {
    // ignore
  }
}

export function initPushButton(options) {
  const button = options.button;
  const onToast = options.onToast || function () {};
  if (!button) return;

  if (!isSupported()) {
    button.disabled = true;
    button.title = "이 브라우저는 Web Push를 지원하지 않습니다";
    return;
  }
  refreshButton(button);

  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const config = await getPushConfig();
      if (!config || !config.enabled || !config.publicKey) {
        onToast("서버에 VAPID 공개키가 설정되지 않아 알림을 구독할 수 없습니다.", true);
        return;
      }
      const registration = await navigator.serviceWorker.ready;
      const existing = await registration.pushManager.getSubscription();

      if (existing) {
        try {
          await unsubscribePush(existing.endpoint);
        } catch (err) {
          // 서버에 이미 없을 수도 있음 — 로컬 구독 해제는 계속 진행
        }
        await existing.unsubscribe();
        button.textContent = "알림";
        onToast("알림 구독을 해제했습니다.");
        return;
      }

      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        onToast("알림 권한이 거부되었습니다. 브라우저 설정에서 허용해 주세요.", true);
        return;
      }

      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(config.publicKey),
      });
      await subscribePush(subscription.toJSON());
      button.textContent = "알림 켬";
      onToast("알림 구독 완료! 아침 주요 뉴스 Top 5 와 속보를 보내드립니다.");
    } catch (err) {
      onToast("알림 구독에 실패했습니다: " + (err && err.message ? err.message : "알 수 없는 오류"), true);
    } finally {
      button.disabled = false;
    }
  });
}
