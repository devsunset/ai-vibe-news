// GET /api/news?date=YYYY-MM-DD&category=&sort=latest|score|trending&cursor=&limit=40&tag=&source=&tier=
// 커서 기반 무한 스크롤 피드. date 는 KST(Asia/Seoul) 기준 하루 범위 필터다.
// sort 미지정 시 기본값은 latest(published_at DESC).
//  * 필터 없는 첫 페이지는 KV 핫 캐시(home_page1 / today_top5)에서 1ms 로 응답한다.
//  * 그 외에는 D1 Prepared Statement + keyset 커서(score, published_at, id) 사용.
//  * GET /api/news?dates=1 은 /api/dates 와 같은 날짜·카테고리별 건수 인덱스를 돌려준다.
//  * 조회수(views) 업데이트는 절대 하지 않는다 — D1 쓰기 락/한도 보호 (v3.1 하드닝 ④).

import { json, jsonError, clampInt, escapeLike } from "./_lib/http.js";
import { rowToCard } from "./_lib/serialize.js";
import { listArticleDates, dateRangeUtc, isValidDateString, normalizeCategoryKey } from "./_lib/dates.js";

const SORT_SQL = {
  score: "score DESC, published_at DESC, id DESC",
  latest: "published_at DESC, id DESC",
  trending: "votes DESC, score DESC, published_at DESC, id DESC",
};
const CATEGORIES = new Set(["llm", "opensource", "coding", "agent", "infra", "local", "security", "cases", "youtube"]);
// KV home_page1 캐시에 담아 두는 최대 기사 수 (이보다 큰 limit 요청은 D1 로 직접 간다)
const KV_PAGE_SIZE = 60;

function encodeCursor(obj) {
  return encodeURIComponent(JSON.stringify(obj));
}

function decodeCursor(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(decodeURIComponent(raw));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (err) {
    return null;
  }
}

function cursorFromCard(card, sort) {
  if (sort === "latest") return encodeCursor({ p: card.published_at, i: card.id });
  if (sort === "score") return encodeCursor({ s: card.score, p: card.published_at, i: card.id });
  return encodeCursor({ v: card.votes, s: card.score, p: card.published_at, i: card.id });
}

