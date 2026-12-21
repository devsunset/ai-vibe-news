// AI·바이브 코딩 뉴스 — SPA 엔트리 (라우팅, 기사 목록/날짜·카테고리 필터, 렌더링)
// 렌더링 보안 원칙: 모든 외부 문자열은 textContent 로만 삽입하고, 링크는 https:// 만 허용한다.

import {
  fetchNews,
  fetchDates,
  searchNews,
  getHealth,
  getAdminStatus,
  createAdminSource,
  updateAdminSource,
  deleteAdminSource,
  voteArticle,
  fetchMe,
  registerAccount,
  loginAccount,
  logoutAccount,
  safeHttpsUrl,
  formatRelativeTime,
  formatDateTime,
  CATEGORY_LABELS,
  normalizeCategoryKey,
  PRICING_LABELS,
} from "./api.js?v=1.0.0";
import {
  getBookmarks,
  isBookmarked,
  toggleBookmark,
  exportBookmarksJson,
  importBookmarksJson,
  onBookmarksChanged,
  setBookmarkRemote,
  syncBookmarksWithServer,
  clearLocalBookmarks,
} from "./bookmarks.js?v=1.0.0";

const THEME_KEY = "aivn_theme";
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const PAGE_SIZE = 40;

function kstDateString(ms) {
  return new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 10);
}

function addDays(dateStr, delta) {
  const t = Date.parse(dateStr + "T00:00:00Z") + delta * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

function formatKoreanDate(dateStr) {
  const parts = String(dateStr).split("-");
  if (parts.length !== 3) return dateStr;
  return parts[0] + "년 " + Number(parts[1]) + "월 " + Number(parts[2]) + "일";
}

const initialToday = kstDateString(Date.now());
const state = {
  view: "feed",
  feed: {
    date: initialToday,
    dateMode: "today",
    // 사용자가 달력에서 날짜를 직접 고르지 않은 기본 '오늘' 모드 여부.
    // 자정(KST) 직후 오늘 기사가 0건일 때 최신 기사가 있는 날짜로 자동 폴백하는 데 쓴다.
    autoToday: true,
    fallbackDate: "",
    category: "",
    sort: "latest",
    cursor: null,
    items: [],
    loading: false,
    done: false,
    generatedAt: null,
  },
  dates: {
    today: initialToday,
    yesterday: addDays(initialToday, -1),
    list: [],
    loaded: false,
  },
  calendar: {
    open: false,
    scope: "feed",
    year: 0,
    month: 0,
  },
  // 북마크 화면 필터 — 기본은 '전체 보기'(날짜 제한 없음) + 최신순
  bookmarks: {
    category: "",
    date: "",
    dateMode: "all",
    sort: "latest",
  },
  turnstileSiteKey: null,
  turnstileScriptPromise: null,
  auth: {
    user: null,
    loaded: false,
  },
  authModal: {
    open: false,
    mode: "login",
    submitting: false,
  },
  // 관리자 동적 소스 관리 (#/admin)
  admin: {
    sources: [],
    category: "all",
    status: "all",
    formOpen: false,
    editingId: null,
    fixedType: "",
    kind: "feed",
    feedType: "rss",
    categoryHint: "cases",
    lang: "en",
    submitting: false,
    confirmDeleteId: "",
    confirmTimer: null,
  },
};

let toastTimer = null;

// ---------------------------------------------------------------------------
// DOM 헬퍼 (textContent 만 사용)
// ---------------------------------------------------------------------------
function appendChildren(node, children) {
  if (children === null || children === undefined || children === false) return;
  if (Array.isArray(children)) {
    for (let i = 0; i < children.length; i++) appendChildren(node, children[i]);
    return;
  }
  if (children instanceof Node) {
    node.appendChild(children);
    return;
  }
  node.appendChild(document.createTextNode(String(children)));
}

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  if (attrs) {
    const keys = Object.keys(attrs);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const value = attrs[key];
      if (value === null || value === undefined || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key === "dataset") {
        const dataKeys = Object.keys(value);
        for (let j = 0; j < dataKeys.length; j++) node.dataset[dataKeys[j]] = value[dataKeys[j]];
      } else if (key.indexOf("on") === 0 && typeof value === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else {
        node.setAttribute(key, value === true ? "" : String(value));
      }
    }
  }
  appendChildren(node, children);
  return node;
}

function $(id) {
  return document.getElementById(id);
}

function showToast(message, isError) {
  const toast = $("toast");
  if (!toast) return;
  toast.textContent = message;
  toast.classList.toggle("error", Boolean(isError));
  toast.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), 3400);
}

// ---------------------------------------------------------------------------
// 테마 (라이트 기본, 다크모드 지원)
// ---------------------------------------------------------------------------
function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  const toggle = $("theme-toggle");
  if (toggle) toggle.textContent = theme === "dark" ? "라이트 모드" : "다크 모드";
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", theme === "dark" ? "#111113" : "#fafaf9");
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch (err) {
    // ignore
  }
}

function initTheme() {
  let theme = "";
  try {
    theme = localStorage.getItem(THEME_KEY) || "";
  } catch (err) {
    theme = "";
  }
  if (theme !== "dark" && theme !== "light") theme = "light";
  applyTheme(theme);
}

// ---------------------------------------------------------------------------
// 날짜 · 카테고리 필터
// ---------------------------------------------------------------------------
function dateEntry(dateStr) {
  const list = state.dates.list || [];
  for (let i = 0; i < list.length; i++) {
    if (list[i].date === dateStr) return list[i];
  }
  return null;
}

// 날짜 인덱스(최신 날짜 내림차순)에서 excludeDate 를 제외하고 기사가 1건 이상 있는
// 가장 최근 날짜를 찾는다. 없으면 "".
function latestAvailableDate(excludeDate) {
  const list = state.dates.list || [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry || !entry.date) continue;
    if (excludeDate && entry.date === excludeDate) continue;
    if ((Number(entry.total) || 0) > 0) return entry.date;
  }
  return "";
}

function categoryLabel(key) {
  const normalized = normalizeCategoryKey(key, "");
  if (normalized) return CATEGORY_LABELS[normalized];
  return key || "";
}

function normalizeCategoryCounts(raw) {
  const categories = {};
  const keys = Object.keys(CATEGORY_LABELS);
  for (let i = 0; i < keys.length; i++) categories[keys[i]] = 0;
  const src = raw || {};
  // 과거 캐시(dates_index)의 models/tools/mcp 등 옛 카테고리 건수도
  // 별칭 표를 거쳐 9종 버킷(llm/coding/agent …/youtube)으로 합산한다.
  const srcKeys = Object.keys(src);
  for (let i = 0; i < srcKeys.length; i++) {
    const key = normalizeCategoryKey(srcKeys[i], "");
    if (!key || !Object.prototype.hasOwnProperty.call(categories, key)) continue;
    categories[key] += Number(src[srcKeys[i]]) || 0;
  }
  return categories;
}

function allDateTotals() {
  const categories = normalizeCategoryCounts({});
  const keys = Object.keys(CATEGORY_LABELS);
  let total = 0;
  const list = state.dates.list || [];
  for (let i = 0; i < list.length; i++) {
    total += Number(list[i].total) || 0;
    const cats = normalizeCategoryCounts(list[i].categories);
    for (let j = 0; j < keys.length; j++) categories[keys[j]] += cats[keys[j]];
  }
  return { total, categories };
}

function currentScopeTotals() {
  if (state.feed.date) {
    const entry = dateEntry(state.feed.date);
    if (entry) return { total: entry.total, categories: normalizeCategoryCounts(entry.categories) };
    return null;
  }
  return allDateTotals();
}

// ---------------------------------------------------------------------------
// 날짜 선택: 네이티브 select 대신 커스텀 달력 팝오버 (메인 피드 · 북마크 공용)
// ---------------------------------------------------------------------------
const CALENDAR_IDS = {
  feed: {
    picker: "date-picker",
    trigger: "date-trigger",
    triggerLabel: "date-trigger-label",
    popover: "date-popover",
    prev: "cal-prev",
    next: "cal-next",
    title: "cal-title",
    today: "cal-today",
    yesterday: "cal-yesterday",
    all: "cal-all",
    grid: "cal-grid",
    tabsWrap: "category-tabs-wrap",
    tabs: "category-tabs",
  },
  bookmarks: {
    picker: "bm-date-picker",
    trigger: "bm-date-trigger",
    triggerLabel: "bm-date-trigger-label",
    popover: "bm-date-popover",
    prev: "bm-cal-prev",
    next: "bm-cal-next",
    title: "bm-cal-title",
    today: "bm-cal-today",
    yesterday: "bm-cal-yesterday",
    all: "bm-cal-all",
    grid: "bm-cal-grid",
    tabsWrap: "bm-category-tabs-wrap",
    tabs: "bm-category-tabs",
  },
};

function normalizeCalendarScope(scope) {
  return scope === "bookmarks" ? "bookmarks" : "feed";
}

function dateFilterState(scope) {
  return normalizeCalendarScope(scope) === "bookmarks" ? state.bookmarks : state.feed;
}

// 북마크 entry 의 published_at 을 KST 날짜 문자열(YYYY-MM-DD)로 바꾼다.
function bookmarkDateKey(entry) {
  const parsed = Date.parse(entry && entry.published_at ? entry.published_at : "");
  return Number.isNaN(parsed) ? "" : kstDateString(parsed);
}

function dateTotal(dateStr, scope) {
  if (normalizeCalendarScope(scope) === "bookmarks") {
    const list = getBookmarks();
    let n = 0;
    for (let i = 0; i < list.length; i++) {
      if (bookmarkDateKey(list[i]) === dateStr) n += 1;
    }
    return n;
  }
  const entry = dateEntry(dateStr);
  return entry ? Number(entry.total) || 0 : 0;
}

