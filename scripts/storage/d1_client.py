"""D1 `crawl_sources` ↔ 파이프라인 소스 설정 변환 헬퍼.

* 관리자 화면에서 추가·수정·켜기/끄기·삭제한 소스가 D1 `crawl_sources` 에 쌓이고,
  크롤러(`scripts/main.py`)는 D1 환경변수가 있으면 이 테이블의 enabled=1 행을 우선 읽는다.
* DB 가 비어 있거나 `--dry-run` 이면 `sources.yaml` 로 폴백한다.
* 이 모듈은 순수 변환 함수 + D1 조회 함수만 담는다(네트워크 호출 없음 — d1.query 사용).
"""
from __future__ import annotations

import json
from typing import Any
from urllib.parse import parse_qs, urlencode, urlparse

from pipeline.publisher import normalize_category

# tier 별 기본 weight (sources.yaml 의 weight 범위 16~28 을 대표값으로 압축)
TIER_WEIGHT = {1: 24.0, 2: 21.0, 3: 19.0}

YOUTUBE_RSS_PREFIX = "https://www.youtube.com/feeds/videos.xml?channel_id="

_SOURCE_TYPE_ALIASES = {
    "rss": "rss",
    "atom": "atom",
    "github": "github_releases",
    "github_release": "github_releases",
    "github_releases": "github_releases",
    "youtube": "youtube",
    "yt": "youtube",
    "hn_algolia": "hn_algolia",
    "hf_papers": "hf_papers",
    "hf_models": "hf_models",
    "github_trending": "github_trending",
}


def normalize_source_type(raw: Any) -> str:
    value = str(raw or "").strip().lower()
    return _SOURCE_TYPE_ALIASES.get(value, "rss")


def parse_tier(raw: Any, default: int = 2) -> int:
    """'tier1' / 'Tier 2' / 1 / '3' → 1..3 정수. 해석 불가면 default."""
    if isinstance(raw, bool):
        return default
    if isinstance(raw, (int, float)):
        n = int(raw)
        return n if 1 <= n <= 3 else default
    text = str(raw or "").strip().lower().replace("tier", "").strip()
    try:
        n = int(text)
    except ValueError:
        return default
    return n if 1 <= n <= 3 else default


def _int_or_none(raw: Any) -> int | None:
    try:
        return int(str(raw).strip())
    except (TypeError, ValueError):
        return None


def params_from_url(source_type: str, url: str) -> dict[str, Any]:
    """API 기반 소스의 합성 URL 쿼리에서 fetcher params 를 복원한다."""
    if not url:
        return {}
    try:
        query = parse_qs(urlparse(url).query)
    except ValueError:
        return {}

    def first(*names: str) -> str | None:
        for name in names:
            values = query.get(name)
            if values:
                return values[0]
        return None

    if source_type == "hn_algolia":
        params: dict[str, Any] = {}
        if first("query") is not None:
            params["query"] = first("query")
        if first("tags") is not None:
            params["tags"] = first("tags")
        if first("numericFilters", "numeric_filters") is not None:
            params["numeric_filters"] = first("numericFilters", "numeric_filters")
        hits = _int_or_none(first("hitsPerPage", "hits_per_page"))
        if hits:
            params["hits_per_page"] = hits
        return params
    if source_type == "github_trending":
        since = first("since")
        return {"since": since} if since else {}
    if source_type in ("hf_papers", "hf_models"):
        limit = _int_or_none(first("limit"))
        return {"limit": limit} if limit else {}
    return {}


def build_source_url(entry: dict[str, Any]) -> str:
    """sources.yaml 항목 → crawl_sources.url (URL 이 없는 API 소스는 파라미터를 쿼리로 합성)."""
    url = str(entry.get("url") or "").strip()
    if url:
        return url
    stype = normalize_source_type(entry.get("type"))
    params = entry.get("params") or {}
    if stype == "hn_algolia":
        query = {
            "query": params.get("query", "LLM"),
            "tags": params.get("tags", "story"),
        }
        if params.get("numeric_filters"):
            query["numericFilters"] = params["numeric_filters"]
        if params.get("hits_per_page"):
            query["hitsPerPage"] = params["hits_per_page"]
        return "https://hn.algolia.com/api/v1/search_by_date?" + urlencode(query)
    if stype == "hf_papers":
        return "https://huggingface.co/api/daily_papers?" + urlencode(
            {"limit": params.get("limit", 15)}
        )
    if stype == "hf_models":
        return "https://huggingface.co/api/models?" + urlencode(
            {
                "sort": "trendingScore",
                "direction": -1,
                "limit": params.get("limit", 15),
                "full": "false",
            }
        )
    if stype == "github_trending":
        return "https://github.com/trending?" + urlencode(
            {
                "since": params.get("since", "daily"),
                "spoken_language": params.get("spoken_language", "any"),
                "limit": params.get("limit", 15),
            }
        )
    return ""


