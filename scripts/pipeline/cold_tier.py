"""콜드 티어링 (v3.1 하드닝 ④) — 90일 초과 기사를 R2 로 아카이브 후 D1 정리.

흐름:
  1. D1 에서 published_at < (now - 90일) 기사를 월별로 조회.
  2. R2 의 archive/YYYY-MM.json.gz 를 읽어 기존 아카이브와 id 기준 병합.
  3. gzip JSON 으로 R2 에 업로드(성공 확인 후에만 다음 단계).
  4. D1 에서 해당 기사 DELETE (articles_ad 트리거가 articles_fts 도 정리,
     vote_ledger 는 ON DELETE CASCADE).
  5. Vectorize 에서 delete_by_ids 로 벡터 제거.

R2 는 S3 호환 API(boto3)로 접근하며 자격증명은 환경변수에서만 읽는다:
  R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, CLOUDFLARE_ACCOUNT_ID, R2_BUCKET_NAME(기본 ai-vibe-news-archive)
"""
from __future__ import annotations

import asyncio
import gzip
import io
import json
import os
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any

try:
    import boto3  # type: ignore
    from botocore.config import Config as BotoConfig  # type: ignore
except ImportError:  # pragma: no cover
    boto3 = None  # type: ignore
    BotoConfig = None  # type: ignore

try:
    import httpx  # type: ignore
except ImportError:  # pragma: no cover
    httpx = None  # type: ignore

DEFAULT_RETENTION_DAYS = 90
DEFAULT_BUCKET = "ai-vibe-news-archive"
FETCH_BATCH = 200
DELETE_BATCH = 50
PREFIX = "archive"


class ArchiveError(Exception):
    pass