function renderDateTrigger(scope) {
  const targetScope = normalizeCalendarScope(scope);
  const label = $(CALENDAR_IDS[targetScope].triggerLabel);
  if (!label) return;
  const filter = dateFilterState(targetScope);
  const mode = filter.dateMode;
  const date = filter.date || "";
  let text = "";
  if (mode === "all" || !date) {
    const total = targetScope === "bookmarks" ? getBookmarks().length : allDateTotals().total;
    text = "📅 전체 (" + total + ")";
  } else {
    let prefix = "";
    if (date === state.dates.today) prefix = "오늘 · ";
    else if (date === state.dates.yesterday) prefix = "어제 · ";
    text = "📅 " + prefix + date + " (" + dateTotal(date, targetScope) + ")";
  }
  label.textContent = text;
  label.title = text;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function dateKeyOf(year, month, day) {
  return year + "-" + pad2(month + 1) + "-" + pad2(day);
}

function renderCalendar() {
  const scope = normalizeCalendarScope(state.calendar.scope);
  const ids = CALENDAR_IDS[scope];
  const grid = $(ids.grid);
  const title = $(ids.title);
  if (!grid || !title) return;
  const filter = dateFilterState(scope);
  const year = state.calendar.year;
  const month = state.calendar.month;
  title.textContent = year + "년 " + (month + 1) + "월";
  grid.replaceChildren();

  const firstWeekday = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  for (let i = 0; i < firstWeekday; i++) grid.appendChild(el("span", { class: "cal-blank", "aria-hidden": "true" }));

  const selected = filter.dateMode === "all" ? "" : filter.date || "";
  for (let day = 1; day <= daysInMonth; day++) {
    const key = dateKeyOf(year, month, day);
    const count = dateTotal(key, scope);
    const isToday = key === state.dates.today;
    const isSelected = key === selected;
    const classes = ["cal-day"];
    if (count > 0) classes.push("has-articles");
    if (isToday) classes.push("is-today");
    if (isSelected) classes.push("is-selected");
    const dateLabel = year + "년 " + (month + 1) + "월 " + day + "일";
    const countLabel = count > 0 ? (scope === "bookmarks" ? "북마크 " : "기사 ") + count + "건" : "없음";
    // 셀 안에는 날짜 숫자만 표시하고, 기사가 있는 날은 아래에 작은 점(dot) 하나만 찍는다.
    // 정확한 건수는 aria-label/title(접근성·툴팁)과 상단 트리거 라벨에 그대로 남긴다.
    const cellChildren = [el("span", { class: "cal-day-num", text: String(day) })];
    if (count > 0) cellChildren.push(el("span", { class: "cal-day-dot", "aria-hidden": "true" }));
    grid.appendChild(
      el(
        "button",
        {
          class: classes.join(" "),
          type: "button",
          role: "gridcell",
          dataset: { date: key },
          "aria-selected": isSelected ? "true" : "false",
          "aria-current": isToday ? "date" : null,
          "aria-label": dateLabel + " (" + countLabel + ")",
          title: dateLabel + " (" + countLabel + ")",
          onClick: () => {
            let mode = "custom";
            if (key === state.dates.today) mode = "today";
            else if (key === state.dates.yesterday) mode = "yesterday";
            closeCalendar();
            selectDate(key, mode, scope);
          },
        },
        cellChildren
      )
    );
  }
}

// 모바일을 포함해 팝오버가 뷰포트 밖으로 나가지 않도록 가로 위치를 보정한다.
function positionCalendarPopover() {
  const scope = normalizeCalendarScope(state.calendar.scope);
  const popover = $(CALENDAR_IDS[scope].popover);
  if (!popover || popover.classList.contains("hidden")) return;
  popover.style.left = "0px";
  const rect = popover.getBoundingClientRect();
  const margin = 8;
  let shift = 0;
  if (rect.right > window.innerWidth - margin) shift -= rect.right - (window.innerWidth - margin);
  if (rect.left + shift < margin) shift += margin - (rect.left + shift);
  popover.style.left = Math.round(shift) + "px";
}

function openCalendar(scope) {
  const targetScope = normalizeCalendarScope(scope || state.calendar.scope);
  const ids = CALENDAR_IDS[targetScope];
  const popover = $(ids.popover);
  const trigger = $(ids.trigger);
  if (!popover || !trigger) return;
  // 다른 스코프의 팝오버가 열려 있으면 먼저 닫는다.
  if (state.calendar.open) {
    const prevIds = CALENDAR_IDS[normalizeCalendarScope(state.calendar.scope)];
    const prevPopover = $(prevIds.popover);
    const prevTrigger = $(prevIds.trigger);
    if (prevPopover && prevPopover !== popover) prevPopover.classList.add("hidden");
    if (prevTrigger && prevTrigger !== trigger) prevTrigger.setAttribute("aria-expanded", "false");
  }
  const filter = dateFilterState(targetScope);
  const base = filter.date && filter.dateMode !== "all" ? filter.date : state.dates.today;
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(base || "");
  const now = new Date(Date.now() + KST_OFFSET_MS);
  state.calendar.year = m ? Number(m[1]) : now.getUTCFullYear();
  state.calendar.month = m ? Number(m[2]) - 1 : now.getUTCMonth();
  state.calendar.scope = targetScope;
  state.calendar.open = true;
  renderCalendar();
  popover.classList.remove("hidden");
  trigger.setAttribute("aria-expanded", "true");
  positionCalendarPopover();
}

function closeCalendar() {
  const scope = normalizeCalendarScope(state.calendar.scope);
  const ids = CALENDAR_IDS[scope];
  const popover = $(ids.popover);
  const trigger = $(ids.trigger);
  if (popover) popover.classList.add("hidden");
  if (trigger) trigger.setAttribute("aria-expanded", "false");
  state.calendar.open = false;
}

function toggleCalendar(scope) {
  const targetScope = normalizeCalendarScope(scope);
  const popover = $(CALENDAR_IDS[targetScope].popover);
  if (
    popover &&
    !popover.classList.contains("hidden") &&
    normalizeCalendarScope(state.calendar.scope) === targetScope &&
    state.calendar.open
  ) {
    closeCalendar();
  } else {
    openCalendar(targetScope);
  }
}

function shiftCalendarMonth(delta) {
  const d = new Date(Date.UTC(state.calendar.year, state.calendar.month + delta, 1));
  state.calendar.year = d.getUTCFullYear();
  state.calendar.month = d.getUTCMonth();
  renderCalendar();
}

// 한 스코프(feed | bookmarks)의 날짜 트리거·달력 팝오버 이벤트를 연결한다.
function bindDatePicker(scope) {
  const ids = CALENDAR_IDS[scope];
  const trigger = $(ids.trigger);
  if (trigger) {
    trigger.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleCalendar(scope);
    });
  }
  const prev = $(ids.prev);
  if (prev) prev.addEventListener("click", () => shiftCalendarMonth(-1));
  const next = $(ids.next);
  if (next) next.addEventListener("click", () => shiftCalendarMonth(1));
  const todayBtn = $(ids.today);
  if (todayBtn) {
    todayBtn.addEventListener("click", () => {
      closeCalendar();
      selectDate(state.dates.today, "today", scope);
    });
  }
  const yesterdayBtn = $(ids.yesterday);
  if (yesterdayBtn) {
    yesterdayBtn.addEventListener("click", () => {
      closeCalendar();
      selectDate(state.dates.yesterday, "yesterday", scope);
    });
  }
  const allBtn = $(ids.all);
  if (allBtn) {
    allBtn.addEventListener("click", () => {
      closeCalendar();
      selectDate("", "all", scope);
    });
  }
}

// 탭이 가로로 넘칠 때만 오른쪽 끝 페이드 힌트를 보여준다(끝까지 스크롤하면 사라짐).
function updateCategoryTabFade(scope) {
  const targetScope = normalizeCalendarScope(scope);
  const ids = CALENDAR_IDS[targetScope];
  const wrap = $(ids.tabsWrap);
  const container = $(ids.tabs);
  if (!wrap || !container) return;
  const scrollable = container.scrollWidth - container.clientWidth > 2;
  const atEnd = container.scrollLeft + container.clientWidth >= container.scrollWidth - 2;
  wrap.classList.toggle("is-scrollable", scrollable);
  wrap.classList.toggle("at-end", !scrollable || atEnd);
}

function categoryTabOptions() {
  const options = [{ key: "", label: "전체" }];
  const keys = Object.keys(CATEGORY_LABELS);
  for (let i = 0; i < keys.length; i++) {
    options.push({ key: keys[i], label: CATEGORY_LABELS[keys[i]] });
  }
  return options;
}

// 선택된 탭이 화면 밖이면 가로 스크롤만 최소한으로 움직여 보이게 한다(세로 스크롤 유발 금지).
// smooth === true(스와이프 전환 등)이면 선택 탭이 탭 바 가운데로 부드럽게 들어오도록 scrollIntoView 한다.
function revealActiveCategoryTab(container, activeButton, smooth) {
  if (!container || !activeButton) return;
  if (smooth && typeof activeButton.scrollIntoView === "function") {
    activeButton.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
    return;
  }
  const left = activeButton.offsetLeft;
  const right = left + activeButton.offsetWidth;
  if (left < container.scrollLeft) container.scrollLeft = Math.max(0, left - 8);
  else if (right > container.scrollLeft + container.clientWidth) container.scrollLeft = right - container.clientWidth + 8;
}

function renderCategoryTabs(options) {
  const smooth = Boolean(options && options.smooth);
  const container = $("category-tabs");
  if (!container) return;
  const prevScrollLeft = container.scrollLeft || 0;
  const tabs = categoryTabOptions();
  container.replaceChildren();
  let activeButton = null;
  for (let i = 0; i < tabs.length; i++) {
    const opt = tabs[i];
    const active = state.feed.category === opt.key;
    const button = el(
      "button",
      {
        class: "cat-tab" + (active ? " active" : ""),
        type: "button",
        role: "tab",
        "aria-selected": active ? "true" : "false",
        dataset: { category: opt.key || "all" },
        onClick: () => {
          setFeedCategory(opt.key);
        },
      },
      [opt.label]
    );
    if (active) activeButton = button;
    container.appendChild(button);
  }
  // 다시 그려도 탭 바의 가로 스크롤 위치가 0 으로 튀지 않게 복원한 뒤 선택 탭을 보이게 한다.
  container.scrollLeft = prevScrollLeft;
  revealActiveCategoryTab(container, activeButton, smooth);
  updateCategoryTabFade("feed");
}

// 피드 분류 탭을 바꾸고 다시 불러온다. 탭 클릭과 좌우 스와이프가 함께 쓴다.
function setFeedCategory(key, options) {
  if (state.feed.category === key) return false;
  state.feed.category = key;
  renderCategoryTabs({ smooth: Boolean(options && options.smoothTab) });
  if (state.view === "feed") {
    loadFeed(true);
    revealFeedStartIfHidden();
  }
  return true;
}

// 스와이프 방향(direction: +1 다음, -1 이전)으로 이웃 분류를 고른다.
// 범위 밖이면 아무 일도 하지 않고 false.
function switchCategoryByDirection(scope, direction) {
  const order = categoryTabOptions().map((opt) => opt.key);
  const current = scope === "bookmarks" ? state.bookmarks.category : state.feed.category;
  const index = order.indexOf(current);
  const nextIndex = index + direction;
  if (index < 0 || nextIndex < 0 || nextIndex >= order.length) return false;
  const next = order[nextIndex];
  if (scope === "bookmarks") return setBookmarkCategory(next, { smoothTab: true });
  return setFeedCategory(next, { smoothTab: true });
}

// 기사 목록이 이미 고정 필터 바 뒤로 지나갔을 때만, 새 분류 목록의 시작(“오늘의 뉴스” 헤드)이
// 고정 바 바로 아래에 오도록 부드럽게 되돌린다. 화면 맨 위(히어로가 보일 때)에서는 아무것도 하지 않는다.
function revealFeedStartIfHidden() {
  const header = document.querySelector(".site-header");
  const filters = document.querySelector("#view-feed .filters");
  const head = document.querySelector("#view-feed .feed-head");
  if (!header || !filters || !head) return;
  const stickyBottom = header.getBoundingClientRect().height + filters.getBoundingClientRect().height;
  const rect = head.getBoundingClientRect();
  if (rect.top >= stickyBottom - 1) return;
  const naturalTop = rect.top + window.scrollY;
  const target = Math.max(0, naturalTop - stickyBottom + 2);
  if (Math.abs(window.scrollY - target) > 4) window.scrollTo({ top: target, behavior: "smooth" });
}

function revealBookmarksStartIfHidden() {
  const header = document.querySelector(".site-header");
  const filters = document.querySelector("#view-bookmarks .bookmarks-filters");
  const list = $("bookmarks-list");
  if (!header || !filters || !list) return;
  const stickyBottom = header.getBoundingClientRect().height + filters.getBoundingClientRect().height;
  const rect = list.getBoundingClientRect();
  if (rect.top >= stickyBottom - 1) return;
  const naturalTop = rect.top + window.scrollY;
  const target = Math.max(0, naturalTop - stickyBottom - 4);
  if (Math.abs(window.scrollY - target) > 4) window.scrollTo({ top: target, behavior: "smooth" });
}

// 북마크 분류 탭을 바꾸고 다시 그린다.
function setBookmarkCategory(key, options) {
  if (state.bookmarks.category === key) return false;
  state.bookmarks.category = key;
  renderBookmarks({ smoothTab: Boolean(options && options.smoothTab) });
  revealBookmarksStartIfHidden();
  return true;
}

