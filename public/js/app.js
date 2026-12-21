// AI·바이브 코딩 뉴스 — SPA 엔트리 (라우팅, 기사 목록/날짜·카테고리 필터, 렌더링)
// 렌더링 보안 원칙: 모든 외부 문자열은 textContent 로만 삽입하고, 링크는 https:// 만 허용한다.

import {
  fetchNews,
  fetchDates,
  searchNews,
  getRadar,
  getHealth,
  voteArticle,
  safeHttpsUrl,
  formatRelativeTime,
  formatDateTime,
  CATEGORY_LABELS,
  normalizeCategoryKey,
  PRICING_LABELS,
  RING_LABELS,
  DELTA_LABELS,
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
} from "./bookmarks.js?v=1.0.0";
import { initChat } from "./chat.js?v=1.0.0";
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
    year: 0,
    month: 0,
  },
  turnstileSiteKey: null,
  turnstileScriptPromise: null,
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
// 날짜 선택: 네이티브 select 대신 커스텀 달력 팝오버
// ---------------------------------------------------------------------------
function dateTotal(dateStr) {
  const entry = dateEntry(dateStr);
  return entry ? Number(entry.total) || 0 : 0;
}

function renderDateTrigger() {
  const label = $("date-trigger-label");
  if (!label) return;
  const mode = state.feed.dateMode;
  const date = state.feed.date || "";
  let text = "";
  if (mode === "all" || !date) {
    text = "📅 전체 (" + allDateTotals().total + ")";
  } else {
    let prefix = "";
    if (date === state.dates.today) prefix = "오늘 · ";
    else if (date === state.dates.yesterday) prefix = "어제 · ";
    text = "📅 " + prefix + date + " (" + dateTotal(date) + ")";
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
  const grid = $("cal-grid");
  const title = $("cal-title");
  if (!grid || !title) return;
  const year = state.calendar.year;
  const month = state.calendar.month;
  title.textContent = year + "년 " + (month + 1) + "월";
  grid.replaceChildren();

  const firstWeekday = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  for (let i = 0; i < firstWeekday; i++) grid.appendChild(el("span", { class: "cal-blank", "aria-hidden": "true" }));

  const selected = state.feed.dateMode === "all" ? "" : state.feed.date || "";
  for (let day = 1; day <= daysInMonth; day++) {
    const key = dateKeyOf(year, month, day);
    const count = dateTotal(key);
    const isToday = key === state.dates.today;
    const isSelected = key === selected;
    const classes = ["cal-day"];
    if (count > 0) classes.push("has-articles");
    if (isToday) classes.push("is-today");
    if (isSelected) classes.push("is-selected");
    const dateLabel = year + "년 " + (month + 1) + "월 " + day + "일";
    const countLabel = count > 0 ? "기사 " + count + "건" : "기사 없음";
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
            selectDate(key, mode);
          },
        },
        cellChildren
      )
    );
  }
}

// 모바일을 포함해 팝오버가 뷰포트 밖으로 나가지 않도록 가로 위치를 보정한다.
function positionCalendarPopover() {
  const popover = $("date-popover");
  if (!popover || popover.classList.contains("hidden")) return;
  popover.style.left = "0px";
  const rect = popover.getBoundingClientRect();
  const margin = 8;
  let shift = 0;
  if (rect.right > window.innerWidth - margin) shift -= rect.right - (window.innerWidth - margin);
  if (rect.left + shift < margin) shift += margin - (rect.left + shift);
  popover.style.left = Math.round(shift) + "px";
}

function openCalendar() {
  const popover = $("date-popover");
  const trigger = $("date-trigger");
  if (!popover || !trigger) return;
  const base = state.feed.date && state.feed.dateMode !== "all" ? state.feed.date : state.dates.today;
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(base || "");
  const now = new Date(Date.now() + KST_OFFSET_MS);
  state.calendar.year = m ? Number(m[1]) : now.getUTCFullYear();
  state.calendar.month = m ? Number(m[2]) - 1 : now.getUTCMonth();
  state.calendar.open = true;
  renderCalendar();
  popover.classList.remove("hidden");
  trigger.setAttribute("aria-expanded", "true");
  positionCalendarPopover();
}

