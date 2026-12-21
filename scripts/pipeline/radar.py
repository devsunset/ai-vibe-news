"""Agent 4 — 주간 기술 레이더(Tech Radar) & 주간 다이제스트 생성.

* 한 주간 기사의 제목·요약·태그에서 도구 언급을 집계해 4분면 레이더
  (adopt 도입 추천 / trial 테스트 추천 / assess 관망) 를 만든다.
* 직전 주차 레이더와 점수를 비교해 delta(up/down/new/same) 를 계산한다.
* 결과는 D1 tech_radar · weekly_digests 에 저장되고, KV tech_radar 핫 캐시로도 내보낸다.
"""
from __future__ import annotations

import json
import re
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any

from pipeline.dedup_cluster import week_key_for

# (표시 이름, [별칭...]) — 소문자 부분 문자열/단어 경계 매칭
# 참고: MCP 는 기사 카테고리가 아니라 레이더가 집계하는 도구 이름으로만 유지한다(카테고리는 tools 로 통합).
TOOL_CATALOG: list[tuple[str, list[str]]] = [
    ("Claude Code", ["claude code"]),
    ("OpenAI Codex", ["codex"]),
    ("Cursor", ["cursor"]),
    ("Windsurf", ["windsurf"]),
    ("Antigravity", ["antigravity"]),
    ("GitHub Copilot", ["github copilot", "copilot"]),
    ("Gemini CLI", ["gemini-cli", "gemini cli"]),
    ("Claude", ["claude"]),
    ("ChatGPT / OpenAI", ["chatgpt", "openai"]),
    ("Gemini", ["gemini"]),
    ("Llama", ["llama.cpp", "llama 3", "llama-3", "llama 4", "llama-4"]),
    ("Qwen", ["qwen"]),
    ("DeepSeek", ["deepseek"]),
    ("Mistral", ["mistral"]),
    ("Ollama", ["ollama"]),
    ("vLLM", ["vllm"]),
    ("Open WebUI", ["open webui", "open-webui"]),
    ("LangChain", ["langchain", "langgraph"]),
    ("MCP", ["model context protocol", "mcp"]),
    ("Aider", ["aider"]),
    ("Continue", ["continue.dev"]),
    ("OpenHands", ["openhands"]),
    ("Cline", ["cline"]),
    ("n8n", ["n8n"]),
    ("Cloudflare Workers", ["cloudflare workers", "workers ai"]),
    ("Cloudflare D1", ["cloudflare d1", "d1 database"]),
    ("Cloudflare Vectorize", ["vectorize"]),
    ("Supabase", ["supabase"]),
    ("Vercel", ["vercel"]),
    ("Hugging Face", ["hugging face", "huggingface"]),
    ("VS Code", ["vs code", "vscode"]),
    ("Zed", ["zed editor", "zed.dev"]),
    ("Docker", ["docker"]),
]

RING_LABELS = {"adopt": "도입 추천", "trial": "테스트 추천", "assess": "관망"}


def _alias_pattern(alias: str) -> re.Pattern[str]:
    escaped = re.escape(alias.lower())
    if alias.lower().isascii() and alias.lower()[0].isalnum():
        return re.compile(r"(?<![a-z0-9])" + escaped + r"(?![a-z0-9])")
    return re.compile(escaped)


_COMPILED = [(name, [_alias_pattern(a) for a in aliases]) for name, aliases in TOOL_CATALOG]


def detect_tools(text: str) -> list[str]:
    lowered = (text or "").lower()
    found: list[str] = []
    for name, patterns in _COMPILED:
        if any(p.search(lowered) for p in patterns):
            found.append(name)
    return found