// 기사 카드의 카테고리 라벨을 눌렀을 때 — 해당 카테고리 필터를 바로 적용한다.
//  - 북마크 화면: 북마크 카테고리 필터 변경 + 다시 렌더링
//  - 메인 피드: 피드 카테고리 필터 변경 + 상단 탭 활성화 + 다시 불러오기
//  - 검색 화면: 피드 카테고리 필터를 바꾸고 #/feed 로 이동한 뒤 다시 불러오기
function applyCategoryFromCard(rawCategory) {
  const key = normalizeCategoryKey(rawCategory, "");
  if (!key) return;

  if (state.view === "bookmarks") {
    state.bookmarks.category = key;
    renderBookmarks();
    window.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  state.feed.category = key;
  renderCategoryTabs();

  if (state.view === "search") {
    // 해시가 #/feed 로 바뀌면 onRouteChange 가 피드 화면을 보여 준다. 바로 새 카테고리로 다시 불러온다.
    if (location.hash === "#/feed") onRouteChange();
    else location.hash = "#/feed";
    loadFeed(true);
  } else if (state.view === "feed") {
    loadFeed(true);
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// 북마크 화면 카테고리 탭: 현재 날짜 필터 범위 안의 북마크 건수를 내부적으로만 계산해 빈 탭 흐림 처리에 쓴다.
// 탭 옆 건수 숫자는 표시하지 않는다(탭 이름만 표시).
function renderBookmarksCategoryTabs(options) {
  const smooth = Boolean(options && options.smooth);
  const container = $("bm-category-tabs");
  if (!container) return;
  const prevScrollLeft = container.scrollLeft || 0;
  const scopeList = filterBookmarksByDate(getBookmarks());
  const counts = {};
  for (let i = 0; i < scopeList.length; i++) {
    const key = normalizeCategoryKey(scopeList[i].category || "", "");
    if (key) counts[key] = (counts[key] || 0) + 1;
  }
  const tabs = categoryTabOptions();
  container.replaceChildren();
  let activeButton = null;
  for (let i = 0; i < tabs.length; i++) {
    const opt = tabs[i];
    const active = state.bookmarks.category === opt.key;
    const count = opt.key ? Number(counts[opt.key]) || 0 : scopeList.length;
    const button = el(
      "button",
      {
        class: "cat-tab" + (active ? " active" : "") + (count === 0 ? " is-empty" : ""),
        type: "button",
        role: "tab",
        "aria-selected": active ? "true" : "false",
        dataset: { category: opt.key || "all" },
        onClick: () => {
          setBookmarkCategory(opt.key);
        },
      },
      [opt.label]
    );
    if (active) activeButton = button;
    container.appendChild(button);
  }
  container.scrollLeft = prevScrollLeft;
  revealActiveCategoryTab(container, activeButton, smooth);
  updateCategoryTabFade("bookmarks");
}

function selectDate(dateStr, mode, scope) {
  const targetScope = normalizeCalendarScope(scope);
  const filter = dateFilterState(targetScope);
  filter.date = dateStr || "";
  filter.dateMode = mode;
  if (targetScope === "bookmarks") {
    renderBookmarks();
    return;
  }
  // 달력에서 날짜를 직접 고른 뒤에는 자정 폴백을 적용하지 않고 고른 날짜를 그대로 보여 준다.
  filter.autoToday = false;
  filter.fallbackDate = "";
  renderFallbackNote();
  renderDateTrigger("feed");
  renderCategoryTabs();
  if (state.view === "feed") loadFeed(true);
}

// 자정 직후 오늘 기사가 아직 없을 때 최신 날짜로 폴백했다는 짧은 안내를 표시·숨김.
function renderFallbackNote() {
  const noteEl = $("feed-fallback-note");
  if (!noteEl) return;
  const feed = state.feed;
  if (feed.dateMode === "today" && feed.autoToday && feed.fallbackDate) {
    noteEl.textContent =
      "오늘(" + state.dates.today + ") 기사가 아직 없어 최신(" + feed.fallbackDate + ") 기사를 먼저 보여 드려요.";
    noteEl.classList.remove("hidden");
  } else {
    noteEl.textContent = "";
    noteEl.classList.add("hidden");
  }
}

function updateFeedHeading() {
  const titleEl = $("feed-title");
  const summaryEl = $("feed-summary");
  const mode = state.feed.dateMode;
  if (titleEl) {
    if (state.feed.fallbackDate) titleEl.textContent = "최신 뉴스";
    else if (!state.feed.date || mode === "all") titleEl.textContent = "전체 뉴스";
    else if (mode === "today") titleEl.textContent = "오늘의 뉴스";
    else if (mode === "yesterday") titleEl.textContent = "어제의 뉴스";
    else titleEl.textContent = formatKoreanDate(state.feed.date) + " 뉴스";
  }
  if (summaryEl) {
    const bits = [];
    if (state.feed.date) bits.push(state.feed.date);
    if (state.feed.category) bits.push(categoryLabel(state.feed.category));
    const totals = currentScopeTotals();
    if (totals) {
      const count = state.feed.category
        ? Number(totals.categories && totals.categories[state.feed.category]) || 0
        : totals.total;
      bits.push(count + "건");
    }
    bits.push("최근 " + state.feed.items.length + "건 표시");
    summaryEl.textContent = bits.join(" · ");
  }
}

// 자정(KST) 직후에는 오늘(새 날짜)의 기사가 첫 배치 전까지 0건이다.
// 기본 '오늘' 모드(autoToday)에서 오늘 기사가 0건이면 기사가 있는 가장 최근 날짜로 자동 폴백한다.
// 달력에서 날짜를 직접 고른 뒤(autoToday === false)에는 폴백하지 않는다.
function applyAutoTodayFallback() {
  const feed = state.feed;
  if (!state.dates.loaded) return false;
  if (feed.dateMode !== "today" || !feed.autoToday || !state.dates.today) {
    if (feed.fallbackDate) {
      feed.fallbackDate = "";
      renderFallbackNote();
      return true;
    }
    return false;
  }
  const today = state.dates.today;
  const todayEntry = dateEntry(today);
  const todayTotal = todayEntry ? Number(todayEntry.total) || 0 : 0;
  let targetDate = today;
  let fallbackDate = "";
  if (todayTotal === 0) {
    const latest = latestAvailableDate(today);
    if (latest) {
      targetDate = latest;
      fallbackDate = latest;
    }
  }
  const changed = feed.date !== targetDate || feed.fallbackDate !== fallbackDate;
  feed.date = targetDate;
  feed.fallbackDate = fallbackDate;
  renderFallbackNote();
  return changed;
}

// options.initial === true 이면 상태만 반영하고 피드 로드는 호출자가(onRouteChange) 맡는다.
async function loadDates(options) {
  const isInitial = Boolean(options && options.initial);
  try {
    const data = await fetchDates();
    if (!data || !Array.isArray(data.dates)) return;
    state.dates.list = data.dates;
    state.dates.loaded = true;
    if (data.today) {
      state.dates.today = data.today;
      state.dates.yesterday = addDays(data.today, -1);
    }
    const changed = applyAutoTodayFallback();
    renderDateTrigger("feed");
    renderCategoryTabs();
    renderDateTrigger("bookmarks");
    updateFeedHeading();
    if (state.view === "bookmarks") renderBookmarks();
    if (state.calendar.open) {
      renderCalendar();
      positionCalendarPopover();
    }
    if (!isInitial && changed && state.view === "feed") loadFeed(true);
  } catch (err) {
    // 날짜 인덱스를 못 불러와도 기사 목록은 그대로 동작한다.
  }
}

// ---------------------------------------------------------------------------
// 기사 카드
// ---------------------------------------------------------------------------
function buildRelated(related) {
  if (!Array.isArray(related) || !related.length) return null;
  const details = el("details", { class: "related" });
  details.appendChild(el("summary", { text: "관련 출처 " + related.length + "건" }));
  const list = el("ul");
  for (let i = 0; i < related.length; i++) {
    const item = related[i];
    const href = safeHttpsUrl(item && item.url);
    const name = item && item.name ? item.name : "출처";
    if (href) {
      list.appendChild(el("li", {}, [el("a", { href, target: "_blank", rel: "noopener noreferrer", text: name })]));
    } else {
      list.appendChild(el("li", { text: name }));
    }
  }
  details.appendChild(list);
  return details;
}

// 실제 YouTube 영상 URL(youtube.com / m.youtube.com / www.youtube.com / youtu.be) 판별
function isYouTubeUrl(url) {
  const raw = String(url || "").trim();
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === "youtube.com" || host === "youtu.be" || host.endsWith(".youtube.com");
  } catch (err) {
    return /(^|\/\/)(www\.|m\.)?(youtube\.com|youtu\.be)(\/|$)/i.test(raw);
  }
}

// 유튜브 카드 판별 — category 가 youtube 이고 실제 URL 도 YouTube 영상일 때만 true.
// 일반 웹 기사가 youtube 로 오분류돼도 [영상]/[쇼츠] 배지·원문 보기 숨김을 적용하지 않는 이중 가드.
function isYoutubeCard(card) {
  if (!card) return false;
  return normalizeCategoryKey(card.category || "", "") === "youtube" && isYouTubeUrl(card.url);
}

// 유튜브 영상 종류 — /shorts/ 링크면 'shorts'(쇼츠), 그 외(/watch?v= 등)는 'video'(영상)
function youtubeKind(url) {
  return String(url || "").indexOf("/shorts/") !== -1 ? "shorts" : "video";
}

// 기존 D1 데이터 제목 앞에 붙어 있는 [쇼츠] / [영상] 힌트를 제거해 배지와 중복되지 않게 한다.
function stripYoutubeKindPrefix(text) {
  return String(text || "").replace(/^\s*(?:\[(?:쇼츠|영상)\]\s*)+/, "").trim();
}

function createCard(card, options) {
  options = options || {};
  const summary = card.summary || {};
  const lines = Array.isArray(summary.summary_3lines) ? summary.summary_3lines : [];
  const href = safeHttpsUrl(card.url);

  // 1줄 메타: 번호 · 카테고리 · 출처 · 시간 · 무료/유료
  const metaChildren = [];
  if (options.rank) metaChildren.push(el("span", { class: "article-num", text: String(options.rank).padStart(2, "0") }));
  if (card.category) {
    const label = categoryLabel(card.category);
    if (label) {
      metaChildren.push(
        el("button", {
          class: "article-cat article-cat-btn",
          type: "button",
          text: label,
          "aria-label": label + " 카테고리 기사만 보기",
          onClick: () => applyCategoryFromCard(card.category),
        })
      );
    }
  }
  if (card.source && card.source.name) {
    metaChildren.push(el("span", { class: "meta-dot", text: "·" }));
    metaChildren.push(el("span", { text: card.source.name }));
  }
  if (card.published_at) {
    metaChildren.push(el("span", { class: "meta-dot", text: "·" }));
    metaChildren.push(el("span", { text: formatRelativeTime(card.published_at) }));
  }
  if (card.pricing_tier && PRICING_LABELS[card.pricing_tier]) {
    metaChildren.push(el("span", { class: "meta-dot", text: "·" }));
    metaChildren.push(el("span", { text: PRICING_LABELS[card.pricing_tier] }));
  }
  const meta = el("div", { class: "article-meta" }, metaChildren);

  // 2) 제목 (한국어 기사 제목) — 유튜브 카드는 제목 맨 앞에 [쇼츠]/[영상] 배지 표시
  const isYoutube = isYoutubeCard(card);
  const ytKind = isYoutube ? youtubeKind(card.url) : "";
  const ytKindLabel = ytKind === "shorts" ? "쇼츠" : "영상";
  const rawTitleText = card.title_ko || "(제목 없음)";
  const titleText = isYoutube ? (stripYoutubeKindPrefix(rawTitleText) || "(제목 없음)") : rawTitleText;
  const titleLink = href
    ? el("a", { href, target: "_blank", rel: "noopener noreferrer", text: titleText })
    : el("span", { text: titleText });
  const titleChildren = [];
  if (isYoutube) {
    titleChildren.push(el("span", { class: "yt-kind-badge yt-kind-" + ytKind, text: ytKindLabel }));
  }
  titleChildren.push(titleLink);
  const title = el("h2", { class: "article-title" }, titleChildren);

  // 3) 원문 제목 + 원문 보기 ↗ — 한국어 제목 바로 아래 한 줄
  //    유튜브 카드는 모두 한국어 유튜브라 원문 줄(.article-orig-row)을 렌더링하지 않는다(제목 클릭 시 유튜브 링크로 이동).
  const origTitleText = String(card.title_orig || "").trim();
  const origTitle =
    origTitleText && origTitleText !== String(titleText).trim()
      ? el("p", { class: "article-orig-title", text: origTitleText })
      : null;
  const originLink = href
    ? el("a", { class: "card-btn article-origin", href, target: "_blank", rel: "noopener noreferrer", text: "원문 보기 ↗" })
    : null;
  const origRowChildren = [];
  if (originLink) origRowChildren.push(originLink);
  if (origTitle) origRowChildren.push(origTitle);
  const origRow = !isYoutube && origRowChildren.length ? el("div", { class: "article-orig-row" }, origRowChildren) : null;

  // 4) 핵심 한줄 요약 (기존 '왜 중요할까' 라벨 → '핵심 한줄 요약') — 소제목 한 줄 + 아래 본문 줄
  const keyLine = summary.why_it_matters
    ? el("div", { class: "article-why" }, [
        el("strong", { class: "article-why-label", text: "핵심 한줄 요약" }),
        el("p", { class: "article-why-text", text: summary.why_it_matters }),
      ])
    : null;

  // 5) 3줄 요약 — 소제목 라벨 아래 불릿 목록
  const summaryBox = lines.length
    ? el("div", { class: "article-summary-box" }, [
        el("div", { class: "article-section-label", text: "3줄 요약" }),
        el("ul", { class: "article-summary" }, lines.map((line) => el("li", { text: line }))),
      ])
    : null;

  // 6) 바로 해볼 것 — 3줄 요약 아래 라벨 + 내용
  const actionTipBox = summary.action_tip
    ? el("div", { class: "article-tip" }, [
        el("div", { class: "article-section-label", text: "바로 해볼 것" }),
        el("p", { class: "article-tip-text", text: summary.action_tip }),
      ])
    : null;

  // 북마크 · 유용해요 · 링크 복사
  const initiallySaved = isBookmarked(card.id);
  const bookmarkBtn = el("button", {
    class: "card-btn article-bookmark" + (initiallySaved ? " is-active" : ""),
    type: "button",
    text: initiallySaved ? "저장됨" : "북마크",
    "aria-pressed": initiallySaved ? "true" : "false",
    onClick: async () => {
      if (bookmarkBtn.dataset.busy === "1") return;
      bookmarkBtn.dataset.busy = "1";
      bookmarkBtn.disabled = true;
      try {
        const added = await toggleBookmark(card);
        bookmarkBtn.textContent = added ? "저장됨" : "북마크";
        bookmarkBtn.classList.toggle("is-active", added);
        bookmarkBtn.setAttribute("aria-pressed", added ? "true" : "false");
        showToast(added ? "북마크에 저장했습니다." : "북마크에서 제거했습니다.");
      } catch (err) {
        if (!handleApiAuthError(err)) {
          showToast("북마크를 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", true);
        }
      } finally {
        bookmarkBtn.disabled = false;
        delete bookmarkBtn.dataset.busy;
      }
    },
  });

  // 7) #태그 칩 목록
  const tagList = Array.isArray(card.tags) ? card.tags.slice(0, 6) : [];
  let tagsBox = null;
  if (tagList.length) {
    const tagButtons = [];
    for (let i = 0; i < tagList.length; i++) {
      const tag = tagList[i];
      tagButtons.push(
        el("button", {
          class: "tag-btn",
          type: "button",
          text: "#" + tag,
          onClick: () => {
            const input = $("search-input");
            if (input) input.value = tag;
            location.hash = "#/search?q=" + encodeURIComponent(tag);
          },
        })
      );
    }
    tagsBox = el("div", { class: "tags" }, tagButtons);
  }

  // 참고 정보 — 있는 기사만: 관련 출처 (태그 아래 · 액션 바 위)
  const related = buildRelated(card.related);
  const extraBox = related ? el("div", { class: "article-detail" }, [related]) : null;

  // 카드 하단 액션 바 — 북마크 · 유용해요 · 링크 복사 (모두 같은 30px 소프트 버튼)
  const actionButtons = [];
  actionButtons.push(bookmarkBtn);
  if (!options.hideVote && card.id) {
    const voteBtn = el("button", {
      class: "card-btn vote-btn",
      type: "button",
      text: "유용해요" + (card.votes ? " " + card.votes : ""),
      "aria-pressed": "false",
      onClick: () => handleVote(card, voteBtn),
    });
    actionButtons.push(voteBtn);
  }
  actionButtons.push(
    el("button", {
      class: "card-btn copy-link-btn",
      type: "button",
      text: "링크 복사",
      onClick: async () => {
        if (!href) {
          showToast("https 링크만 복사할 수 있습니다.", true);
          return;
        }
        try {
          await navigator.clipboard.writeText(href);
          showToast("링크를 복사했습니다.");
        } catch (err) {
          showToast("클립보드에 접근할 수 없습니다.", true);
        }
      },
    })
  );
  const actionsLeft = el("div", { class: "card-actions-left" }, actionButtons);
  const foot = el("div", { class: "card-actions" }, [actionsLeft]);
  // 카드 위→아래: 메타 → 제목 → 원문제목(+원문 보기) → 핵심 한줄 요약 → 3줄 요약 → 바로 해볼 것 → #태그 → (참고 정보) → 액션 바
  const children = [meta, title, origRow, keyLine, summaryBox, actionTipBox, tagsBox, extraBox, foot];
  return el("article", { class: "article-item" }, children);
}

// ---------------------------------------------------------------------------
// 유용해요 투표 (Turnstile) — 조회수 DB 쓰기 없음
// ---------------------------------------------------------------------------
async function getTurnstileSiteKey() {
  if (state.turnstileSiteKey !== null) return state.turnstileSiteKey;
  try {
    const health = await getHealth();
    state.turnstileSiteKey = health && health.turnstile_site_key ? health.turnstile_site_key : "";
  } catch (err) {
    state.turnstileSiteKey = "";
  }
  return state.turnstileSiteKey;
}

function loadTurnstileScript() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (state.turnstileScriptPromise) return state.turnstileScriptPromise;
  state.turnstileScriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.onload = () => resolve(window.turnstile);
    script.onerror = () => reject(new Error("Turnstile 스크립트를 불러오지 못했습니다."));
    document.head.appendChild(script);
  });
  return state.turnstileScriptPromise;
}