function closeCalendar() {
  const popover = $("date-popover");
  const trigger = $("date-trigger");
  if (!popover || popover.classList.contains("hidden")) return;
  popover.classList.add("hidden");
  state.calendar.open = false;
  if (trigger) trigger.setAttribute("aria-expanded", "false");
}

function toggleCalendar() {
  const popover = $("date-popover");
  if (popover && !popover.classList.contains("hidden")) closeCalendar();
  else openCalendar();
}

function shiftCalendarMonth(delta) {
  const d = new Date(Date.UTC(state.calendar.year, state.calendar.month + delta, 1));
  state.calendar.year = d.getUTCFullYear();
  state.calendar.month = d.getUTCMonth();
  renderCalendar();
}

// 탭이 가로로 넘칠 때만 오른쪽 끝 페이드 힌트를 보여준다(끝까지 스크롤하면 사라짐).
function updateCategoryTabFade() {
  const wrap = $("category-tabs-wrap");
  const container = $("category-tabs");
  if (!wrap || !container) return;
  const scrollable = container.scrollWidth - container.clientWidth > 2;
  const atEnd = container.scrollLeft + container.clientWidth >= container.scrollWidth - 2;
  wrap.classList.toggle("is-scrollable", scrollable);
  wrap.classList.toggle("at-end", !scrollable || atEnd);
}

function renderCategoryTabs() {
  const container = $("category-tabs");
  if (!container) return;
  const options = [{ key: "", label: "전체" }];
  const keys = Object.keys(CATEGORY_LABELS);
  for (let i = 0; i < keys.length; i++) {
    options.push({ key: keys[i], label: CATEGORY_LABELS[keys[i]] });
  }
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
  // 선택된 탭이 화면 밖이면 가로 스크롤만 최소한으로 움직여 보이게 한다(세로 스크롤 유발 금지).
  if (activeButton) {
    const left = activeButton.offsetLeft;
    const right = left + activeButton.offsetWidth;
    if (left < container.scrollLeft) container.scrollLeft = Math.max(0, left - 8);
    else if (right > container.scrollLeft + container.clientWidth) container.scrollLeft = right - container.clientWidth + 8;
  }
  updateCategoryTabFade();
}

