// AI·바이브 코딩 뉴스 — SPA 엔트리 (라우팅, 기사 목록/날짜·카테고리 필터, 렌더링)
// 렌더링 보안 원칙: 모든 외부 문자열은 textContent 로만 삽입하고, 링크는 https:// 만 허용한다.

import {
  fetchNews,
  fetchDates,
  searchNews,
  getHealth,
  getAdminStatus,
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
  translateArticle,
} from "./api.js?v=1.0.0";
import {
  getBookmarks,
  isBookmarked,
  toggleBookmark,
  updateNote,
  removeBookmark,
  exportBookmarksJson,
  importBookmarksJson,
  onBookmarksChanged,
  setBookmarkRemote,
  syncBookmarksWithServer,
  clearLocalBookmarks,
} from "./bookmarks.js?v=1.0.0";
import { initPushButton } from "./push.js?v=1.0.0";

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
  translateModal: {
    open: false,
    seq: 0,
    card: null,
    trigger: null,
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
  // 별칭 표를 거쳐 8종 버킷(llm/coding/agent …)으로 합산한다.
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
function revealActiveCategoryTab(container, activeButton) {
  if (!container || !activeButton) return;
  const left = activeButton.offsetLeft;
  const right = left + activeButton.offsetWidth;
  if (left < container.scrollLeft) container.scrollLeft = Math.max(0, left - 8);
  else if (right > container.scrollLeft + container.clientWidth) container.scrollLeft = right - container.clientWidth + 8;
}

function renderCategoryTabs() {
  const container = $("category-tabs");
  if (!container) return;
  const options = categoryTabOptions();
  container.replaceChildren();
  let activeButton = null;
  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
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
          state.feed.category = opt.key;
          renderCategoryTabs();
          if (state.view === "feed") loadFeed(true);
        },
      },
      [opt.label]
    );
    if (active) activeButton = button;
    container.appendChild(button);
  }
  revealActiveCategoryTab(container, activeButton);
  updateCategoryTabFade("feed");
}

// 북마크 화면 카테고리 탭: 현재 날짜 필터 범위 안의 북마크 건수를 함께 표시한다.
function renderBookmarksCategoryTabs() {
  const container = $("bm-category-tabs");
  if (!container) return;
  const scopeList = filterBookmarksByDate(getBookmarks());
  const counts = {};
  for (let i = 0; i < scopeList.length; i++) {
    const key = normalizeCategoryKey(scopeList[i].category || "", "");
    if (key) counts[key] = (counts[key] || 0) + 1;
  }
  const options = categoryTabOptions();
  container.replaceChildren();
  let activeButton = null;
  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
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
          state.bookmarks.category = opt.key;
          renderBookmarks();
        },
      },
      [opt.label, el("span", { class: "cat-count", text: String(count), "aria-hidden": "true" })]
    );
    if (active) activeButton = button;
    container.appendChild(button);
  }
  revealActiveCategoryTab(container, activeButton);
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
  renderDateTrigger("feed");
  renderCategoryTabs();
  if (state.view === "feed") loadFeed(true);
}

