// 사용자 인증 공통 라이브러리 (Cloudflare Pages Functions)
//  * 비밀번호: Web Crypto PBKDF2-SHA256 10,000회 + 16바이트 랜덤 솔트 → 'salt_hex:hash_hex'
//    (Workers 무료 CPU 10ms 예산 안에서 동작하도록 반복 횟수를 10,000회로 유지한다)
//  * 세션: HMAC-SHA256 서명 토큰을 HttpOnly; Secure; SameSite=Lax 쿠키(aivn_session, 7일)로 발급·검증
//    토큰 형식: base64url(JSON payload) + '.' + base64url(HMAC-SHA256(payload))

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const SESSION_COOKIE = "aivn_session";
export const SESSION_MAX_AGE = 604800; // 7일(초)
const PBKDF2_ITERATIONS = 10000;
const PBKDF2_KEY_BYTES = 32;
const SALT_BYTES = 16;

// ---------------------------------------------------------------------------
// 바이트/인코딩 헬퍼
// ---------------------------------------------------------------------------
function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

function hexToBytes(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function timingSafeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---------------------------------------------------------------------------
// 비밀번호 해시 (PBKDF2-SHA256)
// ---------------------------------------------------------------------------
async function pbkdf2Derive(password, saltBytes, iterations, lengthBytes) {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations },
    keyMaterial,
    lengthBytes * 8
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const derived = await pbkdf2Derive(String(password), salt, PBKDF2_ITERATIONS, PBKDF2_KEY_BYTES);
  return bytesToHex(salt) + ":" + bytesToHex(derived);
}

export async function verifyPassword(password, stored) {
  if (typeof stored !== "string") return false;
  const parts = stored.split(":");
  if (parts.length !== 2) return false;
  const salt = hexToBytes(parts[0]);
  const expected = hexToBytes(parts[1]);
  if (!salt || !expected || salt.length < 8 || expected.length < 16) return false;
  let derived;
  try {
    derived = await pbkdf2Derive(String(password), salt, PBKDF2_ITERATIONS, expected.length);
  } catch (err) {
    return false;
  }
  return timingSafeEqual(derived, expected);
}

// ---------------------------------------------------------------------------
// 세션 토큰 (HMAC-SHA256)
// ---------------------------------------------------------------------------
async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
}

export async function createSessionToken(user, env, nowSec) {
  const secret = env && env.AUTH_SESSION_SECRET;
  if (!secret) throw new Error("AUTH_SESSION_SECRET_missing");
  const iat = typeof nowSec === "number" ? nowSec : Math.floor(Date.now() / 1000);
  const payload = {
    uid: Number(user.id),
    email: String(user.email),
    role: String(user.role),
    iat,
    exp: iat + SESSION_MAX_AGE,
  };
  const payloadB64 = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await hmacKey(secret);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payloadB64));
  return payloadB64 + "." + bytesToBase64Url(new Uint8Array(signature));
}

export async function verifySessionToken(token, env, nowSec) {
  const secret = env && env.AUTH_SESSION_SECRET;
  if (!secret || typeof token !== "string") return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const payloadB64 = token.slice(0, dot);
  const sigBytes = base64UrlToBytes(token.slice(dot + 1));
  const payloadBytes = base64UrlToBytes(payloadB64);
  if (!sigBytes || !payloadBytes) return null;

  let expectedSig;
  try {
    const key = await hmacKey(secret);
    expectedSig = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payloadB64)));
  } catch (err) {
    return null;
  }
  if (!timingSafeEqual(sigBytes, expectedSig)) return null;

  let payload;
  try {
    payload = JSON.parse(decoder.decode(payloadBytes));
  } catch (err) {
    return null;
  }
  if (!payload || typeof payload !== "object") return null;
  const now = typeof nowSec === "number" ? nowSec : Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= now) return null;
  if (!Number.isInteger(payload.uid) || typeof payload.email !== "string" || typeof payload.role !== "string") {
    return null;
  }
  return payload;
}

// ---------------------------------------------------------------------------
// 쿠키 헬퍼
// ---------------------------------------------------------------------------
export function parseCookies(request) {
  const header = request.headers.get("Cookie") || "";
  const map = {};
  if (!header) return map;
  const parts = header.split(";");
  for (let i = 0; i < parts.length; i++) {
    const idx = parts[i].indexOf("=");
    if (idx <= 0) continue;
    const name = parts[i].slice(0, idx).trim();
    if (!name) continue;
    let value = parts[i].slice(idx + 1).trim();
    if (value.length >= 2 && value[0] === '"' && value[value.length - 1] === '"') {
      value = value.slice(1, -1);
    }
    try {
      map[name] = decodeURIComponent(value);
    } catch (err) {
      map[name] = value;
    }
  }
  return map;
}

export function getSessionCookie(request) {
  return parseCookies(request)[SESSION_COOKIE] || "";
}

export function buildSessionCookie(token) {
  return (
    SESSION_COOKIE +
    "=" +
    token +
    "; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=" +
    SESSION_MAX_AGE
  );
}

export function buildClearSessionCookie() {
  return (
    SESSION_COOKIE +
    "=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT"
  );
}

// 쿠키의 서명 세션을 검증하고 D1 users 행에서 최신 사용자 정보를 읽는다.
// (계정 삭제·role 변경이 즉시 반영되고, 서명이 맞아도 없는 계정이면 미인증으로 처리)
export async function getSessionUser(request, env) {
  const token = getSessionCookie(request);
  if (!token) return null;
  const payload = await verifySessionToken(token, env);
  if (!payload) return null;
  if (env && env.DB) {
    try {
      const row = await env.DB.prepare("SELECT id, email, role FROM users WHERE id = ?")
        .bind(payload.uid)
        .first();
      if (!row) return null;
      return { id: row.id, email: row.email, role: row.role };
    } catch (err) {
      return null;
    }
  }
  return { id: payload.uid, email: payload.email, role: payload.role };
}

// ---------------------------------------------------------------------------
// 입력 검증
// ---------------------------------------------------------------------------
export function normalizeEmail(raw) {
  return String(raw || "").trim().toLowerCase();
}

export function isValidEmail(email) {
  return (
    typeof email === "string" &&
    email.length >= 3 &&
    email.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  );
}

export function validatePassword(password) {
  if (typeof password !== "string" || password.length === 0) return "비밀번호를 입력해 주세요.";
  if (password.length < 6) return "비밀번호는 6자 이상이어야 합니다.";
  if (password.length > 200) return "비밀번호는 200자 이하여야 합니다.";
  return "";
}

export function publicUser(user) {
  return { id: user.id, email: user.email, role: user.role };
}

export function isoNow() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}