function selectDate(dateStr, mode) {
  state.feed.date = dateStr || "";
  state.feed.dateMode = mode;
  renderDateTrigger();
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
      renderDateTrigger();
      renderCategoryTabs();
      if (state.view === "feed") loadFeed(true);
      return;
    }
    renderDateTrigger();
    renderCategoryTabs();
    updateFeedHeading();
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
  if (card.is_breaking) metaChildren.push(el("span", { class: "article-breaking", text: "속보" }));
  const meta = el("div", { class: "article-meta" }, metaChildren);

  // 제목
  const titleText = card.title_ko || "(제목 없음)";
  const titleLink = href
    ? el("a", { href, target: "_blank", rel: "noopener noreferrer", text: titleText })
    : el("span", { text: titleText });
  const title = el("h3", { class: "article-title" }, [titleLink]);

  // 2~3줄 핵심 요약
  const summaryList = lines.length ? el("ul", { class: "article-summary" }, lines.map((line) => el("li", { text: line }))) : null;

  // 원문 링크 · 북마크 (항상 노출)
  const originLink = href
    ? el("a", { class: "card-btn article-origin", href, target: "_blank", rel: "noopener noreferrer", text: "원문 보기 ↗" })
    : null;

  const bookmarkBtn = el("button", {
    class: "card-btn article-bookmark" + (isBookmarked(card.id) ? " is-active" : ""),
    type: "button",
    text: isBookmarked(card.id) ? "저장됨" : "북마크",
    "aria-pressed": isBookmarked(card.id) ? "true" : "false",
    onClick: () => {
      const added = toggleBookmark(card);
      bookmarkBtn.textContent = added ? "저장됨" : "북마크";
      bookmarkBtn.classList.toggle("is-active", added);
      bookmarkBtn.setAttribute("aria-pressed", added ? "true" : "false");
      showToast(added ? "북마크에 저장했습니다." : "북마크에서 제거했습니다.");
    },
  });

  // 접기/펼치기 상세: 왜 중요할까 · 바로 해볼 것 · 원문 제목 · 스니펫 · 관련 출처 · 태그 · 투표/복사
  const detailParts = [];
  if (summary.why_it_matters) {
    detailParts.push(el("p", { class: "detail-para" }, [el("strong", { text: "왜 중요할까" }), summary.why_it_matters]));
  }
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
      class: "article-action",
      type: "button",
      text: "유용해요" + (card.votes ? " " + card.votes : ""),
      onClick: () => handleVote(card, voteBtn),
    });
    detailButtons.push(voteBtn);
  }
  detailButtons.push(
    el("button", {
      class: "article-action",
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

  // 카드 하단 액션: 좌측 그룹(원문 보기 · 북마크) + 우측(더 보기) — 같은 32px 기준선으로 정렬
  const actionsLeft = el("div", { class: "card-actions-left" }, [originLink, bookmarkBtn]);
  const foot = el("div", { class: "card-actions" }, [actionsLeft, moreBox]);
  const children = [meta, title, summaryList, foot];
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
// 주간 기술 레이더
// ---------------------------------------------------------------------------
function drawRadar(canvas, items) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const size = canvas.width;
  const cx = size / 2;
  const cy = size / 2;
  const maxR = size * 0.4;
  ctx.clearRect(0, 0, size, size);
  const styles = getComputedStyle(document.documentElement);
  const textColor = (styles.getPropertyValue("--ink") || "#18181b").trim();
  const borderColor = (styles.getPropertyValue("--border-strong") || "#d4d4d8").trim();
  const accentColor = (styles.getPropertyValue("--accent") || "#1d4ed8").trim();
  const goodColor = (styles.getPropertyValue("--good") || "#15803d").trim();
  const badColor = (styles.getPropertyValue("--bad") || "#b91c1c").trim();
  const mutedColor = (styles.getPropertyValue("--muted") || "#71717a").trim();

  ctx.lineWidth = 1;
  ctx.strokeStyle = borderColor;
  ctx.fillStyle = "transparent";
  const rings = [maxR, maxR * 0.66, maxR * 0.33];
  for (let i = 0; i < rings.length; i++) {
    ctx.beginPath();
    ctx.arc(cx, cy, rings[i], 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(cx - maxR, cy);
  ctx.lineTo(cx + maxR, cy);
  ctx.moveTo(cx, cy - maxR);
  ctx.lineTo(cx, cy + maxR);
  ctx.stroke();

  ctx.fillStyle = textColor;
  ctx.font = "500 12px sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("도입 추천", cx, cy - maxR - 8);
  ctx.fillText("테스트 추천", cx, cy - maxR * 0.66 - 8);
  ctx.fillText("관망", cx, cy - maxR * 0.33 - 8);

  const ringRadius = { adopt: maxR * 0.84, trial: maxR * 0.5, assess: maxR * 0.18 };
  const colors = { up: goodColor, new: accentColor, down: badColor, same: mutedColor };
  ctx.textAlign = "left";
  ctx.font = "600 12px sans-serif";
  const count = items.length;
  for (let i = 0; i < count; i++) {
    const item = items[i];
    const angle = (Math.PI * 2 * i) / Math.max(1, count) - Math.PI / 2;
    const r = ringRadius[item.ring] || ringRadius.assess;
    const x = cx + Math.cos(angle) * r;
    const y = cy + Math.sin(angle) * r;
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.fillStyle = colors[item.delta] || colors.same;
    ctx.fill();
    const name = String(item.tool_name || "");
    const label = name.length > 14 ? name.slice(0, 13) + "…" : name;
    ctx.fillStyle = textColor;
    ctx.fillText(label, x + 9, y + 4);
  }
}

async function loadRadar() {
  const listEl = $("radar-list");
  const digestEl = $("radar-digest");
  const weekEl = $("radar-week");
  const canvas = $("radar-canvas");
  if (listEl) listEl.replaceChildren(el("li", { text: "불러오는 중…" }));
  try {
    const data = await getRadar();
    if (weekEl) weekEl.textContent = data.week_key ? data.week_key : "";
    const items = Array.isArray(data.items) ? data.items : [];
    if (canvas) drawRadar(canvas, items);
    if (listEl) {
      listEl.replaceChildren();
      if (!items.length) listEl.appendChild(el("li", { text: "이번 주 레이더 데이터가 없습니다." }));
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        listEl.appendChild(
          el("li", {}, [
            el("span", {}, [
              el("strong", { text: item.tool_name || "" }),
              " ",
              el("span", { class: "ring-" + (item.ring || "assess"), text: RING_LABELS[item.ring] || item.ring || "" }),
            ]),
            el("span", { class: "muted small-text", text: (DELTA_LABELS[item.delta] || item.delta || "") + " · " + (item.reason || "") }),
          ])
        );
      }
    }
    if (digestEl) {
      const markdown = (data.digest && data.digest.report_md) || data.report_md || "";
      digestEl.textContent = markdown || "주간 다이제스트가 아직 생성되지 않았습니다.";
    }
  } catch (err) {
    if (listEl) listEl.replaceChildren(el("li", { text: "레이더를 불러오지 못했습니다." }));
    if (digestEl) digestEl.textContent = "";
    showToast("레이더를 불러오지 못했습니다.", true);
  }
}

// ---------------------------------------------------------------------------
// 소스 & 상태
// ---------------------------------------------------------------------------
async function loadStatus() {
  const summaryEl = $("status-summary");
  const bodyEl = $("sources-body");
  if (summaryEl) summaryEl.replaceChildren(el("p", { class: "muted small-text", text: "상태를 불러오는 중…" }));
  try {
    const data = await getHealth();
    state.turnstileSiteKey = data.turnstile_site_key || "";
    if (summaryEl) {
      summaryEl.replaceChildren(
        el("div", { class: "stat " + (data.status === "ok" ? "ok" : data.status === "down" ? "down" : "degraded") }, [
          el("span", { class: "muted small-text", text: "전체 상태" }),
          el("strong", { text: String(data.status || "").toUpperCase() }),
        ]),
        el("div", { class: "stat" }, [
          el("span", { class: "muted small-text", text: "누적 기사" }),
          el("strong", { text: String(data.totals && data.totals.articles !== undefined ? data.totals.articles : 0) }),
        ]),
        el("div", { class: "stat" }, [
          el("span", { class: "muted small-text", text: "최근 24시간 신규" }),
          el("strong", { text: String(data.totals && data.totals.articles_last_24h !== undefined ? data.totals.articles_last_24h : 0) }),
        ]),
        el("div", { class: "stat" + (data.circuit_open_count ? " degraded" : "") }, [
          el("span", { class: "muted small-text", text: "격리 소스" }),
          el("strong", { text: String(data.circuit_open_count || 0) }),
        ]),
        el("div", { class: "stat" }, [
          el("span", { class: "muted small-text", text: "마지막 배치" }),
          el("strong", { class: "small-text", text: data.last_run && data.last_run.finished_at ? data.last_run.status + " · " + formatDateTime(data.last_run.finished_at) : "-" }),
        ])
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
            el("td", { class: "state-" + (s.circuit_state || "CLOSED"), text: s.circuit_state || "" }),
            el("td", { text: String(s.consecutive_failures || 0) }),
            el("td", { text: s.last_success_at ? formatDateTime(s.last_success_at) : "-" }),
            el("td", { text: s.last_http_status !== null && s.last_http_status !== undefined ? String(s.last_http_status) : "-" }),
            el("td", { text: s.last_error || "" }),
          ])
        );
      }
    }
  } catch (err) {
    if (summaryEl) summaryEl.replaceChildren(el("p", { class: "muted small-text", text: "상태를 불러오지 못했습니다." }));
  }
}

