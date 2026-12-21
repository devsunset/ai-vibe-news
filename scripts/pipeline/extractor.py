"""Agent 1 — Extractor + Slopsquatting 가드레일 (v3.1 하드닝 ⑤).

* 원문 본문은 trafilatura 로 **메모리에서만** 추출하고 최대 3,000자만 LLM 에 넘긴 뒤 폐기한다.
  (디스크·DB 에 원문을 저장하지 않는다 — 저작권 안전 + 저장소 비대화 방지)
* 프롬프트 인젝션 격리: 본문을 <article_content> XML 샌드박스로 감싸고 내부의
  태그 탈출 시퀀스를 무력화한다.
* AI Slopsquatting 방어: LLM 이 추출했거나 규칙 기반으로 뽑은 모든 CLI 명령어·
  패키지명·URL·저장소는 **원문 텍스트에 실제로 존재하는지 Exact/Regex 교차 검증**
  을 통과한 것만 카드에 노출한다. 통과하지 못한 항목은 rejected 로 기록하고 버린다.
"""
from __future__ import annotations

import asyncio
import json
import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlparse

from fetchers.base import clean_text, is_safe_public_url

try:  # 선택적 의존성 — 없으면 규칙 기반 HTML 제거로 폴백
    import trafilatura  # type: ignore
except ImportError:  # pragma: no cover
    trafilatura = None  # type: ignore

try:
    import httpx  # type: ignore
except ImportError:  # pragma: no cover
    httpx = None  # type: ignore

MAX_CONTENT_CHARS = 3000
MAX_HTML_BYTES = 600_000

_WS_RE = re.compile(r"\s+")
_ZERO_WIDTH_RE = re.compile(r"[\u200b-\u200f\u202a-\u202e\u2060\ufeff]")
_SCRIPT_STYLE_RE = re.compile(r"(?is)<(script|style|noscript|template)[^>]*>.*?</\1>")
_TAG_RE = re.compile(r"<[^>]+>")

# CLI 명령 패턴 — 알려진 도구/패키지 매니저로 시작하는 한 줄
_CLI_PATTERNS = [
    r"npx\s+[^\n`\"'<>]{1,160}",
    r"npm\s+(?:install|i|exec|create|init)\b[^\n`\"'<>]{0,160}",
    r"pnpm\s+(?:add|dlx|install|create)\b[^\n`\"'<>]{0,160}",
    r"bunx?\s+[^\n`\"'<>]{1,160}",
    r"uv\s+(?:pip\s+install|tool\s+install|run|add)\b[^\n`\"'<>]{0,160}",
    r"uvx\s+[^\n`\"'<>]{1,160}",
    r"pipx?\s+install\b[^\n`\"'<>]{0,160}",
    r"pip3?\s+install\b[^\n`\"'<>]{0,160}",
    r"brew\s+(?:install|tap)\b[^\n`\"'<>]{0,160}",
    r"docker\s+(?:run|pull|compose)\b[^\n`\"'<>]{0,160}",
    r"git\s+clone\s+[^\n`\"'<>]{1,200}",
    r"cargo\s+install\b[^\n`\"'<>]{0,160}",
    r"go\s+install\b[^\n`\"'<>]{0,160}",
    r"ollama\s+(?:run|pull)\b[^\n`\"'<>]{0,120}",
    r"wrangler\s+[^\n`\"'<>]{1,160}",
    r"gh\s+(?:repo\s+clone|extension\s+install)\b[^\n`\"'<>]{0,160}",
    r"(?:claude|codex|gemini)\s+(?:mcp|exec|chat|login|auth|run|init|config|edit|resume|--?[a-z][\w-]*)\b[^\n`\"'<>]{0,100}",
]
_CLI_RE = re.compile("|".join(f"(?:{p})" for p in _CLI_PATTERNS), re.IGNORECASE)
_URL_RE = re.compile(r"https?://[^\s\"'<>`)\]}]+")
_GITHUB_REPO_RE = re.compile(r"https?://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)")
_PIPE_TO_SHELL_RE = re.compile(r"\b(?:curl|wget)\b[^\n|]{0,160}\|\s*(?:sh|bash|zsh)\b", re.IGNORECASE)
_PACKAGE_MANAGER_RE = re.compile(
    r"\b(?:pip3?|uv\s+pip|uv\s+tool|uvx|pipx|npx|bunx?|npm\s+(?:install|i)|pnpm\s+add|brew|cargo|go)\s+"
    r"(?:(?:install|add|i)\s+)?(?:-g\s+|--global\s+|-U\s+)?([A-Za-z0-9@_./-]{2,80})",
    re.IGNORECASE,
)
_MCP_KEY_RE = re.compile(r'"mcpServers"\s*:\s*\{')