export async function onRequestGet(context) {
  const { request, env } = context;
  if (!env.DB) return jsonError(503, "db_unavailable", "D1 바인딩이 없습니다.");

  const url = new URL(request.url);

  // ---- 날짜·카테고리별 건수 인덱스 (GET /api/news?dates=1) ----
  if (url.searchParams.get("dates") === "1" || url.searchParams.get("dates") === "true") {
    const data = await listArticleDates(env);
    return json(data, 200, { "Cache-Control": "public, max-age=60, s-maxage=300" });
  }

  const sortRaw = url.searchParams.get("sort") || "latest";
  const sort = SORT_SQL[sortRaw] ? sortRaw : "latest";
  const categoryRaw = (url.searchParams.get("category") || "").trim();
  // 과거 models / tools / mcp 카테고리 링크·요청도 9종(llm / coding / agent … / youtube)으로 정규화한다.
  const categoryNorm = normalizeCategoryKey(categoryRaw);
  const category = CATEGORIES.has(categoryNorm) ? categoryNorm : "";
  const dateRaw = (url.searchParams.get("date") || "").trim();
  let date = "";
  if (dateRaw) {
    if (!isValidDateString(dateRaw)) {
      return jsonError(400, "invalid_date", "date 는 YYYY-MM-DD 형식이어야 합니다.");
    }
    date = dateRaw;
  }
  const tag = (url.searchParams.get("tag") || "").trim().slice(0, 30);
  const source = (url.searchParams.get("source") || "").trim().slice(0, 40);
  const tier = clampInt(url.searchParams.get("tier"), 0, 3, 0);
  const limit = clampInt(url.searchParams.get("limit"), 1, 100, 40);
  const cursor = decodeCursor(url.searchParams.get("cursor") || "");
  const isDefaultView = !cursor && !category && !date && !tag && !source && !tier;

  // ---- KV 핫 캐시 (배치가 하루 4회 갱신한 키만 읽는다) ----
  // home_page1 은 published_at DESC(최신순) 정렬로 저장되므로 latest 요청에만 사용한다.
  if (isDefaultView && env.KV && sort === "latest") {
    try {
      const cached = await Promise.all([
        env.KV.get("home_page1", { type: "json" }),
        env.KV.get("today_top5", { type: "json" }),
      ]);
      const page = cached[0];
      const top = cached[1];
      if (page && Array.isArray(page.items) && page.items.length >= limit) {
        // KV 에 저장된 순서를 신뢰하되, 혹시 섞여 있어도 최신순이 되도록 한 번 정렬한다.
        const items = page.items.slice().sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)));
        const sliced = items.slice(0, limit);
        const nextCursor = sliced.length ? cursorFromCard(sliced[sliced.length - 1], sort) : null;
        const payload = {
          items: sliced,
          next_cursor: nextCursor,
          cached: true,
          date: null,
          category: null,
          generated_at: page.generated_at || null,
        };
        if (top && Array.isArray(top.items)) payload.top5 = top.items;
        return json(payload, 200, { "Cache-Control": "public, max-age=30, s-maxage=120" });
      }
    } catch (err) {
      // KV 장애 시 D1 로 폴백
    }
  }

  // ---- D1 keyset 페이지네이션 ----
  const where = ["summary_status != 'pending'"];
  const params = [];
  if (category) {
    where.push("category = ?");
    params.push(category);
  }
  if (date) {
    const range = dateRangeUtc(date);
    if (range) {
      where.push("published_at >= ? AND published_at < ?");
      params.push(range.start, range.end);
    }
  }
  if (tag) {
    where.push("tags_json LIKE ? ESCAPE '\\'");
    params.push('%"' + escapeLike(tag) + '"%');
  }
  if (source) {
    where.push("source_id = ?");
    params.push(source);
  }
  if (tier) {
    where.push("source_tier = ?");
    params.push(tier);
  }
  if (cursor) {
    if (sort === "latest") {
      where.push("(published_at < ? OR (published_at = ? AND id < ?))");
      params.push(cursor.p, cursor.p, cursor.i);
    } else if (sort === "score") {
      where.push("(score < ? OR (score = ? AND (published_at < ? OR (published_at = ? AND id < ?))))");
      params.push(cursor.s, cursor.s, cursor.p, cursor.p, cursor.i);
    } else {
      where.push(
        "(votes < ? OR (votes = ? AND (score < ? OR (score = ? AND (published_at < ? OR (published_at = ? AND id < ?))))))"
      );
      params.push(cursor.v, cursor.v, cursor.s, cursor.s, cursor.p, cursor.p, cursor.i);
    }
  }

  const sql = `SELECT * FROM articles WHERE ${where.join(" AND ")} ORDER BY ${SORT_SQL[sort]} LIMIT ?`;
  params.push(limit + 1);
  const res = await env.DB.prepare(sql).bind(...params).all();
  const rows = res.results || [];
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = pageRows.map(rowToCard);
  const nextCursor = hasMore && items.length ? cursorFromCard(items[items.length - 1], sort) : null;

  const payload = {
    items,
    next_cursor: nextCursor,
    cached: false,
    date: date || null,
    category: category || null,
  };
  if (isDefaultView) {
    let top5 = null;
    if (env.KV) {
      try {
        const top = await env.KV.get("today_top5", { type: "json" });
        if (top && Array.isArray(top.items)) top5 = top.items;
      } catch (err) {
        top5 = null;
      }
    }
    if (!top5) {
      const topRes = await env.DB.prepare(
        "SELECT * FROM articles WHERE summary_status != 'pending' ORDER BY score DESC, published_at DESC LIMIT 5"
      ).all();
      top5 = (topRes.results || []).map(rowToCard);
    }
    payload.top5 = top5;
  }

  return json(payload, 200, {
    "Cache-Control": cursor ? "private, max-age=0" : "public, max-age=15, s-maxage=60",
  });
}
