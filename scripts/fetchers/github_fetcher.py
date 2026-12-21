"""GitHub Releases Atom / GitHub Trending 공개 페이지 수집기.

* Releases: 저장소별 공식 Atom 피드(https://github.com/{owner}/{repo}/releases.atom).
* Trending: 공식 API 가 없어 공개 HTML 페이지를 정규식으로 가볍게 파싱한다.
  (요청 1회/일, User-Agent 명시, ETag 조건부 요청)
"""
from __future__ import annotations

import html
import re
from typing import Any

from .base import ETagStore, FetchError, FetchResult, RawItem, clean_text, conditional_headers, strip_html, to_iso8601
from . import rss_fetcher

TRENDING_URL = "https://github.com/trending"

_ARTICLE_SPLIT_RE = re.compile(r'<article[^>]*class="[^"]*Box-row[^"]*"[^>]*>', re.IGNORECASE)
_REPO_HREF_RE = re.compile(r'href="/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)"')
_DESC_RE = re.compile(r"<p[^>]*>(.*?)</p>", re.IGNORECASE | re.DOTALL)
_STARS_TODAY_RE = re.compile(r"([\d,]+)\s+stars?\s+today", re.IGNORECASE)
_TOTAL_STARS_RE = re.compile(r'/stargazers"[^>]*>.*?([\d,]+)\s*</a>', re.IGNORECASE | re.DOTALL)


async def fetch_releases(source: dict[str, Any], client: Any, etag_store: ETagStore | None = None,
                         max_items: int = 15) -> FetchResult:
    """GitHub Releases Atom 은 표준 Atom 이므로 rss_fetcher 로 파싱한다."""
    result = await rss_fetcher.fetch(source, client, etag_store, max_items=max_items)
    # 제목이 "v1.2.3" 처럼 릴리스 태그뿐이므로 저장소 이름을 붙여 구분성을 높인다.
    url = source.get("url", "")
    repo = ""
    match = re.search(r"github\.com/([^/]+/[^/]+)/releases\.atom", url)
    if match:
        repo = match.group(1)
    for item in result.items:
        if repo and not item.title.startswith(repo):
            item.title = clean_text(f"{repo} {item.title}", 220)
        if repo:
            item.extra["repo"] = repo
    return result


async def fetch_trending(source: dict[str, Any], client: Any, etag_store: ETagStore | None = None,
                         max_items: int = 15) -> FetchResult:
    params_cfg = source.get("params") or {}
    url = TRENDING_URL
    headers = {
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.8",
    }
    etag_entry = etag_store.get(url) if etag_store else {}
    headers.update(conditional_headers(etag_entry))

    try:
        resp = await client.get(url, params={"since": params_cfg.get("since", "daily")}, headers=headers)
    except Exception as exc:
        raise FetchError(f"{source.get('id')}: 요청 실패 ({type(exc).__name__}: {exc})") from exc

    etag = resp.headers.get("etag")
    last_modified = resp.headers.get("last-modified")
    if etag_store is not None:
        etag_store.set(url, etag, last_modified)
    if resp.status_code == 304:
        return FetchResult(items=[], http_status=304, not_modified=True, etag=etag, last_modified=last_modified)
    if resp.status_code >= 400:
        raise FetchError(f"{source.get('id')}: HTTP {resp.status_code}", status_code=resp.status_code)

    page = resp.text
    chunks = _ARTICLE_SPLIT_RE.split(page)[1:]
    items: list[RawItem] = []
    for chunk in chunks:
        repo_match = _REPO_HREF_RE.search(chunk)
        if not repo_match:
            continue
        owner, repo = repo_match.group(1), repo_match.group(2)
        if owner.lower() in ("topics", "collections", "sponsors", "login", "signup", "settings", "features"):
            continue
        full_name = f"{owner}/{repo}"
        desc_match = _DESC_RE.search(chunk)
        description = html.unescape(desc_match.group(1)) if desc_match else ""
        description = clean_text(description, 300)
        stars_today = 0
        st = _STARS_TODAY_RE.search(chunk)
        if st:
            try:
                stars_today = int(st.group(1).replace(",", ""))
            except ValueError:
                stars_today = 0
        title = full_name if not description else f"{full_name} — {description}"
        items.append(
            RawItem(
                source_id=source["id"],
                source_name=source.get("name", source["id"]),
                source_tier=int(source.get("tier", 1)),
                source_weight=float(source.get("weight", 23)),
                source_lang="en",
                category=source.get("category", "tools"),
                title=clean_text(title, 220),
                url=f"https://github.com/{full_name}",
                published_at=to_iso8601(None),
                excerpt=description,
                points=stars_today,
                comments=0,
                extra={"repo": full_name, "stars_today": stars_today},
            )
        )
        if len(items) >= max_items:
            break
    return FetchResult(items=items, http_status=resp.status_code, etag=etag, last_modified=last_modified)


async def dispatch(source: dict[str, Any], client: Any, etag_store: ETagStore | None = None,
                   max_items: int = 15) -> FetchResult:
    if source.get("type") == "github_releases":
        return await fetch_releases(source, client, etag_store, max_items)
    return await fetch_trending(source, client, etag_store, max_items)