@dataclass
class SnippetSet:
    """원문 교차 검증을 통과한 스니펫만 담는다(카드에 노출되는 값)."""

    cli_commands: list[str] = field(default_factory=list)
    packages: list[str] = field(default_factory=list)
    urls: list[str] = field(default_factory=list)
    repos: list[str] = field(default_factory=list)
    config_snippets: list[str] = field(default_factory=list)
    rejected: list[dict[str, str]] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "cli_commands": self.cli_commands,
            "packages": self.packages,
            "urls": self.urls,
            "repos": self.repos,
            "config_snippets": self.config_snippets,
        }

    def count(self) -> int:
        return (len(self.cli_commands) + len(self.packages) + len(self.urls)
                + len(self.repos) + len(self.config_snippets))


def _normalize_ws(text: str) -> str:
    return _WS_RE.sub(" ", text).strip()


def sanitize_untrusted_text(text: str) -> str:
    """프롬프트 인젝션 완화: 제로폭 문자 제거 + XML 샌드박스 탈출 태그 무력화."""
    cleaned = _ZERO_WIDTH_RE.sub("", text or "")
    cleaned = re.sub(r"(?i)</?\s*article_content[^>]*>", " ", cleaned)
    cleaned = re.sub(r"(?i)</?\s*(system|assistant|user|instructions?)\s*>", " ", cleaned)
    return cleaned.strip()


def wrap_untrusted(text: str) -> str:
    """외부 콘텐츠를 <article_content> XML 샌드박스로 격리한다."""
    return f"<article_content>\n{sanitize_untrusted_text(text)}\n</article_content>"


def html_to_text(html: str) -> str:
    """trafilatura 가 없을 때를 위한 가벼운 본문 텍스트 추출 폴백."""
    stripped = _SCRIPT_STYLE_RE.sub(" ", html or "")
    stripped = re.sub(r"(?i)</(p|div|li|h[1-6]|br|tr)>", "\n", stripped)
    stripped = _TAG_RE.sub(" ", stripped)
    return clean_text(stripped)


def extract_main_text(html: str, url: str = "", max_chars: int = MAX_CONTENT_CHARS) -> str:
    """trafilatura 본문 추출(메모리 전용). 실패 시 HTML 태그 제거 폴백."""
    if not html:
        return ""
    text = ""
    if trafilatura is not None:
        try:
            text = trafilatura.extract(
                html,
                url=url or None,
                include_comments=False,
                include_tables=False,
                favor_precision=True,
                no_fallback=False,
            ) or ""
        except Exception:
            text = ""
    if not text:
        text = html_to_text(html)
    text = sanitize_untrusted_text(_normalize_ws(text))
    return text[:max_chars]


async def _fetch_html(url: str, client: Any) -> str:
    if not is_safe_public_url(url, resolve_dns=True):
        return ""
    try:
        resp = await client.get(
            url,
            headers={"Accept": "text/html,application/xhtml+xml", "Accept-Language": "en,ko;q=0.8"},
            follow_redirects=True,
        )
        if resp.status_code >= 400:
            return ""
        ctype = (resp.headers.get("content-type") or "").lower()
        if ctype and "html" not in ctype and "xml" not in ctype and "text" not in ctype:
            return ""
        return resp.text[:MAX_HTML_BYTES]
    except Exception:
        return ""


