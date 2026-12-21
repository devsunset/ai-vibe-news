// /api/admin/sources — 관리자 전용 동적 크롤링 소스 CRUD
//  * 모든 메서드: 세션 검증 + user.role === 'admin' (미인증 401, 일반 403)
//  * GET    /api/admin/sources            : crawl_sources 전체 + source_health 조인 결과
//  * POST   /api/admin/sources            : 새 소스 추가 (유튜브 @핸들/채널 URL → channel_id 추출 → RSS URL 변환)
//  * PATCH  /api/admin/sources            : id 기준 동적 수정 (유튜브 URL/핸들 변경 시 재해석)
//  * DELETE /api/admin/sources?id=...     : crawl_sources + source_health 에서 삭제
import { json, jsonError, readJsonBody } from "../_lib/http.js";
import { getSessionUser, isoNow } from "../_lib/auth.js";

const CATEGORIES = ["llm", "opensource", "coding", "agent", "infra", "local", "security", "cases", "youtube"];
const SOURCE_TYPE_ALIASES = {
  rss: "rss",
  atom: "atom",
  github: "github_releases",
  github_release: "github_releases",
  github_releases: "github_releases",
  youtube: "youtube",
  yt: "youtube",
  hn_algolia: "hn_algolia",
  hf_papers: "hf_papers",
  hf_models: "hf_models",
  github_trending: "github_trending",
};
const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const YT_CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;
const YT_CHANNEL_ID_IN_URL_RE = /[?&]channel_id=(UC[A-Za-z0-9_-]{22})/;
const MAX_KEYWORDS = 60;
const MAX_KEYWORD_LEN = 60;
const MAX_NAME_LEN = 120;
const MAX_URL_LEN = 500;
const MAX_NOTES_LEN = 500;

function requireAdmin(context) {
  const { request, env } = context;
  if (!env.DB) return { error: jsonError(503, "db_unavailable", "D1 바인딩이 없습니다.") };
  return getSessionUser(request, env).then((user) => {
    if (!user) return { error: jsonError(401, "unauthenticated", "로그인이 필요합니다.") };
    if (user.role !== "admin") return { error: jsonError(403, "forbidden", "관리자 권한이 필요합니다.") };
    return { user };
  });
}

function normalizeSourceType(raw, fallback) {
  const value = String(raw === undefined || raw === null ? "" : raw).trim().toLowerCase();
  if (!value) return fallback || "rss";
  return SOURCE_TYPE_ALIASES[value] || "";
}

function normalizeTier(raw) {
  const text = String(raw === undefined || raw === null ? "" : raw).trim().toLowerCase().replace("tier", "").trim();
  const n = parseInt(text, 10);
  return n >= 1 && n <= 3 ? "tier" + n : "tier2";
}

function normalizeLang(raw) {
  const value = String(raw === undefined || raw === null ? "" : raw).trim().toLowerCase();
  return /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(value) ? value : "en";
}

function normalizeCategory(raw, fallback) {
  const value = String(raw === undefined || raw === null ? "" : raw).trim().toLowerCase();
  if (!value) return fallback || null;
  return CATEGORIES.indexOf(value) >= 0 ? value : "";
}

// keyword_filter(배열) 또는 keyword_filter_json(JSON 문자열/배열) → JSON 문자열 또는 null.
// 형식이 잘못되면 { error } 를 돌려준다.
function normalizeKeywordFilter(body, fallbackRaw) {
  let value;
  if (body.keyword_filter !== undefined) value = body.keyword_filter;
  else if (body.keyword_filter_json !== undefined) value = body.keyword_filter_json;
  else return { value: fallbackRaw === undefined ? null : fallbackRaw };
  if (value === null || value === "") return { value: null };
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return { value: null };
    try {
      value = JSON.parse(trimmed);
    } catch (err) {
      value = trimmed.split(",").map((part) => part.trim());
    }
  }
  if (!Array.isArray(value)) return { error: "키워드 필터는 문자열 배열이어야 합니다." };
  const out = [];
  const seen = new Set();
  for (let i = 0; i < value.length; i++) {
    const kw = String(value[i] === undefined || value[i] === null ? "" : value[i]).trim();
    if (!kw) continue;
    if (kw.length > MAX_KEYWORD_LEN) return { error: "키워드는 " + MAX_KEYWORD_LEN + "자 이하여야 합니다." };
    if (seen.has(kw)) continue;
    seen.add(kw);
    out.push(kw);
  }
  if (out.length > MAX_KEYWORDS) return { error: "키워드는 최대 " + MAX_KEYWORDS + "개까지 저장할 수 있습니다." };
  return { value: out.length ? JSON.stringify(out) : null };
}

