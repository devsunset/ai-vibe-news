"""스코어러 — 소스 가중치 + 최신성 감쇠 + 커뮤니티 반응 + 바이브 코딩 키워드
+ AI 실용/과장(Hype) 보정 + 클러스터 가산 + 투표 가산.

점수는 0~100 으로 클램프하며, 모든 구성 요소를 explain() 으로 추적할 수 있다.
"""
from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any

# (키워드, 가산점) — 소문자 비교
# 참고: MCP 는 별도 카테고리 없이 tools 로 통합됐고, 아래 mcp 키워드는 내용 관련성 배점용으로만 유지한다.
VIBE_KEYWORDS: list[tuple[str, float]] = [
    ("vibe coding", 4.0), ("바이브 코딩", 4.0), ("claude code", 3.5), ("codex", 3.0),
    ("cursor", 3.0), ("windsurf", 2.5), ("copilot", 2.0), ("antigravity", 2.5),
    ("mcp", 3.5), ("model context protocol", 3.5), ("coding agent", 3.0), ("agent", 1.5),
    ("claude", 2.5), ("openai", 2.5), ("anthropic", 2.5), ("gemini", 2.5), ("gpt", 2.0),
    ("llm", 2.0), ("local llm", 3.0), ("ollama", 2.5), ("llama.cpp", 2.5), ("qwen", 2.0),
    ("deepseek", 2.0), ("mistral", 2.0), ("free tier", 2.5), ("무료", 2.0), ("open source", 2.0),
    ("오픈소스", 2.0), ("cloudflare", 2.0), ("workers", 1.5), ("d1", 1.5), ("r2", 1.0),
    ("rag", 2.0), ("embedding", 1.5), ("vector", 1.5), ("cli", 1.5), ("sdk", 1.0),
    ("api", 1.0), ("self-host", 2.0), ("로컬", 1.5), ("프롬프트", 1.5), ("prompt", 1.5),
    ("release", 1.0), ("출시", 1.0), ("benchmark", 1.0), ("tutorial", 1.0), ("guide", 1.0),
]

MAX_BASE = 30.0
MAX_FRESHNESS = 25.0
MAX_COMMUNITY = 15.0
MAX_KEYWORDS = 20.0
FRESHNESS_HALF_LIFE_H = 18.0


def _parse(ts: str) -> datetime:
    try:
        dt = datetime.fromisoformat((ts or "").replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return datetime.now(timezone.utc)


def freshness_points(published_at: str, now: datetime | None = None) -> float:
    now = now or datetime.now(timezone.utc)
    age_h = max(0.0, (now - _parse(published_at)).total_seconds() / 3600.0)
    if age_h > 24 * 7:  # 7일 이상 지난 기사는 신선도 0
        return 0.0
    return MAX_FRESHNESS * (0.5 ** (age_h / FRESHNESS_HALF_LIFE_H))


def community_points(points: int, comments: int) -> float:
    p = max(0, int(points or 0))
    c = max(0, int(comments or 0))
    if p == 0 and c == 0:
        return 0.0
    raw = math.log10(1 + p) * 4.0 + math.log10(1 + c) * 2.0
    return min(MAX_COMMUNITY, raw)


def keyword_points(text: str) -> float:
    lowered = (text or "").lower()
    total = 0.0
    for kw, weight in VIBE_KEYWORDS:
        if kw in lowered:
            total += weight
    return min(MAX_KEYWORDS, total)


def ai_adjustment(utility_score: int | None, hype_score: int | None) -> float:
    """실용 지수(1~10)는 가산, 과장 지수(1~10)는 감산."""
    if utility_score is None:
        return 0.0
    utility = max(1, min(10, int(utility_score)))
    hype = max(1, min(10, int(hype_score if hype_score is not None else 5)))
    return (utility - 5) * 1.5 - max(0, hype - 5) * 1.2


def compute_score(
    *,
    source_weight: float,
    published_at: str,
    points: int = 0,
    comments: int = 0,
    text: str = "",
    utility_score: int | None = None,
    hype_score: int | None = None,
    related_count: int = 0,
    votes: int = 0,
    now: datetime | None = None,
) -> tuple[float, dict[str, float]]:
    base = max(0.0, min(MAX_BASE, float(source_weight)))
    fresh = round(freshness_points(published_at, now), 3)
    community = round(community_points(points, comments), 3)
    keywords = round(keyword_points(text), 3)
    ai_adj = round(ai_adjustment(utility_score, hype_score), 3)
    cluster_bonus = min(9.0, max(0, int(related_count)) * 3.0)
    vote_bonus = min(4.0, math.log10(1 + max(0, int(votes))) * 2.0)
    raw = base + fresh + community + keywords + ai_adj + cluster_bonus + vote_bonus
    score = round(max(0.0, min(100.0, raw)), 2)
    parts = {
        "base": round(base, 3),
        "freshness": fresh,
        "community": community,
        "keywords": keywords,
        "ai_adjustment": ai_adj,
        "cluster_bonus": cluster_bonus,
        "vote_bonus": vote_bonus,
        "raw": round(raw, 3),
    }
    return score, parts


def score_cluster(cluster: Any, summary: dict[str, Any] | None = None,
                  now: datetime | None = None) -> tuple[float, dict[str, float]]:
    """Cluster 대표 기사 기준 점수 계산(요약 결과의 utility/hype 반영)."""
    rep = cluster.representative
    summary = summary or {}
    text = " ".join([
        rep.title or "",
        rep.excerpt or "",
        " ".join(summary.get("tags") or []),
    ])
    return compute_score(
        source_weight=rep.source_weight,
        published_at=rep.published_at,
        points=rep.points,
        comments=rep.comments,
        text=text,
        utility_score=summary.get("utility_score"),
        hype_score=summary.get("hype_score"),
        related_count=max(0, cluster.source_count() - 1),
        now=now,
    )
