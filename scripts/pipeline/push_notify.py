"""Web Push 발송 — GitHub Actions(Python pywebpush) 전담 (v3.1 하드닝 ①).

Cloudflare Pages Functions 는 구독 정보를 D1 에 저장만 하고, VAPID(ECDSA P-256) +
AES-GCM 암호화가 필요한 실제 발송은 이 모듈이 Actions 안에서 수행한다(엣지 CPU 0ms).

환경변수:
  VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY  (PEM 문자열 또는 base64url 로 감싼 PEM)
  VAPID_SUBJECT (mailto:you@example.com 또는 https://...)
  PUSH_BATCH_SIZE (기본 100)
"""
from __future__ import annotations

import asyncio
import base64
import json
import os
from typing import Any

try:
    import httpx  # type: ignore
except ImportError:  # pragma: no cover
    httpx = None  # type: ignore


class PushConfigError(Exception):
    pass


def _normalize_pem(value: str, header: str = "PRIVATE KEY") -> str:
    """base64url 로 한 줄에 담긴 PEM 을 원래 PEM 블록으로 복원한다."""
    value = value.strip()
    if "-----BEGIN" in value:
        return value.replace("\\n", "\n")
    try:
        decoded = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)).decode("utf-8")
        if "-----BEGIN" in decoded:
            return decoded
    except Exception:  # noqa: BLE001
        pass
    raise PushConfigError(f"VAPID {header} 형식이 올바르지 않습니다.")


def build_push_payload(top_items: list[dict[str, Any]], breaking: bool = False) -> dict[str, Any]:
    if breaking:
        first = top_items[0] if top_items else {}
        return {
            "title": "🔥 속보 — AI·바이브 코딩",
            "body": str(first.get("title_ko") or "새로운 속보가 도착했습니다.")[:180],
            "url": "/",
            "tag": "breaking",
            "data": {"article_id": first.get("id")},
        }
    lines = []
    for idx, card in enumerate(top_items[:5], start=1):
        lines.append(f"{idx}. {str(card.get('title_ko') or '')[:60]}")
    return {
        "title": "오늘의 AI·바이브 코딩 Top 5",
        "body": "\n".join(lines)[:400] or "오늘의 브리핑이 업데이트되었습니다.",
        "url": "/",
        "tag": "daily-top5",
        "data": {"ids": [c.get("id") for c in top_items[:5]]},
    }


async def _send_one(subscription: dict[str, Any], payload: str, vapid_private_key: str,
                    vapid_claims: dict[str, str]) -> tuple[bool, int | None]:
    """pywebpush 는 동기 라이브러리이므로 to_thread 로 실행. (성공여부, 상태코드) 반환."""
    try:
        from pywebpush import webpush, WebPushException  # type: ignore
    except ImportError as exc:  # pragma: no cover
        raise PushConfigError("pywebpush 가 설치되어 있지 않습니다.") from exc

    def _work() -> tuple[bool, int | None]:
        try:
            webpush(
                subscription_info={
                    "endpoint": subscription["endpoint"],
                    "keys": {"p256dh": subscription["p256dh"], "auth": subscription["auth"]},
                },
                data=payload,
                vapid_private_key=vapid_private_key,
                vapid_claims=dict(vapid_claims),
                timeout=15,
                ttl=12 * 3600,
            )
            return True, 201
        except WebPushException as exc:  # type: ignore[misc]
            status = getattr(getattr(exc, "response", None), "status_code", None)
            return False, status
        except Exception:  # noqa: BLE001
            return False, None

    return await asyncio.to_thread(_work)


async def run_push_dispatch(d1_client: Any, payload: dict[str, Any] | None = None, *,
                            dry_run: bool = False, breaking: bool = False,
                            only_ids: list[str] | None = None) -> dict[str, Any]:
    """D1 의 활성 push_subscriptions 로 발송. 404/410 은 active=0 으로 비활성화."""
    rows = await d1_client.query(
        "SELECT id, endpoint, p256dh, auth, fail_count FROM push_subscriptions WHERE active = 1 ORDER BY created_at ASC"
    )
    stats = {"total": len(rows), "sent": 0, "failed": 0, "deactivated": 0, "dry_run": dry_run}
    if not rows:
        return stats
    if payload is None:
        top_rows = await d1_client.query(
            "SELECT id, title_ko, score FROM articles WHERE summary_status != 'pending' "
            "ORDER BY score DESC, published_at DESC LIMIT 5"
        )
        payload = build_push_payload([dict(r) for r in top_rows], breaking=breaking)
    payload_str = json.dumps(payload, ensure_ascii=False)

    if dry_run:
        stats["sent"] = len(rows)
        return stats

    private_key_raw = os.getenv("VAPID_PRIVATE_KEY", "").strip()
    if not private_key_raw:
        raise PushConfigError("VAPID_PRIVATE_KEY 가 없습니다.")
    private_pem = _normalize_pem(private_key_raw, "PRIVATE KEY")
    subject = os.getenv("VAPID_SUBJECT", "mailto:devsunset@gmail.com").strip()
    vapid_claims = {"sub": subject}

    batch_size = int(os.getenv("PUSH_BATCH_SIZE", "100"))
    for start in range(0, len(rows), batch_size):
        chunk = rows[start: start + batch_size]
        results = await asyncio.gather(*[
            _send_one(dict(sub), payload_str, private_pem, vapid_claims) for sub in chunk
        ], return_exceptions=True)
        for sub, res in zip(chunk, results):
            sub_id = sub["id"]
            if isinstance(res, Exception):
                ok, status = False, None
            else:
                ok, status = res
            if ok:
                stats["sent"] += 1
                await d1_client.execute(
                    "UPDATE push_subscriptions SET fail_count = 0, last_seen_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?",
                    [sub_id],
                )
            else:
                stats["failed"] += 1
                if status in (404, 410):
                    stats["deactivated"] += 1
                    await d1_client.execute(
                        "UPDATE push_subscriptions SET active = 0, fail_count = fail_count + 1 WHERE id = ?",
                        [sub_id],
                    )
                else:
                    await d1_client.execute(
                        "UPDATE push_subscriptions SET fail_count = fail_count + 1 WHERE id = ?", [sub_id]
                    )
    return stats
