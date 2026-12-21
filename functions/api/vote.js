// POST /api/vote  { "article_id": "16hex", "turnstile_token": "..." }
// '유용해요(👍)' 투표 — Turnstile 봇 검증 필수 + IP 해시 원장으로 중복 방지.
// D1 쓰기는 투표와 배치 Upsert 로만 한정한다(조회수 DB 쓰기 없음, v3.1 하드닝 ④).

import { json, jsonError, readJsonBody, sha256Hex, getClientIp } from "./_lib/http.js";

const ARTICLE_ID_RE = /^[a-f0-9]{16}$/;

async function verifyTurnstile(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return { ok: false, error: "turnstile_not_configured" };
  if (!token || typeof token !== "string" || token.length > 2048) return { ok: false, error: "missing_turnstile_token" };
  const form = new URLSearchParams();
  form.set("secret", env.TURNSTILE_SECRET);
  form.set("response", token);
  if (ip && ip !== "unknown") form.set("remoteip", ip);
  try {
    const resp = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    if (!resp.ok) return { ok: false, error: "turnstile_unreachable" };
    const data = await resp.json();
    return data && data.success === true ? { ok: true } : { ok: false, error: "turnstile_failed" };
  } catch (err) {
    return { ok: false, error: "turnstile_unreachable" };
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.DB) return jsonError(503, "db_unavailable", "D1 바인딩이 없습니다.");

  const body = await readJsonBody(request, 4096);
  if (!body.ok) return jsonError(400, body.error, "요청 본문이 올바르지 않습니다.");
  const articleId = typeof body.data.article_id === "string" ? body.data.article_id.trim() : "";
  if (!ARTICLE_ID_RE.test(articleId)) {
    return jsonError(400, "invalid_article_id", "article_id 형식이 올바르지 않습니다.");
  }

  const ip = getClientIp(request);
  const token = body.data.turnstile_token || request.headers.get("cf-turnstile-response") || "";
  const turnstile = await verifyTurnstile(env, token, ip);
  if (!turnstile.ok) {
    const status = turnstile.error === "turnstile_not_configured" ? 503 : 403;
    return jsonError(status, turnstile.error, "봇 검증(Turnstile)을 통과하지 못했습니다.");
  }

  const water = env.VOTE_SALT || "ai-vibe-news-vote-salt";
  const voterHash = (await sha256Hex(`${ip}|${water}`)).slice(0, 32);

  const existing = await env.DB.prepare("SELECT votes FROM articles WHERE id = ?").bind(articleId).first();
  if (!existing) return jsonError(404, "not_found", "기사를 찾을 수 없습니다.");

  const insertResult = await env.DB.prepare(
    "INSERT OR IGNORE INTO vote_ledger (article_id, voter_hash) VALUES (?, ?)"
  ).bind(articleId, voterHash).run();
  const inserted = ((insertResult.meta && insertResult.meta.changes) || 0) > 0;

  if (!inserted) {
    return json({ ok: true, article_id: articleId, votes: existing.votes, already_voted: true }, 200, {
      "Cache-Control": "no-store",
    });
  }

  const updated = await env.DB.prepare(
    "UPDATE articles SET votes = votes + 1 WHERE id = ? RETURNING votes"
  ).bind(articleId).first();

  return json(
    { ok: true, article_id: articleId, votes: updated ? updated.votes : existing.votes + 1, already_voted: false },
    200,
    { "Cache-Control": "no-store" }
  );
}