// ---------------------------------------------------------------------------
// 북마크
// ---------------------------------------------------------------------------
function renderBookmarks() {
  const container = $("bookmarks-list");
  if (!container) return;
  const list = getBookmarks();
  container.replaceChildren();
  if (!list.length) {
    container.appendChild(el("p", { class: "empty-note", text: "저장한 기사가 없습니다. 기사의 '북마크'를 눌러 저장할 수 있습니다." }));
    return;
  }
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    const card = {
      id: entry.id,
      title_ko: entry.title_ko,
      title_orig: entry.title_orig,
      url: entry.url,
      summary: entry.summary || {},
      source: { name: entry.source },
      category: entry.category || "",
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
      onClick: () => {
        removeBookmark(entry.id);
        renderBookmarks();
        showToast("북마크를 삭제했습니다.");
      },
    });
    node.appendChild(el("div", { class: "note-wrap" }, [note, removeBtn]));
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
  const views = ["feed", "radar", "bookmarks", "status", "search"];
  const view = views.indexOf(route.path) >= 0 ? route.path : "feed";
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
  } else if (view === "radar") {
    loadRadar();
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
      if (state.view === "radar") loadRadar();
    });
  }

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
    tabContainer.addEventListener("scroll", updateCategoryTabFade, { passive: true });
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(updateCategoryTabFade).observe(tabContainer);
    }
  }
  window.addEventListener("resize", () => {
    updateCategoryTabFade();
    positionCalendarPopover();
  });

  const sortSelect = $("sort-select");
  if (sortSelect) {
    sortSelect.addEventListener("change", () => {
      state.feed.sort = sortSelect.value;
      loadFeed(true);
    });
  }

  const dateTrigger = $("date-trigger");
  if (dateTrigger) {
    dateTrigger.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleCalendar();
    });
  }
  const calPrev = $("cal-prev");
  if (calPrev) calPrev.addEventListener("click", () => shiftCalendarMonth(-1));
  const calNext = $("cal-next");
  if (calNext) calNext.addEventListener("click", () => shiftCalendarMonth(1));
  const calToday = $("cal-today");
  if (calToday) {
    calToday.addEventListener("click", () => {
      closeCalendar();
      selectDate(state.dates.today, "today");
    });
  }
  const calYesterday = $("cal-yesterday");
  if (calYesterday) {
    calYesterday.addEventListener("click", () => {
      closeCalendar();
      selectDate(state.dates.yesterday, "yesterday");
    });
  }
  const calAll = $("cal-all");
  if (calAll) {
    calAll.addEventListener("click", () => {
      closeCalendar();
      selectDate("", "all");
    });
  }
  document.addEventListener("click", (event) => {
    const picker = $("date-picker");
    if (!picker) return;
    if (picker.contains(event.target)) return;
    closeCalendar();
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
      reader.onload = () => {
        const added = importBookmarksJson(String(reader.result || ""));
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
    if (event.key === "/" && searchInput) {
      const tag = (document.activeElement && document.activeElement.tagName) || "";
      if (tag !== "INPUT" && tag !== "TEXTAREA") {
        event.preventDefault();
        searchInput.focus();
      }
    } else if (event.key === "Escape") {
      const panel = $("chat-panel");
      if (panel && !panel.classList.contains("hidden")) {
        panel.classList.add("hidden");
        const toggle = $("chat-toggle");
        if (toggle) toggle.setAttribute("aria-expanded", "false");
      }
      const popover = $("date-popover");
      if (popover && !popover.classList.contains("hidden")) {
        closeCalendar();
        const trigger = $("date-trigger");
        if (trigger) trigger.focus();
      }
    }
  });

  onBookmarksChanged(() => {
    if (state.view === "bookmarks") renderBookmarks();
  });
}

function init() {
  initTheme();
  registerServiceWorker();
  initEvents();

  initChat({
    toggleBtn: $("chat-toggle"),
    panel: $("chat-panel"),
    closeBtn: $("chat-close"),
    form: $("chat-form"),
    input: $("chat-input"),
    messagesEl: $("chat-messages"),
    onToast: showToast,
  });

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
