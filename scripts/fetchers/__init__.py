"""Fetcher 디스패처 — 소스 type 별 수집 함수 매핑."""
from __future__ import annotations

from typing import Any

from .base import ETagStore, FetchError, FetchResult, RawItem

from . import github_fetcher, hf_fetcher, hn_fetcher, rss_fetcher


async def fetch_source(source: dict[str, Any], client: Any, etag_store: ETagStore | None = None,
                       max_items: int = 15) -> FetchResult:
    stype = source.get("type")
    if stype in ("rss", "atom"):
        return await rss_fetcher.fetch(source, client, etag_store, max_items=max_items)
    if stype == "hn_algolia":
        return await hn_fetcher.fetch(source, client, etag_store, max_items=max_items)
    if stype in ("hf_papers", "hf_models"):
        return await hf_fetcher.dispatch(source, client, etag_store, max_items=max_items)
    if stype in ("github_trending", "github_releases"):
        return await github_fetcher.dispatch(source, client, etag_store, max_items=max_items)
    raise FetchError(f"{source.get('id')}: 알 수 없는 소스 type '{stype}'", retryable=False)


__all__ = ["ETagStore", "FetchError", "FetchResult", "RawItem", "fetch_source"]
