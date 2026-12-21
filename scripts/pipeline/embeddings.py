"""배치 임베딩 (v3.1 하드닝 ③ — Workers AI Neurons 보존).

설계 메모(중요):
  v3.1 스펙은 "배치 = Gemini text-embedding-004(768차원), 질의 = Workers AI
  bge-m3(1024차원)"을 제안하지만, 두 모델은 차원과 임베딩 공간이 모두 달라
  같은 Vectorize 인덱스에서 벡터 유사도 비교가 성립하지 않는다.
  따라서 EMBEDDING_SPACE 하나로 배치·질의를 같은 공간에 묶는다.
    - "gemini-768"  (기본): 배치·질의 모두 Gemini text-embedding-004(768d).
                            Workers AI Neurons 를 전혀 소모하지 않는다.
    - "bge-m3-1024":       배치·질의 모두 Workers AI @cf/baai/bge-m3(1024d).
                            질의는 Functions 의 env.AI.run, 배치는 이 모듈의 REST 호출.
  Functions(functions/api/_lib/embed.js)의 동일한 EMBEDDING_SPACE 규칙과 반드시 일치해야 한다.
"""
from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any

try:
    import httpx  # type: ignore
except ImportError:  # pragma: no cover
    httpx = None  # type: ignore

GEMINI_EMBED_MODEL = "text-embedding-004"
GEMINI_EMBED_BATCH = 100
BGE_M3_MODEL = "@cf/baai/bge-m3"
GEMINI_DIM = 768
BGE_M3_DIM = 1024


class EmbeddingError(Exception):
    pass


@dataclass(frozen=True)
class SpaceConfig:
    space: str
    dim: int
    provider: str
    model: str


def resolve_space(space: str | None = None, dim_override: int | None = None) -> SpaceConfig:
    space = (space or os.getenv("EMBEDDING_SPACE") or "gemini-768").strip().lower()
    if space in ("bge-m3", "bge-m3-1024", "bge_m3"):
        cfg = SpaceConfig("bge-m3-1024", BGE_M3_DIM, "workers-ai", BGE_M3_MODEL)
    else:
        cfg = SpaceConfig("gemini-768", GEMINI_DIM, "gemini", GEMINI_EMBED_MODEL)
    if dim_override is not None and int(dim_override) != cfg.dim:
        raise EmbeddingError(
            f"VECTOR_DIM={dim_override} 이 EMBEDDING_SPACE={cfg.space} 의 차원 {cfg.dim} 과 다릅니다. "
            f"Vectorize 인덱스 차원과 EMBEDDING_SPACE 를 일치시키세요."
        )
    return cfg


class BaseEmbedder:
    def __init__(self, client: Any, cfg: SpaceConfig, timeout_s: float = 60.0):
        self.client = client
        self.cfg = cfg
        self.timeout_s = timeout_s

    async def embed_documents(self, texts: list[str]) -> list[list[float]]:  # pragma: no cover
        raise NotImplementedError

    def _check_dims(self, vectors: list[list[float]]) -> list[list[float]]:
        for vec in vectors:
            if len(vec) != self.cfg.dim:
                raise EmbeddingError(
                    f"임베딩 차원 불일치: {self.cfg.model} 반환 {len(vec)}차원 ≠ 설정 {self.cfg.dim}차원"
                )
        return vectors


