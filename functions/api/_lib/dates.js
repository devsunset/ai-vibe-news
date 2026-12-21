// 날짜(KST) · 카테고리별 기사 집계 헬퍼.
//  * date=YYYY-MM-DD 필터는 KST 하루 경계(전날 15:00Z ~ 당일 14:59:59.999Z)를
//    UTC ISO 문자열 범위로 바꿔 published_at(ISO-8601 Z) 과 사전순 비교한다.
//  * /api/dates 와 /api/news?dates=1 이 공유한다.

export const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
export const CATEGORY_KEYS = ["tools", "models", "infra", "cases"];

export function normalizeCategory(raw) {
  const value = String(raw || "").trim().toLowerCase();
  if (value === "mcp") return "tools"; // 과거 mcp 카테고리는 tools 로 통합
  return CATEGORY_KEYS.indexOf(value) >= 0 ? value : "cases";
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
    for (let j = 0; j < CATEGORY_KEYS.length; j++) {
      const key = CATEGORY_KEYS[j];
      const n = Number(src[key]) || 0;
      categories[key] = n;
      total += n;
    }
    // 과거 캐시에 남아 있을 수 있는 mcp 건수는 tools 로 합산한다.
    const legacyMcp = Number(src.mcp) || 0;
    if (legacyMcp) {
      categories.tools += legacyMcp;
      total += legacyMcp;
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