function updateFeedHeading() {
  const titleEl = $("feed-title");
  const summaryEl = $("feed-summary");
  const mode = state.feed.dateMode;
  if (titleEl) {
    if (!state.feed.date || mode === "all") titleEl.textContent = "전체 뉴스";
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

async function loadDates() {
  try {
    const data = await fetchDates();
    if (!data || !Array.isArray(data.dates)) return;
    state.dates.list = data.dates;
    state.dates.loaded = true;
    if (data.today) {
      state.dates.today = data.today;
      state.dates.yesterday = addDays(data.today, -1);
    }
    if (state.feed.dateMode === "today" && state.feed.date !== state.dates.today) {
      state.feed.date = state.dates.today;
      renderDateTrigger("feed");
      renderCategoryTabs();
      renderDateTrigger("bookmarks");
      if (state.view === "feed") loadFeed(true);
      else if (state.view === "bookmarks") renderBookmarks();
      return;
    }
    renderDateTrigger("feed");
    renderCategoryTabs();
    renderDateTrigger("bookmarks");
    updateFeedHeading();
    if (state.view === "bookmarks") renderBookmarks();
    if (state.calendar.open) {
      renderCalendar();
      positionCalendarPopover();
    }
  } catch (err) {
    // 날짜 인덱스를 못 불러와도 기사 목록은 그대로 동작한다.
  }
}

// ---------------------------------------------------------------------------
// 기사 카드
// ---------------------------------------------------------------------------
function buildSnippets(snippets) {
  if (!snippets || typeof snippets !== "object") return null;
  const cmds = Array.isArray(snippets.cli_commands) ? snippets.cli_commands : [];
  const pkgs = Array.isArray(snippets.packages) ? snippets.packages : [];
  const urls = Array.isArray(snippets.urls) ? snippets.urls : [];
  const repos = Array.isArray(snippets.repos) ? snippets.repos : [];
  const configs = Array.isArray(snippets.config_snippets) ? snippets.config_snippets : [];
  if (!cmds.length && !pkgs.length && !urls.length && !repos.length && !configs.length) return null;

  const box = el("div", { class: "snippets" });
  for (let i = 0; i < Math.min(cmds.length, 5); i++) {
    const cmd = cmds[i];
    const copyBtn = el("button", {
      class: "article-action",
      type: "button",
      text: "복사",
      onClick: async () => {
        try {
          await navigator.clipboard.writeText(cmd);
          showToast("명령어를 복사했습니다.");
        } catch (err) {
          showToast("클립보드에 복사하지 못했습니다.", true);
        }
      },
    });
    box.appendChild(el("div", { class: "snippet-row" }, [el("code", { class: "snippet-code", text: cmd }), copyBtn]));
  }
  if (pkgs.length) {
    const row = el("div", { class: "snippet-row" }, [el("span", { class: "muted small-text", text: "패키지" })]);
    for (let i = 0; i < Math.min(pkgs.length, 6); i++) row.appendChild(el("code", { class: "snippet-code", text: pkgs[i] }));
    box.appendChild(row);
  }
  for (let i = 0; i < Math.min(repos.length, 4); i++) {
    const href = safeHttpsUrl("https://github.com/" + repos[i]);
    if (!href) continue;
    box.appendChild(
      el("div", { class: "snippet-row" }, [
        el("span", { class: "muted small-text", text: "저장소" }),
        el("a", { href, target: "_blank", rel: "noopener noreferrer", text: repos[i] }),
      ])
    );
  }
  for (let i = 0; i < Math.min(urls.length, 4); i++) {
    const href = safeHttpsUrl(urls[i]);
    if (!href) continue;
    box.appendChild(
      el("div", { class: "snippet-row" }, [
        el("span", { class: "muted small-text", text: "링크" }),
        el("a", { href, target: "_blank", rel: "noopener noreferrer", text: href.length > 60 ? href.slice(0, 57) + "…" : href }),
      ])
    );
  }
  for (let i = 0; i < Math.min(configs.length, 1); i++) {
    box.appendChild(el("pre", { class: "snippet-pre", text: configs[i] }));
  }
  return box;
}

function countSnippets(snippets) {
  if (!snippets || typeof snippets !== "object") return 0;
  let n = 0;
  const keys = ["cli_commands", "packages", "urls", "repos", "config_snippets"];
  for (let i = 0; i < keys.length; i++) {
    if (Array.isArray(snippets[keys[i]])) n += snippets[keys[i]].length;
  }
  return n;
}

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

function isForeignArticle(card) {
  const lang = (card && (card.source_lang || (card.source && card.source.lang))) || "";
  if (lang) return String(lang).toLowerCase() !== "ko";
  const original = (card && (card.title_orig || card.title_ko)) || "";
  return Boolean(original) && !/[가-힣]/.test(original);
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
    if (label) metaChildren.push(el("span", { class: "article-cat", text: label }));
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

  // 제목
  const titleText = card.title_ko || "(제목 없음)";
  const titleLink = href
    ? el("a", { href, target: "_blank", rel: "noopener noreferrer", text: titleText })
    : el("span", { text: titleText });
  const title = el("h3", { class: "article-title" }, [titleLink]);

  // 2~3줄 핵심 요약
  const summaryList = lines.length ? el("ul", { class: "article-summary" }, lines.map((line) => el("li", { text: line }))) : null;

  // '왜 중요할까' — 해당 기사의 핵심 한 줄이므로 '더 보기' 안에 숨기지 않고 본문에 항상 노출한다.
  const whyBox = summary.why_it_matters
    ? el("div", { class: "article-why" }, [
        el("strong", { class: "article-why-label", text: "왜 중요할까" }),
        el("span", { class: "article-why-text", text: summary.why_it_matters }),
      ])
    : null;

  // 원문 링크 · 원문 번역(외국어 원문일 때만) · 북마크 (항상 노출)
  const originLink = href
    ? el("a", { class: "card-btn article-origin", href, target: "_blank", rel: "noopener noreferrer", text: "원문 보기 ↗" })
    : null;
  // 자체 원문 번역 모달 버튼 — 외국어 원문 기사일 때만 노출
  let translateBtn = null;
  if (href && isForeignArticle(card)) {
    translateBtn = el("button", {
      class: "card-btn article-translate",
      type: "button",
      text: "원문 번역",
      title: "이 기사의 원문을 한국어로 번역해 보기",
      onClick: () => openTranslateModal(card, translateBtn),
    });
  }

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

  // 접기/펼치기 상세: 바로 해볼 것 · 원문 제목 · 스니펫 · 관련 출처 · 태그 · 투표/복사
  //  ('왜 중요할까'는 카드 본문에 항상 노출하므로 여기서는 제외한다)
  const detailParts = [];
  if (summary.action_tip) {
    detailParts.push(el("p", { class: "detail-para" }, [el("strong", { text: "바로 해볼 것" }), summary.action_tip]));
  }
  if (card.title_orig) {
    detailParts.push(el("p", { class: "detail-para" }, [el("strong", { text: "원문 제목" }), card.title_orig]));
  }
  const snippets = buildSnippets(card.snippets);
  if (snippets) detailParts.push(snippets);
  const related = buildRelated(card.related);
  if (related) detailParts.push(related);

  const tagList = Array.isArray(card.tags) ? card.tags.slice(0, 6) : [];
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
    detailParts.push(el("div", { class: "tags" }, tagButtons));
  }

  const detailButtons = [];
  if (!options.hideVote && card.id) {
    const voteBtn = el("button", {
      class: "article-action vote-btn",
      type: "button",
      text: "유용해요" + (card.votes ? " " + card.votes : ""),
      "aria-pressed": "false",
      onClick: () => handleVote(card, voteBtn),
    });
    detailButtons.push(voteBtn);
  }
  detailButtons.push(
    el("button", {
      class: "article-action copy-link-btn",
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
  detailParts.push(el("div", { class: "detail-actions" }, detailButtons));

  const snippetCount = countSnippets(card.snippets);
  const detailsLabel = snippetCount ? "명령어·링크 " + snippetCount + "개" : "더 보기";
  const moreBox = el("details", { class: "article-more" }, [
    el("summary", { text: detailsLabel }),
    el("div", { class: "article-detail" }, detailParts),
  ]);

  // 카드 하단 액션: 좌측 그룹(원문 보기 · 원문 번역 · 북마크) + 우측(더 보기) — 같은 32px 기준선으로 정렬
  const actionsLeft = el("div", { class: "card-actions-left" }, [originLink, translateBtn, bookmarkBtn]);
  const foot = el("div", { class: "card-actions" }, [actionsLeft, moreBox]);
  const children = [meta, title, summaryList, whyBox, foot];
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
  if (feed.loading) return;
  feed.loading = true;
  const loadMoreBtn = $("load-more");
  if (loadMoreBtn) loadMoreBtn.disabled = true;

  if (reset) {
    feed.cursor = null;
    feed.done = false;
    feed.items = [];
    const container = $("feed");
    if (container) container.replaceChildren(el("p", { class: "empty-note", text: "기사를 불러오는 중입니다…" }));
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
      container.replaceChildren(
        el("p", { class: "empty-note", text: "기사를 불러오지 못했습니다: " + (err && err.message ? err.message : "오류") })
      );
    }
    showToast("기사를 불러오지 못했습니다.", true);
  } finally {
    feed.loading = false;
    if (loadMoreBtn) loadMoreBtn.disabled = false;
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

function statusLabel(map, value, fallback) {
  if (value === null || value === undefined || value === "") return fallback || "-";
  const key = String(value);
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : key;
}

async function loadStatus() {
  const summaryEl = $("status-summary");
  const bodyEl = $("sources-body");
  if (!isAdminUser()) {
    location.replace("#/feed");
    return;
  }
  if (summaryEl) summaryEl.replaceChildren(el("p", { class: "muted small-text", text: "상태를 불러오는 중…" }));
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
    if (bodyEl) {
      bodyEl.replaceChildren();
      const sources = Array.isArray(data.sources) ? data.sources : [];
      for (let i = 0; i < sources.length; i++) {
        const s = sources[i];
        bodyEl.appendChild(
          el("tr", {}, [
            el("td", { text: s.source_name || s.source_id || "" }),
            el("td", { class: "state-" + (s.circuit_state || "CLOSED"), text: statusLabel(CIRCUIT_STATE_LABELS, s.circuit_state || "CLOSED") }),
            el("td", { text: String(s.consecutive_failures || 0) }),
            el("td", { class: "last-success", text: s.last_success_at ? formatDateTime(s.last_success_at) : "-" }),
            el("td", { text: s.last_http_status !== null && s.last_http_status !== undefined ? String(s.last_http_status) : "-" }),
            el("td", { text: s.last_error || "" }),
          ])
        );
      }
    }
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

function renderBookmarks() {
  const container = $("bookmarks-list");
  if (!container) return;
  const all = getBookmarks();
  // 필터 UI(카테고리 탭 건수 · 날짜 트리거 · 요약)를 먼저 현재 상태로 갱신한다.
  renderBookmarksCategoryTabs();
  renderDateTrigger("bookmarks");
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
    const node = createCard(card, { hideVote: true });
    const note = el("textarea", {
      class: "note-input",
      placeholder: "내 메모",
      maxlength: "500",
      rows: "2",
      "aria-label": "기사 메모",
    });
    note.value = entry.note || "";
    note.addEventListener("change", () => {
      updateNote(entry.id, note.value);
      showToast("메모를 저장했습니다.");
    });
    const removeBtn = el("button", {
      class: "btn ghost small",
      type: "button",
      text: "삭제",
      onClick: async () => {
        if (removeBtn.disabled) return;
        removeBtn.disabled = true;
        try {
          await removeBookmark(entry.id);
          renderBookmarks();
          showToast("북마크를 삭제했습니다.");
        } catch (err) {
          removeBtn.disabled = false;
          if (!handleApiAuthError(err)) showToast("북마크를 삭제하지 못했습니다.", true);
        }
      },
    });
    node.appendChild(el("div", { class: "note-wrap" }, [note, removeBtn]));
    container.appendChild(node);
  }
}

// ---------------------------------------------------------------------------
// 원문 번역 모달 (자체 /api/translate)
// ---------------------------------------------------------------------------
function renderTranslateMeta(card, data) {
  const meta = $("translate-meta");
  if (!meta) return;
  meta.replaceChildren();
  if (!card) return;
  const originHref =
    safeHttpsUrl(data && data.resolved_url) || safeHttpsUrl(card.url) || null;
  const title = (data && data.title_ko) || card.title_ko || card.title_orig || "(제목 없음)";
  const origTitle = (data && data.title_orig) || card.title_orig || "";
  const sourceName =
    (data && data.source_name) || (card.source && card.source.name) || "";
  const rows = [el("div", { class: "translate-origin-title", text: title })];
  if (origTitle && origTitle !== title) rows.push(el("div", { class: "translate-origin-orig", text: origTitle }));
  const sub = [];
  if (sourceName) sub.push(el("span", { text: sourceName }));
  if (sourceName && originHref) sub.push(el("span", { class: "meta-dot", text: "·" }));
  if (originHref) {
    sub.push(el("a", { href: originHref, target: "_blank", rel: "noopener noreferrer", text: "원문 보기 ↗" }));
  }
  if (sub.length) rows.push(el("div", { class: "translate-origin-sub" }, sub));
  meta.replaceChildren.apply(meta, rows);
}

function renderTranslateLoading() {
  const body = $("translate-body");
  if (!body) return;
  const box = el("div", { class: "translate-loading" }, [
    el("p", { class: "translate-loading-text", text: "원문을 불러와 한국어로 번역하는 중입니다…" }),
    el("span", { class: "skeleton-line" }),
    el("span", { class: "skeleton-line" }),
    el("span", { class: "skeleton-line short" }),
    el("span", { class: "skeleton-line" }),
    el("span", { class: "skeleton-line short" }),
  ]);
  body.replaceChildren(box);
  body.scrollTop = 0;
}

function translateFallbackReasonText(reason) {
  const map = {
    google_news_unresolved: "원문이 Google News 경유 링크라 실제 기사 주소를 확인하지 못했습니다.",
    unsupported_url: "원문 주소를 열 수 없습니다.",
    too_short: "원문 사이트에서 본문을 충분히 읽지 못했습니다.",
    translate_failed: "번역 결과를 받지 못했습니다.",
  };
  if (reason && map[reason]) return map[reason];
  return "원문 사이트에 접근하지 못했습니다(유료·로그인·접근 차단·스크립트 전용 페이지 등).";
}

function renderTranslateResult(data) {
  const body = $("translate-body");
  if (!body) return;
  body.replaceChildren();
  if (data.fallback) {
    const parts = [el("p", { class: "translate-fallback-note", text: translateFallbackReasonText(data.fallback_reason) })];
    const summary = data.summary || {};
    const lines = Array.isArray(summary.summary_3lines) ? summary.summary_3lines : [];
    const summaryParts = [];
    if (lines.length) {
      summaryParts.push(el("ul", { class: "translate-summary-list" }, lines.map((line) => el("li", { text: line }))));
    }
    if (summary.why_it_matters) {
      summaryParts.push(el("p", { class: "translate-summary-para" }, [el("strong", { text: "왜 중요할까" }), summary.why_it_matters]));
    }
    if (summary.action_tip) {
      summaryParts.push(el("p", { class: "translate-summary-para" }, [el("strong", { text: "바로 해볼 것" }), summary.action_tip]));
    }
    if (summaryParts.length) {
      parts.push(
        el("div", { class: "translate-fallback-summary" }, [
          el("h3", { class: "translate-subtitle", text: "저장된 핵심 요약" }),
        ].concat(summaryParts))
      );
    }
    const links = [];
    const papago = safeHttpsUrl(data.papago_url);
    if (papago) {
      links.push(
        el("a", {
          class: "btn ghost small",
          href: papago,
          target: "_blank",
          rel: "noopener noreferrer",
          text: "파파고에서 번역해 보기 ↗",
        })
      );
    }
    const origin = safeHttpsUrl(data.resolved_url) || safeHttpsUrl(data.url);
    if (origin) {
      links.push(
        el("a", {
          class: "btn ghost small",
          href: origin,
          target: "_blank",
          rel: "noopener noreferrer",
          text: "원문 보기 ↗",
        })
      );
    }
    if (links.length) parts.push(el("div", { class: "translate-fallback-links" }, links));
    body.appendChild(el("div", { class: "translate-fallback" }, parts));
    return;
  }
  const paragraphs = Array.isArray(data.translated_paragraphs) ? data.translated_paragraphs : [];
  if (!paragraphs.length) {
    body.appendChild(el("p", { class: "empty-note", text: "번역 결과가 비어 있습니다. 잠시 후 다시 시도해 주세요." }));
    return;
  }
  for (let i = 0; i < paragraphs.length; i++) {
    body.appendChild(el("p", { class: "translate-para", text: paragraphs[i] }));
  }
  body.appendChild(
    el("p", { class: "translate-disclaimer", text: "AI가 번역한 참고용 번역문입니다. 정확한 내용은 원문에서 확인하세요." })
  );
}

function renderTranslateError(message) {
  const body = $("translate-body");
  if (!body) return;
  const card = state.translateModal.card;
  const retry = el("button", {
    class: "btn ghost small",
    type: "button",
    text: "다시 시도",
    onClick: () => loadTranslateTranslation(card),
  });
  body.replaceChildren(
    el("div", { class: "translate-error" }, [
      el("p", { class: "translate-fallback-note", text: message || "번역을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요." }),
      el("div", { class: "translate-fallback-links" }, [retry]),
    ])
  );
}

async function loadTranslateTranslation(card, seq) {
  const modal = $("translate-modal");
  if (!modal || !card || !card.id) return;
  const requestSeq = typeof seq === "number" ? seq : ++state.translateModal.seq;
  state.translateModal.seq = requestSeq;
  renderTranslateLoading();
  try {
    const data = await translateArticle(card.id);
    if (!state.translateModal.open || state.translateModal.seq !== requestSeq) return;
    if (!data || data.ok === false) throw new Error((data && data.message) || "번역 결과를 받지 못했습니다.");
    renderTranslateMeta(card, data);
    renderTranslateResult(data);
  } catch (err) {
    if (!state.translateModal.open || state.translateModal.seq !== requestSeq) return;
    let message = "번역을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.";
    if (err && err.status === 429) message = "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.";
    else if (err && err.message) message = err.message;
    renderTranslateError(message);
  }
}

function openTranslateModal(card, trigger) {
  const modal = $("translate-modal");
  if (!modal || !card || !card.id) return;
  closeCalendar();
  state.translateModal.open = true;
  state.translateModal.card = card;
  state.translateModal.trigger = trigger || null;
  const requestSeq = ++state.translateModal.seq;
  renderTranslateMeta(card, null);
  renderTranslateLoading();
  modal.hidden = false;
  modal.classList.remove("hidden");
  document.body.classList.add("modal-open");
  const closeBtn = $("translate-modal-close");
  if (closeBtn) setTimeout(() => closeBtn.focus(), 30);
  loadTranslateTranslation(card, requestSeq);
}

function closeTranslateModal() {
  const modal = $("translate-modal");
  if (!modal || !state.translateModal.open) return;
  state.translateModal.open = false;
  state.translateModal.seq += 1; // 진행 중인 요청 결과는 무시한다.
  modal.classList.add("hidden");
  modal.hidden = true;
  if (!state.authModal.open) document.body.classList.remove("modal-open");
  const trigger = state.translateModal.trigger;
  state.translateModal.trigger = null;
  if (trigger && document.body.contains(trigger)) trigger.focus();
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
  // 원문 번역 모달 닫기 (X · 하단 닫기 · 바깥 클릭 · Esc)
  const translateModal = $("translate-modal");
  if (translateModal) {
    translateModal.addEventListener("click", (event) => {
      if (event.target === translateModal) closeTranslateModal();
    });
  }
  const translateClose = $("translate-modal-close");
  if (translateClose) translateClose.addEventListener("click", () => closeTranslateModal());
  const translateCloseBtn = $("translate-modal-close-btn");
  if (translateCloseBtn) translateCloseBtn.addEventListener("click", () => closeTranslateModal());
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
  });

  const sortSelect = $("sort-select");
  if (sortSelect) {
    sortSelect.addEventListener("change", () => {
      state.feed.sort = sortSelect.value;
      loadFeed(true);
    });
  }
  const bmSortSelect = $("bm-sort-select");
  if (bmSortSelect) {
    bmSortSelect.value = state.bookmarks.sort;
    bmSortSelect.addEventListener("change", () => {
      state.bookmarks.sort = bmSortSelect.value === "trending" ? "trending" : "latest";
      renderBookmarks();
    });
  }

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

  window.addEventListener("hashchange", onRouteChange);

  document.addEventListener("keydown", (event) => {
    if (event.key === "/" && searchInput && !state.authModal.open && !state.translateModal.open) {
      const tag = (document.activeElement && document.activeElement.tagName) || "";
      if (tag !== "INPUT" && tag !== "TEXTAREA") {
        event.preventDefault();
        searchInput.focus();
      }
    } else if (event.key === "Escape") {
      if (state.translateModal.open) {
        closeTranslateModal();
        return;
      }
      if (state.authModal.open) {
        closeAuthModal();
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

  // 북마크·관리자 메뉴를 첫 화면부터 올바르게 그리도록 로그인 상태를 먼저 확인한다.
  await initAuth();
  initEvents();

  initPushButton({ button: $("push-toggle"), onToast: showToast });

  renderDateTrigger();
  renderCategoryTabs();
  onRouteChange();
  loadDates();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
