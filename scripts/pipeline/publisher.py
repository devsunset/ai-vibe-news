"""Publisher — Cloudflare D1 / KV / Vectorize / R2 로 직접 적재 (v3.1 하드닝 ②⑥).

* GitHub 저장소에는 코드만 커밋한다. 수집 결과는 Git 커밋 없이 Cloudflare REST API
  로 직접 적재한다(publisher 는 Cloudflare HTTP API 만 사용, wrangler 불필요).
* D1 쓰기는 (a) 신규 기사 INSERT OR IGNORE 멱등 Upsert, (b) 상태 업데이트,
  (c) source_health / crawler_runs / radar 기록으로만 한정한다. 조회수 쓰기 없음.
* KV 는 배치가 끝날 때 핫 캐시 키 5개(today_top5, home_page1, tech_radar,
  latest_meta, dates_index)만 덮어쓴다 → 일 4회 배치 기준 KV 쓰기 20회(무료 한도 내).
* `dry_run=True` 이면 로컬 SQLite(:memory:)에 같은 스키마로 실제 SQL 을 실행해
  문법·트리거·제약을 검증한다.
"""
from __future__ import annotations

import asyncio
import json
import os
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Any

try:
    import httpx  # type: ignore
except ImportError:  # pragma: no cover
    httpx = None  # type: ignore

CF_API = "https://api.cloudflare.com/client/v4"

KV_HOT_KEYS = ("today_top5", "home_page1", "tech_radar", "latest_meta", "dates_index")
# 8종 카테고리 (표시 순서 = UI 탭 순서)
CATEGORY_KEYS = ("llm", "opensource", "coding", "agent", "infra", "local", "security", "cases")
# 과거 4~5종 카테고리(models/tools/mcp 등)와 별칭 → 8종 매핑
CATEGORY_ALIASES = {
    "models": "llm", "model": "llm",
    "tools": "coding", "tool": "coding", "ide": "coding", "devtools": "coding",
    "mcp": "agent", "agents": "agent", "agentic": "agent",
    "papers": "opensource", "paper": "opensource", "oss": "opensource",
    "open-source": "opensource", "open_source": "opensource",
    "hosting": "infra", "infrastructure": "infra",
    "local-ai": "local", "local_ai": "local", "localai": "local", "hardware": "local",
    "regulation": "security",
    "use-cases": "cases", "usecases": "cases", "use_cases": "cases", "case": "cases",
}
KV_TTL_SECONDS = 60 * 60 * 36  # 36시간 (배치가 6시간마다 갱신)


def normalize_category(value: Any, default: str = "cases") -> str:
    """과거 models/tools/mcp 등을 포함한 임의의 카테고리를 8종 카테고리로 정규화한다."""
    v = str(value or "").strip().lower()
    v = CATEGORY_ALIASES.get(v, v)
    return v if v in CATEGORY_KEYS else default


class CloudflareAPIError(Exception):
    def __init__(self, message: str, status_code: int | None = None):
        super().__init__(message)
        self.status_code = status_code


@dataclass
class CloudflareConfig:
    api_token: str = ""
    account_id: str = ""
    d1_database_id: str = ""
    kv_namespace_id: str = ""
    vectorize_index: str = "vibe-news-vec"

    @classmethod
    def from_env(cls) -> "CloudflareConfig":
        return cls(
            api_token=os.getenv("CLOUDFLARE_API_TOKEN", "").strip(),
            account_id=os.getenv("CLOUDFLARE_ACCOUNT_ID", "").strip(),
            d1_database_id=os.getenv("D1_DATABASE_ID", "").strip(),
            kv_namespace_id=os.getenv("KV_NAMESPACE_ID", "").strip(),
            vectorize_index=os.getenv("VECTORIZE_INDEX", "vibe-news-vec").strip() or "vibe-news-vec",
        )

    def require(self, *fields: str) -> None:
        missing = [f for f in fields if not getattr(self, f)]
        if missing:
            env_names = {
                "api_token": "CLOUDFLARE_API_TOKEN",
                "account_id": "CLOUDFLARE_ACCOUNT_ID",
                "d1_database_id": "D1_DATABASE_ID",
                "kv_namespace_id": "KV_NAMESPACE_ID",
                "vectorize_index": "VECTORIZE_INDEX",
            }
            raise CloudflareAPIError(
                "Cloudflare 설정 누락: " + ", ".join(env_names[m] for m in missing)
            )


