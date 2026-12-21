"""텔레그램 알림 (90점+ 속보 + 크롤러 장애/Circuit Breaker 경보).

BOT_TOKEN 은 URL 경로에 포함되므로 절대 로그에 출력하지 않는다.
"""
from __future__ import annotations

import html
import os
from typing import Any

try:
    import httpx  # type: ignore
except ImportError:  # pragma: no cover
    httpx = None  # type: ignore

TELEGRAM_MAX_LEN = 3800


class Notifier:
    def __init__(self, client: Any, bot_token: str = "", chat_id: str = ""):
        self.client = client
        self.bot_token = (bot_token or "").strip()
        self.chat_id = (chat_id or "").strip()
        self.sent = 0

    @classmethod
    def from_env(cls, client: Any) -> "Notifier":
        return cls(client, os.getenv("TELEGRAM_BOT_TOKEN", ""), os.getenv("TELEGRAM_CHAT_ID", ""))

    @property
    def enabled(self) -> bool:
        return bool(self.bot_token and self.chat_id and self.client is not None)

    async def send(self, text: str, disable_preview: bool = True) -> bool:
        if not self.enabled:
            return False
        url = f"https://api.telegram.org/bot{self.bot_token}/sendMessage"
        body = {
            "chat_id": self.chat_id,
            "text": (text or "")[:TELEGRAM_MAX_LEN],
            "disable_web_page_preview": disable_preview,
        }
        try:
            resp = await self.client.post(url, json=body, timeout=15.0)
            ok = resp.status_code < 400 and bool(resp.json().get("ok"))
            if ok:
                self.sent += 1
            return ok
        except Exception:  # noqa: BLE001 — 알림 실패가 본 파이프라인을 막지 않는다
            return False

    async def send_events(self, events: list[dict[str, Any]]) -> int:
        count = 0
        for event in events:
            if await self.send(str(event.get("message") or "")):
                count += 1
        return count


def format_breaking_alert(cards: list[dict[str, Any]]) -> str:
    lines = ["🔥 <b>AI·바이브 코딩 속보</b>"]
    for card in cards[:3]:
        title = html.escape(str(card.get("title_ko") or ""))
        url = html.escape(str(card.get("url") or ""), quote=True)
        score = card.get("score")
        lines.append(f'• <a href="{url}">{title}</a> ({score})')
    return "\n".join(lines)