async function getTurnstileToken(siteKey) {
  const turnstile = await loadTurnstileScript();
  if (!turnstile) throw new Error("Turnstile 초기화 실패");
  const container = $("turnstile-container");
  if (!container) throw new Error("Turnstile 컨테이너 없음");
  container.classList.remove("hidden");
  container.replaceChildren();
  return new Promise((resolve) => {
    let settled = false;
    function finish(token) {
      if (settled) return;
      settled = true;
      container.classList.add("hidden");
      container.replaceChildren();
      resolve(token || "");
    }
    let widgetId = null;
    try {
      widgetId = turnstile.render(container, {
        sitekey: siteKey,
        action: "vote",
        appearance: "interaction-only",
        callback: (token) => finish(token),
        "error-callback": () => finish(""),
        "expired-callback": () => finish(""),
        "timeout-callback": () => finish(""),
      });
    } catch (err) {
      finish("");
      return;
    }
    setTimeout(() => {
      try {
        if (widgetId !== null) turnstile.reset(widgetId);
      } catch (e) {
        // ignore
      }
    }, 20000);
    setTimeout(() => finish(""), 35000);
  });
}

async function handleVote(card, button) {
  if (!button || button.disabled) return;
  button.disabled = true;
  try {
    const siteKey = await getTurnstileSiteKey();
    if (!siteKey) {
      showToast("투표 기능이 준비되지 않았습니다. (Turnstile 사이트 키 미설정)", true);
      return;
    }
    const token = await getTurnstileToken(siteKey);
    if (!token) {
      showToast("봇 검증에 실패했습니다. 다시 시도해 주세요.", true);
      return;
    }
    const data = await voteArticle(card.id, token);
    card.votes = data.votes;
    button.textContent = "유용해요 " + data.votes + (data.already_voted ? " (이미 투표)" : "");
    button.classList.add("is-active");
    button.setAttribute("aria-pressed", "true");
    showToast(data.already_voted ? "이미 투표한 기사입니다." : "유용해요 투표를 반영했습니다.");
  } catch (err) {
    showToast("투표 실패: " + (err && err.message ? err.message : "알 수 없는 오류"), true);
  } finally {
    button.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// 피드
// ---------------------------------------------------------------------------
function renderFeed() {
  const container = $("feed");
  if (!container) return;
  container.classList.remove("is-refreshing");
  container.removeAttribute("aria-busy");
  container.replaceChildren();
  const items = state.feed.items;
  if (!items.length) {
    let msg = "표시할 기사가 없습니다.";
    if (state.feed.dateMode === "today" && state.feed.date) {
      msg = "오늘(한국 시간) 게시된 기사가 아직 없습니다. 아침 배치가 끝나면 채워지거나, 어제·이전 날짜를 선택해 볼 수 있습니다.";
    } else if (state.feed.date || state.feed.category) {
      msg = "선택한 날짜와 카테고리에 해당하는 기사가 없습니다.";
    }
    container.appendChild(el("p", { class: "empty-note", text: msg }));
    return;
  }
  for (let i = 0; i < items.length; i++) container.appendChild(createCard(items[i], { rank: i + 1 }));
}

async function loadFeed(reset) {
  const feed = state.feed;
  if (feed.loading) {
    // 불러오는 중에 새 필터(카테고리 등)로 다시 요청되면, 현재 응답이 끝난 뒤 다시 불러온다.
    if (reset) feed.pendingReset = true;
    return;
  }
  feed.loading = true;
  const loadMoreBtn = $("load-more");
  if (loadMoreBtn) loadMoreBtn.disabled = true;

  if (reset) {
    feed.cursor = null;
    feed.done = false;
    feed.items = [];
    const container = $("feed");
    if (container) {
      // 이미 기사가 그려져 있으면 지우지 않고 살짝 흐리게 유지해 번쩍임과 높이 급변을 막는다.
      if (container.querySelector(".article-item")) {
        container.classList.add("is-refreshing");
        container.setAttribute("aria-busy", "true");
      } else {
        container.replaceChildren(el("p", { class: "empty-note", text: "기사를 불러오는 중입니다…" }));
      }
    }
  }
  updateFeedHeading();

  try {
    const data = await fetchNews({
      date: feed.date || undefined,
      category: feed.category || undefined,
      sort: feed.sort,
      cursor: feed.cursor || undefined,
      limit: PAGE_SIZE,
    });
    const items = Array.isArray(data.items) ? data.items : [];
    // 안전망: 날짜 인덱스상 오늘 기사가 있다고 했는데 실제 조회가 0건이어도
    // 기본 '오늘' 모드에서는 빈 화면 대신 기사가 있는 가장 최근 날짜로 자동 폴백한다.
    if (
      reset &&
      feed.dateMode === "today" &&
      feed.autoToday &&
      !feed.category &&
      items.length === 0 &&
      state.dates.loaded &&
      feed.date === state.dates.today
    ) {
      const latest = latestAvailableDate(state.dates.today);
      if (latest) {
        feed.date = latest;
        feed.fallbackDate = latest;
        feed.pendingReset = true;
        renderDateTrigger("feed");
        renderFallbackNote();
        renderCategoryTabs();
        return;
      }
    }
    if (reset) {
      feed.items = items;
      feed.generatedAt = data.generated_at || (data.cached ? feed.generatedAt : null);
      const generatedEl = $("generated-at");
      if (generatedEl && feed.generatedAt) generatedEl.textContent = "마지막 수집 " + formatDateTime(feed.generatedAt);
    } else {
      feed.items = feed.items.concat(items);
    }
    feed.cursor = data.next_cursor || null;
    feed.done = !data.next_cursor;
    renderFeed();
    updateFeedHeading();
    if (loadMoreBtn) {
      loadMoreBtn.classList.toggle("hidden", feed.done);
      loadMoreBtn.textContent = "기사 더 보기";
    }
  } catch (err) {
    const container = $("feed");
    if (container) {
      container.classList.remove("is-refreshing");
      container.removeAttribute("aria-busy");
      container.replaceChildren(
        el("p", { class: "empty-note", text: "기사를 불러오지 못했습니다: " + (err && err.message ? err.message : "오류") })
      );
    }
    showToast("기사를 불러오지 못했습니다.", true);
  } finally {
    feed.loading = false;
    if (loadMoreBtn) loadMoreBtn.disabled = false;
    if (feed.pendingReset) {
      feed.pendingReset = false;
      loadFeed(true);
    }
  }
}

// ---------------------------------------------------------------------------
// 검색
// ---------------------------------------------------------------------------
async function loadSearch(q) {
  const query = (q || "").trim();
  const titleEl = $("search-title");
  const metaEl = $("search-meta");
  const resultsEl = $("search-results");
  if (!resultsEl) return;
  if (titleEl) titleEl.textContent = query ? "“" + query + "” 검색 결과" : "검색";
  if (metaEl) metaEl.textContent = "";
  resultsEl.replaceChildren();
  if (!query) {
    resultsEl.appendChild(el("p", { class: "empty-note", text: "검색어를 입력하세요." }));
    return;
  }
  resultsEl.appendChild(el("p", { class: "empty-note", text: "검색 중…" }));
  try {
    const data = await searchNews({ q: query, limit: 20 });
    const items = Array.isArray(data.items) ? data.items : [];
    if (metaEl) {
      const modeText = data.mode === "hybrid" ? "하이브리드 검색" : "전문검색";
      const sem = data.semantic && data.semantic.status === "unavailable" ? " · 시맨틱 일시 불가" : "";
      metaEl.textContent = modeText + sem + " · " + items.length + "건";
    }
    resultsEl.replaceChildren();
    if (!items.length) {
      resultsEl.appendChild(el("p", { class: "empty-note", text: "검색 결과가 없습니다." }));
      return;
    }
    for (let i = 0; i < items.length; i++) resultsEl.appendChild(createCard(items[i], { rank: i + 1 }));
  } catch (err) {
    resultsEl.replaceChildren(el("p", { class: "empty-note", text: "검색에 실패했습니다: " + (err && err.message ? err.message : "오류") }));
  }
}

// ---------------------------------------------------------------------------
// 인증 UI — 로그인/회원가입 모달 · 헤더 계정 표시 · 관리자 전용 메뉴
// ---------------------------------------------------------------------------
function currentUser() {
  return state.auth.user || null;
}

function isAdminUser() {
  const user = currentUser();
  return Boolean(user && user.role === "admin");
}

function shortAccountLabel(email) {
  const full = String(email || "");
  if (full.length <= 18) return full;
  const at = full.indexOf("@");
  const local = at > 0 ? full.slice(0, at) : full;
  return local.length > 14 ? local.slice(0, 13) + "…" : local;
}

// 헤더 계정 영역과 상단 메뉴의 '상태' 탭 표시를 현재 로그인 상태에 맞춘다.
// '상태' 탭은 로그인한 사용자가 role === 'admin' 일 때만 보인다.
function renderAuthUi() {
  const user = currentUser();
  const admin = Boolean(user && user.role === "admin");
  const emailEl = $("auth-email");
  const loginBtn = $("auth-login-btn");
  const logoutBtn = $("auth-logout-btn");
  const navStatus = $("nav-status");

  if (emailEl) {
    if (user) {
      emailEl.textContent = shortAccountLabel(user.email);
      emailEl.title = user.email + (admin ? " (관리자)" : "");
      emailEl.classList.remove("hidden");
    } else {
      emailEl.textContent = "";
      emailEl.removeAttribute("title");
      emailEl.classList.add("hidden");
    }
  }
  if (loginBtn) loginBtn.classList.toggle("hidden", Boolean(user));
  if (logoutBtn) logoutBtn.classList.toggle("hidden", !user);
  if (navStatus) {
    navStatus.hidden = !admin;
    navStatus.classList.toggle("is-hidden", !admin);
    if (!admin) navStatus.classList.remove("active");
  }
}

const AUTH_MODE_COPY = {
  login: {
    title: "로그인",
    submit: "로그인",
    hint: "로그인하면 이 기기의 북마크가 자동 동기화됩니다.",
    autocomplete: "current-password",
    placeholder: "비밀번호",
  },
  register: {
    title: "회원가입",
    submit: "회원가입",
    hint: "가입 즉시 이 기기의 북마크가 계정에 동기화됩니다.",
    autocomplete: "new-password",
    placeholder: "비밀번호 (6자 이상)",
  },
};

function setAuthError(message) {
  const errorEl = $("auth-error");
  if (!errorEl) return;
  if (message) {
    errorEl.textContent = message;
    errorEl.classList.remove("hidden");
  } else {
    errorEl.textContent = "";
    errorEl.classList.add("hidden");
  }
}

function setAuthModalMode(mode) {
  state.authModal.mode = mode === "register" ? "register" : "login";
  const copy = AUTH_MODE_COPY[state.authModal.mode];
  const titleEl = $("auth-modal-title");
  const submitBtn = $("auth-submit");
  const hintEl = $("auth-hint");
  const passwordInput = $("auth-password-input");
  const tabLogin = $("auth-tab-login");
  const tabRegister = $("auth-tab-register");
  if (titleEl) titleEl.textContent = copy.title;
  if (submitBtn) submitBtn.textContent = copy.submit;
  if (hintEl) hintEl.textContent = copy.hint;
  if (passwordInput) {
    passwordInput.setAttribute("autocomplete", copy.autocomplete);
    passwordInput.setAttribute("placeholder", copy.placeholder);
  }
  if (tabLogin) {
    const active = state.authModal.mode === "login";
    tabLogin.classList.toggle("active", active);
    tabLogin.setAttribute("aria-selected", active ? "true" : "false");
  }
  if (tabRegister) {
    const active = state.authModal.mode === "register";
    tabRegister.classList.toggle("active", active);
    tabRegister.setAttribute("aria-selected", active ? "true" : "false");
  }
  setAuthError("");
}

function openAuthModal(mode) {
  const modal = $("auth-modal");
  if (!modal) return;
  state.authModal.open = true;
  setAuthModalMode(mode || "login");
  const passwordInput = $("auth-password-input");
  if (passwordInput) passwordInput.value = "";
  modal.hidden = false;
  modal.classList.remove("hidden");
  document.body.classList.add("modal-open");
  const emailInput = $("auth-email-input");
  if (emailInput) setTimeout(() => emailInput.focus(), 30);
}

function closeAuthModal() {
  const modal = $("auth-modal");
  if (!modal || !state.authModal.open) return;
  state.authModal.open = false;
  modal.classList.add("hidden");
  modal.hidden = true;
  document.body.classList.remove("modal-open");
  setAuthError("");
  const loginBtn = $("auth-login-btn");
  if (loginBtn && !loginBtn.classList.contains("hidden")) loginBtn.focus();
}

// 세션이 만료(401)되거나 권한이 바뀌어(403) 서버가 거부하면 로컬 로그인 상태를 정리한다.
function resetSessionState(message) {
  state.auth.user = null;
  setBookmarkRemote(false);
  clearLocalBookmarks();
  renderAuthUi();
  if (message) showToast(message, true);
  const route = parseRoute();
  if (route.path === "status" || route.path === "admin") {
    location.replace("#/feed");
  } else if (state.view === "feed" && state.auth.loaded) {
    renderFeed();
  } else if (state.view === "bookmarks") {
    renderBookmarks();
  }
}

function handleApiAuthError(err) {
  if (err && (err.status === 401 || err.status === 403)) {
    resetSessionState("로그인이 만료되었습니다. 다시 로그인해 주세요.");
    return true;
  }
  return false;
}

function onAuthStateChanged() {
  renderAuthUi();
  const route = parseRoute();
  if ((route.path === "status" || route.path === "admin") && !isAdminUser()) {
    location.replace("#/feed");
    return;
  }
  onRouteChange();
}

async function onAuthenticated(user, message) {
  state.auth.user = user || null;
  state.authModal.submitting = false;
  if (state.authModal.open) closeAuthModal();
  renderAuthUi();
  let synced = false;
  try {
    setBookmarkRemote(true);
    await syncBookmarksWithServer({ mergeLocal: true });
    synced = true;
  } catch (err) {
    setBookmarkRemote(false);
    if (err && err.status === 401) state.auth.user = null;
  }
  renderAuthUi();
  showToast(message + (synced ? " 북마크를 동기화했습니다." : ""));
  onAuthStateChanged();
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  if (state.authModal.submitting) return;
  const emailInput = $("auth-email-input");
  const passwordInput = $("auth-password-input");
  const submitBtn = $("auth-submit");
  const email = emailInput ? emailInput.value.trim() : "";
  const password = passwordInput ? passwordInput.value : "";

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    setAuthError("올바른 이메일 주소를 입력해 주세요.");
    if (emailInput) emailInput.focus();
    return;
  }
  if (password.length < 6) {
    setAuthError("비밀번호는 6자 이상이어야 합니다.");
    if (passwordInput) passwordInput.focus();
    return;
  }

  const mode = state.authModal.mode;
  state.authModal.submitting = true;
  setAuthError("");
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = mode === "register" ? "가입 중…" : "로그인 중…";
  }
  try {
    const data = mode === "register" ? await registerAccount(email, password) : await loginAccount(email, password);
    const user = data && data.user ? data.user : null;
    if (!user) throw new Error("사용자 정보를 받지 못했습니다.");
    if (passwordInput) passwordInput.value = "";
    state.authModal.submitting = false;
    await onAuthenticated(user, mode === "register" ? "회원가입이 완료되었습니다." : "로그인했습니다.");
  } catch (err) {
    state.authModal.submitting = false;
    let msg = err && err.message ? err.message : "요청에 실패했습니다.";
    if (err && err.status === 429) msg = "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.";
    setAuthError(msg);
    if (passwordInput && err && err.status === 401) passwordInput.focus();
  } finally {
    state.authModal.submitting = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = AUTH_MODE_COPY[state.authModal.mode].submit;
    }
  }
}

