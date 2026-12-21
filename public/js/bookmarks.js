// 북마크 & 내 메모 — localStorage 기반(로그인 불필요), JSON 내보내기/가져오기 지원

const STORAGE_KEY = "aivn_bookmarks_v1";
const CHANGE_EVENT = "aivn:bookmarks-changed";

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

export function getBookmarks() {
  return readAll();
}

export function isBookmarked(id) {
  return readAll().some((entry) => entry.id === id);
}

export function toggleBookmark(card) {
  const list = readAll();
  const idx = list.findIndex((entry) => entry.id === card.id);
  if (idx >= 0) {
    list.splice(idx, 1);
    writeAll(list);
    return false;
  }
  if (!card || typeof card.url !== "string" || !/^https:\/\//.test(card.url)) {
    return false;
  }
  list.unshift({
    id: card.id,
    title_ko: card.title_ko || "",
    title_orig: card.title_orig || "",
    url: card.url,
    source: (card.source && card.source.name) || "",
    category: card.category || "",
    summary: card.summary || { summary_3lines: [], why_it_matters: "", action_tip: "" },
    note: "",
    savedAt: new Date().toISOString(),
  });
  writeAll(list);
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

export function removeBookmark(id) {
  const list = readAll().filter((entry) => entry.id !== id);
  writeAll(list);
}

export function exportBookmarksJson() {
  return JSON.stringify(
    { version: 1, exported_at: new Date().toISOString(), bookmarks: readAll() },
    null,
    2
  );
}

export function importBookmarksJson(text) {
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
  let added = 0;
  for (let i = 0; i < incoming.length; i++) {
    const raw = incoming[i];
    if (!isValidEntry(raw) || existing.has(raw.id)) continue;
    list.unshift({
      id: raw.id,
      title_ko: String(raw.title_ko || "").slice(0, 300),
      title_orig: String(raw.title_orig || "").slice(0, 300),
      url: raw.url,
      source: String(raw.source || "").slice(0, 100),
      category: String(raw.category || "").slice(0, 20),
      summary: raw.summary && typeof raw.summary === "object" ? raw.summary : { summary_3lines: [], why_it_matters: "", action_tip: "" },
      note: String(raw.note || "").slice(0, 500),
      savedAt: raw.savedAt || new Date().toISOString(),
    });
    existing.add(raw.id);
    added += 1;
  }
  writeAll(list);
  return added;
}

export function onBookmarksChanged(callback) {
  window.addEventListener(CHANGE_EVENT, callback);
}
