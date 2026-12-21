// POST /api/auth/login — 이메일+비밀번호 검증 후 세션 쿠키 발급
import { json, jsonError, readJsonBody } from "../_lib/http.js";
import {
  normalizeEmail,
  isValidEmail,
  verifyPassword,
  createSessionToken,
  buildSessionCookie,
  publicUser,
} from "../_lib/auth.js";

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.DB) return jsonError(503, "db_unavailable", "D1 바인딩이 없습니다.");

  const parsed = await readJsonBody(request, 4096);
  if (!parsed.ok) return jsonError(400, "invalid_body", "요청 본문을 읽을 수 없습니다.");

  const body = parsed.data;
  const email = normalizeEmail(body.email);
  const password = typeof body.password === "string" ? body.password : "";

  if (!isValidEmail(email) || !password) {
    return jsonError(401, "invalid_credentials", "이메일 또는 비밀번호가 올바르지 않습니다.");
  }

  let row = null;
  try {
    row = await env.DB.prepare("SELECT id, email, password_hash, role FROM users WHERE email = ?")
      .bind(email)
      .first();
  } catch (err) {
    return jsonError(500, "login_failed", "로그인하지 못했습니다.");
  }

  const ok = row ? await verifyPassword(password, row.password_hash) : false;
  if (!ok) {
    return jsonError(401, "invalid_credentials", "이메일 또는 비밀번호가 올바르지 않습니다.");
  }

  const user = { id: row.id, email: row.email, role: row.role };
  let token;
  try {
    token = await createSessionToken(user, env);
  } catch (err) {
    return jsonError(500, "session_failed", "세션을 생성하지 못했습니다.");
  }

  return json(
    { ok: true, authenticated: true, user: publicUser(user) },
    200,
    {
      "Set-Cookie": buildSessionCookie(token),
      "Cache-Control": "no-store",
    }
  );
}