async function handleLogout() {
  const btn = $("auth-logout-btn");
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  try {
    await logoutAccount();
  } catch (err) {
    if (btn) btn.disabled = false;
    showToast("로그아웃하지 못했습니다. 잠시 후 다시 시도해 주세요.", true);
    return;
  }
  if (btn) btn.disabled = false;
  state.auth.user = null;
  setBookmarkRemote(false);
  clearLocalBookmarks();
  renderAuthUi();
  showToast("로그아웃했습니다.");
  const route = parseRoute();
  if ((route.path === "status" || route.path === "admin") && !isAdminUser()) {
    location.replace("#/feed");
  } else {
    onRouteChange();
  }
}

async function initAuth() {
  let user = null;
  try {
    const data = await fetchMe();
    user = data && data.authenticated ? data.user : null;
  } catch (err) {
    user = null;
  }
  state.auth.user = user;
  state.auth.loaded = true;
  if (user) {
    setBookmarkRemote(true);
    try {
      // 이미 로그인된 세션으로 시작하면 로컬은 서버의 사본이므로 서버 기준으로만 맞춘다.
      await syncBookmarksWithServer({ mergeLocal: false });
    } catch (err) {
      setBookmarkRemote(false);
      if (err && (err.status === 401 || err.status === 403)) state.auth.user = null;
    }
  } else {
    setBookmarkRemote(false);
  }
  renderAuthUi();
}

// ---------------------------------------------------------------------------
// 관리자 전용 — 소스 & 시스템 상태 (#/status · #/admin, role === 'admin' 전용)
// ---------------------------------------------------------------------------
const OVERALL_STATUS_LABELS = { ok: "정상", degraded: "일부 지연", down: "점검 필요" };
const CIRCUIT_STATE_LABELS = { CLOSED: "정상", OPEN: "오류", HALF_OPEN: "복구 중" };
const RUN_STATUS_LABELS = { ok: "성공", partial: "부분 성공", failed: "실패" };
const ADMIN_CATEGORY_KEYS = ["llm", "opensource", "coding", "agent", "infra", "local", "security", "cases", "youtube"];
const ADMIN_STATUS_FILTERS = [
  { key: "all", label: "전체" },
  { key: "ok", label: "정상" },
  { key: "error", label: "오류" },
  { key: "disabled", label: "비활성" },
];
const SOURCE_TYPE_LABELS = {
  rss: "RSS",
  atom: "ATOM",
  github_releases: "GITHUB",
  youtube: "YOUTUBE",
  hn_algolia: "HN ALGOLIA",
  hf_papers: "HF PAPERS",
  hf_models: "HF MODELS",
  github_trending: "GITHUB TRENDING",
};
const ADMIN_LEGACY_TYPES = ["hn_algolia", "hf_papers", "hf_models", "github_trending"];
// sources.yaml 의 종합 코딩 채널용 기본 AI 키워드와 동일
const DEFAULT_AI_KEYWORDS = [
  "AI", "인공지능", "LLM", "GPT", "ChatGPT", "Claude", "클로드", "Gemini", "제미나이", "Cursor", "커서",
  "Codex", "코덱스", "MCP", "Copilot", "코파일럿", "에이전트", "agent", "바이브", "프롬프트", "자동화",
  "오픈AI", "OpenAI", "Anthropic", "앤트로픽", "DeepSeek", "딥시크", "Llama", "RAG", "노코드", "n8n",
  "챗봇", "생성형", "모델",
];

function statusLabel(map, value, fallback) {
  if (value === null || value === undefined || value === "") return fallback || "-";
  const key = String(value);
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : key;
}

function sourceTypeLabel(type) {
  const key = String(type || "").toLowerCase();
  return SOURCE_TYPE_LABELS[key] || key.toUpperCase() || "-";
}

function adminSourceStatusKey(s) {
  if (!s.enabled) return "disabled";
  if (s.circuit_state === "OPEN") return "error";
  if (s.circuit_state === "HALF_OPEN") return "half";
  return "ok";
}

function adminSourceMatches(s, category, status) {
  if (category && category !== "all" && (s.category_hint || "") !== category) return false;
  if (!status || status === "all") return true;
  const key = adminSourceStatusKey(s);
  if (status === "ok") return key === "ok";
  if (status === "error") return key === "error" || key === "half";
  if (status === "disabled") return key === "disabled";
  return true;
}

function adminFilterChip(label, count, active, onClick) {
  return el(
    "button",
    {
      type: "button",
      class: "chip-btn" + (active ? " active" : ""),
      "aria-pressed": active ? "true" : "false",
      onClick,
    },
    [label, el("span", { class: "chip-count", text: String(count) })]
  );
}

function renderAdminFilters() {
  const sources = state.admin.sources || [];
  const catEl = $("admin-category-filters");
  if (catEl) {
    catEl.replaceChildren();
    catEl.appendChild(
      adminFilterChip("전체", sources.length, state.admin.category === "all", () => {
        state.admin.category = "all";
        renderAdminFilters();
        renderAdminSources();
      })
    );
    for (let i = 0; i < ADMIN_CATEGORY_KEYS.length; i++) {
      const key = ADMIN_CATEGORY_KEYS[i];
      const count = sources.filter((s) => (s.category_hint || "") === key).length;
      catEl.appendChild(
        adminFilterChip(CATEGORY_LABELS[key] || key, count, state.admin.category === key, () => {
          state.admin.category = key;
          renderAdminFilters();
          renderAdminSources();
        })
      );
    }
  }
  const stEl = $("admin-status-filters");
  if (stEl) {
    stEl.replaceChildren();
    for (let i = 0; i < ADMIN_STATUS_FILTERS.length; i++) {
      const opt = ADMIN_STATUS_FILTERS[i];
      const count = sources.filter((s) => adminSourceMatches(s, "all", opt.key)).length;
      stEl.appendChild(
        adminFilterChip(opt.label, count, state.admin.status === opt.key, () => {
          state.admin.status = opt.key;
          renderAdminFilters();
          renderAdminSources();
        })
      );
    }
  }
}