class GeminiEmbedder(BaseEmbedder):
    async def embed_documents(self, texts: list[str], titles: list[str] | None = None) -> list[list[float]]:
        api_key = os.getenv("GEMINI_API_KEY", "").strip()
        if not api_key:
            raise EmbeddingError("GEMINI_API_KEY 가 없습니다.")
        out: list[list[float]] = []
        titles = titles or [""] * len(texts)
        for start in range(0, len(texts), GEMINI_EMBED_BATCH):
            chunk = texts[start: start + GEMINI_EMBED_BATCH]
            chunk_titles = titles[start: start + GEMINI_EMBED_BATCH]
            requests = []
            for text, title in zip(chunk, chunk_titles):
                req: dict[str, Any] = {
                    "model": f"models/{GEMINI_EMBED_MODEL}",
                    "content": {"parts": [{"text": (text or "")[:8000]}]},
                    "taskType": "RETRIEVAL_DOCUMENT",
                }
                if title:
                    req["title"] = title[:200]
                requests.append(req)
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_EMBED_MODEL}:batchEmbedContents"
            try:
                resp = await self.client.post(
                    url,
                    json={"requests": requests},
                    headers={"x-goog-api-key": api_key},
                    timeout=self.timeout_s,
                )
            except Exception as exc:  # noqa: BLE001
                raise EmbeddingError(f"Gemini 임베딩 요청 실패: {type(exc).__name__}: {exc}") from exc
            if resp.status_code >= 400:
                raise EmbeddingError(f"Gemini 임베딩 HTTP {resp.status_code}: {resp.text[:200]}")
            data = resp.json()
            embeddings = data.get("embeddings") or []
            if len(embeddings) != len(chunk):
                raise EmbeddingError(f"Gemini 임베딩 개수 불일치: {len(embeddings)} ≠ {len(chunk)}")
            for emb in embeddings:
                values = emb.get("values") or emb.get("embedding") or []
                if not values:
                    raise EmbeddingError("Gemini 임베딩 응답에 values 가 없습니다.")
                out.append([float(v) for v in values])
        return self._check_dims(out)


class WorkersAiEmbedder(BaseEmbedder):
    """배치는 GitHub Actions 에서 Cloudflare Workers AI REST 로 호출(질의는 Functions 바인딩)."""

    async def embed_documents(self, texts: list[str]) -> list[list[float]]:
        account_id = os.getenv("CLOUDFLARE_ACCOUNT_ID", "").strip()
        api_token = os.getenv("CLOUDFLARE_API_TOKEN", "").strip()
        if not account_id or not api_token:
            raise EmbeddingError("CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN 이 필요합니다.")
        url = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/run/{BGE_M3_MODEL}"
        out: list[list[float]] = []
        for start in range(0, len(texts), 50):
            chunk = [(t or "")[:6000] for t in texts[start: start + 50]]
            try:
                resp = await self.client.post(
                    url,
                    json={"text": chunk},
                    headers={"Authorization": f"Bearer {api_token}"},
                    timeout=self.timeout_s,
                )
            except Exception as exc:  # noqa: BLE001
                raise EmbeddingError(f"Workers AI 임베딩 요청 실패: {type(exc).__name__}: {exc}") from exc
            if resp.status_code >= 400:
                raise EmbeddingError(f"Workers AI 임베딩 HTTP {resp.status_code}: {resp.text[:200]}")
            data = resp.json()
            vectors = ((data.get("result") or {}).get("data")) or []
            if len(vectors) != len(chunk):
                raise EmbeddingError(f"Workers AI 임베딩 개수 불일치: {len(vectors)} ≠ {len(chunk)}")
            out.extend([[float(v) for v in vec] for vec in vectors])
        return self._check_dims(out)


def build_embedder(client: Any, space: str | None = None, dim_override: int | None = None) -> BaseEmbedder:
    cfg = resolve_space(space, dim_override)
    if cfg.provider == "workers-ai":
        return WorkersAiEmbedder(client, cfg)
    return GeminiEmbedder(client, cfg)


def article_embedding_text(title_orig: str, title_ko: str, summary: dict[str, Any], tags: list[str] | None = None) -> str:
    lines = [title_ko, title_orig]
    lines.extend(summary.get("summary_3lines") or [])
    if summary.get("why_it_matters"):
        lines.append(str(summary["why_it_matters"]))
    if tags:
        lines.append(" ".join(tags))
    return "\n".join(line for line in lines if line)[:6000]