def yaml_entry_to_row(entry: dict[str, Any], now_iso: str) -> dict[str, Any]:
    """sources.yaml 의 소스 1건 → crawl_sources INSERT 파라미터 dict (초기 시드용)."""
    stype = normalize_source_type(entry.get("type"))
    url = build_source_url(entry)
    category = str(entry.get("category") or "").strip().lower()
    if stype == "youtube" or category == "youtube" or "/feeds/videos.xml" in url:
        stype = "youtube"
        if not category:
            category = "youtube"
    else:
        category = normalize_category(category, "cases")
    keyword_filter = entry.get("keyword_filter")
    keyword_filter_json = None
    if isinstance(keyword_filter, list) and keyword_filter:
        keyword_filter_json = json.dumps(
            [str(k).strip() for k in keyword_filter if str(k).strip()], ensure_ascii=False
        )
    tier = parse_tier(entry.get("tier"), 2)
    return {
        "id": str(entry["id"]),
        "name": str(entry.get("name") or entry["id"]),
        "source_type": stype,
        "url": url,
        "category_hint": category,
        "tier": f"tier{tier}",
        "lang": str(entry.get("lang") or "en"),
        "enabled": 1 if entry.get("enabled", True) else 0,
        "keyword_filter_json": keyword_filter_json,
        "notes": entry.get("notes"),
        "created_at": now_iso,
        "updated_at": now_iso,
    }


def _parse_keyword_filter_json(raw: Any) -> list[str]:
    if raw is None or raw == "":
        return []
    value = raw
    if isinstance(raw, str):
        try:
            value = json.loads(raw)
        except ValueError:
            return [part.strip() for part in raw.split(",") if part.strip()]
    if not isinstance(value, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in value:
        kw = str(item).strip()
        if kw and kw not in seen:
            seen.add(kw)
            out.append(kw)
    return out


def row_to_source(row: dict[str, Any], base: dict[str, Any] | None = None) -> dict[str, Any]:
    """crawl_sources 행 → fetcher 가 소비하는 source dict.

    base 는 같은 id 의 sources.yaml 항목(있으면 weight 등 세부값을 보완).
    D1 row 값이 항상 우선이다(enabled·url·category·keyword_filter 등).
    """
    base = base or {}
    raw_type = normalize_source_type(row.get("source_type") or base.get("type"))
    fetcher_type = "rss" if raw_type == "youtube" else raw_type
    url = str(row.get("url") or base.get("url") or "").strip()
    tier = parse_tier(row.get("tier"), parse_tier(base.get("tier"), 2))

    raw_category = row.get("category_hint")
    if raw_category is None or str(raw_category).strip() == "":
        raw_category = base.get("category")
    if raw_type == "youtube" and (raw_category is None or str(raw_category).strip() == ""):
        raw_category = "youtube"
    category = normalize_category(raw_category, "youtube" if raw_type == "youtube" else "cases")

    weight_raw = base.get("weight")
    try:
        weight = float(weight_raw) if weight_raw is not None else TIER_WEIGHT.get(tier, 17.0)
    except (TypeError, ValueError):
        weight = TIER_WEIGHT.get(tier, 17.0)

    enabled_raw = row.get("enabled")
    enabled = bool(enabled_raw) if enabled_raw is not None else bool(base.get("enabled", True))

    source: dict[str, Any] = {
        "id": str(row.get("id")),
        "name": str(row.get("name") or base.get("name") or row.get("id")),
        "type": fetcher_type,
        "tier": tier,
        "weight": weight,
        "category": category,
        "lang": str(row.get("lang") or base.get("lang") or "en"),
        "enabled": enabled,
        "url": url,
    }
    if raw_type == "youtube":
        # 메타 표시용(파이프라인의 youtube 판별은 category/url 로도 이뤄진다)
        source["source_type"] = "youtube"

    keyword_filter = _parse_keyword_filter_json(row.get("keyword_filter_json"))
    if keyword_filter:
        source["keyword_filter"] = keyword_filter

    params = params_from_url(fetcher_type, url) or (base.get("params") or {})
    if params:
        source["params"] = params
    if base.get("timeout_s"):
        source["timeout_s"] = base["timeout_s"]
    return source


async def load_sources_from_d1(
    d1: Any,
    base_sources: list[dict[str, Any]] | None = None,
    include_disabled: bool = False,
) -> list[dict[str, Any]]:
    """D1 `crawl_sources` → source dict 목록. 테이블이 비어 있으면 빈 리스트."""
    sql = (
        "SELECT id, name, source_type, url, category_hint, tier, lang, enabled, "
        "keyword_filter_json, notes FROM crawl_sources"
    )
    if not include_disabled:
        sql += " WHERE enabled = 1"
    sql += " ORDER BY id ASC"
    rows = await d1.query(sql)
    base_by_id = {
        str(s.get("id")): s for s in (base_sources or []) if isinstance(s, dict) and s.get("id")
    }
    sources: list[dict[str, Any]] = []
    for row in rows or []:
        sources.append(row_to_source(row, base_by_id.get(str(row.get("id")))))
    return sources