class Extractor:
    """기사마다 본문을 메모리에서 추출하고 규칙 기반 스니펫 후보를 만든다."""

    def __init__(self, concurrency: int = 5, max_chars: int = MAX_CONTENT_CHARS):
        self._sem = asyncio.Semaphore(concurrency)
        self.max_chars = max_chars

    async def enrich_items(self, items: list[Any], client: Any, dry_run: bool = False) -> None:
        """RawItem.content 가 비어 있으면 원문 HTML 을 가져와 본문을 채운다(메모리 전용)."""

        async def _one(item: Any) -> None:
            if getattr(item, "content", ""):
                item.content = sanitize_untrusted_text(item.content)[: self.max_chars]
                return
            if dry_run or client is None:
                item.content = sanitize_untrusted_text(item.excerpt or "")[: self.max_chars]
                return
            async with self._sem:
                html = await _fetch_html(item.url, client)
            body = extract_main_text(html, item.url, self.max_chars) if html else ""
            if len(body) < 120:  # 본문 추출 실패 → 피드 발췌 사용
                body = sanitize_untrusted_text(item.excerpt or "")
            item.content = body[: self.max_chars]

        await asyncio.gather(*[_one(it) for it in items], return_exceptions=True)


# ---------------------------------------------------------------------------
# 결정적 스니펫 추출 + Exact/Regex 교차 검증 (Slopsquatting 가드레일)
# ---------------------------------------------------------------------------

def _exact_exists(candidate: str, normalized_raw: str) -> bool:
    """Exact: 공백 정규화 후 부분 문자열 존재."""
    return bool(candidate) and _normalize_ws(candidate) in normalized_raw


def _regex_boundary_exists(candidate: str, normalized_raw: str) -> bool:
    """Regex: 토큰 경계까지 확인해 존재 여부를 교차 검증."""
    if not candidate:
        return False
    pattern = r"(?<![A-Za-z0-9_./@-])" + re.escape(_normalize_ws(candidate)) + r"(?![A-Za-z0-9_./@-])"
    return re.search(pattern, normalized_raw) is not None


_PACKAGE_SHAPE_RE = re.compile(r"^@?[A-Za-z0-9][A-Za-z0-9._/@-]{1,79}$")
_REPO_SHAPE_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_CLI_START_RE = re.compile(
    r"^(?:npx|npm|pnpm|bun|bunx|uv|uvx|pip3?|pipx|brew|docker|git|cargo|go|ollama|wrangler|gh|claude|codex|gemini|curl|wget)\b",
    re.IGNORECASE,
)


def _shape_ok(key: str, value: str) -> bool:
    """스니펫 종류별 최소 형태 검증 — 'npx' 처럼 토막난 문자열이 통과하지 않게 한다."""
    v = (value or "").strip()
    if key == "cli_commands":
        return bool(re.search(r"\s", v)) and bool(_CLI_START_RE.match(v))
    if key == "packages":
        return bool(_PACKAGE_SHAPE_RE.match(v)) and not v.startswith("-")
    if key == "repos":
        return bool(_REPO_SHAPE_RE.match(v))
    if key == "urls":
        return v.startswith(("http://", "https://"))
    if key == "config_snippets":
        return '"mcpServers"' in v
    return True


def verify_snippet(candidate: str, raw_text: str) -> bool:
    """Exact 또는 Regex(토큰 경계) 교차 검증 중 하나라도 통과해야 노출한다."""
    normalized_raw = _normalize_ws(sanitize_untrusted_text(raw_text))
    cand = _normalize_ws(sanitize_untrusted_text(candidate))
    if len(cand) < 2 or len(cand) > 400:
        return False
    return _exact_exists(cand, normalized_raw) or _regex_boundary_exists(cand, normalized_raw)


