// 날짜(KST) · 카테고리별 기사 집계 헬퍼.
//  * date=YYYY-MM-DD 필터는 KST 하루 경계(전날 15:00Z ~ 당일 14:59:59.999Z)를
//    UTC ISO 문자열 범위로 바꿔 published_at(ISO-8601 Z) 과 사전순 비교한다.
//  * /api/dates 와 /api/news?dates=1 이 공유한다.

export const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
// 9종 카테고리 (표시 순서 = UI 탭 순서)
export const CATEGORY_KEYS = ["llm", "opensource", "coding", "agent", "infra", "local", "security", "cases", "youtube"];
// 이전 4~5종 카테고리(models / tools / mcp 등)와 별칭을 9종으로 매핑
export const CATEGORY_ALIASES = Object.freeze({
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
  yt: "youtube",
});

// 임의의 카테고리 문자열을 9종 키로 정규화한다. 모르는 값이면 ""을 돌려준다(필터 용도).
export function normalizeCategoryKey(raw) {
  const value = String(raw || "").trim().toLowerCase();
  const mapped = CATEGORY_ALIASES[value] || value;
  return CATEGORY_KEYS.indexOf(mapped) >= 0 ? mapped : "";
}

export function normalizeCategory(raw) {
  return normalizeCategoryKey(raw) || "cases";
}

export function isValidDateString(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const t = Date.parse(value + "T00:00:00Z");
  if (Number.isNaN(t)) return false;
  return new Date(t).toISOString().slice(0, 10) === value;
}

export function kstDateString(ms = Date.now()) {
  return new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 10);
}

export function kstYesterdayString(ms = Date.now()) {
  return kstDateString(ms - 86400000);
}

function toUtcIso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// YYYY-MM-DD(KST) → { start, end } UTC ISO-8601 범위 [start, end)
export function dateRangeUtc(dateStr) {
  if (!isValidDateString(dateStr)) return null;
  const start = Date.parse(dateStr + "T00:00:00+09:00");
  if (Number.isNaN(start)) return null;
  return { start: toUtcIso(start), end: toUtcIso(start + 86400000) };
}

function emptyCategoryCounts() {
  const counts = {};
  for (let i = 0; i < CATEGORY_KEYS.length; i++) counts[CATEGORY_KEYS[i]] = 0;
  return counts;
}

// D1 에서 KST 날짜 × 카테고리 집계를 만든다.
export async function buildDateCountsFromD1(env, maxRows = 600) {
  const res = await env.DB.prepare(
    "SELECT substr(datetime(published_at, '+9 hours'), 1, 10) AS d, category, COUNT(*) AS n " +
      "FROM articles WHERE summary_status != 'pending' " +
      "GROUP BY d, category ORDER BY d DESC LIMIT ?"
  )
    .bind(maxRows)
    .all();
  const byDate = new Map();
  const rows = res.results || [];
  for (let i = 0; i < rows.length; i++) {
    const d = String(rows[i].d || "");
    if (!isValidDateString(d)) continue;
    let entry = byDate.get(d);
    if (!entry) {
      entry = { date: d, total: 0, categories: emptyCategoryCounts() };
      byDate.set(d, entry);
    }
    const n = Number(rows[i].n) || 0;
    const cat = normalizeCategory(rows[i].category);
    entry.categories[cat] += n;
    entry.total += n;
  }
  const dates = Array.from(byDate.values()).sort((a, b) => b.date.localeCompare(a.date));
  return { timezone: "Asia/Seoul", today: kstDateString(), dates };
}

export function normalizeCachedDateIndex(cached) {
  if (!cached || !Array.isArray(cached.dates)) return null;
  const dates = [];
  for (let i = 0; i < cached.dates.length; i++) {
    const row = cached.dates[i];
    if (!row || !isValidDateString(row.date)) continue;
    const categories = emptyCategoryCounts();
    const src = row.categories || {};
    let total = 0;
    // 과거 캐시에 남아 있을 수 있는 models / tools / mcp 등 옛 카테고리 건수도
    // 별칭 표를 거쳐 9종 버킷으로 합산한다.
    const srcKeys = Object.keys(src);
    for (let j = 0; j < srcKeys.length; j++) {
      const n = Number(src[srcKeys[j]]) || 0;
      if (!n) continue;
      categories[normalizeCategory(srcKeys[j])] += n;
      total += n;
    }
    dates.push({ date: row.date, total: total || Number(row.total) || 0, categories });
  }
  dates.sort((a, b) => b.date.localeCompare(a.date));
  return { timezone: "Asia/Seoul", today: kstDateString(), dates, generated_at: cached.generated_at || null };
}

// KV dates_index 우선, 없거나 장애 시 D1 집계로 폴백.
export async function listArticleDates(env) {
  if (env.KV) {
    try {
      const cached = await env.KV.get("dates_index", { type: "json" });
      const normalized = normalizeCachedDateIndex(cached);
      if (normalized && normalized.dates.length) return normalized;
    } catch (err) {
      // KV 장애 시 D1 로 폴백
    }
  }
  const built = await buildDateCountsFromD1(env);
  return { ...built, generated_at: null };
}
