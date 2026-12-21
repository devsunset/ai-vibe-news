"""공통 Fetcher 자료구조 · HTTP 가드 · ETag 저장소.

v3.1 하드닝 포인트:
  * 소스별 타임아웃(기본 8s)은 main.py 의 asyncio.wait_for 와 httpx.Timeout 이중으로 건다.
  * ETag / Last-Modified 조건부 요청으로 GitHub Actions 대역폭·실행 시간을 줄인다.
  * 기사 본문은 메모리에서만 다룬다(디스크/DB 저장 금지).
  * 외부 URL 은 http(s) + 공인 호스트만 허용한다(SSRF 가드).
"""
from __future__ import annotations

import hashlib
import html
import ipaddress
import json
import re
import socket
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

try:  # 로컬 dry-run 환경에는 httpx 가 없을 수 있다.
    import httpx  # type: ignore
except ImportError:  # pragma: no cover
    httpx = None  # type: ignore

_HTML_TAG_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"\s+")
_BLOCKED_HOST_SUFFIXES = (".local", ".internal", ".localhost", ".home.arpa")


class FetchError(Exception):
    """소스 수집 실패(HTTP 상태·파싱 오류·타임아웃)를 나타낸다."""

    def __init__(self, message: str, status_code: int | None = None, retryable: bool = True):
        super().__init__(message)
        self.status_code = status_code
        self.retryable = retryable


@dataclass
class RawItem:
    source_id: str
    source_name: str
    source_tier: int
    source_weight: float
    source_lang: str
    category: str
    title: str
    url: str
    published_at: str
    excerpt: str = ""
    content: str = ""  # 메모리 전용(원문 본문, 절대 저장하지 않음)
    points: int = 0
    comments: int = 0
    extra: dict[str, Any] = field(default_factory=dict)
    # 소스 타입 메타(예: 'youtube') — main.py 가 source_id 기준으로 채워 youtube 하드 가드에 전달한다.
    source_type: str = ""

    def to_dict(self, include_content: bool = False) -> dict[str, Any]:
        d = asdict(self)
        if not include_content:
            d.pop("content", None)
        return d


