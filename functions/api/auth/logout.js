// POST /api/auth/logout — 세션 쿠키 만료
import { json } from "../_lib/http.js";
import { buildClearSessionCookie } from "../_lib/auth.js";

export async function onRequestPost() {
  return json(
    { ok: true, authenticated: false, user: null },
    200,
    {
      "Set-Cookie": buildClearSessionCookie(),
      "Cache-Control": "no-store",
    }
  );
}
