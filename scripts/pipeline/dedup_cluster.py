"""Agent 2 — Dedup & Topic Clustering (v3.1).

* URL 정규화(utm_*, ref, fbclid, gclid 등 제거, trailing slash·fragment 제거) 후
  SHA-256 해시(url_hash) 로 1차 중복 제거.
* 제목 토큰 Jaccard 유사도 >= 0.72 이면 같은 이슈 클러스터로 묶어 대표 1건 +
  관련 출처 N건(related_urls_json)으로 통합한다.
* cluster_id / id 모두 정규화 URL 해시에서 결정적으로 파생되므로 재실행이 멱등하다.
"""
from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

TRACKING_PARAMS = {
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "utm_id",
    "ref", "ref_src", "ref_url", "fbclid", "gclid", "yclid", "mc_cid", "mc_eid",
    "igshid", "mkt_tok", "vero_id", "oly_enc_id", "oly_anon_id", "_hsenc", "_hsmi",
    "source", "spm", "share",
}

STOPWORDS = {
    "a", "an", "the", "of", "to", "in", "on", "for", "and", "or", "with", "is", "are",
    "was", "were", "be", "by", "at", "from", "as", "it", "its", "this", "that", "new",
    "how", "why", "what", "now", "your", "you", "we", "our", "vs", "into", "after",
    "그", "이", "저", "및", "등", "위한", "대한", "하는", "있는", "없는", "된다", "한다",
}

_TOKEN_RE = re.compile(r"[a-z0-9]+|[\uac00-\ud7a3]+")
_HANGUL_RE = re.compile(r"^[\uac00-\ud7a3]+$")

DEFAULT_SIMILARITY_THRESHOLD = 0.72


def normalize_url(url: str) -> str:
    """추적 파라미터/프래그먼트/마지막 슬래시를 제거한 정규 URL."""
    if not url:
        return ""
    raw = url.strip()
    try:
        parts = urlsplit(raw)
    except ValueError:
        return raw
    scheme = parts.scheme.lower() or "https"
    host = (parts.hostname or "").lower()
    if host.startswith("www."):
        host = host[4:]
    if host == "news.ycombinator.com":
        # HN 토론 링크는 item id 로 정규화
        pass
    port = parts.port
    netloc = host if not port or (scheme == "https" and port == 443) or (scheme == "http" and port == 80) else f"{host}:{port}"
    path = parts.path or "/"
    if len(path) > 1:
        path = path.rstrip("/")
    query_pairs = [
        (k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True)
        if k.lower() not in TRACKING_PARAMS and not k.lower().startswith("utm_")
    ]
    query = urlencode(sorted(query_pairs))
    return urlunsplit((scheme, netloc, path, query, ""))


def url_hash(url: str) -> str:
    return hashlib.sha256(normalize_url(url).encode("utf-8")).hexdigest()


def make_article_id(url: str) -> str:
    return url_hash(url)[:16]


def title_tokens(title: str) -> set[str]:
    tokens = set()
    for raw in _TOKEN_RE.findall((title or "").lower()):
        if raw in STOPWORDS or len(raw) < 2:
            continue
        if _HANGUL_RE.match(raw) and len(raw) >= 3:
            # 한국어는 어절 + 2-gram 을 함께 사용해 형태 변형에 강건하게
            tokens.add(raw)
            for i in range(len(raw) - 1):
                tokens.add(raw[i: i + 2])
        else:
            tokens.add(raw)
    return tokens


def jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    inter = len(a & b)
    union = len(a | b)
    return inter / union if union else 0.0


def week_key_for(iso_ts: str) -> str:
    try:
        dt = datetime.fromisoformat(iso_ts.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
    except (ValueError, AttributeError):
        dt = datetime.now(timezone.utc)
    iso = dt.isocalendar()
    return f"{iso.year}-W{iso.week:02d}"


@dataclass
class Cluster:
    article_id: str
    cluster_id: str
    url_hash: str
    representative: Any  # RawItem
    related: list[Any] = field(default_factory=list)  # list[RawItem]
    title_token_set: set[str] = field(default_factory=set)

    def related_payload(self) -> list[dict[str, Any]]:
        payload = []
        seen = {normalize_url(self.representative.url)}
        for item in self.related:
            norm = normalize_url(item.url)
            if norm in seen:
                continue
            seen.add(norm)
            payload.append({"name": item.source_name, "url": item.url, "tier": item.source_tier})
        return payload

    def source_count(self) -> int:
        return 1 + len(self.related_payload())


def _priority(item: Any) -> tuple:
    """대표 기사 선택 우선순위: 신뢰 티어(낮을수록 상위) → 커뮤니티 반응 → 최신."""
    return (
        int(getattr(item, "source_tier", 3)),
        -float(getattr(item, "source_weight", 0)),
        -int(getattr(item, "points", 0) or 0),
        _neg_ts(getattr(item, "published_at", "")),
    )


def _neg_ts(iso_ts: str) -> float:
    try:
        return -datetime.fromisoformat((iso_ts or "").replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def dedup_exact(items: list[Any]) -> list[Any]:
    """정규화 URL 해시 동일 항목 중 우선순위가 가장 높은 1건만 남긴다."""
    best: dict[str, Any] = {}
    for item in items:
        h = url_hash(item.url)
        if h not in best or _priority(item) < _priority(best[h]):
            best[h] = item
    return list(best.values())


def dedup_and_cluster(items: list[Any], threshold: float = DEFAULT_SIMILARITY_THRESHOLD) -> list[Cluster]:
    """정확 중복 제거 후 제목 유사도 기반으로 클러스터링한다."""
    unique = dedup_exact(items)
    # representative 후보를 우선순위 순으로 정렬해 안정적인 클러스터 대표를 뽑는다.
    ordered = sorted(unique, key=_priority)
    clusters: list[Cluster] = []
    for item in ordered:
        tokens = title_tokens(item.title)
        h = url_hash(item.url)
        best_cluster: Cluster | None = None
        best_sim = 0.0
        for cluster in clusters:
            sim = jaccard(tokens, cluster.title_token_set)
            if sim >= threshold and sim > best_sim:
                best_sim = sim
                best_cluster = cluster
        if best_cluster is not None:
            best_cluster.related.append(item)
            best_cluster.title_token_set = best_cluster.title_token_set | tokens
            continue
        art_id = make_article_id(item.url)
        clusters.append(
            Cluster(
                article_id=art_id,
                cluster_id=art_id,
                url_hash=h,
                representative=item,
                related=[],
                title_token_set=tokens,
            )
        )
    return clusters
