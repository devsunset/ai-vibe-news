"""Hugging Face Daily Papers / Trending Models 공식 JSON API 수집기."""
from __future__ import annotations

from typing import Any

from .base import ETagStore, FetchError, FetchResult, RawItem, clean_text, to_iso8601

PAPERS_ENDPOINT = "https://huggingface.co/api/daily_papers"
MODELS_ENDPOINT = "https://huggingface.co/api/models"


async def _get_json(source: dict[str, Any], client: Any, url: str, params: dict[str, Any]) -> Any:
    try:
        resp = await client.get(url, params=params)
    except Exception as exc:
        raise FetchError(f"{source.get('id')}: 요청 실패 ({type(exc).__name__}: {exc})") from exc
    if resp.status_code >= 400:
        raise FetchError(f"{source.get('id')}: HTTP {resp.status_code}", status_code=resp.status_code)
    try:
        return resp.json()
    except ValueError as exc:
        raise FetchError(f"{source.get('id')}: JSON 파싱 실패") from exc


async def fetch_papers(source: dict[str, Any], client: Any, etag_store: ETagStore | None = None,
                       max_items: int = 15) -> FetchResult:
    data = await _get_json(source, client, PAPERS_ENDPOINT, {"limit": max_items})
    items: list[RawItem] = []
    for row in (data if isinstance(data, list) else [])[:max_items]:
        paper = row.get("paper") if isinstance(row.get("paper"), dict) else row
        paper_id = str(paper.get("id") or "").strip()
        title = clean_text(paper.get("title") or row.get("title"), 220)
        if not paper_id or not title:
            continue
        summary = clean_text(paper.get("summary") or row.get("summary") or "", 600)
        items.append(
            RawItem(
                source_id=source["id"],
                source_name=source.get("name", source["id"]),
                source_tier=int(source.get("tier", 1)),
                source_weight=float(source.get("weight", 24)),
                source_lang="en",
                category=source.get("category", "models"),
                title=title,
                url=f"https://huggingface.co/papers/{paper_id}",
                published_at=to_iso8601(row.get("publishedAt") or paper.get("publishedAt")),
                excerpt=summary,
                points=int(paper.get("upvotes") or row.get("upvotes") or 0),
                comments=int(row.get("numComments") or 0),
                extra={"paper_id": paper_id},
            )
        )
    return FetchResult(items=items, http_status=200)


async def fetch_models(source: dict[str, Any], client: Any, etag_store: ETagStore | None = None,
                       max_items: int = 15) -> FetchResult:
    data = await _get_json(
        source, client, MODELS_ENDPOINT,
        {"sort": "trendingScore", "direction": -1, "limit": max_items, "full": "false"},
    )
    items: list[RawItem] = []
    for row in (data if isinstance(data, list) else [])[:max_items]:
        model_id = str(row.get("id") or row.get("modelId") or "").strip()
        if not model_id or "/" not in model_id:
            continue
        likes = int(row.get("likes") or 0)
        downloads = int(row.get("downloads") or 0)
        pipeline_tag = clean_text(row.get("pipeline_tag") or "", 60)
        tags = [clean_text(t, 30) for t in (row.get("tags") or [])[:8] if isinstance(t, str)]
        excerpt_bits = [b for b in [pipeline_tag, f"likes {likes}", f"downloads {downloads}", ", ".join(tags)] if b]
        items.append(
            RawItem(
                source_id=source["id"],
                source_name=source.get("name", source["id"]),
                source_tier=int(source.get("tier", 1)),
                source_weight=float(source.get("weight", 22)),
                source_lang="en",
                category=source.get("category", "models"),
                title=f"{model_id} — Hugging Face Trending Model",
                url=f"https://huggingface.co/{model_id}",
                published_at=to_iso8601(row.get("createdAt")),
                excerpt=" · ".join(excerpt_bits)[:600],
                points=likes,
                comments=0,
                extra={"model_id": model_id, "downloads": downloads},
            )
        )
    return FetchResult(items=items, http_status=200)


async def dispatch(source: dict[str, Any], client: Any, etag_store: ETagStore | None = None,
                   max_items: int = 15) -> FetchResult:
    if source.get("type") == "hf_papers":
        return await fetch_papers(source, client, etag_store, max_items)
    return await fetch_models(source, client, etag_store, max_items)