function createAdminSourceRow(s) {
  const disabled = !s.enabled;
  const stateText = disabled
    ? "비활성"
    : statusLabel(CIRCUIT_STATE_LABELS, s.circuit_state || "CLOSED", "정상");
  const stateClass = disabled ? "state-disabled" : "state-" + (s.circuit_state || "CLOSED");
  const name = s.source_name || s.source_id || "";

  const meta = el("div", { class: "source-meta" }, [
    el("span", {
      class: "source-badge",
      text: sourceTypeLabel(s.source_type),
    }),
  ]);
  const main = el("div", { class: "source-main", title: s.notes || "" }, [
    el("span", { class: "source-name" + (disabled ? " is-disabled" : ""), text: name }),
    meta,
    el("span", { class: "source-url", text: s.url || "", title: s.url || "" }),
  ]);

  const catKey = normalizeCategoryKey(s.category_hint || "", "");
  const catCell = el("td", {}, [
    el("span", {
      class: "source-cat" + (catKey ? "" : " is-none"),
      text: catKey ? CATEGORY_LABELS[catKey] || catKey : "-",
    }),
  ]);
  const statusCell = el("td", {
    class: stateClass,
    title: s.last_error || "",
    text: stateText,
  });

  let editBtn;
  let toggleBtn;
  let delBtn;
  editBtn = el("button", { class: "row-btn", type: "button", text: "수정", onClick: () => beginEditSource(s) });
  toggleBtn = el("button", {
    class: "row-btn",
    type: "button",
    text: disabled ? "켜기" : "끄기",
    onClick: () => toggleAdminSource(s, toggleBtn),
  });
  const confirming = state.admin.confirmDeleteId === s.id;
  delBtn = el("button", {
    class: "row-btn danger" + (confirming ? " confirming" : ""),
    type: "button",
    text: confirming ? "삭제 확인" : "삭제",
    onClick: () => handleDeleteAdminSource(s, delBtn),
  });
  const actionsCell = el("td", { class: "admin-actions-cell" }, [
    el("div", { class: "source-actions" }, [editBtn, toggleBtn, delBtn]),
  ]);

  return el("tr", { class: disabled ? "is-disabled" : "" }, [
    el("td", {}, [main]),
    catCell,
    statusCell,
    el("td", { text: String(s.consecutive_failures || 0) }),
    el("td", { class: "last-success", text: s.last_success_at ? formatDateTime(s.last_success_at) : "-" }),
    el("td", { text: s.last_http_status !== null && s.last_http_status !== undefined ? String(s.last_http_status) : "-" }),
    actionsCell,
  ]);
}

function renderAdminSources() {
  const bodyEl = $("sources-body");
  if (!bodyEl) return;
  const all = state.admin.sources || [];
  const visible = all.filter((s) => adminSourceMatches(s, state.admin.category, state.admin.status));
  const countEl = $("source-count");
  if (countEl) {
    countEl.textContent = !all.length
      ? ""
      : visible.length === all.length
      ? all.length + "개 소스"
      : visible.length + " / " + all.length + "개 소스";
  }
  bodyEl.replaceChildren();
  if (!visible.length) {
    bodyEl.appendChild(
      el("tr", {}, [
        el("td", {
          class: "admin-empty",
          colspan: "7",
          text: all.length ? "선택한 분류·상태에 해당하는 소스가 없습니다." : "등록된 소스가 없습니다.",
        }),
      ])
    );
    return;
  }
  for (let i = 0; i < visible.length; i++) bodyEl.appendChild(createAdminSourceRow(visible[i]));
}

function setSourceFormError(message) {
  const errorEl = $("source-form-error");
  if (!errorEl) return;
  if (message) {
    errorEl.textContent = message;
    errorEl.classList.remove("hidden");
  } else {
    errorEl.textContent = "";
    errorEl.classList.add("hidden");
  }
}

function setSourceFormResult(message) {
  const resultEl = $("source-form-result");
  if (!resultEl) return;
  if (message) {
    resultEl.textContent = message;
    resultEl.classList.remove("hidden");
  } else {
    resultEl.textContent = "";
    resultEl.classList.add("hidden");
  }
}

function setAdminChipActive(container, attr, value) {
  if (!container) return;
  const buttons = container.querySelectorAll(".chip-btn");
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i];
    const on = btn.getAttribute(attr) === value;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
  }
}

function buildSourceCategoryChips() {
  const box = $("source-category-chips");
  if (!box || box.children.length) return;
  for (let i = 0; i < ADMIN_CATEGORY_KEYS.length; i++) {
    const key = ADMIN_CATEGORY_KEYS[i];
    box.appendChild(
      el("button", {
        type: "button",
        class: "chip-btn",
        "data-cat": key,
        "aria-pressed": "false",
        text: CATEGORY_LABELS[key] || key,
        onClick: () => {
          state.admin.categoryHint = key;
          updateAdminFormUi();
        },
      })
    );
  }
}

function updateAdminFormUi() {
  const a = state.admin;
  const panel = $("source-form-panel");
  if (panel) panel.classList.toggle("hidden", !a.formOpen);
  buildSourceCategoryChips();
  setAdminChipActive($("source-kind-seg"), "data-kind", a.kind);
  setAdminChipActive($("source-feed-type-seg"), "data-feedtype", a.feedType);
  setAdminChipActive($("source-lang-seg"), "data-lang", a.lang);
  setAdminChipActive($("source-category-chips"), "data-cat", a.categoryHint);
  const feedRow = $("source-feed-type-row");
  if (feedRow) feedRow.classList.toggle("hidden", a.kind !== "feed" || Boolean(a.fixedType));
  const ytRow = $("source-youtube-filter-row");
  if (ytRow) ytRow.classList.toggle("hidden", a.kind !== "youtube");
  const urlLabel = $("source-url-label");
  const urlInput = $("source-url-input");
  const nameInput = $("source-name-input");
  if (urlLabel) urlLabel.textContent = a.kind === "youtube" ? "@핸들 또는 채널 URL" : "피드 URL";
  if (urlInput) {
    urlInput.setAttribute(
      "placeholder",
      a.kind === "youtube" ? "@handle 또는 https://www.youtube.com/@handle" : "https://example.com/feed.xml"
    );
  }
  if (nameInput) {
    nameInput.setAttribute("placeholder", a.kind === "youtube" ? "유튜브는 비워두면 자동 추출" : "예: OpenAI News");
  }
  const kwCheck = $("source-kw-check");
  const kwInput = $("source-kw-input");
  if (kwInput && kwCheck) kwInput.disabled = !kwCheck.checked;
  const title = $("source-form-title");
  if (title) title.textContent = a.editingId ? "소스 수정" : "새 소스 추가";
  const submit = $("source-form-submit");
  if (submit) {
    submit.disabled = Boolean(a.submitting);
    submit.textContent = a.submitting
      ? a.kind === "youtube"
        ? "채널 확인 중…"
        : "저장 중…"
      : a.editingId
      ? "수정 저장"
      : "추가";
  }
}

function beginAddSource() {
  const a = state.admin;
  a.editingId = null;
  a.fixedType = "";
  a.kind = "feed";
  a.feedType = "rss";
  a.categoryHint = "cases";
  a.lang = "en";
  a.formOpen = true;
  a.submitting = false;
  setSourceFormError("");
  setSourceFormResult("");
  const nameEl = $("source-name-input");
  const urlEl = $("source-url-input");
  const notesEl = $("source-notes-input");
  const kwCheck = $("source-kw-check");
  const kwInput = $("source-kw-input");
  if (nameEl) nameEl.value = "";
  if (urlEl) urlEl.value = "";
  if (notesEl) notesEl.value = "";
  if (kwCheck) kwCheck.checked = false;
  if (kwInput) kwInput.value = "";
  updateAdminFormUi();
  const panel = $("source-form-panel");
  if (panel && panel.scrollIntoView) panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  if (nameEl) setTimeout(() => nameEl.focus(), 40);
}

function beginEditSource(s) {
  const a = state.admin;
  a.editingId = s.id;
  a.fixedType = ADMIN_LEGACY_TYPES.indexOf(s.source_type) >= 0 ? s.source_type : "";
  a.kind = s.source_type === "youtube" ? "youtube" : "feed";
  a.feedType = ["rss", "atom", "github_releases"].indexOf(s.source_type) >= 0 ? s.source_type : "rss";
  a.categoryHint = s.category_hint || (a.kind === "youtube" ? "youtube" : "cases");
  a.lang = s.lang === "ko" ? "ko" : "en";
  a.formOpen = true;
  a.submitting = false;
  const nameEl = $("source-name-input");
  const urlEl = $("source-url-input");
  const notesEl = $("source-notes-input");
  const kwCheck = $("source-kw-check");
  const kwInput = $("source-kw-input");
  if (nameEl) nameEl.value = s.source_name || s.name || "";
  if (urlEl) urlEl.value = s.url || "";
  if (notesEl) notesEl.value = s.notes || "";
  const kws = Array.isArray(s.keyword_filter) ? s.keyword_filter : [];
  if (kwCheck) kwCheck.checked = kws.length > 0;
  if (kwInput) kwInput.value = kws.join(", ");
  setSourceFormError("");
  setSourceFormResult("");
  updateAdminFormUi();
  const panel = $("source-form-panel");
  if (panel && panel.scrollIntoView) panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  if (urlEl) setTimeout(() => urlEl.focus(), 40);
}

function closeSourceForm() {
  if (state.admin.submitting) return;
  state.admin.formOpen = false;
  state.admin.editingId = null;
  state.admin.fixedType = "";
  setSourceFormError("");
  setSourceFormResult("");
  updateAdminFormUi();
}

function collectSourcePayload() {
  const a = state.admin;
  const nameEl = $("source-name-input");
  const urlEl = $("source-url-input");
  const notesEl = $("source-notes-input");
  const name = nameEl ? nameEl.value.trim() : "";
  const url = urlEl ? urlEl.value.trim() : "";
  const notes = notesEl ? notesEl.value.trim() : "";
  let sourceType;
  if (a.kind === "youtube") sourceType = "youtube";
  else if (a.fixedType) sourceType = a.fixedType;
  else sourceType = a.feedType || "rss";
  const payload = {
    source_type: sourceType,
    name,
    url,
    category_hint: a.categoryHint || "",
    lang: a.lang || "en",
    notes: notes || null,
    keyword_filter: [],
  };
  if (a.editingId) payload.id = a.editingId;
  if (a.kind === "youtube") {
    const kwCheck = $("source-kw-check");
    const kwInput = $("source-kw-input");
    if (kwCheck && kwCheck.checked) {
      const raw = kwInput ? kwInput.value.trim() : "";
      payload.keyword_filter = raw
        ? raw.split(/[,\n]/).map((t) => t.trim()).filter(Boolean)
        : DEFAULT_AI_KEYWORDS.slice();
    }
  }
  return payload;
}

async function handleSourceSubmit(event) {
  event.preventDefault();
  const a = state.admin;
  if (a.submitting) return;
  setSourceFormError("");
  setSourceFormResult("");
  const payload = collectSourcePayload();
  if (!payload.url) {
    setSourceFormError(a.kind === "youtube" ? "@핸들 또는 채널 URL을 입력해 주세요." : "피드 URL을 입력해 주세요.");
    const urlEl = $("source-url-input");
    if (urlEl) urlEl.focus();
    return;
  }
  if (a.kind !== "youtube" && !payload.name) {
    setSourceFormError("소스 이름을 입력해 주세요.");
    const nameEl = $("source-name-input");
    if (nameEl) nameEl.focus();
    return;
  }
  a.submitting = true;
  updateAdminFormUi();
  try {
    const isEdit = Boolean(a.editingId);
    const data = isEdit ? await updateAdminSource(payload) : await createAdminSource(payload);
    a.submitting = false;
    const bits = [];
    if (data && data.channel_id) bits.push("유튜브 채널 ID: " + data.channel_id);
    if (data && data.rss_url) bits.push("RSS: " + data.rss_url);
    if (data && data.channel_name) bits.push("채널명: " + data.channel_name);
    showToast(isEdit ? "소스를 수정했습니다." : "소스를 추가했습니다.");
    if (isEdit) {
      a.editingId = null;
      a.fixedType = "";
      a.formOpen = false;
      updateAdminFormUi();
    } else {
      const nameEl = $("source-name-input");
      const urlEl = $("source-url-input");
      const notesEl = $("source-notes-input");
      const kwCheck = $("source-kw-check");
      const kwInput = $("source-kw-input");
      if (nameEl) nameEl.value = "";
      if (urlEl) urlEl.value = "";
      if (notesEl) notesEl.value = "";
      if (kwCheck) kwCheck.checked = false;
      if (kwInput) kwInput.value = "";
      updateAdminFormUi();
    }
    await loadStatus();
    if (!isEdit && bits.length) setSourceFormResult(bits.join(" · "));
  } catch (err) {
    a.submitting = false;
    updateAdminFormUi();
    if (err && (err.status === 401 || err.status === 403)) {
      resetSessionState("관리자 로그인이 필요합니다.");
      return;
    }
    setSourceFormError(err && err.message ? err.message : "저장에 실패했습니다.");
  }
}

async function toggleAdminSource(s, btn) {
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  try {
    await updateAdminSource({ id: s.id, enabled: s.enabled ? 0 : 1 });
    showToast((s.enabled ? "소스를 껐습니다" : "소스를 켰습니다") + ": " + (s.source_name || s.id));
    await loadStatus();
  } catch (err) {
    if (btn) btn.disabled = false;
    if (err && (err.status === 401 || err.status === 403)) {
      resetSessionState("관리자 로그인이 필요합니다.");
      return;
    }
    showToast(err && err.message ? err.message : "변경하지 못했습니다.", true);
  }
}

