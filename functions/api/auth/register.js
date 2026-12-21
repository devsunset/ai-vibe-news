// POST /api/auth/register — 일반 사용자 회원가입 (role='user') + 즉시 세션 쿠키 발급
import { json, jsonError, readJsonBody } from "../_lib/http.js";
import {
  normalizeEmail,
  isValidEmail,
  validatePassword,
  hashPassword,
  createSessionToken,
  buildSessionCookie,
  publicUser,
  isoNow,
} from "../_lib/auth.js";

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.DB) return jsonError(503, "db_unavailable", "D1 바인딩이 없습니다.");

  const parsed = await readJsonBody(request, 4096);
  if (!parsed.ok) return jsonError(400, "invalid_body", "요청 본문을 읽을 수 없습니다.");

  const body = parsed.data;
  const email = normalizeEmail(body.email);
  const password = body.password;

  if (!isValidEmail(email)) {
    return jsonError(400, "invalid_email", "올바른 이메일 주소를 입력해 주세요.");
  }
  const passwordError = validatePassword(password);
  if (passwordError) {
    return jsonError(400, "invalid_password", passwordError);
  }

  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) {
    return jsonError(409, "email_taken", "이미 가입된 이메일입니다.");
  }

  let passwordHash;
  try {
    passwordHash = await hashPassword(password);
  } catch (err) {
    return jsonError(500, "hash_failed", "계정을 생성하지 못했습니다.");
  }

  let created;
  try {
    const run = await env.DB.prepare(
      "INSERT INTO users (email, password_hash, role, created_at) VALUES (?, ?, 'user', ?)"
    )
      .bind(email, passwordHash, isoNow())
      .run();
    const id = run && run.meta ? run.meta.last_row_id : null;
    if (id !== null && id !== undefined) {
      created = { id: Number(id), email, role: "user" };
    } else {
      created = await env.DB.prepare("SELECT id, email, role FROM users WHERE email = ?").bind(email).first();
    }
  } catch (err) {
    const message = String((err && err.message) || "");
    if (/UNIQUE/i.test(message)) {
      return jsonError(409, "email_taken", "이미 가입된 이메일입니다.");
    }
    return jsonError(500, "register_failed", "계정을 생성하지 못했습니다.");
  }
  if (!created) return jsonError(500, "register_failed", "계정을 생성하지 못했습니다.");

  let token;
  try {
    token = await createSessionToken(created, env);
  } catch (err) {
    return jsonError(500, "session_failed", "세션을 생성하지 못했습니다.");
  }

  return json(
    { ok: true, authenticated: true, user: publicUser(created) },
    201,
    {
      "Set-Cookie": buildSessionCookie(token),
      "Cache-Control": "no-store",
    }
  );
}
