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
    matches_keyword_filter,
    strip_html,
    to_iso8601,
)

YOUTUBE_RETRY_STATUSES = (429, 500, 502, 503, 504)


def _is_youtube_source(source: dict[str, Any]) -> bool:
    url = str(source.get("url") or "")
    return source.get("category") == "youtube" or "youtube.com/feeds/videos.xml" in url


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

    youtube = _is_youtube_source(source)
    keyword_filter = source.get("keyword_filter") or []
    # YouTube RSS 는 같은 채널도 요청마다 200/503 이 무작위로 갈리는 경우가 잦다 → 유튜브 소스만 최대 7회 재시도.
    attempts = 8 if youtube else 1
    resp = None
    last_exc: Exception | None = None
    for attempt in range(attempts):
        try:
            resp = await client.get(url, headers=headers, follow_redirects=True)
        except Exception as exc:  # httpx.TimeoutException, ConnectError 등
            last_exc = exc
            if attempt < attempts - 1:
                await asyncio.sleep(0.5 * (attempt + 1))
                continue
            raise FetchError(f"{source.get('id')}: 요청 실패 ({type(exc).__name__}: {exc})") from exc
        if youtube and resp.status_code in YOUTUBE_RETRY_STATUSES and attempt < attempts - 1:
            await asyncio.sleep(0.5 * (attempt + 1))
            continue
        break
    if resp is None:  # pragma: no cover - 방어적 처리
        raise FetchError(f"{source.get('id')}: 요청 실패 ({last_exc})")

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
        raw_title = clean_text(entry.get("title"), 220)
        title = raw_title
        link = _entry_link(entry)
        if not title or not link:
            continue
        if not is_safe_public_url(link, resolve_dns=False):
            continue
        summary_raw = entry.get("summary") or entry.get("description") or ""
        excerpt = strip_html(summary_raw, max_len=600)
        is_short = False
        if youtube:
            # YouTube 영상 페이지 HTML 은 본문 추출에 부적합 → RSS 설명(디스크립션)을 메모리 본문으로 쓴다.
            content = strip_html(summary_raw, max_len=6000)
            is_short = "/shorts/" in link
            if is_short and not title.startswith("[쇼츠]"):
                title = "[쇼츠] " + title
        else:
            # 본문이 피드에 포함된 경우(content:encoded) 메모리에서만 보관
            content_html = ""
            if entry.get("content"):
                try:
                    content_html = " ".join(part.get("value", "") for part in entry.get("content") if isinstance(part, dict))
                except (TypeError, AttributeError):
                    content_html = ""
            content = strip_html(content_html, max_len=6000) if content_html else ""
        # AI 관련성 필터(선택): 종합 코딩 채널의 비-AI 영상이 섞이지 않도록 제목·설명에서 키워드 검사
        if keyword_filter and not matches_keyword_filter(f"{raw_title} {excerpt}", keyword_filter):
            continue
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
                extra={"feed_id": str(entry.get("id", ""))[:240], "is_short": is_short},
            )
        )
    return FetchResult(items=items, http_status=resp.status_code, etag=etag, last_modified=last_modified)