class R2Archive:
    """R2 월별 gzip JSON 아카이브 읽기/쓰기."""

    def __init__(self, bucket: str | None = None, client: Any = None):
        if client is not None:
            self.client = client
            self.bucket = bucket or DEFAULT_BUCKET
            return
        if boto3 is None:
            raise ArchiveError("boto3 가 설치되어 있지 않습니다 (scripts/requirements.txt 확인).")
        account_id = os.getenv("CLOUDFLARE_ACCOUNT_ID", "").strip()
        access_key = os.getenv("R2_ACCESS_KEY_ID", "").strip()
        secret_key = os.getenv("R2_SECRET_ACCESS_KEY", "").strip()
        if not account_id or not access_key or not secret_key:
            raise ArchiveError("R2 자격증명 누락: CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY")
        self.bucket = bucket or os.getenv("R2_BUCKET_NAME", DEFAULT_BUCKET).strip() or DEFAULT_BUCKET
        self.client = boto3.client(
            "s3",
            endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            region_name="auto",
            config=BotoConfig(signature_version="s3v4", retries={"max_attempts": 3, "mode": "standard"}),
        )

    def key_for_month(self, month: str) -> str:
        return f"{PREFIX}/{month}.json.gz"

    def _get_existing(self, month: str) -> list[dict[str, Any]]:
        key = self.key_for_month(month)
        try:
            obj = self.client.get_object(Bucket=self.bucket, Key=key)
            raw = obj["Body"].read()
            data = json.loads(gzip.decompress(raw).decode("utf-8"))
            return list(data.get("articles") or []) if isinstance(data, dict) else list(data)
        except Exception as exc:  # NoSuchKey 포함
            code = getattr(exc, "response", {}).get("Error", {}).get("Code", "")
            if code in ("NoSuchKey", "404", "NotFound"):
                return []
            raise ArchiveError(f"R2 읽기 실패({key}): {exc}") from exc

    def _put(self, month: str, articles: list[dict[str, Any]]) -> str:
        key = self.key_for_month(month)
        body = json.dumps({"month": month, "count": len(articles), "articles": articles},
                          ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        gz = gzip.compress(body, compresslevel=9)
        resp = self.client.put_object(Bucket=self.bucket, Key=key, Body=gz,
                                      ContentType="application/gzip", ContentEncoding="gzip")
        return str(resp.get("ETag", "")).strip('"')

    async def get_existing(self, month: str) -> list[dict[str, Any]]:
        return await asyncio.to_thread(self._get_existing, month)

    async def put(self, month: str, articles: list[dict[str, Any]]) -> str:
        return await asyncio.to_thread(self._put, month, articles)


def _row_to_archive(row: dict[str, Any]) -> dict[str, Any]:
    """D1 row 를 아카이브 JSON 레코드로 변환(원문 본문은 원래 저장하지 않는다)."""
    record = dict(row)
    for key in ("summary_json", "tags_json", "related_urls_json", "extracted_snippets_json"):
        if isinstance(record.get(key), str):
            try:
                record[key] = json.loads(record[key])
            except ValueError:
                pass
    return record


def _merge_by_id(existing: list[dict[str, Any]], new_records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    merged: dict[str, dict[str, Any]] = {}
    for rec in existing:
        if isinstance(rec, dict) and rec.get("id"):
            merged[str(rec["id"])] = rec
    for rec in new_records:
        merged[str(rec["id"])] = rec
    return sorted(merged.values(), key=lambda r: str(r.get("published_at") or ""))


async def archive_documents(rows: list[dict[str, Any]], archive: R2Archive) -> dict[str, int]:
    """월별로 묶어 R2 에 업로드하고 월별 건수를 반환."""
    by_month: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        month = str(row.get("published_at") or "")[:7] or "unknown"
        by_month[month].append(_row_to_archive(row))
    counts: dict[str, int] = {}
    for month, records in by_month.items():
        existing = await archive.get_existing(month)
        merged = _merge_by_id(existing, records)
        await archive.put(month, merged)
        counts[month] = len(records)
    return counts


async def run_cold_tier(
    d1: Any,
    vectorize: Any | None,
    archive: R2Archive | None,
    *,
    days: int = DEFAULT_RETENTION_DAYS,
    now: datetime | None = None,
    dry_run: bool = False,
    max_batches: int = 50,
) -> dict[str, Any]:
    """90일 초과 기사를 월별 R2 아카이브 후 D1/Vectorize 에서 삭제한다."""
    now = now or datetime.now(timezone.utc)
    cutoff = (now - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    stats: dict[str, Any] = {
        "cutoff": cutoff, "fetched": 0, "archived": 0, "deleted": 0,
        "vectors_deleted": 0, "months": {}, "dry_run": dry_run,
    }
    for _ in range(max_batches):
        rows = await d1.query(
            "SELECT * FROM articles WHERE published_at < ? ORDER BY published_at ASC LIMIT ?",
            [cutoff, FETCH_BATCH],
        )
        if not rows:
            break
        stats["fetched"] += len(rows)
        if dry_run or archive is None:
            # dry-run: 실제 업로드/삭제 없이 대상 건수만 집계
            for row in rows:
                month = str(row.get("published_at") or "")[:7] or "unknown"
                stats["months"][month] = stats["months"].get(month, 0) + 1
            stats["archived"] += len(rows)
            break
        month_counts = await archive_documents(rows, archive)
        for month, count in month_counts.items():
            stats["months"][month] = stats["months"].get(month, 0) + count
        stats["archived"] += len(rows)

        ids = [str(r["id"]) for r in rows]
        for start in range(0, len(ids), DELETE_BATCH):
            chunk = ids[start: start + DELETE_BATCH]
            placeholders = ", ".join(["?"] * len(chunk))
            await d1.execute(f"DELETE FROM articles WHERE id IN ({placeholders})", chunk)
            stats["deleted"] += len(chunk)
        if vectorize is not None and ids:
            try:
                await vectorize.delete_by_ids(ids)
                stats["vectors_deleted"] += len(ids)
            except Exception as exc:  # noqa: BLE001 — 벡터 정리는 실패해도 아카이브는 유지
                stats.setdefault("warnings", []).append(f"vectorize delete 실패: {exc}")
        if len(rows) < FETCH_BATCH:
            break
    return stats


async def _cli() -> int:
    import argparse
    import sys

    scripts_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)

    parser = argparse.ArgumentParser(description="ai-vibe-news 90일 콜드 티어링 (D1 → R2)")
    parser.add_argument("--dry-run", action="store_true", help="로컬 SQLite 로 대상만 집계")
    parser.add_argument("--days", type=int, default=DEFAULT_RETENTION_DAYS)
    args = parser.parse_args()

    if args.dry_run:
        from pipeline.publisher import LocalSqliteClient
        schema = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "db", "schema.sql")
        local = LocalSqliteClient(schema)
        result = await run_cold_tier(local, None, None, days=args.days, dry_run=True)
        print(json.dumps(result, ensure_ascii=False))
        local.close()
        return 0

    if httpx is None:
        raise SystemExit("httpx 가 필요합니다.")
    from pipeline.publisher import CloudflareConfig, D1Client, VectorizeClient

    cfg = CloudflareConfig.from_env()
    async with httpx.AsyncClient(timeout=60.0) as client:
        d1 = D1Client(cfg, client)
        vectorize = VectorizeClient(cfg, client)
        archive = R2Archive()
        result = await run_cold_tier(d1, vectorize, archive, days=args.days)
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(_cli()))
