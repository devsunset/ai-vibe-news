// 북마크 & 내 메모 — 비로그인: localStorage / 로그인: /api/bookmarks 서버 동기화
//  * 로그인 시 기존 localStorage 북마크를 서버에 자동 병합(POST article_ids) 후 서버 기준으로 재동기화
//  * 로그인 상태의 토글·삭제는 서버 API(POST/DELETE /api/bookmarks)를 즉시 호출한다
//  * 로그아웃 시 로컬 북마크 상태를 초기화한다 (다음 사용자에게 이전 계정 북마크가 남지 않게)
import { fetchBookmarks, mergeBookmarksApi, addBookmarkApi, deleteBookmarkApi } from "./api.js?v=1.0.0";

const STORAGE_KEY = "aivn_bookmarks_v1";
const CHANGE_EVENT = "aivn:bookmarks-changed";

let remoteMode = false;

function isValidEntry(entry) {
  return Boolean(
    entry &&
      typeof entry === "object" &&
      typeof entry.id === "string" &&
      entry.id.length > 0 &&
      typeof entry.url === "string" &&
      /^https:\/\//.test(entry.url)
  );
}

function readAll() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidEntry);
  } catch (err) {
    return [];
  }
}

function writeAll(list) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch (err) {
    // 저장 공간 부족 등은 조용히 무시
  }
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}

function entryFromCard(card, previous) {
  const sourceName =
    (card.source && card.source.name) || (typeof card.source === "string" ? card.source : "") || "";
  const summary =
    card.summary && typeof card.summary === "object"
      ? card.summary
      : { summary_3lines: [], why_it_matters: "", action_tip: "" };
  return {
    id: card.id,
    title_ko: card.title_ko || "",
    title_orig: card.title_orig || "",
    url: card.url,
    source: sourceName,
    source_lang:
      (card.source_lang && String(card.source_lang)) ||
      (card.source && card.source.lang && String(card.source.lang)) ||
      (previous && previous.source_lang) ||
      "",
    category: card.category || "",
    summary,
    note: previous && previous.note ? previous.note : "",
    savedAt: card.bookmarked_at || card.savedAt || new Date().toISOString(),
    published_at: card.published_at || (previous && previous.published_at) || "",
    pricing_tier: card.pricing_tier || (previous && previous.pricing_tier) || "",
    // 북마크 화면 '인기순' 정렬용 — 서버 북마크 카드/피드 카드에서 함께 보존한다.
    votes: Number(card.votes) || (previous && Number(previous.votes)) || 0,
    score: Number(card.score) || (previous && Number(previous.score)) || 0,
  };
}

export function setBookmarkRemote(enabled) {
  remoteMode = Boolean(enabled);
}

export function isRemoteBookmarks() {
  return remoteMode;
}

export function getBookmarks() {
  return readAll();
}

export function isBookmarked(id) {
  return readAll().some((entry) => entry.id === id);
}

export async function toggleBookmark(card) {
  const list = readAll();
  const idx = list.findIndex((entry) => entry.id === card.id);
  if (idx >= 0) {
    if (remoteMode) {
      await deleteBookmarkApi(card.id);
    }
    writeAll(list.filter((entry) => entry.id !== card.id));
    return false;
  }
  if (!card || typeof card.url !== "string" || !/^https:\/\//.test(card.url)) {
    return false;
  }
  if (remoteMode) {
    await addBookmarkApi(card.id);
  }
  const entry = entryFromCard(card, null);
  entry.note = "";
  writeAll([entry].concat(list));
  return true;
}

export function updateNote(id, note) {
  const list = readAll();
  const entry = list.find((item) => item.id === id);
  if (!entry) return false;
  entry.note = String(note || "").slice(0, 500);
  writeAll(list);
  return true;
}

export async function removeBookmark(id) {
  if (remoteMode) {
    await deleteBookmarkApi(id);
  }
  writeAll(readAll().filter((entry) => entry.id !== id));
}

export function clearLocalBookmarks() {
  writeAll([]);
}

// 로그인 성공 시: localStorage 북마크를 서버에 병합한 뒤, 서버 북마크 기준으로 로컬을 맞춘다.
// 이미 로그인된 세션으로 앱을 시작할 때는 로컬이 서버의 사본이므로 mergeLocal:false 로 서버 기준만 받아온다
// (다른 기기에서 삭제한 북마크가 이 기기의 오래된 localStorage 에서 되살아나지 않게).
export async function syncBookmarksWithServer(options) {
  const mergeLocal = !options || options.mergeLocal !== false;
  const local = readAll();
  if (mergeLocal) {
    const localIds = local.map((entry) => entry.id).filter(Boolean);
    if (localIds.length) {
      try {
        await mergeBookmarksApi(localIds);
      } catch (err) {
        // 병합 실패해도 서버 목록 조회는 계속 시도한다 (이미 로그인된 세션이 유효할 수 있음)
        if (err && (err.status === 401 || err.status === 403)) throw err;
      }
    }
  }
  const data = await fetchBookmarks();
  const items = data && Array.isArray(data.items) ? data.items : [];
  const previousById = new Map(local.map((entry) => [entry.id, entry]));
  const next = [];
  for (let i = 0; i < items.length; i++) {
    const card = items[i];
    if (!card || typeof card.url !== "string" || !/^https:\/\//.test(card.url)) continue;
    next.push(entryFromCard(card, previousById.get(card.id)));
  }
  remoteMode = true;
  writeAll(next);
  return next.length;
}

export function exportBookmarksJson() {
  return JSON.stringify(
    { version: 1, exported_at: new Date().toISOString(), bookmarks: readAll() },
    null,
    2
  );
}

export async function importBookmarksJson(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return -1;
  }
  const incoming = Array.isArray(data) ? data : data && Array.isArray(data.bookmarks) ? data.bookmarks : null;
  if (!incoming) return -1;
  const list = readAll();
  const existing = new Set(list.map((entry) => entry.id));
  const addedIds = [];
  for (let i = 0; i < incoming.length; i++) {
    const raw = incoming[i];
    if (!isValidEntry(raw) || existing.has(raw.id)) continue;
    list.unshift({
      id: raw.id,
      title_ko: String(raw.title_ko || "").slice(0, 300),
      title_orig: String(raw.title_orig || "").slice(0, 300),
      url: raw.url,
      source: String(raw.source || "").slice(0, 100),
      source_lang: String(raw.source_lang || "").slice(0, 10),
      category: String(raw.category || "").slice(0, 20),
      summary:
        raw.summary && typeof raw.summary === "object"
          ? raw.summary
          : { summary_3lines: [], why_it_matters: "", action_tip: "" },
      note: String(raw.note || "").slice(0, 500),
      savedAt: raw.savedAt || new Date().toISOString(),
      published_at: raw.published_at || "",
      pricing_tier: raw.pricing_tier || "",
    });
    existing.add(raw.id);
    addedIds.push(raw.id);
  }
  writeAll(list);
  if (remoteMode && addedIds.length) {
    try {
      await mergeBookmarksApi(addedIds);
    } catch (err) {
      // 서버 병합 실패는 조용히 무시 — 다음 로그인 동기화에서 다시 병합된다.
    }
  }
  return addedIds.length;
}

export function onBookmarksChanged(callback) {
  window.addEventListener(CHANGE_EVENT, callback);
}
