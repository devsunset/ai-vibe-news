"""RSS / Atom 공식 피드 수집기 (httpx 조건부 GET + feedparser).

feedparser 는 동기 라이브러리이므로 파싱만 asyncio.to_thread 로 돌리고,
네트워크 I/O 는 httpx.AsyncClient 로 비동기 처리한다.
"""
from __future__ import annotations

import asyncio
from typing import Any

from .base import (
    ETagStore,
    FetchError,
    FetchResult,
    RawItem,
    clean_text,
    conditional_headers,
    is_safe_public_url,
    strip_html,
    to_iso8601,
)


def _parse_feed(content: bytes) -> Any:
    import feedparser  # 지연 import: dry-run 에서는 불필요

    return feedparser.parse(content)


def _entry_link(entry: Any) -> str:
    link = entry.get("link")
    if not link:
        links = entry.get("links") or []
        for candidate in links:
            if isinstance(candidate, dict) and candidate.get("rel") in (None, "alternate") and candidate.get("href"):
                link = candidate.get("href")
                break
    return str(link or "").strip()


def _entry_published(entry: Any) -> str:
    for key in ("published", "updated", "created"):
        if entry.get(key):
            return to_iso8601(entry.get(key))
    for key in ("published_parsed", "updated_parsed", "created_parsed"):
        if entry.get(key):
            return to_iso8601(entry.get(key))
    return to_iso8601(None)


async def fetch(source: dict[str, Any], client: Any, etag_store: ETagStore | None = None,
                max_items: int = 15) -> FetchResult:
    url = source.get("url")
    if not url:
        raise FetchError(f"{source.get('id')}: url 이 설정되지 않음", retryable=False)
    if not is_safe_public_url(url, resolve_dns=False):
        raise FetchError(f"{source.get('id')}: 허용되지 않은 URL", retryable=False)

    headers = {"Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml, */*;q=0.5"}
    etag_entry = etag_store.get(url) if etag_store else {}
    headers.update(conditional_headers(etag_entry))

    try:
        resp = await client.get(url, headers=headers, follow_redirects=True)
    except Exception as exc:  # httpx.TimeoutException, ConnectError 등
        raise FetchError(f"{source.get('id')}: 요청 실패 ({type(exc).__name__}: {exc})") from exc

    etag = resp.headers.get("etag")
    last_modified = resp.headers.get("last-modified")
    if etag_store is not None:
        etag_store.set(url, etag, last_modified)

    if resp.status_code == 304:
        return FetchResult(items=[], http_status=304, not_modified=True, etag=etag, last_modified=last_modified)
    if resp.status_code >= 400:
        raise FetchError(f"{source.get('id')}: HTTP {resp.status_code}", status_code=resp.status_code)

    parsed = await asyncio.to_thread(_parse_feed, resp.content)
    entries = parsed.get("entries") or []
    if parsed.get("bozo") and not entries:
        raise FetchError(f"{source.get('id')}: 피드 파싱 실패 ({parsed.get('bozo_exception')})")

    items: list[RawItem] = []
    for entry in entries[:max_items]:
        title = clean_text(entry.get("title"), 220)
        link = _entry_link(entry)
        if not title or not link:
            continue
        if not is_safe_public_url(link, resolve_dns=False):
            continue
        summary_raw = entry.get("summary") or entry.get("description") or ""
        excerpt = strip_html(summary_raw, max_len=600)
        # 본문이 피드에 포함된 경우(content:encoded) 메모리에서만 보관
        content_html = ""
        if entry.get("content"):
            try:
                content_html = " ".join(part.get("value", "") for part in entry.get("content") if isinstance(part, dict))
            except (TypeError, AttributeError):
                content_html = ""
        content = strip_html(content_html, max_len=6000) if content_html else ""
        items.append(
            RawItem(
                source_id=source["id"],
                source_name=source.get("name", source["id"]),
                source_tier=int(source.get("tier", 3)),
                source_weight=float(source.get("weight", 15)),
                source_lang=source.get("lang", "en"),
                category=source.get("category", "cases"),
                title=title,
                url=link,
                published_at=_entry_published(entry),
                excerpt=excerpt,
                content=content,
                extra={"feed_id": str(entry.get("id", ""))[:240]},
            )
        )
    return FetchResult(items=items, http_status=resp.status_code, etag=etag, last_modified=last_modified)