function parseKeywordFilterJson(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    return String(raw).split(",").map((part) => part.trim()).filter(Boolean);
  }
}

function serializeSource(row, health) {
  const h = health || {};
  return {
    id: row.id,
    name: row.name,
    source_type: row.source_type,
    url: row.url,
    category_hint: row.category_hint || "",
    tier: row.tier || "tier2",
    lang: row.lang || "en",
    enabled: Boolean(row.enabled),
    keyword_filter: parseKeywordFilterJson(row.keyword_filter_json),
    keyword_filter_json: row.keyword_filter_json || null,
    notes: row.notes || "",
    created_at: row.created_at,
    updated_at: row.updated_at,
    // source_health 조인 결과
    source_id: row.id,
    source_name: h.source_name || row.name,
    circuit_state: h.circuit_state || "CLOSED",
    consecutive_failures: h.consecutive_failures || 0,
    last_success_at: h.last_success_at || null,
    last_attempt_at: h.last_attempt_at || null,
    last_http_status: h.last_http_status === undefined ? null : h.last_http_status,
    last_error: h.last_error || null,
    total_success: h.total_success || 0,
    total_failure: h.total_failure || 0,
    opened_at: h.opened_at || null,
  };
}

// ---------------------------------------------------------------------------
// 유튜브 채널 해석: @핸들 / 채널 URL → channel_id(UC...) → videos.xml RSS URL
// ---------------------------------------------------------------------------
function decodeHtmlEntities(text) {
  return String(text || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

function parseYoutubeUrl(raw) {
  let text = String(raw || "").trim();
  if (!text) return { error: "URL 또는 @핸들을 입력해 주세요." };
  if (/^@/.test(text)) {
    const handle = text.split(/[/?#]/)[0];
    if (!/^@[A-Za-z0-9._-]{1,100}$/.test(handle)) return { error: "@핸들 형식을 확인해 주세요." };
    return { fetchUrl: "https://www.youtube.com/" + handle, handle };
  }
  if (!/^https?:\/\//i.test(text)) {
    if (/^(www\.|m\.|music\.)?youtube\.com\//i.test(text)) {
      text = "https://" + text;
    } else if (/^[A-Za-z0-9._-]+$/.test(text)) {
      // 스킴·도메인 없이 아이디만 입력한 경우도 @핸들로 간주
      return { fetchUrl: "https://www.youtube.com/@" + text, handle: "@" + text };
    } else {
      return { error: "유튜브 @핸들 또는 채널 URL 을 입력해 주세요." };
    }
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch (err) {
    return { error: "올바른 URL 형식이 아닙니다." };
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\.|^m\.|^music\./, "");
  if (host !== "youtube.com") {
    return { error: "youtube.com 채널 URL 또는 @핸들을 입력해 주세요." };
  }
  // 이미 RSS URL 이면 channel_id 를 그대로 추출
  if (parsed.pathname === "/feeds/videos.xml") {
    const match = parsed.search.match(YT_CHANNEL_ID_IN_URL_RE);
    if (match) return { channelId: match[1], rssUrl: "https://www.youtube.com/feeds/videos.xml?channel_id=" + match[1] };
    return { error: "feeds/videos.xml URL 에 channel_id 가 없습니다." };
  }
  const channelMatch = parsed.pathname.match(/^\/channel\/(UC[A-Za-z0-9_-]{22})/);
  if (channelMatch) {
    return {
      channelId: channelMatch[1],
      rssUrl: "https://www.youtube.com/feeds/videos.xml?channel_id=" + channelMatch[1],
    };
  }
  if (parsed.pathname === "/watch" || parsed.pathname.indexOf("/shorts/") === 0 || host === "youtu.be") {
    return { error: "영상 URL 이 아니라 채널 URL(@핸들)을 입력해 주세요." };
  }
  const handleMatch = parsed.pathname.match(/^\/(@[A-Za-z0-9._-]+)/);
  if (handleMatch) {
    return { fetchUrl: "https://www.youtube.com/" + handleMatch[1], handle: handleMatch[1] };
  }
  if (/^\/(c|user)\/[^/]+/.test(parsed.pathname)) {
    return { fetchUrl: "https://www.youtube.com" + parsed.pathname.replace(/\/+$/, ""), handle: "" };
  }
  return { error: "채널 URL(@핸들)을 찾을 수 없습니다." };
}

function extractChannelId(html) {
  const patterns = [
    /"externalId":"(UC[A-Za-z0-9_-]{22})"/,
    /"channelId":"(UC[A-Za-z0-9_-]{22})"/,
    /<meta[^>]+itemprop=["']identifier["'][^>]+content=["'](UC[A-Za-z0-9_-]{22})["']/i,
    /<meta[^>]+content=["'](UC[A-Za-z0-9_-]{22})["'][^>]+itemprop=["']identifier["']/i,
    /<link[^>]+rel=["']canonical["'][^>]+href=["']https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})["']/i,
    /youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})/,
    /[?&]channel_id=(UC[A-Za-z0-9_-]{22})/,
  ];
  for (let i = 0; i < patterns.length; i++) {
    const match = html.match(patterns[i]);
    if (match) return match[1];
  }
  return "";
}

function extractChannelName(html) {
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
  if (og && og[1]) return decodeHtmlEntities(og[1]).slice(0, MAX_NAME_LEN);
  const title = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (title && title[1]) return decodeHtmlEntities(title[1]).replace(/\s*-\s*YouTube\s*$/i, "").slice(0, MAX_NAME_LEN);
  return "";
}

async function resolveYoutube(rawInput) {
  const parsed = parseYoutubeUrl(rawInput);
  if (parsed.error) {
    const err = new Error(parsed.error);
    err.status = 400;
    err.code = "invalid_youtube_input";
    throw err;
  }
  if (parsed.channelId) {
    return { channel_id: parsed.channelId, rss_url: parsed.rssUrl, channel_name: "", handle: "" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  let resp;
  try {
    resp = await fetch(parsed.fetchUrl, {
      method: "GET",
      redirect: "follow",
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9,ko;q=0.8",
        "User-Agent": "Mozilla/5.0 (compatible; ai-vibe-news-admin/1.0)",
      },
      signal: controller.signal,
    });
  } catch (err) {
    const e = new Error("유튜브 채널 페이지를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.");
    e.status = 502;
    e.code = "youtube_fetch_failed";
    throw e;
  } finally {
    clearTimeout(timer);
  }
  if (!resp.ok) {
    const e = new Error("유튜브 채널 페이지 응답 오류(HTTP " + resp.status + ")");
    e.status = resp.status === 404 ? 404 : 502;
    e.code = "youtube_fetch_failed";
    throw e;
  }
  const html = await resp.text();
  const channelId = extractChannelId(html);
  if (!channelId || !YT_CHANNEL_ID_RE.test(channelId)) {
    const e = new Error("이 페이지에서 유튜브 채널 ID(UC…)를 찾지 못했습니다. @핸들 또는 채널 URL 을 확인해 주세요.");
    e.status = 422;
    e.code = "youtube_channel_not_found";
    throw e;
  }
  return {
    channel_id: channelId,
    rss_url: "https://www.youtube.com/feeds/videos.xml?channel_id=" + channelId,
    channel_name: extractChannelName(html),
    handle: parsed.handle || "",
  };
}

function looksLikeYoutube(type, url) {
  if (type === "youtube") return true;
  const text = String(url || "").trim();
  if (/^@/.test(text)) return true;
  if (/(^|\.)youtube\.com(\/|$)/i.test(text.replace(/^https?:\/\//i, ""))) return true;
  return false;
}

function isAcceptableUrl(url) {
  if (typeof url !== "string" || !url || url.length > MAX_URL_LEN) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (!parsed.hostname || parsed.hostname.indexOf(".") < 0) return false;
    return true;
  } catch (err) {
    return false;
  }
}

function randomSourceId() {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, "0");
  return "custom_" + hex;
}

async function loadJoinRow(env, id) {
  const row = await env.DB.prepare("SELECT * FROM crawl_sources WHERE id = ?").bind(id).first();
  if (!row) return null;
  const health = await env.DB.prepare("SELECT * FROM source_health WHERE source_id = ?").bind(id).first();
  return serializeSource(row, health);
}

// ---------------------------------------------------------------------------
// GET /api/admin/sources
// ---------------------------------------------------------------------------
export async function onRequestGet(context) {
  const { env } = context;
  const auth = await requireAdmin(context);
  if (auth.error) return auth.error;

  const [sourceRes, healthRes] = await Promise.all([
    env.DB.prepare(
      "SELECT id, name, source_type, url, category_hint, tier, lang, enabled, keyword_filter_json, notes, " +
        "created_at, updated_at FROM crawl_sources ORDER BY category_hint ASC, name COLLATE NOCASE ASC"
    ).all(),
    env.DB.prepare("SELECT * FROM source_health").all(),
  ]);
  const healthById = {};
  const healthRows = healthRes.results || [];
  for (let i = 0; i < healthRows.length; i++) healthById[healthRows[i].source_id] = healthRows[i];
  const sources = (sourceRes.results || []).map((row) => serializeSource(row, healthById[row.id]));
  return json({ ok: true, sources }, 200, { "Cache-Control": "private, no-store" });
}

// ---------------------------------------------------------------------------
// POST /api/admin/sources
// ---------------------------------------------------------------------------
export async function onRequestPost(context) {
  const { request, env } = context;
  const auth = await requireAdmin(context);
  if (auth.error) return auth.error;

  const parsed = await readJsonBody(request, 16384);
  if (!parsed.ok) return jsonError(400, "invalid_body", "요청 본문을 읽을 수 없습니다.");
  const body = parsed.data;

  const rawUrlInput = String(body.url !== undefined ? body.url : (body.handle !== undefined ? body.handle : body.input || "")).trim();
  if (!rawUrlInput) return jsonError(400, "url_required", "URL 또는 @핸들을 입력해 주세요.");
  if (rawUrlInput.length > MAX_URL_LEN) return jsonError(400, "url_too_long", "URL 이 너무 깁니다.");

  let sourceType = normalizeSourceType(body.source_type, "rss");
  if (!sourceType) return jsonError(400, "invalid_source_type", "지원하지 않는 소스 유형입니다.");
  if (!body.source_type && looksLikeYoutube("rss", rawUrlInput)) sourceType = "youtube";

  let name = String(body.name === undefined || body.name === null ? "" : body.name).trim();
  if (name.length > MAX_NAME_LEN) return jsonError(400, "name_too_long", "이름은 " + MAX_NAME_LEN + "자 이하여야 합니다.");

  let url = rawUrlInput;
  let channelId = null;
  let rssUrl = null;
  let youtube = null;
  if (looksLikeYoutube(sourceType, rawUrlInput)) {
    try {
      youtube = await resolveYoutube(rawUrlInput);
    } catch (err) {
      return jsonError(err.status || 502, err.code || "youtube_resolve_failed", err.message);
    }
    sourceType = "youtube";
    channelId = youtube.channel_id;
    rssUrl = youtube.rss_url;
    url = rssUrl;
    if (!name) name = youtube.channel_name || youtube.handle || channelId;
  } else {
    if (!isAcceptableUrl(url)) return jsonError(400, "invalid_url", "https:// 로 시작하는 올바른 피드 URL 을 입력해 주세요.");
  }
  if (!name) return jsonError(400, "name_required", "소스 이름을 입력해 주세요.");
  name = name.slice(0, MAX_NAME_LEN);

  const defaultCategory = sourceType === "youtube" ? "youtube" : null;
  const categoryHint = normalizeCategory(body.category_hint, defaultCategory);
  if (categoryHint === "") return jsonError(400, "invalid_category", "분류(category_hint)가 올바르지 않습니다.");
  const tier = normalizeTier(body.tier);
  const lang = normalizeLang(body.lang);
  const enabled = body.enabled === undefined ? 1 : (body.enabled === false || body.enabled === 0 || body.enabled === "0" ? 0 : 1);
  const kw = normalizeKeywordFilter(body, null);
  if (kw.error) return jsonError(400, "invalid_keyword_filter", kw.error);
  const notes = body.notes === undefined || body.notes === null ? null : String(body.notes).trim().slice(0, MAX_NOTES_LEN) || null;

  const now = isoNow();
  let id = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = randomSourceId();
    const existing = await env.DB.prepare("SELECT id FROM crawl_sources WHERE id = ?").bind(candidate).first();
    if (!existing) {
      id = candidate;
      break;
    }
  }
  if (!id) return jsonError(500, "id_generation_failed", "소스 ID 를 생성하지 못했습니다.");

  await env.DB.prepare(
    "INSERT INTO crawl_sources (id, name, source_type, url, category_hint, tier, lang, enabled, " +
      "keyword_filter_json, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(id, name, sourceType, url, categoryHint, tier, lang, enabled, kw.value, notes, now, now).run();

  // source_health 초기 row 생성 (이미 있으면 유지)
  await env.DB.prepare(
    "INSERT OR IGNORE INTO source_health (source_id, source_name, consecutive_failures, circuit_state, " +
      "total_success, total_failure, updated_at) VALUES (?, ?, 0, 'CLOSED', 0, 0, ?)"
  ).bind(id, name, now).run();

  const source = await loadJoinRow(env, id);
  return json(
    { ok: true, source, channel_id: channelId, rss_url: rssUrl, channel_name: youtube ? youtube.channel_name : null },
    201,
    { "Cache-Control": "private, no-store" }
  );
}

// ---------------------------------------------------------------------------
// PATCH /api/admin/sources — { id, ...수정할 필드 }
// ---------------------------------------------------------------------------
export async function onRequestPatch(context) {
  const { request, env } = context;
  const auth = await requireAdmin(context);
  if (auth.error) return auth.error;

  const parsed = await readJsonBody(request, 16384);
  if (!parsed.ok) return jsonError(400, "invalid_body", "요청 본문을 읽을 수 없습니다.");
  const body = parsed.data;
  const id = String(body.id || "").trim();
  if (!ID_PATTERN.test(id)) return jsonError(400, "invalid_id", "유효한 소스 id 가 필요합니다.");

  const existing = await env.DB.prepare("SELECT * FROM crawl_sources WHERE id = ?").bind(id).first();
  if (!existing) return jsonError(404, "not_found", "해당 소스를 찾을 수 없습니다.");

  let name = body.name === undefined ? existing.name : String(body.name === null ? "" : body.name).trim();
  if (name.length > MAX_NAME_LEN) return jsonError(400, "name_too_long", "이름은 " + MAX_NAME_LEN + "자 이하여야 합니다.");

  let sourceType = existing.source_type;
  if (body.source_type !== undefined) {
    sourceType = normalizeSourceType(body.source_type, existing.source_type);
    if (!sourceType) return jsonError(400, "invalid_source_type", "지원하지 않는 소스 유형입니다.");
  }

  const urlTouched = body.url !== undefined || body.handle !== undefined || body.input !== undefined;
  const rawUrlInput = urlTouched
    ? String(body.url !== undefined ? body.url : (body.handle !== undefined ? body.handle : body.input || "")).trim()
    : existing.url;
  if (!rawUrlInput) return jsonError(400, "url_required", "URL 또는 @핸들을 입력해 주세요.");
  if (rawUrlInput.length > MAX_URL_LEN) return jsonError(400, "url_too_long", "URL 이 너무 깁니다.");

  let url = existing.url;
  let channelId = null;
  let rssUrl = null;
  let youtube = null;
  const existingYtId = (existing.url || "").match(YT_CHANNEL_ID_IN_URL_RE);
  if (existingYtId) channelId = existingYtId[1];
  rssUrl = existing.source_type === "youtube" && existingYtId ? existing.url : null;

  const shouldResolveYoutube = looksLikeYoutube(sourceType, rawUrlInput) || (urlTouched && looksLikeYoutube(existing.source_type, rawUrlInput));
  if (shouldResolveYoutube) {
    // URL/유형이 그대로인 유튜브 소스는 불필요한 재해석을 피한다.
    const unchanged = !urlTouched && sourceType === existing.source_type && existingYtId;
    if (unchanged) {
      url = existing.url;
      channelId = existingYtId[1];
      rssUrl = existing.url;
    } else {
      try {
        youtube = await resolveYoutube(rawUrlInput);
      } catch (err) {
        return jsonError(err.status || 502, err.code || "youtube_resolve_failed", err.message);
      }
      sourceType = "youtube";
      channelId = youtube.channel_id;
      rssUrl = youtube.rss_url;
      url = rssUrl;
      if (!name) name = youtube.channel_name || youtube.handle || channelId;
    }
  } else if (urlTouched) {
    if (!isAcceptableUrl(rawUrlInput)) return jsonError(400, "invalid_url", "https:// 로 시작하는 올바른 피드 URL 을 입력해 주세요.");
    url = rawUrlInput;
  }
  if (!name) return jsonError(400, "name_required", "소스 이름을 입력해 주세요.");
  name = name.slice(0, MAX_NAME_LEN);

  let categoryHint = existing.category_hint;
  if (body.category_hint !== undefined) {
    const fallback = sourceType === "youtube" ? "youtube" : null;
    categoryHint = normalizeCategory(body.category_hint, fallback);
    if (categoryHint === "") return jsonError(400, "invalid_category", "분류(category_hint)가 올바르지 않습니다.");
  } else if (sourceType === "youtube" && !categoryHint) {
    categoryHint = "youtube";
  }

  const tier = body.tier !== undefined ? normalizeTier(body.tier) : (existing.tier || "tier2");
  const lang = body.lang !== undefined ? normalizeLang(body.lang) : (existing.lang || "en");
  let enabled = existing.enabled;
  if (body.enabled !== undefined) {
    enabled = body.enabled === true || body.enabled === 1 || body.enabled === "1" || body.enabled === "true" ? 1 : 0;
  }
  const kw = normalizeKeywordFilter(body, existing.keyword_filter_json);
  if (kw.error) return jsonError(400, "invalid_keyword_filter", kw.error);
  const notes = body.notes === undefined
    ? existing.notes
    : (body.notes === null ? null : String(body.notes).trim().slice(0, MAX_NOTES_LEN) || null);
  const now = isoNow();

  await env.DB.prepare(
    "UPDATE crawl_sources SET name = ?, source_type = ?, url = ?, category_hint = ?, tier = ?, lang = ?, " +
      "enabled = ?, keyword_filter_json = ?, notes = ?, updated_at = ? WHERE id = ?"
  ).bind(name, sourceType, url, categoryHint, tier, lang, enabled, kw.value, notes, now, id).run();

  // source_health 는 유지하되 표시 이름·updated_at 만 맞춘다.
  await env.DB.prepare(
    "UPDATE source_health SET source_name = ?, updated_at = ? WHERE source_id = ?"
  ).bind(name, now, id).run();

  const source = await loadJoinRow(env, id);
  return json(
    { ok: true, source, channel_id: channelId, rss_url: rssUrl, channel_name: youtube ? youtube.channel_name : null },
    200,
    { "Cache-Control": "private, no-store" }
  );
}

// ---------------------------------------------------------------------------
// DELETE /api/admin/sources?id=...
// ---------------------------------------------------------------------------
export async function onRequestDelete(context) {
  const { request, env } = context;
  const auth = await requireAdmin(context);
  if (auth.error) return auth.error;

  const url = new URL(request.url);
  let id = String(url.searchParams.get("id") || "").trim();
  if (!id) {
    const parsed = await readJsonBody(request, 4096).catch(() => ({ ok: false }));
    if (parsed.ok && parsed.data && parsed.data.id) id = String(parsed.data.id).trim();
  }
  if (!ID_PATTERN.test(id)) return jsonError(400, "invalid_id", "유효한 소스 id 가 필요합니다.");

  const existing = await env.DB.prepare("SELECT id FROM crawl_sources WHERE id = ?").bind(id).first();
  if (!existing) return jsonError(404, "not_found", "해당 소스를 찾을 수 없습니다.");

  await env.DB.prepare("DELETE FROM crawl_sources WHERE id = ?").bind(id).run();
  await env.DB.prepare("DELETE FROM source_health WHERE source_id = ?").bind(id).run();
  return json({ ok: true, deleted: id }, 200, { "Cache-Control": "private, no-store" });
}
