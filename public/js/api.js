// API 클라이언트 — JSON 페치 + 메모리 캐시

// 9종 카테고리 (표시 순서 = 탭 순서)
export const CATEGORY_LABELS = {
  llm: "LLM·신규모델",
  opensource: "오픈소스·논문",
  coding: "코딩도구·IDE",
  agent: "에이전트·MCP",
  infra: "인프라·호스팅",
  local: "로컬AI·하드웨어",
  security: "보안·규제",
  cases: "활용·사례",
  youtube: "유튜브",
};

// 과거 4~5종 카테고리 및 별칭 → 9종 키 매핑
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
  "유튜브": "youtube",
  "yt": "youtube",
};

// 임의의 카테고리 문자열을 9종 키로 정규화한다. 모르는 값이면 fallback(기본 "")을 돌려준다.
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

export async function getHealth() {
  return requestJson("/api/health");
}

// ---------------------------------------------------------------------------
// 사용자 인증 · 클라우드 북마크 · 관리자 상태
// ---------------------------------------------------------------------------
const JSON_HEADERS = { "Content-Type": "application/json", Accept: "application/json" };

export async function fetchMe() {
  return requestJson("/api/auth/me", { credentials: "same-origin", cache: "no-store" });
}

export async function registerAccount(email, password) {
  return requestJson("/api/auth/register", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: JSON_HEADERS,
    body: JSON.stringify({ email, password }),
  });
}

export async function loginAccount(email, password) {
  return requestJson("/api/auth/login", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: JSON_HEADERS,
    body: JSON.stringify({ email, password }),
  });
}

export async function logoutAccount() {
  return requestJson("/api/auth/logout", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
}

export async function fetchBookmarks() {
  return requestJson("/api/bookmarks", { credentials: "same-origin", cache: "no-store" });
}

export async function addBookmarkApi(articleId) {
  return requestJson("/api/bookmarks", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: JSON_HEADERS,
    body: JSON.stringify({ article_id: articleId }),
  });
}

export async function mergeBookmarksApi(articleIds) {
  return requestJson("/api/bookmarks", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: JSON_HEADERS,
    body: JSON.stringify({ article_ids: articleIds }),
  });
}

export async function deleteBookmarkApi(articleId) {
  return requestJson("/api/bookmarks", {
    method: "DELETE",
    credentials: "same-origin",
    cache: "no-store",
    headers: JSON_HEADERS,
    body: JSON.stringify({ article_id: articleId }),
  });
}

export async function getAdminStatus() {
  return requestJson("/api/admin/status", { credentials: "same-origin", cache: "no-store" });
}

// 관리자 동적 소스 관리 (GET / POST / PATCH / DELETE /api/admin/sources)
export async function getAdminSources() {
  return requestJson("/api/admin/sources", { credentials: "same-origin", cache: "no-store" });
}

export async function createAdminSource(payload) {
  return requestJson("/api/admin/sources", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: JSON_HEADERS,
    body: JSON.stringify(payload),
  });
}

export async function updateAdminSource(payload) {
  return requestJson("/api/admin/sources", {
    method: "PATCH",
    credentials: "same-origin",
    cache: "no-store",
    headers: JSON_HEADERS,
    body: JSON.stringify(payload),
  });
}

export async function deleteAdminSource(id) {
  return requestJson("/api/admin/sources?id=" + encodeURIComponent(id), {
    method: "DELETE",
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/json" },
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