def previous_week_key(week_key: str) -> str | None:
    match = re.match(r"^(\d{4})-W(\d{2})$", week_key or "")
    if not match:
        return None
    year, week = int(match.group(1)), int(match.group(2))
    try:
        monday = datetime.fromisocalendar(year, week, 1).replace(tzinfo=timezone.utc)
    except ValueError:
        return None
    return week_key_for((monday - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ"))


def _ring_for(mentions: int, avg_score: float) -> str:
    if mentions >= 5 or (mentions >= 3 and avg_score >= 65):
        return "adopt"
    if mentions >= 2 or avg_score >= 60:
        return "trial"
    return "assess"


def _row_text(row: dict[str, Any]) -> str:
    summary = row.get("summary_json") or ""
    try:
        s = json.loads(summary) if isinstance(summary, str) else summary
        summary_text = " ".join(s.get("summary_3lines") or []) if isinstance(s, dict) else ""
    except ValueError:
        summary_text = ""
    tags = row.get("tags_json") or "[]"
    return " ".join([str(row.get("title_ko") or ""), str(row.get("title_orig") or ""), summary_text, str(tags)])


def build_radar(rows: list[dict[str, Any]], week_key: str, prev: dict[str, float] | None = None) -> list[dict[str, Any]]:
    prev = prev or {}
    agg: dict[str, dict[str, Any]] = defaultdict(lambda: {"mentions": 0, "score_sum": 0.0, "best": None})
    for row in rows:
        score = float(row.get("score") or 0)
        for tool in detect_tools(_row_text(row)):
            entry = agg[tool]
            entry["mentions"] += 1
            entry["score_sum"] += score
            if entry["best"] is None or score > float(entry["best"].get("score") or 0):
                entry["best"] = row
    items: list[dict[str, Any]] = []
    for tool, entry in agg.items():
        mentions = int(entry["mentions"])
        avg = entry["score_sum"] / max(1, mentions)
        tool_score = round(min(100.0, avg * 0.7 + min(mentions, 5) * 6.0), 2)
        prev_score = prev.get(tool)
        if prev_score is None:
            delta = "new"
        elif tool_score > prev_score * 1.1:
            delta = "up"
        elif tool_score < prev_score * 0.9:
            delta = "down"
        else:
            delta = "same"
        ring = _ring_for(mentions, avg)
        best = entry["best"] or {}
        items.append({
            "week_key": week_key,
            "tool_name": tool,
            "ring": ring,
            "delta": delta,
            "reason": f"{mentions}건 언급 · 평균 점수 {avg:.0f} · {RING_LABELS[ring]}",
            "score": tool_score,
            "mention_count": mentions,
            "url": best.get("url"),
        })
    items.sort(key=lambda x: x["score"], reverse=True)
    return items[:12]


def build_digest_markdown(week_key: str, rows: list[dict[str, Any]], radar_items: list[dict[str, Any]]) -> tuple[str, str, list[dict[str, Any]]]:
    title = f"{week_key} AI·바이브 코딩 주간 기술 레이더"
    top_articles = sorted(rows, key=lambda r: float(r.get("score") or 0), reverse=True)[:5]
    lines = [f"# {title}", ""]
    lines.append("## 이번 주 핵심 변화 Top 5")
    if not top_articles:
        lines.append("- 이번 주 수집된 기사가 없습니다.")
    for idx, row in enumerate(top_articles, start=1):
        try:
            s = json.loads(row.get("summary_json") or "{}")
        except ValueError:
            s = {}
        first_line = (s.get("summary_3lines") or [""])[0] if isinstance(s, dict) else ""
        lines.append(f"{idx}. **{row.get('title_ko')}** ({row.get('source_name')}, 점수 {row.get('score')})")
        if first_line:
            lines.append(f"   - {first_line}")
        lines.append(f"   - 원문: {row.get('url')}")
    lines.append("")
    lines.append("## 기술 레이더")
    lines.append("| 도구 | 링 | 변화 | 근거 |")
    lines.append("| --- | --- | --- | --- |")
    for item in radar_items:
        lines.append(f"| {item['tool_name']} | {RING_LABELS[item['ring']]} | {item['delta']} | {item['reason']} |")
    lines.append("")
    lines.append("## 새로 뜬 도구 Top 5")
    for item in radar_items[:5]:
        suffix = " *(NEW)*" if item["delta"] == "new" else ""
        lines.append(f"- {item['tool_name']} — {RING_LABELS[item['ring']]} (점수 {item['score']}){suffix}")
    report_md = "\n".join(lines)
    top_tools = [{"tool_name": i["tool_name"], "ring": i["ring"], "delta": i["delta"], "score": i["score"]} for i in radar_items[:5]]
    return title, report_md, top_tools


async def generate_weekly_radar(publisher: Any, now: datetime | None = None, week_key: str | None = None) -> dict[str, Any]:
    """주간 레이더를 계산하고 D1 에 저장한 뒤 핫 캐시용 dict 를 반환."""
    now = now or datetime.now(timezone.utc)
    week_key = week_key or week_key_for(now.strftime("%Y-%m-%dT%H:%M:%SZ"))
    since = (now - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")
    rows = await publisher.d1.query(
        "SELECT id, title_ko, title_orig, summary_json, tags_json, score, url, source_name, published_at "
        "FROM articles WHERE published_at >= ? ORDER BY score DESC LIMIT 300", [since]
    )
    prev_key = previous_week_key(week_key)
    prev_rows = await publisher.fetch_radar(prev_key) if prev_key else []
    prev = {str(r["tool_name"]): float(r.get("score") or 0) for r in prev_rows}
    items = build_radar(rows, week_key, prev)
    title, report_md, top_tools = build_digest_markdown(week_key, rows, items)
    await publisher.upsert_radar(week_key, items)
    await publisher.upsert_weekly_digest(week_key, title, report_md, top_tools)
    return {
        "week_key": week_key,
        "title": title,
        "report_md": report_md,
        "top_tools": top_tools,
        "items": [
            {k: v for k, v in item.items() if k != "week_key"} for item in items
        ],
        "generated_at": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def should_refresh_weekly(now: datetime | None = None, force: bool = False) -> bool:
    """일요일(KST) 배치가 돌 때 주간 레이더를 갱신한다."""
    if force:
        return True
    now = now or datetime.now(timezone.utc)
    kst = now.astimezone(timezone(timedelta(hours=9)))
    return kst.weekday() == 6