async function handleDeleteAdminSource(s, btn) {
  const a = state.admin;
  if (!a.confirmDeleteId || a.confirmDeleteId !== s.id) {
    a.confirmDeleteId = s.id;
    if (a.confirmTimer) clearTimeout(a.confirmTimer);
    a.confirmTimer = setTimeout(() => {
      a.confirmDeleteId = "";
      a.confirmTimer = null;
      if (state.view === "status") renderAdminSources();
    }, 10000);
    renderAdminSources();
    return;
  }
  a.confirmDeleteId = "";
  if (a.confirmTimer) {
    clearTimeout(a.confirmTimer);
    a.confirmTimer = null;
  }
  if (btn) {
    btn.disabled = true;
    btn.textContent = "삭제 중…";
  }
  try {
    await deleteAdminSource(s.id);
    if (a.editingId === s.id) {
      a.editingId = null;
      a.fixedType = "";
      a.formOpen = false;
      updateAdminFormUi();
    }
    showToast("소스를 삭제했습니다: " + (s.source_name || s.id));
    await loadStatus();
  } catch (err) {
    if (btn) btn.disabled = false;
    if (err && (err.status === 401 || err.status === 403)) {
      resetSessionState("관리자 로그인이 필요합니다.");
      return;
    }
    showToast(err && err.message ? err.message : "삭제하지 못했습니다.", true);
    if (state.view === "status") renderAdminSources();
  }
}

async function loadStatus() {
  const summaryEl = $("status-summary");
  if (!isAdminUser()) {
    location.replace("#/feed");
    return;
  }
  if (summaryEl && !state.admin.sources.length) {
    summaryEl.replaceChildren(el("p", { class: "muted small-text", text: "상태를 불러오는 중…" }));
  }
  try {
    const data = await getAdminStatus();
    state.turnstileSiteKey = data.turnstile_site_key || "";
    if (summaryEl) {
      const lastRun = data.last_run && data.last_run.finished_at ? data.last_run : null;
      const lastRunChildren = [
        el("span", { class: "muted small-text", text: "마지막 배치" }),
        el("strong", { class: "stat-val", text: lastRun ? statusLabel(RUN_STATUS_LABELS, lastRun.status) : "-" }),
      ];
      if (lastRun) lastRunChildren.push(el("span", { class: "stat-sub", text: formatDateTime(lastRun.finished_at) }));
      summaryEl.replaceChildren(
        el("div", { class: "stat " + (data.status === "ok" ? "ok" : data.status === "down" ? "down" : "degraded") }, [
          el("span", { class: "muted small-text", text: "전체 상태" }),
          el("strong", { text: statusLabel(OVERALL_STATUS_LABELS, data.status) }),
        ]),
        el("div", { class: "stat" }, [
          el("span", { class: "muted small-text", text: "누적 기사" }),
          el("strong", { text: String(data.totals && data.totals.articles !== undefined ? data.totals.articles : 0) }),
        ]),
        el("div", { class: "stat" }, [
          el("span", { class: "muted small-text", text: "최근 24시간 신규" }),
          el("strong", { text: String(data.totals && data.totals.articles_last_24h !== undefined ? data.totals.articles_last_24h : 0) }),
        ]),
        el("div", { class: "stat" }, lastRunChildren)
      );
    }
    state.admin.sources = (Array.isArray(data.sources) ? data.sources : []).map((s) =>
      Object.assign({}, s, {
        id: s.id || s.source_id,
        enabled: s.enabled === undefined ? true : Boolean(s.enabled),
        keyword_filter: Array.isArray(s.keyword_filter) ? s.keyword_filter : [],
      })
    );
    renderAdminFilters();
    renderAdminSources();
    updateAdminFormUi();
  } catch (err) {
    if (err && (err.status === 401 || err.status === 403)) {
      resetSessionState("관리자 로그인이 필요합니다.");
      return;
    }
    if (summaryEl) summaryEl.replaceChildren(el("p", { class: "muted small-text", text: "상태를 불러오지 못했습니다." }));
  }
}

// ---------------------------------------------------------------------------
// 북마크 화면 필터 — 기본 날짜 필터는 '전체 보기', 카테고리·날짜·정렬 조합으로 즉시 필터링
// ---------------------------------------------------------------------------
function filterBookmarksByDate(list) {
  const filter = state.bookmarks;
  if (filter.dateMode === "all" || !filter.date) return list.slice();
  return list.filter((entry) => bookmarkDateKey(entry) === filter.date);
}

function bookmarkTimestamp(entry) {
  const published = Date.parse(entry && entry.published_at ? entry.published_at : "");
  if (!Number.isNaN(published)) return published;
  const saved = Date.parse(entry && entry.savedAt ? entry.savedAt : "");
  return Number.isNaN(saved) ? 0 : saved;
}

function filterAndSortBookmarks(list) {
  let filtered = filterBookmarksByDate(list);
  if (state.bookmarks.category) {
    const category = state.bookmarks.category;
    filtered = filtered.filter((entry) => normalizeCategoryKey(entry.category || "", "") === category);
  }
  const sorted = filtered.slice();
  if (state.bookmarks.sort === "trending") {
    sorted.sort((a, b) => {
      const voteDiff = (Number(b.votes) || 0) - (Number(a.votes) || 0);
      if (voteDiff) return voteDiff;
      const scoreDiff = (Number(b.score) || 0) - (Number(a.score) || 0);
      if (scoreDiff) return scoreDiff;
      return bookmarkTimestamp(b) - bookmarkTimestamp(a);
    });
  } else {
    sorted.sort((a, b) => bookmarkTimestamp(b) - bookmarkTimestamp(a));
  }
  return sorted;
}

function renderBookmarksSummary(total, shown) {
  const summaryEl = $("bookmarks-summary");
  if (!summaryEl) return;
  const bits = [];
  if (state.bookmarks.category) bits.push(categoryLabel(state.bookmarks.category));
  if (state.bookmarks.date && state.bookmarks.dateMode !== "all") bits.push(state.bookmarks.date);
  bits.push(state.bookmarks.sort === "trending" ? "인기순" : "최신순");
  const countText = total === 0 ? "0건" : shown === total ? total + "건" : shown + " / " + total + "건 표시";
  summaryEl.textContent = bits.concat(countText).join(" · ");
}

function renderBookmarks(options) {
  const container = $("bookmarks-list");
  if (!container) return;
  const all = getBookmarks();
  // 필터 UI(카테고리 탭 건수 · 날짜 트리거 · 요약)를 먼저 현재 상태로 갱신한다.
  renderBookmarksCategoryTabs({ smooth: Boolean(options && options.smoothTab) });
  renderDateTrigger("bookmarks");
  syncSortSegmented("bm-sort-segmented", state.bookmarks.sort);
  const visible = filterAndSortBookmarks(all);
  renderBookmarksSummary(all.length, visible.length);
  if (state.calendar.open && normalizeCalendarScope(state.calendar.scope) === "bookmarks") renderCalendar();

  container.replaceChildren();
  if (!all.length) {
    container.appendChild(el("p", { class: "empty-note", text: "저장한 기사가 없습니다. 기사의 '북마크'를 눌러 저장할 수 있습니다." }));
    return;
  }
  if (!visible.length) {
    container.appendChild(
      el("p", {
        class: "empty-note",
        text: "선택한 카테고리·날짜에 해당하는 북마크가 없습니다. 다른 필터를 고르거나 날짜를 '전체 보기'로 바꾸어 보세요.",
      })
    );
    return;
  }
  for (let i = 0; i < visible.length; i++) {
    const entry = visible[i];
    const card = {
      id: entry.id,
      title_ko: entry.title_ko,
      title_orig: entry.title_orig,
      url: entry.url,
      summary: entry.summary || {},
      source: { name: entry.source, lang: entry.source_lang || "" },
      category: entry.category || "",
      source_lang: entry.source_lang || "",
      published_at: entry.published_at || "",
      pricing_tier: entry.pricing_tier || "",
      tags: [],
      votes: 0,
      related: [],
      snippets: {},
    };
    // 북마크 해제는 카드 액션 줄의 `저장됨` 토글(article-bookmark)로 바로 처리된다.
    const node = createCard(card, { hideVote: true });
    container.appendChild(node);
  }
}

// ---------------------------------------------------------------------------
// 라우팅
// ---------------------------------------------------------------------------
function parseRoute() {
  const hash = location.hash || "#/feed";
  const raw = hash.replace(/^#\/?/, "");
  const parts = raw.split("?");
  const path = (parts[0] || "feed").replace(/\/+$/, "") || "feed";
  const params = new URLSearchParams(parts[1] || "");
  return { path, params };
}

function onRouteChange() {
  const route = parseRoute();
  if (route.path === "radar") {
    // 제거된 레이더 경로는 피드로 보낸다.
    location.replace("#/feed");
    return;
  }
  let view = "feed";
  if (route.path === "bookmarks") view = "bookmarks";
  else if (route.path === "search") view = "search";
  else if (route.path === "status" || route.path === "admin") view = "status";

  // 상태 화면(#/status · #/admin)은 로그인한 관리자(role === 'admin')만 볼 수 있다.
  // 비로그인 또는 일반 사용자는 별도 안내 없이 즉시 피드로 보낸다 (로그인 후 상단 '상태' 탭이 나타남).
  if (view === "status" && !isAdminUser()) {
    location.replace("#/feed");
    return;
  }
  state.view = view;

  const sections = document.querySelectorAll(".view");
  for (let i = 0; i < sections.length; i++) {
    sections[i].classList.toggle("hidden", sections[i].dataset.view !== view);
  }
  const navLinks = document.querySelectorAll(".nav-link[data-nav]");
  for (let i = 0; i < navLinks.length; i++) {
    navLinks[i].classList.toggle("active", navLinks[i].dataset.nav === view);
  }

  if (view === "feed") {
    if (!state.feed.items.length) loadFeed(true);
    else {
      renderFeed();
      updateFeedHeading();
    }
  } else if (view === "bookmarks") {
    renderBookmarks();
  } else if (view === "status") {
    loadStatus();
  } else if (view === "search") {
    loadSearch(route.params.get("q") || "");
  }
}

// ---------------------------------------------------------------------------
// 초기화
// ---------------------------------------------------------------------------
function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("/sw.js").catch(() => undefined);
}

function normalizeSortValue(value) {
  return value === "trending" ? "trending" : "latest";
}

function syncSortSegmented(containerId, value) {
  const container = $(containerId);
  if (!container) return;
  const active = normalizeSortValue(value);
  const buttons = container.querySelectorAll(".sort-seg-btn");
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i];
    const isActive = btn.getAttribute("data-sort") === active;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-pressed", isActive ? "true" : "false");
  }
}

function bindSortSegmented(containerId, onChange) {
  const container = $(containerId);
  if (!container) return;
  container.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest(".sort-seg-btn") : null;
    if (!target || !container.contains(target)) return;
    onChange(normalizeSortValue(target.getAttribute("data-sort")));
  });
}

// ---------------------------------------------------------------------------
// 헤더 레이아웃 · 고정 오프셋
// ---------------------------------------------------------------------------
function isMobileHeaderLayout() {
  if (typeof window.matchMedia === "function") {
    try {
      return window.matchMedia("(max-width: 720px)").matches;
    } catch (err) {
      return false;
    }
  }
  return false;
}

// 좁은 화면에서는 계정/테마 버튼(#header-actions)을 비고정 브랜드 행으로 옮겨 고정 헤더를 슬림하게 유지한다.
function layoutHeaderActions() {
  const actions = $("header-actions");
  const mobileBar = $("mobile-brand-bar");
  const headerInner = document.querySelector(".site-header .header-inner");
  if (!actions || !mobileBar || !headerInner) return;
  const target = isMobileHeaderLayout() ? mobileBar : headerInner;
  if (actions.parentElement !== target) target.appendChild(actions);
  syncStickyOffset();
}

// 고정 헤더 높이를 --header-h 로 알려 필터 바가 헤더 바로 아래에 붙게 한다.
function syncStickyOffset() {
  const header = document.querySelector(".site-header");
  if (!header || typeof header.getBoundingClientRect !== "function") return;
  const height = header.getBoundingClientRect().height || 0;
  document.documentElement.style.setProperty("--header-h", Math.max(0, Math.round(height)) + "px");
}

// ---------------------------------------------------------------------------
// 좌우 터치 스와이프로 분류 전환 (뉴스 피드 · 북마크)
//  - 세로 스크롤(|dy| 우세)은 건드리지 않는다: touchmove·touchend 모두 같은 비율(|dx| >= |dy| * 1.25)로 판정
//  - 최소 이동 52px, 화면 좌우 20px 시스템 제스처 데드존은 무시
//  - 가로 스크롤 영역(분류 탭 바·표·코드·칩·입력·팝오버·모달 등)에서 시작한 제스처는 무시
// ---------------------------------------------------------------------------
const SWIPE = { minDistance: 52, edgeZone: 20, dominance: 1.25, maxDurationMs: 1200 };
const SWIPE_BLOCK_SELECTOR = [
  ".filters",
  ".category-tabs-wrap",
  ".category-tabs",
  ".date-popover",
  ".search-form",
  ".modal-backdrop",
  "#auth-modal",
  ".table-wrap",
  ".chip-row",
  ".turnstile-container",
  ".toast",
  "input",
  "textarea",
  "select",
  "pre",
  "code",
  "table",
  "[contenteditable='true']",
  "[contenteditable='']",
].join(", ");
const swipe = { active: false, x: 0, y: 0, startedAt: 0, view: "" };

