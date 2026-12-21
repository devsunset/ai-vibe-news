// API 클라이언트 — JSON 페치 + 메모리 캐시 + SSE(챗봇) 스트리밍 파서

// 8종 카테고리 (표시 순서 = 탭 순서)
export const CATEGORY_LABELS = {
  llm: "LLM·신규모델",
  opensource: "오픈소스·논문",
  coding: "코딩도구·IDE",
  agent: "에이전트·MCP",
  infra: "인프라·호스팅",
  local: "로컬AI·하드웨어",
  security: "보안·규제",
  cases: "활용·사례",
};

// 과거 4~5종 카테고리 및 별칭 → 8종 키 매핑
export const CATEGORY_ALIASES = {
  models: "llm",
  model: "llm",
  tools: "coding",
  tool: "coding",
  ide: "coding",
  devtools: "coding",
  mcp: "agent",
  agents: "agent",
  agentic: "agent",
  papers: "opensource",
  paper: "opensource",
  oss: "opensource",
  "open-source": "opensource",
  open_source: "opensource",
  hosting: "infra",
  infrastructure: "infra",
  "local-ai": "local",
  local_ai: "local",
  localai: "local",
  hardware: "local",
  regulation: "security",
  "use-cases": "cases",
  usecases: "cases",
  use_cases: "cases",
  case: "cases",
};

// 임의의 카테고리 문자열을 8종 키로 정규화한다. 모르는 값이면 fallback(기본 "")을 돌려준다.
export function normalizeCategoryKey(raw, fallback) {
  const value = String(raw || "").trim().toLowerCase();
  const mapped = CATEGORY_ALIASES[value] || value;
  if (Object.prototype.hasOwnProperty.call(CATEGORY_LABELS, mapped)) return mapped;
  return fallback === undefined ? "" : fallback;
}

export const PRICING_LABELS = {
  free: "완전 무료",
  freemium: "무료 티어",
  paid: "유료",
};

export const RING_LABELS = { adopt: "도입 추천", trial: "테스트 추천", assess: "관망" };
export const DELTA_LABELS = { up: "▲ 상승", down: "▼ 하락", new: "✦ 신규", same: "— 유지" };

const memCache = new Map();
const DEFAULT_TTL_MS = 45 * 1000;

export function clearApiCache() {
  memCache.clear();
}

export function safeHttpsUrl(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch (err) {
    return null;
  }
}

export function formatRelativeTime(iso) {
  if (!iso) return "";
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - time) / 1000));
  if (diffSec < 60) return "방금 전";
  if (diffSec < 3600) return Math.floor(diffSec / 60) + "분 전";
  if (diffSec < 86400) return Math.floor(diffSec / 3600) + "시간 전";
  if (diffSec < 86400 * 7) return Math.floor(diffSec / 86400) + "일 전";
  return formatDate(iso);
}

export function formatDate(iso) {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "";
  const d = new Date(time);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return y + "-" + m + "-" + day;
}

export function formatDateTime(iso) {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "";
  const d = new Date(time);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return formatDate(iso) + " " + hh + ":" + mm;
}

async function requestJson(path, options) {
  const resp = await fetch(path, Object.assign({ headers: { Accept: "application/json" } }, options || {}));
  let data = null;
  try {
    data = await resp.json();
  } catch (err) {
    data = null;
  }
  if (!resp.ok) {
    const message = data && data.message ? data.message : "요청 실패 (HTTP " + resp.status + ")";
    const error = new Error(message);
    error.status = resp.status;
    error.code = data && data.error ? data.error : "request_failed";
    throw error;
  }
  return data;
}

async function getCached(path, ttlMs) {
  const ttl = typeof ttlMs === "number" ? ttlMs : DEFAULT_TTL_MS;
  const cached = memCache.get(path);
  const now = Date.now();
  if (cached && cached.expires > now) return cached.data;
  const data = await requestJson(path);
  memCache.set(path, { data, expires: now + ttl });
  return data;
}

