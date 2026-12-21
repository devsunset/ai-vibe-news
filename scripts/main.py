#!/usr/bin/env python3
"""ai-vibe-news v3.1 Hardened — 수집·요약·배점·적재 파이프라인 엔트리포인트.

실행:
  python scripts/main.py              # 실제 배치 (GitHub Actions)
  python scripts/main.py --dry-run    # 네트워크/Cloudflare 없이 로컬 SQLite 로 스모크 테스트
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import logging
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

SCRIPTS_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = SCRIPTS_DIR.parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from fetchers import ETagStore, FetchError, RawItem, fetch_source  # noqa: E402
from fetchers.base import to_iso8601  # noqa: E402
from pipeline.circuit_breaker import CircuitBreaker, SourceHealth  # noqa: E402
from pipeline.cold_tier import R2Archive, run_cold_tier  # noqa: E402
from pipeline.dedup_cluster import Cluster, dedup_and_cluster, week_key_for  # noqa: E402
from pipeline.embeddings import EmbeddingError, article_embedding_text, build_embedder  # noqa: E402
from pipeline.extractor import Extractor, extract_and_verify, merge_snippets, verify_llm_snippets  # noqa: E402
from pipeline.notifier import Notifier, format_breaking_alert  # noqa: E402
from pipeline.publisher import (  # noqa: E402
    CloudflareConfig,
    D1Client,
    KVClient,
    LocalSqliteClient,
    NoopKVClient,
    NoopVectorizeClient,
    Publisher,
    VectorizeClient,
    build_article_payload,
    row_to_card,
)
from pipeline.scorer import compute_score, score_cluster  # noqa: E402
from pipeline.summarizer import (  # noqa: E402
    ArticleInput,
    Summarizer,
    enforce_youtube_guard,
    fallback_summary,
    normalize_category,
)
from storage.d1_client import load_sources_from_d1  # noqa: E402

try:
    import httpx  # type: ignore
except ImportError:  # pragma: no cover
    httpx = None  # type: ignore

try:
    import yaml  # type: ignore
except ImportError:  # pragma: no cover
    yaml = None  # type: ignore

log = logging.getLogger("ai-vibe-news")
SOURCES_PATH = SCRIPTS_DIR / "config" / "sources.yaml"
SCHEMA_PATH = PROJECT_ROOT / "db" / "schema.sql"
FIXTURES_PATH = SCRIPTS_DIR / "fixtures" / "dry_run_items.json"
KST = timezone(timedelta(hours=9))
# 서비스 시작일(KST) — 이 날짜 이전 옛날 기사는 수집·적재하지 않는다.
DEFAULT_MIN_PUBLISHED_DATE = "2026-12-21"


# ---------------------------------------------------------------------------
# 유틸
# ---------------------------------------------------------------------------

def _load_dotenv() -> None:
    """프로젝트 루트 .env 를 읽어 아직 없는 환경변수만 채운다(값은 절대 출력하지 않음)."""
    env_path = PROJECT_ROOT / ".env"
    if not env_path.exists():
        return
    try:
        for line in env_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = value
    except OSError:
        pass


def load_config(path: Path = SOURCES_PATH) -> dict[str, Any]:
    if yaml is None:
        raise SystemExit("PyYAML 이 필요합니다: pip install -r scripts/requirements.txt")
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("sources"), list):
        raise SystemExit(f"sources.yaml 형식 오류: {path}")
    return data


def load_fixture_items(path: Path = FIXTURES_PATH) -> list[RawItem]:
    data = json.loads(path.read_text(encoding="utf-8"))
    items: list[RawItem] = []
    for raw in data.get("items") or []:
        items.append(RawItem(
            source_id=raw["source_id"],
            source_name=raw["source_name"],
            source_tier=int(raw["source_tier"]),
            source_weight=float(raw["source_weight"]),
            source_lang=raw.get("source_lang", "en"),
            category=normalize_category(raw.get("category", "cases")),
            title=raw["title"],
            url=raw["url"],
            published_at=raw["published_at"],
            excerpt=raw.get("excerpt", ""),
            content=raw.get("content", ""),
            points=int(raw.get("points") or 0),
            comments=int(raw.get("comments") or 0),
            extra=raw.get("extra") or {},
        ))
    return items


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def should_refresh_weekly(now: datetime | None = None, force: bool = False) -> bool:
    """일요일(KST) 배치에서 주간 콜드 티어링을 갱신한다."""
    if force:
        return True
    now = now or datetime.now(timezone.utc)
    return now.astimezone(KST).weekday() == 6


def min_published_cutoff_iso(min_date: str) -> str:
    """KST 기준 min_date 00:00 을 UTC ISO-8601(Z) 컷오프로 바꾼다.

    예: 2026-12-21 → 2026-12-20T15:00:00Z (KST 2026-12-21 00:00).
    """
    try:
        day = datetime.strptime(str(min_date).strip(), "%Y-%m-%d")
    except ValueError as exc:
        raise ValueError(f"MIN_PUBLISHED_DATE 형식 오류(YYYY-MM-DD): {min_date!r}") from exc
    return _iso(day.replace(tzinfo=KST))


def resolve_min_published_date(args: argparse.Namespace) -> str:
    """CLI 플래그 > 환경변수 MIN_PUBLISHED_DATE > 기본값(2026-12-21) 순으로 기준일을 정한다."""
    raw = getattr(args, "min_published_date", None) or os.getenv("MIN_PUBLISHED_DATE") or DEFAULT_MIN_PUBLISHED_DATE
    value = str(raw).strip()
    min_published_cutoff_iso(value)  # 형식 검증
    return value


def filter_items_since(items: list[RawItem], min_date: str) -> tuple[list[RawItem], int]:
    """서비스 시작일(KST) 이전 published_at 기사는 수집 단계에서 제외한다."""
    cutoff = min_published_cutoff_iso(min_date)
    kept: list[RawItem] = []
    dropped = 0
    for item in items:
        published = to_iso8601(item.published_at)
        if published and published < cutoff:
            dropped += 1
            continue
        kept.append(item)
    return kept, dropped


def _tier_weight(tier: Any) -> float:
    try:
        t = int(tier)
    except (TypeError, ValueError):
        t = 3
    return {1: 25.0, 2: 21.0}.get(t, 17.0)


# ---------------------------------------------------------------------------
# 1단계: 수집 (Circuit Breaker)
# ---------------------------------------------------------------------------

async def fetch_all(sources: list[dict[str, Any]], client: Any, etag_store: ETagStore,
                    breaker: CircuitBreaker, defaults: dict[str, Any]) -> tuple[list[RawItem], list[dict[str, Any]], dict[str, Any]]:
    timeout_s = float(defaults.get("timeout_s", 8))
    # YouTube RSS 는 503 재시도 여유를 두기 위해 유튜브 소스에만 더 긴 타임아웃을 적용한다.
    youtube_timeout_s = float(defaults.get("youtube_timeout_s", 30))
    max_items = int(defaults.get("max_items_per_source", 15))
    stats: dict[str, Any] = {"ok": 0, "failed": 0, "skipped": 0, "errors": []}
    items: list[RawItem] = []
    alerts: list[dict[str, Any]] = []

    for source in sources:
        breaker.register(source)

    # Google News 쿼리 소스가 여러 개면 동시 요청이 429(Too Many Requests)로 제한될 수 있어
    # 같은 호스트(News) 요청만 0.8초 간격으로 순차 출발시킨다(소스별 타임아웃 밖의 대기).
    google_news_order: dict[str, int] = {}
    for source in sources:
        if "news.google.com/" in str(source.get("url") or ""):
            google_news_order[source["id"]] = len(google_news_order)
    google_news_stagger_s = 0.8
    # YouTube RSS 는 같은 IP 에서 초당 2건을 넘기면 503 을 돌려주므로, 유튜브 소스만
    # 한 번에 하나씩 1초 간격으로 직렬 요청한다(재시도 횟수까지 포함해 속도를 제한).
    youtube_order: dict[str, int] = {}
    for source in sources:
        if "youtube.com/feeds/" in str(source.get("url") or ""):
            youtube_order[source["id"]] = len(youtube_order)
    youtube_lock = asyncio.Lock()
    youtube_state = {"last_start": 0.0}
    youtube_min_interval_s = 1.0

    async def _one(source: dict[str, Any]) -> tuple[str, str, list[RawItem], str, int | None]:
        sid = source["id"]
        skip, reason = breaker.should_skip(sid)
        if skip:
            return sid, "skipped", [], reason, None
        stagger_idx = google_news_order.get(sid, 0)
        if stagger_idx > 0:
            await asyncio.sleep(google_news_stagger_s * stagger_idx)
        src_timeout_s = float(source.get("timeout_s") or (
            youtube_timeout_s if source.get("category") == "youtube" else timeout_s
        ))
        try:
            if sid in youtube_order:
                async with youtube_lock:
                    wait_s = youtube_state["last_start"] + youtube_min_interval_s - time.monotonic()
                    if wait_s > 0:
                        await asyncio.sleep(wait_s)
                    youtube_state["last_start"] = time.monotonic()
                    result = await asyncio.wait_for(
                        fetch_source(source, client, etag_store, max_items=max_items),
                        timeout=src_timeout_s + 1.0,
                    )
            else:
                result = await asyncio.wait_for(
                    fetch_source(source, client, etag_store, max_items=max_items),
                    timeout=src_timeout_s + 1.0,
                )
            return sid, "ok", result.items, f"items={len(result.items)}", result.http_status
        except asyncio.TimeoutError:
            return sid, "failed", [], f"timeout > {src_timeout_s + 1.0:.0f}s", None
        except FetchError as exc:
            return sid, "failed", [], str(exc), exc.status_code
        except Exception as exc:  # noqa: BLE001 — 소스 하나의 장애가 전체를 막지 않는다
            return sid, "failed", [], f"{type(exc).__name__}: {exc}", None

    outcomes = await asyncio.gather(*[_one(s) for s in sources])
    for sid, status, its, msg, http_status in outcomes:
        if status == "skipped":
            stats["skipped"] += 1
            log.info("skip %s: %s", sid, msg)
        elif status == "ok":
            stats["ok"] += 1
            items.extend(its)
            alert = breaker.record_success(sid, http_status)
            if alert:
                alerts.append(alert)
        else:
            stats["failed"] += 1
            stats["errors"].append({"source": sid, "error": msg[:200]})
            log.warning("fetch failed %s: %s", sid, msg)
            alert = breaker.record_failure(sid, msg, http_status)
            if alert:
                alerts.append(alert)
    etag_store.save()
    return items, alerts, stats


# ---------------------------------------------------------------------------
# pending 재처리 (v3.1 멱등성 & 재시도 큐)
# ---------------------------------------------------------------------------

async def retry_pending_rows(rows: list[dict[str, Any]], publisher: Publisher,
                             summarizer: Summarizer, now: datetime,
                             source_types: dict[str, str] | None = None) -> dict[str, int]:
    if not rows:
        return {"retried": 0, "recovered": 0}
    source_types = source_types or {}
    entries = []
    for idx, row in enumerate(rows):
        try:
            s = json.loads(row.get("summary_json") or "{}")
        except ValueError:
            s = {}
        content = "\n".join([str(row.get("title_orig") or ""), " ".join(s.get("summary_3lines") or [])])
        entries.append((
            idx, str(row.get("source_name") or ""), str(row.get("title_orig") or ""),
            str(row.get("url") or ""), str(row.get("published_at") or ""), content,
            normalize_category(row.get("category") or "cases"),
            str(row.get("source_id") or ""),
            source_types.get(str(row.get("source_id") or ""), ""),
        ))
    results = await summarizer.summarize(entries)
    recovered = 0
    for idx, row in enumerate(rows):
        summary = results.get(idx)
        if not summary:
            continue
        status = summary.pop("_status", "done")
        summary.pop("snippets", None)
        if status != "done":
            continue
        content = entries[idx][5]
        snippets = extract_and_verify(content)
        tags = summary.get("tags") or []
        row_source_id = str(row.get("source_id") or "")
        guarded_category = enforce_youtube_guard(
            summary.get("category") or row.get("category"),
            url=row.get("url"), source_category=row.get("category") or "",
            source_id=row_source_id, source_type=source_types.get(row_source_id, ""),
            title=f"{row.get('title_orig') or ''} {summary.get('title_ko') or ''}", tags=tags,
        )
        text = " ".join([str(row.get("title_orig") or ""), " ".join(tags)])
        score, _ = compute_score(
            source_weight=_tier_weight(row.get("source_tier")),
            published_at=str(row.get("published_at") or ""),
            text=text,
            utility_score=summary.get("utility_score"),
            hype_score=summary.get("hype_score"),
            votes=int(row.get("votes") or 0),
            now=now,
        )
        await publisher.update_article_summary({
            "id": row["id"],
            "title_ko": summary.get("title_ko") or row.get("title_ko"),
            "summary_json": json.dumps({
                "summary_3lines": summary.get("summary_3lines") or [],
                "why_it_matters": summary.get("why_it_matters") or "",
                "action_tip": summary.get("action_tip") or "",
            }, ensure_ascii=False),
            "category": guarded_category,
            "difficulty": summary.get("difficulty") or "실전",
            "tags_json": json.dumps(tags, ensure_ascii=False),
            "summary_status": "done",
            "utility_score": int(summary.get("utility_score") or 5),
            "hype_score": int(summary.get("hype_score") or 4),
            "pricing_tier": summary.get("pricing_tier") or "freemium",
            "is_breaking": 1 if summary.get("is_breaking") else 0,
            "extracted_snippets_json": json.dumps(snippets.to_dict(), ensure_ascii=False),
            "score": score,
        })
        recovered += 1
    return {"retried": len(rows), "recovered": recovered}


# ---------------------------------------------------------------------------
# 메인 파이프라인
# ---------------------------------------------------------------------------

async def run(args: argparse.Namespace) -> dict[str, Any]:
    t0 = time.perf_counter()
    _load_dotenv()
    now = datetime.now(timezone.utc)
    started_iso = _iso(now)
    dry = bool(args.dry_run)
    min_published_date = resolve_min_published_date(args)

    config = load_config()
    defaults = config.get("defaults") or {}
    yaml_sources: list[dict[str, Any]] = config["sources"]

    client: Any = None
    if not dry:
        if httpx is None:
            raise SystemExit("httpx 가 필요합니다: pip install -r scripts/requirements.txt")
        client = httpx.AsyncClient(
            timeout=httpx.Timeout(float(defaults.get("timeout_s", 8)), connect=4.0),
            follow_redirects=True,
            headers={"User-Agent": defaults.get("user_agent", "ai-vibe-news-bot/3.1")},
        )

    d1: Any
    if dry:
        d1 = LocalSqliteClient(SCHEMA_PATH)
        kv: Any = NoopKVClient()
        vectorize: Any = NoopVectorizeClient()
    else:
        cf_cfg = CloudflareConfig.from_env()
        d1 = D1Client(cf_cfg, client)
        kv = KVClient(cf_cfg, client)
        vectorize = VectorizeClient(cf_cfg, client)

    # -------- 동적 소스: D1 crawl_sources(enabled=1) 우선, 비어 있거나 --dry-run 이면 sources.yaml --------
    source_origin = "yaml"
    all_sources: list[dict[str, Any]] = yaml_sources
    if not dry:
        try:
            db_sources = await load_sources_from_d1(
                d1, yaml_sources, include_disabled=bool(args.include_disabled)
            )
        except Exception as exc:  # noqa: BLE001 — 테이블 미생성·조회 실패 시 yaml 폴백
            log.warning("crawl_sources load failed; fallback to sources.yaml: %s", exc)
            db_sources = []
        if db_sources:
            all_sources = db_sources
            source_origin = "d1"
    sources = [s for s in all_sources if s.get("enabled", True) or args.include_disabled]
    # source_id → source_type 매핑: 실제 YouTube 소스(youtube RSS) 판별을 파이프라인 끝까지 전달한다.
    source_type_by_id: dict[str, str] = {}
    for _src in all_sources:
        _is_yt_src = (
            str(_src.get("source_type") or "").strip().lower() == "youtube"
            or normalize_category(_src.get("category")) == "youtube"
            or "youtube.com/feeds/videos.xml" in str(_src.get("url") or "")
        )
        source_type_by_id[str(_src.get("id") or "")] = (
            "youtube" if _is_yt_src else str(_src.get("source_type") or _src.get("type") or "")
        )

    publisher = Publisher(d1, kv, vectorize, dry_run=dry)
    notifier = Notifier.from_env(client) if not dry else Notifier(None)
    etag_store = ETagStore(SCRIPTS_DIR / "state" / "etags.json")

    try:
        # -------- Circuit Breaker 상태 복원 --------
        health_rows = await publisher.load_source_health()
        breaker = CircuitBreaker(
            states={str(r["source_id"]): SourceHealth.from_row(r) for r in health_rows},
            failure_threshold=int(defaults.get("circuit_failure_threshold", 3)),
            cooldown_minutes=int(defaults.get("circuit_cooldown_minutes", 180)),
        )
        run_id = await publisher.start_run(started_iso, len(sources))

        # -------- 1) 수집 --------
        if dry:
            items = load_fixture_items()
            fetch_stats = {"ok": len({i.source_id for i in items}), "failed": 0, "skipped": 0, "errors": []}
            alerts: list[dict[str, Any]] = []
            for sid in sorted({i.source_id for i in items}):
                src = next((s for s in sources if s["id"] == sid), {"id": sid, "name": sid})
                breaker.register(src)
                breaker.record_success(sid, 200)
            # Circuit Breaker 동작 검증(로컬 SQLite 에만 기록): 3회 연속 실패 → OPEN 경보 1건
            demo_alert = None
            for _ in range(breaker.failure_threshold):
                demo_alert = breaker.record_failure("dryrun_broken_source", "simulated HTTP 503", 503)
            if demo_alert:
                alerts.append(demo_alert)
        else:
            items, alerts, fetch_stats = await fetch_all(sources, client, etag_store, breaker, defaults)
            if alerts:
                await notifier.send_events(alerts)

        # -------- 1.5) 서비스 시작일 이전 옛날 기사 제외 (MIN_PUBLISHED_DATE) --------
        items, items_older_skipped = filter_items_since(items, min_published_date)
        if items_older_skipped:
            log.info("filtered %d items published before %s (KST)", items_older_skipped, min_published_date)
        # 각 수집 항목에 소스 타입(youtube 등)을 실어 적재 단계 하드 가드까지 전달한다.
        for _item in items:
            _item.source_type = source_type_by_id.get(str(_item.source_id), "")

        # -------- 2) 중복 제거 & 클러스터링 --------
        all_clusters: list[Cluster] = dedup_and_cluster(items)
        ranked = sorted(all_clusters, key=lambda c: score_cluster(c, None, now)[0], reverse=True)
        # 이미 발행된 클러스터(URL 해시)는 상한(max_articles) 계산 전에 제외한다.
        # 발행분이 상한을 차지하면 새 기사·새 YouTube 영상이 밀려나 적재될 자리가 사라진다.
        existing_hashes = await publisher.existing_url_hashes([c.url_hash for c in ranked])
        new_ranked = [c for c in ranked if c.url_hash not in existing_hashes]
        already_published = len(ranked) - len(new_ranked)
        # 유튜브 클러스터는 별도 상한(youtube_max_articles, 기본 20)으로 먼저 선별한 뒤
        # 남은 자리를 일반 클러스터로 채운다 — 일반 뉴스 상위권에 밀려 유튜브 탭이 비지 않도록.
        max_articles = max(0, int(args.max_articles))
        yt_max = max(0, int(getattr(args, "youtube_max_articles", 0) or os.getenv("YOUTUBE_MAX_ARTICLES") or 20))
        yt_new = [c for c in new_ranked if normalize_category(c.representative.category) == "youtube"]
        other_new = [c for c in new_ranked if normalize_category(c.representative.category) != "youtube"]
        picked = yt_new[:yt_max] + other_new[: max(0, max_articles - min(len(yt_new), yt_max))]
        picked_hashes = {c.url_hash for c in picked}
        selected = [c for c in new_ranked if c.url_hash in picked_hashes]

        # -------- 3) 본문 추출(메모리) + 4) LLM 요약 --------
        extractor = Extractor()
        await extractor.enrich_items([c.representative for c in selected], client, dry_run=dry)

        pending_before = await publisher.pending_articles(limit=80)
        summarizer = Summarizer.from_env(client, dry_run=dry)
        entries = [
            (i, c.representative.source_name, c.representative.title, c.representative.url,
             c.representative.published_at, c.representative.content, c.representative.category,
             c.representative.source_id, c.representative.source_type or source_type_by_id.get(str(c.representative.source_id), ""))
            for i, c in enumerate(selected)
        ]
        summaries = await summarizer.summarize(entries) if entries else {}

        payloads: list[dict[str, Any]] = []
        snippet_stats: dict[str, Any] = {"verified_total": 0, "rejected_total": 0, "rejected": []}
        score_samples: list[dict[str, Any]] = []
        summarized_done = 0
        pending_new = 0
        for i, cluster in enumerate(selected):
            rep = cluster.representative
            summary = summaries.get(i)
            if summary is None:
                fallback = fallback_summary(ArticleInput(
                    i, rep.source_name, rep.title, rep.url, rep.published_at, rep.content, rep.category,
                    rep.source_id, source_type_by_id.get(str(rep.source_id), ""),
                ))
                fallback["_status"] = "pending"
                summary = fallback
            status = str(summary.pop("_status", "done"))
            # ⑤ Slopsquatting 가드레일: 규칙 기반 + LLM 제안 모두 원문 Exact/Regex 교차 검증
            rule_verified = extract_and_verify(rep.content)
            llm_verified = verify_llm_snippets(summary.get("snippets") or {}, rep.content)
            merged = merge_snippets(rule_verified, llm_verified)
            snippet_stats["verified_total"] += merged.count()
            snippet_stats["rejected_total"] += len(merged.rejected)
            snippet_stats["rejected"].extend(merged.rejected)
            score, parts = score_cluster(cluster, summary, now)
            payload = build_article_payload(
                cluster=cluster, summary=summary, snippets=merged, score=score,
                week_key=week_key_for(rep.published_at), summary_status=status,
            )
            payloads.append(payload)
            if status == "done":
                summarized_done += 1
            else:
                pending_new += 1
            if len(score_samples) < 3:
                score_samples.append({
                    "title_orig": payload["title_orig"], "source": payload["source_name"],
                    "score": score, "score_parts": parts,
                    "snippets": merged.to_dict(), "rejected_snippets": merged.rejected,
                })

        inserted = await publisher.insert_articles(payloads) if payloads else 0

        # -------- pending 재처리 (이번 실행에서 새로 생긴 pending 제외) --------
        pending_retry = await retry_pending_rows(pending_before, publisher, summarizer, now, source_type_by_id)

        # -------- 6) 배치 임베딩 + Vectorize upsert (Neurons 보존) --------
        embed_stats: dict[str, Any] = {"embedded": 0, "vectors_upserted": 0, "skipped": False, "error": None}
        vector_ready = [p for p in payloads if p["summary_status"] == "done"]
        if dry:
            embed_stats["skipped"] = True
        elif vector_ready:
            try:
                dim_env = os.getenv("VECTOR_DIM")
                embedder = build_embedder(client, dim_override=int(dim_env) if dim_env else None)
                texts, ids = [], []
                for p in vector_ready:
                    s = json.loads(p["summary_json"])
                    tags = json.loads(p["tags_json"])
                    texts.append(article_embedding_text(p["title_orig"], p["title_ko"], s, tags))
                    ids.append(p["id"])
                vectors_raw = await embedder.embed_documents(texts)
                vectors = []
                for p, values in zip(vector_ready, vectors_raw):
                    try:
                        ts = int(datetime.fromisoformat(p["published_at"].replace("Z", "+00:00")).timestamp())
                    except (ValueError, AttributeError):
                        ts = int(now.timestamp())
                    vectors.append({
                        "id": p["id"], "values": values,
                        "metadata": {
                            "category": p["category"], "pricing_tier": p["pricing_tier"],
                            "source_tier": p["source_tier"], "published_at_ts": ts, "score": p["score"],
                        },
                    })
                upserted = await publisher.upsert_vectors(vectors)
                embed_stats["embedded"] = len(vectors_raw)
                embed_stats["vectors_upserted"] = upserted
                await publisher.mark_embedding([p["id"] for p in vector_ready], "done")
            except Exception as exc:  # noqa: BLE001 — 임베딩 실패는 배치를 멈추지 않는다
                embed_stats["error"] = f"{type(exc).__name__}: {exc}"
                log.warning("embedding/vectorize failed: %s", embed_stats["error"])
                with contextlib.suppress(Exception):
                    await publisher.mark_embedding([p["id"] for p in vector_ready], "failed")

        # -------- 7) 콜드 티어링 (90일 → R2) --------
        cold_stats: dict[str, Any] | None = None
        if args.cold_tier or args.weekly or (not dry and should_refresh_weekly(now)):
            try:
                archive = None if dry else R2Archive()
                cold_stats = await run_cold_tier(d1, None if dry else vectorize, archive, dry_run=dry)
            except Exception as exc:  # noqa: BLE001
                cold_stats = {"error": f"{type(exc).__name__}: {exc}"}

        # -------- 8) 속보 텔레그램 알림 (Web Push 발송은 2026-12-21 제거) --------
        breaking_cards = [row_to_card(p) for p in payloads if int(p.get("is_breaking") or 0) == 1 or float(p.get("score") or 0) >= 90]
        push_stats: dict[str, Any] = {"disabled": True, "reason": "web push removed"}
        if not dry and breaking_cards:
            try:
                await notifier.send(format_breaking_alert(breaking_cards))
            except Exception as exc:  # noqa: BLE001
                push_stats = {"disabled": True, "error": f"{type(exc).__name__}: {exc}"}

        # -------- 9) 실행 기록 + source_health 저장 --------
        finished_iso = _iso(datetime.now(timezone.utc))
        if fetch_stats["failed"] == 0:
            status = "ok"
        elif fetch_stats["ok"] > 0:
            status = "partial"
        else:
            status = "failed"
        await publisher.finish_run(run_id, {
            "finished_at": finished_iso, "status": status,
            "sources_ok": fetch_stats["ok"], "sources_failed": fetch_stats["failed"],
            "sources_skipped": fetch_stats["skipped"], "items_fetched": len(items),
            "items_new": inserted, "items_summarized": summarized_done,
            "items_pending": pending_new + (pending_retry["retried"] - pending_retry["recovered"]),
            "vectors_upserted": embed_stats["vectors_upserted"],
            "notes": json.dumps({"errors": fetch_stats["errors"][:5], "embed_error": embed_stats["error"]}, ensure_ascii=False)[:1000],
        })
        await publisher.save_source_health([s.to_row() for s in breaker.states.values()])

        if not dry and status == "failed":
            await notifier.send("🚨 ai-vibe-news 크롤러 전체 실패: 모든 소스에서 기사를 가져오지 못했습니다. /api/health 를 확인하세요.")

        # -------- 10) KV 핫 캐시 (일 5회 배치 × 4키 = 20쓰기/일) --------
        top5 = await publisher.fetch_top5()
        # 첫 화면에서 30개 이상을 바로 읽을 수 있도록 핫 캐시에 60건을 담는다(API limit 최대 100).
        # 기본 정렬이 최신순(latest)이므로 home_page1 도 published_at DESC 최신순으로 저장한다(today_top5 는 score DESC 유지).
        home_page1 = await publisher.fetch_cards("latest", 60)
        dates_index = await publisher.fetch_date_counts()
        count_rows = await d1.query("SELECT COUNT(*) AS c FROM articles")
        total_articles = int(count_rows[0]["c"]) if count_rows else 0
        meta = {
            "generated_at": finished_iso,
            "total_articles": total_articles,
            "week_key": week_key_for(finished_iso),
            "last_run": {
                "status": status, "finished_at": finished_iso, "sources_ok": fetch_stats["ok"],
                "sources_failed": fetch_stats["failed"], "sources_skipped": fetch_stats["skipped"],
                "items_new": inserted, "items_summarized": summarized_done,
            },
            "sources_open": [s.source_id for s in breaker.open_sources()],
        }
        kv_writes = await publisher.write_hot_cache(top5, home_page1, meta, dates_index=dates_index)

        # -------- 11) 로컬 SQLite 스모크 검증(FTS5 트리거 결과 확인) --------
        fts_check: dict[str, Any] = {}
        try:
            rows = await d1.query("SELECT COUNT(*) AS c FROM articles_fts WHERE articles_fts MATCH ?", ['"vibe"*'])
            fts_check["fts_match_vibe_prefix"] = int(rows[0]["c"])
            rows2 = await d1.query("SELECT COUNT(*) AS c FROM articles_fts")
            fts_check["fts_total_rows"] = int(rows2[0]["c"])
            rows3 = await d1.query("SELECT COUNT(*) AS c FROM articles")
            fts_check["articles_total_rows"] = int(rows3[0]["c"])
        except Exception as exc:  # noqa: BLE001
            fts_check["error"] = f"{type(exc).__name__}: {exc}"

        elapsed_ms = int((time.perf_counter() - t0) * 1000)
        report = {
            "mode": "dry-run" if dry else "production",
            "generated_at": finished_iso,
            "elapsed_ms": elapsed_ms,
            "sources_origin": source_origin,
            "sources_configured": len(sources),
            "fetch": fetch_stats,
            "circuit": {
                "threshold": breaker.failure_threshold,
                "open_sources": [s.source_id for s in breaker.open_sources()],
                "alerts": [a.get("message") for a in alerts],
            },
            "items_fetched": len(items),
            "min_published_date": min_published_date,
            "items_older_skipped": items_older_skipped,
            "clusters_before_limit": len(all_clusters),
            "clusters_selected": len(selected) + already_published,
            "clusters_new_selected": len(selected),
            "youtube_clusters_selected": sum(1 for c in selected if normalize_category(c.representative.category) == "youtube"),
            "already_published_skipped": already_published,
            "articles_inserted": inserted,
            "summaries_done": summarized_done,
            "summaries_pending": pending_new,
            "summarizer": {
                "providers": [p.name for p in summarizer.providers],
                "failures": summarizer.failures[:5],
            },
            "pending_retry": pending_retry,
            "snippet_guardrail": {
                "verified_total": snippet_stats["verified_total"],
                "rejected_total": snippet_stats["rejected_total"],
                "rejected_sample": snippet_stats["rejected"][:8],
            },
            "score_samples": score_samples,
            "embedding": embed_stats,
            "cold_tier": cold_stats,
            "push": push_stats,
            "kv_hot_cache": {"keys_written": kv_writes, "store_keys": sorted(getattr(kv, "store", {}).keys()) if dry else KV_HOT_KEYS_HINT},
            "dates_index": {"dates": len(dates_index), "today": dates_index[0]["date"] if dates_index else None},
            "run_status": status,
            "sqlite_checks": fts_check,
            "report_samples": [row_to_card(p)["title_ko"] for p in payloads[:5]],
        }
        return report
    finally:
        if dry:
            with contextlib.suppress(Exception):
                d1.close()
        elif client is not None:
            await client.aclose()


KV_HOT_KEYS_HINT = ["dates_index", "home_page1", "latest_meta", "today_top5"]


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="ai-vibe-news v3.1 pipeline")
    parser.add_argument("--dry-run", action="store_true", help="네트워크/Cloudflare 없이 로컬 SQLite 로 스모크 테스트")
    parser.add_argument("--max-articles", type=int, default=80, help="한 실행에서 요약·적재할 최대 클러스터 수 (기본 80)")
    parser.add_argument("--youtube-max-articles", dest="youtube_max_articles", type=int, default=None,
                        help="한 실행에서 우선 선별할 최대 유튜브 클러스터 수 (기본: 환경변수 YOUTUBE_MAX_ARTICLES 또는 20)")
    parser.add_argument("--weekly", action="store_true", help="주간 콜드 티어링 강제 실행 (--cold-tier 와 동일)")
    parser.add_argument("--cold-tier", action="store_true", help="90일 콜드 티어링 강제 실행")
    parser.add_argument("--no-push", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--push-now", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--include-disabled", action="store_true", help="sources.yaml 에서 enabled:false 인 소스도 수집")
    parser.add_argument("--min-published-date", dest="min_published_date", default=None,
                        help="이 KST 날짜(YYYY-MM-DD) 이전 published_at 기사는 제외 (기본: 환경변수 MIN_PUBLISHED_DATE 또는 2026-12-21)")
    parser.add_argument("--verbose", action="store_true")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    logging.basicConfig(
        level=logging.INFO if args.verbose else logging.WARNING,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    try:
        report = asyncio.run(run(args))
    except Exception as exc:  # noqa: BLE001
        log.error("pipeline failed: %s: %s", type(exc).__name__, exc)
        print(json.dumps({"mode": "dry-run" if args.dry_run else "production", "error": f"{type(exc).__name__}: {exc}"},
                         ensure_ascii=False, indent=2))
        return 1
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