@dataclass
class FetchResult:
    items: list[RawItem] = field(default_factory=list)
    http_status: int = 200
    not_modified: bool = False
    etag: str | None = None
    last_modified: str | None = None


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def to_iso8601(value: Any) -> str:
    """datetime / struct_time / 문자열을 ISO-8601 UTC(Z) 로 정규화."""
    if value is None:
        return now_utc().strftime("%Y-%m-%dT%H:%M:%SZ")
    if isinstance(value, datetime):
        dt = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(float(value), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if isinstance(value, (tuple, list)) and len(value) >= 6:
        try:
            return datetime(*value[:6], tzinfo=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        except (TypeError, ValueError):
            pass
    if isinstance(value, str) and value.strip():
        text = value.strip().replace("Z", "+00:00")
        try:
            dt = datetime.fromisoformat(text)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        except ValueError:
            pass
    return now_utc().strftime("%Y-%m-%dT%H:%M:%SZ")


def clean_text(value: Any, max_len: int | None = None) -> str:
    """HTML 엔티티/태그 제거, 공백 정리. 제어문자 제거(프롬프트 인젝션 완화 1단계)."""
    if value is None:
        return ""
    text = str(value)
    text = _HTML_TAG_RE.sub(" ", text)
    text = html.unescape(text)
    text = "".join(ch for ch in text if ch == "\n" or ch == "\t" or ord(ch) >= 32)
    text = _WS_RE.sub(" ", text).strip()
    if max_len is not None and len(text) > max_len:
        text = text[: max_len - 1].rstrip() + "…"
    return text


def strip_html(value: Any, max_len: int | None = None) -> str:
    """RSS summary 등에서 HTML 태그를 제거한 평문 발췌를 만든다."""
    if value is None:
        return ""
    text = str(value)
    text = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", text)
    text = _HTML_TAG_RE.sub(" ", text)
    text = html.unescape(text)
    return clean_text(text, max_len=max_len)


def is_safe_public_url(url: str, resolve_dns: bool = True) -> bool:
    """https/http 스킴 + 사설/로컬 호스트/리터럴 IP 사설대역 차단."""
    if not isinstance(url, str) or not url or len(url) > 2048:
        return False
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").lower().strip(".")
    if not host or "." not in host and host != "localhost" and ":" not in host:
        return False
    if host == "localhost" or host.endswith(_BLOCKED_HOST_SUFFIXES):
        return False
    # 리터럴 IP 는 사설/루프백/링크로컬/예약 대역 거부
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
        return not (ip.is_private or ip.is_loopback or ip.is_link_local
                    or ip.is_reserved or ip.is_multicast or ip.is_unspecified)
    except ValueError:
        pass
    if not resolve_dns:
        return True
    # DNS 로 풀리는 호스트가 사설 IP 인 경우도 차단(간단한 베스트에포트)
    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80),
                                   proto=socket.IPPROTO_TCP, flags=socket.AI_ADDRCONFIG)
        for info in infos:
            addr = info[4][0]
            ip = ipaddress.ip_address(addr.split("%")[0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_unspecified:
                return False
    except OSError:
        # DNS 실패는 fetch 단계에서 실패로 처리한다(여기서는 통과).
        return True
    return True


class ETagStore:
    """조건부 요청용 ETag/Last-Modified 캐시(JSON 파일, Git 에는 커밋하지 않음)."""

    def __init__(self, path: str | Path):
        self.path = Path(path)
        self._data: dict[str, dict[str, str]] = {}
        self.dirty = False
        self.load()

    def load(self) -> None:
        try:
            if self.path.exists():
                self._data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self._data = {}

    def get(self, url: str) -> dict[str, str]:
        entry = self._data.get(url)
        return dict(entry) if isinstance(entry, dict) else {}

    def set(self, url: str, etag: str | None, last_modified: str | None) -> None:
        entry = {}
        if etag:
            entry["etag"] = etag
        if last_modified:
            entry["last_modified"] = last_modified
        if entry:
            self._data[url] = entry
            self.dirty = True

    def save(self) -> None:
        if not self.dirty:
            return
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_text(json.dumps(self._data, ensure_ascii=False, indent=1), encoding="utf-8")
            self.dirty = False
        except OSError:
            pass


def conditional_headers(etag_entry: dict[str, str]) -> dict[str, str]:
    headers: dict[str, str] = {}
    if etag_entry.get("etag"):
        headers["If-None-Match"] = etag_entry["etag"]
    if etag_entry.get("last_modified"):
        headers["If-Modified-Since"] = etag_entry["last_modified"]
    return headers


def url_sha256(url: str) -> str:
    return hashlib.sha256(url.encode("utf-8")).hexdigest()


_ASCII_KEYWORD_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 .+_#/-]*$")
_KEYWORD_PATTERN_CACHE: dict[str, re.Pattern[str]] = {}


def keyword_pattern(keyword: str) -> re.Pattern[str]:
    """소스별 keyword_filter 키워드 하나를 정규식으로 바꾼다(캐시).

    * 영문/숫자로만 된 키워드(AI, GPT, MCP …)는 단어 경계로 매칭해
      'email' 속 'ai', 'ChatGPT' 속 'GPT' 같은 오탐을 막는다.
    * 한글 키워드(바이브, 클로드 …)는 부분 문자열로 매칭한다.
    """
    kw = str(keyword or "").strip()
    cached = _KEYWORD_PATTERN_CACHE.get(kw)
    if cached is not None:
        return cached
    if not kw:
        pattern = re.compile(r"(?!x)x")
    elif _ASCII_KEYWORD_RE.match(kw):
        pattern = re.compile(r"(?<![A-Za-z0-9])" + re.escape(kw) + r"(?![A-Za-z0-9])", re.IGNORECASE)
    else:
        pattern = re.compile(re.escape(kw), re.IGNORECASE)
    _KEYWORD_PATTERN_CACHE[kw] = pattern
    return pattern


def matches_keyword_filter(text: str, keywords: list[str] | tuple[str, ...] | None) -> bool:
    """keywords 가 비어 있으면 전체 통과, 하나라도 텍스트에 매칭되면 통과."""
    if not keywords:
        return True
    haystack = text or ""
    for kw in keywords:
        if kw and keyword_pattern(str(kw)).search(haystack):
            return True
    return False