function hasHorizontalScrollAncestor(node, boundary) {
  let current = node instanceof Element ? node : null;
  while (current && current !== boundary && current !== document.body) {
    if (current.scrollWidth - current.clientWidth > 2) {
      const style = window.getComputedStyle ? window.getComputedStyle(current) : null;
      const overflowX = style ? style.overflowX : "";
      if (overflowX === "auto" || overflowX === "scroll") return true;
    }
    current = current.parentElement;
  }
  return false;
}

function swipeViewElement(view) {
  return document.querySelector(view === "bookmarks" ? "#view-bookmarks" : "#view-feed");
}

function onSwipeStart(event) {
  swipe.active = false;
  if (!event.touches || event.touches.length !== 1) return;
  const view = state.view;
  if (view !== "feed" && view !== "bookmarks") return;
  if (state.authModal.open || state.calendar.open) return;
  const touch = event.touches[0];
  const width = window.innerWidth || document.documentElement.clientWidth || 0;
  if (touch.clientX < SWIPE.edgeZone || (width > 0 && touch.clientX > width - SWIPE.edgeZone)) return;
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  if (target.closest(SWIPE_BLOCK_SELECTOR)) return;
  const viewEl = swipeViewElement(view);
  if (!viewEl || !viewEl.contains(target)) return;
  if (hasHorizontalScrollAncestor(target, viewEl)) return;
  swipe.active = true;
  swipe.x = touch.clientX;
  swipe.y = touch.clientY;
  swipe.startedAt = Date.now();
  swipe.view = view;
}

function onSwipeMove(event) {
  if (!swipe.active) return;
  if (!event.touches || event.touches.length !== 1) {
    swipe.active = false;
    return;
  }
  const touch = event.touches[0];
  const dx = touch.clientX - swipe.x;
  const dy = touch.clientY - swipe.y;
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  if (adx < 10 && ady < 10) return;
  // 세로 스크롤 의도(|dy| 우세)가 보이면 이번 제스처의 스와이프 전환을 포기한다.
  if (adx < ady * SWIPE.dominance) {
    if (ady > 12) swipe.active = false;
  }
}

function onSwipeEnd(event) {
  if (!swipe.active) return;
  const view = swipe.view;
  const startX = swipe.x;
  const startY = swipe.y;
  const startedAt = swipe.startedAt;
  swipe.active = false;
  if (Date.now() - startedAt > SWIPE.maxDurationMs) return;
  const touch = event.changedTouches && event.changedTouches[0];
  if (!touch) return;
  const dx = touch.clientX - startX;
  const dy = touch.clientY - startY;
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  if (adx < SWIPE.minDistance) return;
  if (adx < ady * SWIPE.dominance) return;
  if (state.view !== view) return;
  // 왼쪽으로 밀면( dx < 0 ) 다음 분류, 오른쪽으로 밀면 이전 분류.
  switchCategoryByDirection(view, dx < 0 ? 1 : -1);
}

function onSwipeCancel() {
  swipe.active = false;
}

function bindCategorySwipe() {
  document.addEventListener("touchstart", onSwipeStart, { passive: true });
  document.addEventListener("touchmove", onSwipeMove, { passive: true });
  document.addEventListener("touchend", onSwipeEnd, { passive: true });
  document.addEventListener("touchcancel", onSwipeCancel, { passive: true });
}

function initEvents() {
  const themeToggle = $("theme-toggle");
  if (themeToggle) {
    themeToggle.addEventListener("click", () => {
      const current = document.documentElement.getAttribute("data-theme");
      applyTheme(current === "dark" ? "light" : "dark");
    });
  }

  // 로그인 / 회원가입 모달 · 헤더 계정 버튼
  const loginBtn = $("auth-login-btn");
  if (loginBtn) loginBtn.addEventListener("click", () => openAuthModal("login"));
  const logoutBtn = $("auth-logout-btn");
  if (logoutBtn) logoutBtn.addEventListener("click", () => handleLogout());
  const modal = $("auth-modal");
  if (modal) {
    modal.addEventListener("click", (event) => {
      if (event.target === modal) closeAuthModal();
    });
  }
  const modalClose = $("auth-modal-close");
  if (modalClose) modalClose.addEventListener("click", () => closeAuthModal());
  const tabLogin = $("auth-tab-login");
  if (tabLogin) tabLogin.addEventListener("click", () => setAuthModalMode("login"));
  const tabRegister = $("auth-tab-register");
  if (tabRegister) tabRegister.addEventListener("click", () => setAuthModalMode("register"));
  const authForm = $("auth-form");
  if (authForm) authForm.addEventListener("submit", handleAuthSubmit);

  const searchForm = $("search-form");
  const searchInput = $("search-input");
  if (searchForm && searchInput) {
    searchForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const q = searchInput.value.trim();
      if (!q) return;
      location.hash = "#/search?q=" + encodeURIComponent(q);
    });
  }

  const tabContainer = $("category-tabs");
  if (tabContainer) {
    tabContainer.addEventListener("scroll", () => updateCategoryTabFade("feed"), { passive: true });
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(() => updateCategoryTabFade("feed")).observe(tabContainer);
    }
  }
  const bmTabContainer = $("bm-category-tabs");
  if (bmTabContainer) {
    bmTabContainer.addEventListener("scroll", () => updateCategoryTabFade("bookmarks"), { passive: true });
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(() => updateCategoryTabFade("bookmarks")).observe(bmTabContainer);
    }
  }
  window.addEventListener("resize", () => {
    updateCategoryTabFade("feed");
    updateCategoryTabFade("bookmarks");
    positionCalendarPopover();
    layoutHeaderActions();
  });
  // 헤더 높이가 바뀌면(폰트 로드·관리자 메뉴 노출·회전 등) 고정 필터 오프셋을 다시 맞춘다.
  const siteHeaderEl = document.querySelector(".site-header");
  if (siteHeaderEl && typeof ResizeObserver === "function") {
    new ResizeObserver(() => syncStickyOffset()).observe(siteHeaderEl);
  }
  if (typeof window.matchMedia === "function") {
    const mq = window.matchMedia("(max-width: 720px)");
    if (mq && typeof mq.addEventListener === "function") mq.addEventListener("change", layoutHeaderActions);
    else if (mq && typeof mq.addListener === "function") mq.addListener(layoutHeaderActions);
  }

  // 좌우 터치 스와이프로 분류(카테고리) 전환
  bindCategorySwipe();

  // 정렬 세그먼트 토글 — 네이티브 <select> 대신 버튼 한 번으로 최신순 ↔ 인기순 전환
  bindSortSegmented("sort-segmented", (value) => {
    if (state.feed.sort === value) return;
    state.feed.sort = value;
    syncSortSegmented("sort-segmented", value);
    loadFeed(true);
  });
  syncSortSegmented("sort-segmented", state.feed.sort);
  bindSortSegmented("bm-sort-segmented", (value) => {
    if (state.bookmarks.sort === value) return;
    state.bookmarks.sort = value;
    syncSortSegmented("bm-sort-segmented", value);
    renderBookmarks();
  });
  syncSortSegmented("bm-sort-segmented", state.bookmarks.sort);

  // 날짜 선택 커스텀 달력 팝오버 — 메인 피드 · 북마크 공용 바인딩
  bindDatePicker("feed");
  bindDatePicker("bookmarks");
  document.addEventListener("click", (event) => {
    const feedPicker = $(CALENDAR_IDS.feed.picker);
    const bmPicker = $(CALENDAR_IDS.bookmarks.picker);
    if ((feedPicker && feedPicker.contains(event.target)) || (bmPicker && bmPicker.contains(event.target))) return;
    if (state.calendar.open) closeCalendar();
  });

  const loadMoreBtn = $("load-more");
  if (loadMoreBtn) {
    loadMoreBtn.addEventListener("click", () => {
      loadMoreBtn.textContent = "불러오는 중…";
      loadFeed(false);
    });
  }

  const exportBtn = $("bookmarks-export");
  if (exportBtn) {
    exportBtn.addEventListener("click", () => {
      const blob = new Blob([exportBookmarksJson()], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "ai-vibe-news-bookmarks.json";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }

  const importInput = $("bookmarks-import");
  if (importInput) {
    importInput.addEventListener("change", () => {
      const file = importInput.files && importInput.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const added = await importBookmarksJson(String(reader.result || ""));
        if (added < 0) {
          showToast("가져올 수 없는 JSON 파일입니다.", true);
          return;
        }
        showToast(added + "건의 북마크를 가져왔습니다.");
        renderBookmarks();
      };
      reader.readAsText(file);
      importInput.value = "";
    });
  }

  const statusRefresh = $("status-refresh");
  if (statusRefresh) statusRefresh.addEventListener("click", () => loadStatus());

  // 관리자 동적 소스 관리 — 추가/수정 폼 · 분류/상태 칩 필터
  const sourceAddBtn = $("source-add-btn");
  if (sourceAddBtn) sourceAddBtn.addEventListener("click", () => beginAddSource());
  const sourceFormClose = $("source-form-close");
  if (sourceFormClose) sourceFormClose.addEventListener("click", () => closeSourceForm());
  const sourceFormCancel = $("source-form-cancel");
  if (sourceFormCancel) sourceFormCancel.addEventListener("click", () => closeSourceForm());
  const sourceForm = $("source-form");
  if (sourceForm) sourceForm.addEventListener("submit", handleSourceSubmit);
  const sourceKindSeg = $("source-kind-seg");
  if (sourceKindSeg) {
    sourceKindSeg.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target.closest(".chip-btn[data-kind]") : null;
      if (!target || !sourceKindSeg.contains(target)) return;
      const kind = target.getAttribute("data-kind") === "youtube" ? "youtube" : "feed";
      state.admin.kind = kind;
      state.admin.fixedType = "";
      if (kind === "youtube") {
        if (!state.admin.categoryHint || state.admin.categoryHint === "cases") state.admin.categoryHint = "youtube";
      } else if (state.admin.categoryHint === "youtube") {
        state.admin.categoryHint = "cases";
      }
      setSourceFormError("");
      updateAdminFormUi();
    });
  }
  const sourceFeedTypeSeg = $("source-feed-type-seg");
  if (sourceFeedTypeSeg) {
    sourceFeedTypeSeg.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target.closest(".chip-btn[data-feedtype]") : null;
      if (!target || !sourceFeedTypeSeg.contains(target)) return;
      state.admin.feedType = target.getAttribute("data-feedtype") || "rss";
      updateAdminFormUi();
    });
  }
  const sourceLangSeg = $("source-lang-seg");
  if (sourceLangSeg) {
    sourceLangSeg.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target.closest(".chip-btn[data-lang]") : null;
      if (!target || !sourceLangSeg.contains(target)) return;
      state.admin.lang = target.getAttribute("data-lang") || "en";
      updateAdminFormUi();
    });
  }
  const sourceKwCheck = $("source-kw-check");
  if (sourceKwCheck) sourceKwCheck.addEventListener("change", () => updateAdminFormUi());
  buildSourceCategoryChips();
  updateAdminFormUi();

  window.addEventListener("hashchange", onRouteChange);

  document.addEventListener("keydown", (event) => {
    if (event.key === "/" && searchInput && !state.authModal.open) {
      const tag = (document.activeElement && document.activeElement.tagName) || "";
      if (tag !== "INPUT" && tag !== "TEXTAREA") {
        event.preventDefault();
        searchInput.focus();
      }
    } else if (event.key === "Escape") {
      if (state.authModal.open) {
        closeAuthModal();
        return;
      }
      if (state.admin.formOpen) {
        closeSourceForm();
        return;
      }
      if (state.calendar.open) {
        const scope = normalizeCalendarScope(state.calendar.scope);
        closeCalendar();
        const trigger = $(CALENDAR_IDS[scope].trigger);
        if (trigger) trigger.focus();
      }
    }
  });

  onBookmarksChanged(() => {
    if (state.view === "bookmarks") renderBookmarks();
  });
}

async function init() {
  initTheme();
  registerServiceWorker();
  // 모바일에서는 계정/테마 버튼을 비고정 브랜드 행으로 옮겨 고정 헤더를 슬림하게 만든다.
  layoutHeaderActions();

  // 북마크·관리자 메뉴를 첫 화면부터 올바르게 그리도록 로그인 상태를 먼저 확인한다.
  await initAuth();
  initEvents();

  renderDateTrigger();
  renderCategoryTabs();
  // 날짜 인덱스를 먼저 받아 두어 자정 직후(오늘 0건) 첫 화면이 빈 목록이 되지 않게 한다.
  await loadDates({ initial: true });
  onRouteChange();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
