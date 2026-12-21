// GET /api/auth/me — 현재 로그인 상태와 사용자 정보
import { json } from "../_lib/http.js";
import { getSessionUser, publicUser } from "../_lib/auth.js";

export async function onRequestGet(context) {
  const { request, env } = context;
  const user = await getSessionUser(request, env);
  return json(
    { authenticated: Boolean(user), user: user ? publicUser(user) : null },
    200,
    { "Cache-Control": "no-store" }
  );
}