def extract_rule_based_candidates(text: str) -> dict[str, list[str]]:
    """본문에서 CLI 명령·패키지·URL·저장소·MCP 설정 후보를 규칙 기반으로 뽑는다."""
    text = sanitize_untrusted_text(text or "")
    commands: list[str] = []
    for match in _CLI_RE.finditer(text):
        cmd = _normalize_ws(match.group(0)).strip("`$ >")
        cmd = re.sub(r"[.,;]+$", "", cmd)
        if cmd and cmd not in commands:
            commands.append(cmd)
    for match in _PIPE_TO_SHELL_RE.finditer(text):
        cmd = _normalize_ws(match.group(0))
        if cmd not in commands:
            commands.append(cmd)

    packages: list[str] = []
    for cmd in commands:
        for pm in _PACKAGE_MANAGER_RE.finditer(cmd):
            pkg = pm.group(1).strip(".,;:)'\"`")
            if pkg and not pkg.startswith("-") and pkg not in packages:
                packages.append(pkg)

    urls: list[str] = []
    repos: list[str] = []
    for match in _URL_RE.finditer(text):
        url = match.group(0).rstrip(".,;:!?)\"'`]>")
        try:
            parsed = urlparse(url)
            if parsed.scheme in ("http", "https") and parsed.hostname and url not in urls:
                urls.append(url)
        except ValueError:
            continue
    for match in _GITHUB_REPO_RE.finditer(text):
        repo = match.group(1).rstrip(".,;:!?)\"'`]>")
        if repo.lower().endswith(".git"):
            repo = repo[:-4]
        if repo.count("/") == 1 and repo not in repos and len(repo) <= 120:
            repos.append(repo)

    configs: list[str] = []
    if _MCP_KEY_RE.search(text):
        # "mcpServers" 를 포함한 JSON 블록을 중괄호 균형으로 잘라낸다.
        start = text.rfind("{", 0, _MCP_KEY_RE.search(text).start())
        if start >= 0:
            depth = 0
            for idx in range(start, min(len(text), start + 1200)):
                if text[idx] == "{":
                    depth += 1
                elif text[idx] == "}":
                    depth -= 1
                    if depth == 0:
                        configs.append(text[start: idx + 1])
                        break

    return {
        "cli_commands": commands[:12],
        "packages": packages[:12],
        "urls": urls[:12],
        "repos": repos[:12],
        "config_snippets": configs[:2],
    }


def verify_candidates(candidates: dict[str, list[str]], raw_text: str) -> SnippetSet:
    """후보 전부를 원문과 교차 검증해 통과분만 SnippetSet 으로 반환."""
    result = SnippetSet()
    fields = ("cli_commands", "packages", "urls", "repos", "config_snippets")
    for key in fields:
        for cand in candidates.get(key, []) or []:
            if not isinstance(cand, str):
                continue
            if _shape_ok(key, cand) and verify_snippet(cand, raw_text):
                getattr(result, key).append(cand)
            else:
                result.rejected.append({"type": key, "value": cand[:200]})
    return result


def extract_and_verify(text: str) -> SnippetSet:
    """규칙 기반 후보 추출 → Exact/Regex 교차 검증."""
    return verify_candidates(extract_rule_based_candidates(text), text)


def verify_llm_snippets(llm_payload: dict[str, Any], raw_text: str) -> SnippetSet:
    """LLM 이 반환한 snippets(cli_commands/packages/urls)를 원문과 교차 검증한다.

    LLM 이 지어낸 패키지명(Slopsquatting)이나 URL 은 원문에 없으므로 여기서 전부 탈락한다.
    """
    candidates = {
        "cli_commands": list(llm_payload.get("cli_commands") or []),
        "packages": list(llm_payload.get("packages") or []),
        "urls": list(llm_payload.get("urls") or []),
        "repos": list(llm_payload.get("repos") or []),
        "config_snippets": list(llm_payload.get("config_snippets") or []),
    }
    return verify_candidates(candidates, raw_text)


def merge_snippets(primary: SnippetSet, secondary: SnippetSet) -> SnippetSet:
    """규칙 기반 + LLM 검증 통과분을 중복 없이 병합(둘 다 이미 검증 완료)."""
    merged = SnippetSet()
    for key in ("cli_commands", "packages", "urls", "repos", "config_snippets"):
        seen: list[str] = []
        for value in list(getattr(primary, key)) + list(getattr(secondary, key)):
            if value not in seen:
                seen.append(value)
        setattr(merged, key, seen[:12])
    merged.rejected = primary.rejected + secondary.rejected
    return merged


def snippet_set_from_json(raw_json: str | None) -> SnippetSet:
    """DB 에 저장된 extracted_snippets_json 을 SnippetSet 으로 복원."""
    if not raw_json:
        return SnippetSet()
    try:
        data = json.loads(raw_json)
    except ValueError:
        return SnippetSet()
    s = SnippetSet()
    for key in ("cli_commands", "packages", "urls", "repos", "config_snippets"):
        if isinstance(data.get(key), list):
            setattr(s, key, [str(x) for x in data[key]])
    return s