# ---------------------------------------------------------------------------
# D1 REST 클라이언트
# ---------------------------------------------------------------------------

class D1Client:
    def __init__(self, cfg: CloudflareConfig, client: Any, timeout_s: float = 30.0, max_retries: int = 4):
        cfg.require("api_token", "account_id", "d1_database_id")
        self.cfg = cfg
        self.client = client
        self.timeout_s = timeout_s
        self.max_retries = max_retries
        self.url = f"{CF_API}/accounts/{cfg.account_id}/d1/database/{cfg.d1_database_id}/query"

    async def _post(self, sql: str, params: list[Any] | None = None) -> dict[str, Any]:
        payload = {"sql": sql, "params": [self._enc(p) for p in (params or [])]}
        headers = {"Authorization": f"Bearer {self.cfg.api_token}", "Content-Type": "application/json"}
        last_error: Exception | None = None
        for attempt in range(self.max_retries):
            try:
                resp = await self.client.post(self.url, json=payload, headers=headers, timeout=self.timeout_s)
                if resp.status_code in (429, 500, 502, 503, 504):
                    last_error = CloudflareAPIError(f"D1 HTTP {resp.status_code}: {resp.text[:200]}", resp.status_code)
                    await asyncio.sleep(1.5 * (2 ** attempt))
                    continue
                if resp.status_code >= 400:
                    raise CloudflareAPIError(f"D1 HTTP {resp.status_code}: {resp.text[:300]}", resp.status_code)
                data = resp.json()
                if not data.get("success"):
                    raise CloudflareAPIError(f"D1 오류: {json.dumps(data.get('errors'))[:300]}")
                result = data.get("result") or []
                if not result:
                    return {"results": [], "meta": {}}
                return result[0]
            except CloudflareAPIError as exc:
                if exc.status_code is None:
                    raise
                last_error = exc
            except Exception as exc:  # noqa: BLE001 — 네트워크 오류 재시도
                last_error = exc
                await asyncio.sleep(1.5 * (2 ** attempt))
        raise CloudflareAPIError(f"D1 요청 실패(재시도 초과): {last_error}")

    @staticmethod
    def _enc(value: Any) -> Any:
        if isinstance(value, bool):
            return 1 if value else 0
        if isinstance(value, (dict, list)):
            return json.dumps(value, ensure_ascii=False)
        return value

    async def query(self, sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
        res = await self._post(sql, params)
        return list(res.get("results") or [])

    async def execute(self, sql: str, params: list[Any] | None = None) -> dict[str, Any]:
        res = await self._post(sql, params)
        return dict(res.get("meta") or {})


class LocalSqliteClient:
    """dry-run 검증용 — D1Client 와 같은 인터페이스를 로컬 sqlite3 로 구현."""

    def __init__(self, schema_path: str | Path):
        self.conn = sqlite3.connect(":memory:")
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA foreign_keys = ON")
        schema_sql = Path(schema_path).read_text(encoding="utf-8")
        self.conn.executescript(schema_sql)
        self.conn.commit()

    @staticmethod
    def _enc(value: Any) -> Any:
        if isinstance(value, bool):
            return 1 if value else 0
        if isinstance(value, (dict, list)):
            return json.dumps(value, ensure_ascii=False)
        return value

    async def query(self, sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
        cur = self.conn.execute(sql, [self._enc(p) for p in (params or [])])
        rows = [dict(r) for r in cur.fetchall()]
        cur.close()
        return rows

    async def execute(self, sql: str, params: list[Any] | None = None) -> dict[str, Any]:
        cur = self.conn.execute(sql, [self._enc(p) for p in (params or [])])
        meta = {"changes": cur.rowcount if cur.rowcount is not None and cur.rowcount >= 0 else 0,
                "last_row_id": cur.lastrowid}
        self.conn.commit()
        cur.close()
        return meta

    def close(self) -> None:
        self.conn.close()


# ---------------------------------------------------------------------------
# KV / Vectorize REST 클라이언트
# ---------------------------------------------------------------------------

class KVClient:
    def __init__(self, cfg: CloudflareConfig, client: Any, timeout_s: float = 20.0):
        cfg.require("api_token", "account_id", "kv_namespace_id")
        self.cfg = cfg
        self.client = client
        self.timeout_s = timeout_s
        self.base = f"{CF_API}/accounts/{cfg.account_id}/storage/kv/namespaces/{cfg.kv_namespace_id}/values"
        self.writes = 0

    async def put_json(self, key: str, value: Any, expiration_ttl: int = KV_TTL_SECONDS) -> None:
        url = f"{self.base}/{key}"
        body = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        headers = {"Authorization": f"Bearer {self.cfg.api_token}", "Content-Type": "application/json"}
        last_error: Exception | None = None
        for attempt in range(3):
            try:
                resp = await self.client.put(url, params={"expiration_ttl": expiration_ttl}, content=body,
                                              headers=headers, timeout=self.timeout_s)
                if resp.status_code >= 500 or resp.status_code == 429:
                    last_error = CloudflareAPIError(f"KV HTTP {resp.status_code}", resp.status_code)
                    await asyncio.sleep(1.0 * (2 ** attempt))
                    continue
                if resp.status_code >= 400:
                    raise CloudflareAPIError(f"KV HTTP {resp.status_code}: {resp.text[:200]}", resp.status_code)
                self.writes += 1
                return
            except CloudflareAPIError as exc:
                if exc.status_code is None:
                    raise
                last_error = exc
            except Exception as exc:  # noqa: BLE001
                last_error = exc
                await asyncio.sleep(1.0 * (2 ** attempt))
        raise CloudflareAPIError(f"KV 쓰기 실패: {last_error}")


class VectorizeClient:
    def __init__(self, cfg: CloudflareConfig, client: Any, timeout_s: float = 30.0):
        cfg.require("api_token", "account_id", "vectorize_index")
        self.cfg = cfg
        self.client = client
        self.timeout_s = timeout_s
        self.base = f"{CF_API}/accounts/{cfg.account_id}/vectorize/v2/indexes/{cfg.vectorize_index}"
        self.upserted = 0

    async def upsert(self, vectors: list[dict[str, Any]], chunk_size: int = 200) -> int:
        headers = {"Authorization": f"Bearer {self.cfg.api_token}", "Content-Type": "application/x-ndjson"}
        total = 0
        for start in range(0, len(vectors), chunk_size):
            chunk = vectors[start: start + chunk_size]
            ndjson = "\n".join(json.dumps(v, ensure_ascii=False) for v in chunk)
            last_error: Exception | None = None
            for attempt in range(3):
                try:
                    resp = await self.client.post(f"{self.base}/upsert", content=ndjson,
                                                  headers=headers, timeout=self.timeout_s)
                    if resp.status_code in (429, 500, 502, 503, 504):
                        last_error = CloudflareAPIError(f"Vectorize HTTP {resp.status_code}", resp.status_code)
                        await asyncio.sleep(1.5 * (2 ** attempt))
                        continue
                    if resp.status_code >= 400:
                        raise CloudflareAPIError(f"Vectorize HTTP {resp.status_code}: {resp.text[:300]}", resp.status_code)
                    data = resp.json()
                    if not data.get("success"):
                        raise CloudflareAPIError(f"Vectorize 오류: {json.dumps(data.get('errors'))[:300]}")
                    total += len(chunk)
                    break
                except CloudflareAPIError as exc:
                    if exc.status_code is None:
                        raise
                    last_error = exc
                except Exception as exc:  # noqa: BLE001
                    last_error = exc
                    await asyncio.sleep(1.5 * (2 ** attempt))
            else:
                raise CloudflareAPIError(f"Vectorize upsert 실패: {last_error}")
        self.upserted += total
        return total

    async def delete_by_ids(self, ids: list[str]) -> None:
        if not ids:
            return
        headers = {"Authorization": f"Bearer {self.cfg.api_token}", "Content-Type": "application/json"}
        for start in range(0, len(ids), 500):
            resp = await self.client.post(f"{self.base}/delete_by_ids",
                                          json={"ids": ids[start: start + 500]},
                                          headers=headers, timeout=self.timeout_s)
            if resp.status_code >= 400:
                raise CloudflareAPIError(f"Vectorize delete HTTP {resp.status_code}: {resp.text[:200]}", resp.status_code)


class NoopKVClient:
    def __init__(self) -> None:
        self.store: dict[str, Any] = {}
        self.writes = 0

    async def put_json(self, key: str, value: Any, expiration_ttl: int = KV_TTL_SECONDS) -> None:
        self.store[key] = value
        self.writes += 1


class NoopVectorizeClient:
    def __init__(self) -> None:
        self.upserted = 0

    async def upsert(self, vectors: list[dict[str, Any]], chunk_size: int = 200) -> int:
        self.upserted += len(vectors)
        return len(vectors)

    async def delete_by_ids(self, ids: list[str]) -> None:
        return None


# ---------------------------------------------------------------------------
# 직렬화 / SQL 상수
# ---------------------------------------------------------------------------

ARTICLE_COLUMNS = [
    "id", "url_hash", "cluster_id", "title_ko", "title_orig", "summary_json", "category",
    "difficulty", "tags_json", "source_name", "source_id", "source_tier", "source_lang", "url",
    "related_urls_json", "score", "published_at", "summary_status", "utility_score", "hype_score",
    "pricing_tier", "is_breaking", "extracted_snippets_json", "week_key", "embedding_status",
    "raw_excerpt_hash",
]

INSERT_ARTICLE_SQL = (
    f"INSERT OR IGNORE INTO articles ({', '.join(ARTICLE_COLUMNS)}) "
    f"VALUES ({', '.join(['?'] * len(ARTICLE_COLUMNS))})"
)

UPDATE_SUMMARY_SQL = (
    "UPDATE articles SET title_ko = ?, summary_json = ?, category = ?, difficulty = ?, tags_json = ?, "
    "summary_status = ?, utility_score = ?, hype_score = ?, pricing_tier = ?, is_breaking = ?, "
    "extracted_snippets_json = ?, score = ? WHERE id = ?"
)

UPSERT_SOURCE_HEALTH_SQL = """
INSERT INTO source_health (
  source_id, source_name, last_success_at, last_attempt_at, last_http_status,
  consecutive_failures, circuit_state, opened_at, last_error, total_success, total_failure, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(source_id) DO UPDATE SET
  source_name = excluded.source_name,
  last_success_at = excluded.last_success_at,
  last_attempt_at = excluded.last_attempt_at,
  last_http_status = excluded.last_http_status,
  consecutive_failures = excluded.consecutive_failures,
  circuit_state = excluded.circuit_state,
  opened_at = excluded.opened_at,
  last_error = excluded.last_error,
  total_success = excluded.total_success,
  total_failure = excluded.total_failure,
  updated_at = excluded.updated_at
"""


def article_row(article: dict[str, Any]) -> list[Any]:
    return [article.get(col) for col in ARTICLE_COLUMNS]


def row_to_card(row: dict[str, Any]) -> dict[str, Any]:
    """D1 row → API/프론트 공통 기사 카드 JSON."""
    try:
        summary = json.loads(row.get("summary_json") or "{}")
    except ValueError:
        summary = {}
    try:
        tags = json.loads(row.get("tags_json") or "[]")
    except ValueError:
        tags = []
    try:
        related = json.loads(row.get("related_urls_json") or "[]")
    except ValueError:
        related = []
    try:
        snippets = json.loads(row.get("extracted_snippets_json") or "{}")
    except ValueError:
        snippets = {}
    return {
        "id": row.get("id"),
        "cluster_id": row.get("cluster_id"),
        "title_ko": row.get("title_ko"),
        "title_orig": row.get("title_orig"),
        "summary": {
            "summary_3lines": summary.get("summary_3lines") or [],
            "why_it_matters": summary.get("why_it_matters") or "",
            "action_tip": summary.get("action_tip") or "",
        },
        "category": normalize_category(row.get("category")),
        "difficulty": row.get("difficulty"),
        "tags": tags,
        "source": {
            "name": row.get("source_name"),
            "id": row.get("source_id"),
            "tier": row.get("source_tier"),
            "lang": row.get("source_lang"),
        },
        "url": row.get("url"),
        "related": related,
        "score": row.get("score"),
        "votes": row.get("votes"),
        "published_at": row.get("published_at"),
        "summary_status": row.get("summary_status"),
        "utility_score": row.get("utility_score"),
        "hype_score": row.get("hype_score"),
        "pricing_tier": row.get("pricing_tier"),
        "is_breaking": bool(row.get("is_breaking")),
        "snippets": snippets,
        "week_key": row.get("week_key"),
    }


# ---------------------------------------------------------------------------
# Publisher
# ---------------------------------------------------------------------------

class Publisher:
    def __init__(self, d1: Any, kv: Any = None, vectorize: Any = None, dry_run: bool = False):
        self.d1 = d1
        self.kv = kv or NoopKVClient()
        self.vectorize = vectorize or NoopVectorizeClient()
        self.dry_run = dry_run
        self.sql_log: list[str] = []

    # ---- source_health ----
    async def load_source_health(self) -> list[dict[str, Any]]:
        return await self.d1.query(
            "SELECT source_id, source_name, last_success_at, last_attempt_at, last_http_status, "
            "consecutive_failures, circuit_state, opened_at, last_error, total_success, total_failure, "
            "updated_at FROM source_health"
        )

    async def save_source_health(self, rows: list[dict[str, Any]]) -> None:
        for r in rows:
            await self.d1.execute(UPSERT_SOURCE_HEALTH_SQL, [
                r.get("source_id"), r.get("source_name") or r.get("source_id"), r.get("last_success_at"),
                r.get("last_attempt_at"), r.get("last_http_status"), int(r.get("consecutive_failures") or 0),
                r.get("circuit_state") or "CLOSED", r.get("opened_at"), r.get("last_error"),
                int(r.get("total_success") or 0), int(r.get("total_failure") or 0), r.get("updated_at"),
            ])

    # ---- articles ----
    async def existing_url_hashes(self, hashes: list[str]) -> set[str]:
        found: set[str] = set()
        for start in range(0, len(hashes), 50):
            chunk = hashes[start: start + 50]
            placeholders = ", ".join(["?"] * len(chunk))
            rows = await self.d1.query(
                f"SELECT url_hash FROM articles WHERE url_hash IN ({placeholders})", chunk
            )
            found.update(str(r["url_hash"]) for r in rows)
        return found

    async def insert_articles(self, articles: list[dict[str, Any]]) -> int:
        inserted = 0
        for art in articles:
            meta = await self.d1.execute(INSERT_ARTICLE_SQL, article_row(art))
            if int(meta.get("changes") or 0) > 0:
                inserted += 1
        return inserted

    async def update_article_summary(self, article: dict[str, Any]) -> None:
        await self.d1.execute(UPDATE_SUMMARY_SQL, [
            article["title_ko"], article["summary_json"], normalize_category(article.get("category")), article["difficulty"],
            article["tags_json"], article["summary_status"], article["utility_score"], article["hype_score"],
            article["pricing_tier"], article["is_breaking"], article["extracted_snippets_json"],
            article["score"], article["id"],
        ])

    async def pending_articles(self, limit: int = 40) -> list[dict[str, Any]]:
        return await self.d1.query(
            "SELECT * FROM articles WHERE summary_status = 'pending' ORDER BY created_at DESC LIMIT ?", [limit]
        )

    async def mark_embedding(self, ids: list[str], status: str) -> None:
        for art_id in ids:
            await self.d1.execute("UPDATE articles SET embedding_status = ? WHERE id = ?", [status, art_id])

    async def fetch_cards(self, sort: str = "latest", limit: int = 30) -> list[dict[str, Any]]:
        order = "published_at DESC, id DESC" if sort == "latest" else "score DESC, published_at DESC"
        rows = await self.d1.query(
            f"SELECT * FROM articles WHERE summary_status != 'pending' ORDER BY {order} LIMIT ?", [limit]
        )
        return [row_to_card(r) for r in rows]

    async def fetch_top5(self) -> list[dict[str, Any]]:
        rows = await self.d1.query(
            "SELECT * FROM articles WHERE summary_status != 'pending' ORDER BY score DESC, published_at DESC LIMIT 5"
        )
        return [row_to_card(r) for r in rows]

    async def fetch_date_counts(self) -> list[dict[str, Any]]:
        """KST 날짜 × 카테고리별 기사 건수 (dates_index KV 캐시 및 /api/dates 원본)."""
        rows = await self.d1.query(
            "SELECT substr(datetime(published_at, '+9 hours'), 1, 10) AS d, category, COUNT(*) AS n "
            "FROM articles WHERE summary_status != 'pending' "
            "GROUP BY d, category ORDER BY d DESC LIMIT 600"
        )
        by_date: dict[str, dict[str, Any]] = {}
        for row in rows:
            d = str(row.get("d") or "")
            if not d:
                continue
            entry = by_date.setdefault(d, {"date": d, "total": 0, "categories": {k: 0 for k in CATEGORY_KEYS}})
            cat = normalize_category(row.get("category"))
            n = int(row.get("n") or 0)
            entry["categories"][cat] += n
            entry["total"] += n
        return [by_date[d] for d in sorted(by_date.keys(), reverse=True)]

    # ---- crawler_runs ----
    async def start_run(self, started_at: str, sources_total: int) -> int | None:
        rows = await self.d1.query(
            "INSERT INTO crawler_runs (started_at, status, sources_total) VALUES (?, 'running', ?) RETURNING id",
            [started_at, sources_total],
        )
        if rows:
            return int(rows[0].get("id"))
        return None

    async def finish_run(self, run_id: int | None, fields: dict[str, Any]) -> None:
        if run_id is None:
            return
        await self.d1.execute(
            "UPDATE crawler_runs SET finished_at = ?, status = ?, sources_ok = ?, sources_failed = ?, "
            "sources_skipped = ?, items_fetched = ?, items_new = ?, items_summarized = ?, items_pending = ?, "
            "vectors_upserted = ?, notes = ? WHERE id = ?",
            [
                fields.get("finished_at"), fields.get("status", "ok"), int(fields.get("sources_ok") or 0),
                int(fields.get("sources_failed") or 0), int(fields.get("sources_skipped") or 0),
                int(fields.get("items_fetched") or 0), int(fields.get("items_new") or 0),
                int(fields.get("items_summarized") or 0), int(fields.get("items_pending") or 0),
                int(fields.get("vectors_upserted") or 0), fields.get("notes"),
                run_id,
            ],
        )

    # ---- radar / weekly digest ----
    async def upsert_radar(self, week_key: str, rows: list[dict[str, Any]]) -> None:
        for r in rows:
            await self.d1.execute(
                "INSERT INTO tech_radar (week_key, tool_name, ring, delta, reason, score, mention_count, url) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(week_key, tool_name) DO UPDATE SET ring = excluded.ring, delta = excluded.delta, "
                "reason = excluded.reason, score = excluded.score, mention_count = excluded.mention_count, "
                "url = excluded.url",
                [week_key, r["tool_name"], r["ring"], r.get("delta", "same"), r.get("reason", ""),
                 float(r.get("score", 0)), int(r.get("mention_count", 0)), r.get("url")],
            )

    async def fetch_radar(self, week_key: str) -> list[dict[str, Any]]:
        return await self.d1.query(
            "SELECT week_key, tool_name, ring, delta, reason, score, mention_count, url "
            "FROM tech_radar WHERE week_key = ? ORDER BY score DESC", [week_key]
        )

    async def latest_radar_week(self) -> str | None:
        rows = await self.d1.query("SELECT week_key FROM tech_radar ORDER BY week_key DESC LIMIT 1")
        return str(rows[0]["week_key"]) if rows else None

    async def upsert_weekly_digest(self, week_key: str, title: str, report_md: str, top_tools: list[Any]) -> None:
        await self.d1.execute(
            "INSERT INTO weekly_digests (week_key, title, report_md, top_tools_json) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(week_key) DO UPDATE SET title = excluded.title, report_md = excluded.report_md, "
            "top_tools_json = excluded.top_tools_json",
            [week_key, title, report_md, json.dumps(top_tools, ensure_ascii=False)],
        )

    # ---- KV hot cache (배치 전용) ----
    async def write_hot_cache(self, today_top5: list[dict[str, Any]], home_page1: list[dict[str, Any]],
                              radar: dict[str, Any], meta: dict[str, Any],
                              dates_index: list[dict[str, Any]] | None = None) -> int:
        payloads = {
            "today_top5": {"generated_at": meta.get("generated_at"), "items": today_top5},
            "home_page1": {"generated_at": meta.get("generated_at"), "items": home_page1},
            "tech_radar": radar,
            "latest_meta": meta,
            "dates_index": {"generated_at": meta.get("generated_at"), "dates": dates_index or []},
        }
        for key, value in payloads.items():
            await self.kv.put_json(key, value)
        return len(payloads)

    # ---- Vectorize ----
    async def upsert_vectors(self, vectors: list[dict[str, Any]]) -> int:
        return await self.vectorize.upsert(vectors)


def build_article_payload(
    *,
    cluster: Any,
    summary: dict[str, Any],
    snippets: Any,
    score: float,
    week_key: str,
    summary_status: str,
) -> dict[str, Any]:
    """Cluster + 요약 + 검증 스니펫 + 점수 → articles 테이블 row dict."""
    rep = cluster.representative
    summary_clean = {
        "summary_3lines": summary.get("summary_3lines") or [],
        "why_it_matters": summary.get("why_it_matters") or "",
        "action_tip": summary.get("action_tip") or "",
    }
    tags = summary.get("tags") or []
    return {
        "id": cluster.article_id,
        "url_hash": cluster.url_hash,
        "cluster_id": cluster.cluster_id,
        "title_ko": summary.get("title_ko") or rep.title,
        "title_orig": rep.title,
        "summary_json": json.dumps(summary_clean, ensure_ascii=False),
        "category": normalize_category(summary.get("category") or rep.category),
        "difficulty": summary.get("difficulty") or "실전",
        "tags_json": json.dumps(tags, ensure_ascii=False),
        "source_name": rep.source_name,
        "source_id": rep.source_id,
        "source_tier": rep.source_tier,
        "source_lang": rep.source_lang,
        "url": rep.url,
        "related_urls_json": json.dumps(cluster.related_payload(), ensure_ascii=False),
        "score": score,
        "published_at": rep.published_at,
        "summary_status": summary_status,
        "utility_score": int(summary.get("utility_score") or 5),
        "hype_score": int(summary.get("hype_score") or 4),
        "pricing_tier": summary.get("pricing_tier") or "freemium",
        "is_breaking": 1 if summary.get("is_breaking") else 0,
        "extracted_snippets_json": json.dumps(snippets.to_dict() if hasattr(snippets, "to_dict") else snippets,
                                               ensure_ascii=False),
        "week_key": week_key,
        "embedding_status": "pending",
        "raw_excerpt_hash": None,
    }