export async function fetchNews(params) {
  const query = new URLSearchParams();
  if (params.date) query.set("date", params.date);
  if (params.category) query.set("category", params.category);
  if (params.sort) query.set("sort", params.sort);
  if (params.cursor) query.set("cursor", params.cursor);
  if (params.limit) query.set("limit", String(params.limit));
  if (params.tag) query.set("tag", params.tag);
  if (params.source) query.set("source", params.source);
  if (params.tier) query.set("tier", String(params.tier));
  const path = "/api/news?" + query.toString();
  return getCached(path, params.cursor ? 0 : DEFAULT_TTL_MS);
}

export async function fetchDates() {
  return getCached("/api/dates", 60 * 1000);
}

export async function searchNews(params) {
  const query = new URLSearchParams();
  query.set("q", params.q || "");
  if (params.category) query.set("category", params.category);
  if (params.from) query.set("from", params.from);
  if (params.to) query.set("to", params.to);
  if (params.limit) query.set("limit", String(params.limit));
  return getCached("/api/search?" + query.toString(), DEFAULT_TTL_MS);
}

export async function getRadar(week) {
  const path = "/api/radar" + (week ? "?week=" + encodeURIComponent(week) : "");
  return getCached(path, 2 * 60 * 1000);
}

export async function getHealth() {
  return requestJson("/api/health");
}

export async function getPushConfig() {
  return requestJson("/api/push");
}

export async function subscribePush(subscription) {
  return requestJson("/api/push", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ subscription }),
  });
}

export async function unsubscribePush(endpoint) {
  return requestJson("/api/push", {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ endpoint }),
  });
}

export async function voteArticle(articleId, turnstileToken) {
  const data = await requestJson("/api/vote", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ article_id: articleId, turnstile_token: turnstileToken }),
  });
  clearApiCache();
  return data;
}

function extractGeminiDelta(payload) {
  if (!payload || !payload.candidates || !payload.candidates.length) return "";
  const candidate = payload.candidates[0];
  if (!candidate || !candidate.content || !candidate.content.parts) return "";
  let text = "";
  for (let i = 0; i < candidate.content.parts.length; i++) {
    const part = candidate.content.parts[i];
    if (part && typeof part.text === "string") text += part.text;
  }
  return text;
}

function handleSseBlock(rawBlock, handlers, state) {
  const lines = rawBlock.split(/\r?\n/);
  let eventName = "message";
  const dataLines = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.indexOf("event:") === 0) {
      eventName = line.slice(6).trim();
    } else if (line.indexOf("data:") === 0) {
      dataLines.push(line.slice(5).trim());
    }
  }
  if (!dataLines.length) return;
  const dataText = dataLines.join("\n");
  if (dataText === "[DONE]") return;

  if (eventName === "sources") {
    try {
      const parsed = JSON.parse(dataText);
      if (handlers.onSources) handlers.onSources(parsed.items || [], parsed);
    } catch (err) {
      // ignore malformed
    }
    return;
  }
  if (eventName === "done") {
    state.done = true;
    if (handlers.onDone) handlers.onDone();
    return;
  }
  if (eventName === "error") {
    if (handlers.onError) handlers.onError(new Error("스트림이 중단되었습니다."));
    return;
  }
  // 기본 message 이벤트 = Gemini SSE 패스스루 청크
  try {
    const parsed = JSON.parse(dataText);
    const delta = extractGeminiDelta(parsed);
    if (delta && handlers.onDelta) handlers.onDelta(delta);
  } catch (err) {
    // ignore malformed chunk
  }
}

export async function streamChat(options) {
  const resp = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({ question: options.question, history: options.history || [] }),
    signal: options.signal,
  });
  const contentType = resp.headers.get("Content-Type") || "";
  if (!resp.ok || contentType.indexOf("text/event-stream") === -1) {
    let message = "AI 응답을 불러오지 못했습니다.";
    try {
      const data = await resp.json();
      if (data && data.message) message = data.message;
    } catch (err) {
      // ignore
    }
    const error = new Error(message);
    error.status = resp.status;
    throw error;
  }
  if (!resp.body) throw new Error("스트리밍 응답 본문이 없습니다.");

  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8");
  const state = { done: false };
  let buffer = "";
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let sep = buffer.indexOf("\n\n");
    while (sep !== -1) {
      const block = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      handleSseBlock(block, options, state);
      sep = buffer.indexOf("\n\n");
    }
  }
  if (buffer.trim()) handleSseBlock(buffer, options, state);
  if (!state.done && options.onDone) options.onDone();
  return state;
}
