// /api/bookmarks — 로그인 사용자 클라우드 북마크 (GET / POST / DELETE)
//  * 로그인 필수(미인증 401)
//  * GET    : 내 북마크 기사 ID 목록(article_ids) + 기사 카드 목록(items)
//  * POST   : { article_id } 단건 추가 또는 { article_ids: [...] } 일괄 병합(INSERT OR IGNORE)
//  * DELETE : { article_id } 삭제
import { json, jsonError, readJsonBody } from "./_lib/http.js";
import { getSessionUser } from "./_lib/auth.js";
import { rowToCard } from "./_lib/serialize.js";

const MAX_ARTICLES_PER_MERGE = 500;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function requireDb(env) {
  if (!env.DB) return jsonError(503, "db_unavailable", "D1 바인딩이 없습니다.");
  return null;
}

function requireUser(request, env) {
  return getSessionUser(request, env);
}

function normalizeArticleId(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  const id = String(raw).trim();
  return ID_PATTERN.test(id) ? id : "";
}

async function listBookmarks(env, userId) {
  const res = await env.DB.prepare(
    "SELECT a.*, ub.created_at AS bookmarked_at FROM user_bookmarks ub " +
      "JOIN articles a ON a.id = ub.article_id " +
      "WHERE ub.user_id = ? ORDER BY ub.created_at DESC, ub.rowid DESC"
  )
    .bind(userId)
    .all();
  const rows = res.results || [];
  const items = [];
  for (let i = 0; i < rows.length; i++) {
    const card = rowToCard(rows[i]);
    card.bookmarked_at = rows[i].bookmarked_at;
    items.push(card);
  }
  return { article_ids: items.map((item) => item.id), items };
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const dbErr = requireDb(env);
  if (dbErr) return dbErr;
  const user = await requireUser(request, env);
  if (!user) return jsonError(401, "unauthenticated", "로그인이 필요합니다.");

  const list = await listBookmarks(env, user.id);
  return json(
    { ok: true, article_ids: list.article_ids, items: list.items },
    200,
    { "Cache-Control": "private, no-store" }
  );
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const dbErr = requireDb(env);
  if (dbErr) return dbErr;
  const user = await requireUser(request, env);
  if (!user) return jsonError(401, "unauthenticated", "로그인이 필요합니다.");

  const parsed = await readJsonBody(request, 32768);
  if (!parsed.ok) return jsonError(400, "invalid_body", "요청 본문을 읽을 수 없습니다.");

  const body = parsed.data;
  let rawIds = [];
  if (Array.isArray(body.article_ids)) {
    rawIds = body.article_ids;
  } else if (body.article_id !== undefined && body.article_id !== null) {
    rawIds = [body.article_id];
  } else {
    return jsonError(400, "invalid_article_id", "article_id 가 필요합니다.");
  }

  const ids = [];
  const seen = new Set();
  for (let i = 0; i < rawIds.length; i++) {
    const id = normalizeArticleId(rawIds[i]);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (!ids.length) return jsonError(400, "invalid_article_id", "유효한 article_id 가 없습니다.");
  if (ids.length > MAX_ARTICLES_PER_MERGE) {
    return jsonError(400, "too_many_articles", "한 번에 최대 " + MAX_ARTICLES_PER_MERGE + "개까지 저장할 수 있습니다.");
  }

  const now = new Date().toISOString();
  const placeholders = ids.map(() => "?").join(",");
  const sql =
    "INSERT OR IGNORE INTO user_bookmarks (user_id, article_id, created_at) " +
    "SELECT ?, id, ? FROM articles WHERE id IN (" + placeholders + ")";
  const run = await env.DB.prepare(sql).bind(user.id, now, ...ids).run();
  const added = run && run.meta && typeof run.meta.changes === "number" ? run.meta.changes : 0;

  const list = await listBookmarks(env, user.id);
  return json(
    { ok: true, added, article_ids: list.article_ids },
    200,
    { "Cache-Control": "private, no-store" }
  );
}

export async function onRequestDelete(context) {
  const { request, env } = context;
  const dbErr = requireDb(env);
  if (dbErr) return dbErr;
  const user = await requireUser(request, env);
  if (!user) return jsonError(401, "unauthenticated", "로그인이 필요합니다.");

  const parsed = await readJsonBody(request, 4096);
  if (!parsed.ok) return jsonError(400, "invalid_body", "요청 본문을 읽을 수 없습니다.");

  const id = normalizeArticleId(parsed.data.article_id);
  if (!id) return jsonError(400, "invalid_article_id", "유효한 article_id 가 필요합니다.");

  const run = await env.DB.prepare("DELETE FROM user_bookmarks WHERE user_id = ? AND article_id = ?")
    .bind(user.id, id)
    .run();
  const removed = run && run.meta && typeof run.meta.changes === "number" ? run.meta.changes : 0;

  const list = await listBookmarks(env, user.id);
  return json(
    { ok: true, removed, article_ids: list.article_ids },
    200,
    { "Cache-Control": "private, no-store" }
  );
}
