"""Hacker News Algolia 공식 API 수집기.

문서: https://hn.algolia.com/api
"""
from __future__ import annotations

import json
from typing import Any

from .base import ETagStore, FetchError, FetchResult, RawItem, clean_text, is_safe_public_url, to_iso8601

ALGOLIA_ENDPOINT = "https://hn.algolia.com/api/v1/search_by_date"


async def fetch(source: dict[str, Any], client: Any, etag_store: ETagStore | None = None,
                max_items: int = 15) -> FetchResult:
    params_cfg = source.get("params") or {}
    params = {
        "query": params_cfg.get("query", "LLM"),
        "tags": params_cfg.get("tags", "story"),
        "hitsPerPage": min(int(params_cfg.get("hits_per_page", max_items)), 50),
    }
    if params_cfg.get("numeric_filters"):
        params["numericFilters"] = params_cfg["numeric_filters"]

    try:
        resp = await client.get(ALGOLIA_ENDPOINT, params=params)
    except Exception as exc:
        raise FetchError(f"{source.get('id')}: 요청 실패 ({type(exc).__name__}: {exc})") from exc

    if resp.status_code >= 400:
        raise FetchError(f"{source.get('id')}: HTTP {resp.status_code}", status_code=resp.status_code)
    try:
        data = resp.json()
    except (ValueError, json.JSONDecodeError) as exc:
        raise FetchError(f"{source.get('id')}: JSON 파싱 실패") from exc

    items: list[RawItem] = []
    for hit in (data.get("hits") or [])[:max_items]:
        title = clean_text(hit.get("title") or hit.get("story_title"), 220)
        object_id = hit.get("objectID")
        if not title or not object_id:
            continue
        url = hit.get("url") or f"https://news.ycombinator.com/item?id={object_id}"
        if not is_safe_public_url(url, resolve_dns=False):
            continue
        comment_url = f"https://news.ycombinator.com/item?id={object_id}"
        excerpt = clean_text(hit.get("story_text") or hit.get("comment_text") or "", 600)
        items.append(
            RawItem(
                source_id=source["id"],
                source_name=source.get("name", source["id"]),
                source_tier=int(source.get("tier", 1)),
                source_weight=float(source.get("weight", 25)),
                source_lang="en",
                category=source.get("category", "cases"),
                title=title,
                url=url,
                published_at=to_iso8601(hit.get("created_at_i") or hit.get("created_at")),
                excerpt=excerpt,
                points=int(hit.get("points") or 0),
                comments=int(hit.get("num_comments") or 0),
                extra={"hn_id": str(object_id), "discussion_url": comment_url},
            )
        )
    return FetchResult(items=items, http_status=resp.status_code)
