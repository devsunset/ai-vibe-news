// AI·바이브 코딩 데일리 뉴스 — SPA 엔트리 (라우팅, 렌더링, 상태)
// 렌더링 보안 원칙: 모든 외부 문자열은 textContent 로만 삽입하고, 링크는 https:// 만 허용한다.

import {
  fetchNews,
  searchNews,
  getRadar,
  getHealth,
  voteArticle,
  safeHttpsUrl,
  formatRelativeTime,
  formatDateTime,
  CATEGORY_LABELS,
  PRICING_LABELS,
  RING_LABELS,
  DELTA_LABELS,
} from "./api.js";
import {
  getBookmarks,
  isBookmarked,
  toggleBookmark,
  updateNote,
  removeBookmark,
  exportBookmarksJson,
  importBookmarksJson,
  onBookmarksChanged,
} from "./bookmarks.js";
import { BriefingPlayer } from "./audio.js";
import { initChat } from "./chat.js";
import { initPushButton } from "./push.js";

const STACK_KEY = "aivn_stack_tags_v1";
const THEME_KEY = "aivn_theme";
const STACK_OPTIONS = ["Ubuntu", "Cloudflare", "Python", "무료", "로컬 LLM", "MCP", "Docker", "보안"];

const state = {
  view: "feed",
  feed: { category: "", sort: "score", cursor: null, items: [], top5: [], loading: false, done: false, generatedAt: null },
  stackTags: loadStackTags(),
  turnstileSiteKey: null,
  turnstileScriptPromise: null,
};

let toastTimer = null;
let audioPlayer = null;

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
// 설정 저장
// ---------------------------------------------------------------------------
function loadStackTags() {
  try {
    const raw = localStorage.getItem(STACK_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((t) => STACK_OPTIONS.indexOf(t) >= 0) : [];
  } catch (err) {
    return [];
  }
}

function saveStackTags() {
  try {
    localStorage.setItem(STACK_KEY, JSON.stringify(state.stackTags));
  } catch (err) {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// 테마
// ---------------------------------------------------------------------------
function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  const toggle = $("theme-toggle");
  if (toggle) toggle.textContent = theme === "dark" ? "🌙" : "☀️";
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
  if (!theme) {
    theme = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  applyTheme(theme);
}

// ---------------------------------------------------------------------------
// 칩 (카테고리 / 내 스택)
// ---------------------------------------------------------------------------
function renderCategoryChips() {
  const container = $("category-chips");
  if (!container) return;
  const options = [{ key: "", label: "전체" }];
  const keys = Object.keys(CATEGORY_LABELS);
  for (let i = 0; i < keys.length; i++) options.push({ key: keys[i], label: CATEGORY_LABELS[keys[i]] });
  container.replaceChildren();
  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
    const active = state.feed.category === opt.key;
    container.appendChild(
      el("button", {
        class: "chip" + (active ? " active" : ""),
        type: "button",
        role: "tab",
        "aria-selected": active ? "true" : "false",
        text: opt.label,
        onClick: () => {
          state.feed.category = opt.key;
          renderCategoryChips();
          loadFeed(true);
        },
      })
    );
  }
}

function renderStackChips() {
  const container = $("stack-chips");
  if (!container) return;
  container.replaceChildren();
  for (let i = 0; i < STACK_OPTIONS.length; i++) {
    const tag = STACK_OPTIONS[i];
    const active = state.stackTags.indexOf(tag) >= 0;
    container.appendChild(
      el("button", {
        class: "chip" + (active ? " active" : ""),
        type: "button",
        "aria-pressed": active ? "true" : "false",
        text: tag,
        onClick: () => {
          const idx = state.stackTags.indexOf(tag);
          if (idx >= 0) state.stackTags.splice(idx, 1);
          else state.stackTags.push(tag);
          saveStackTags();
          renderStackChips();
          if (state.view === "feed") renderFeed();
        },
      })
    );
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
      class: "btn small ghost",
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

  const badges = el("div", { class: "badges" }, [
    CATEGORY_LABELS[card.category] ? el("span", { class: "badge cat-" + card.category, text: CATEGORY_LABELS[card.category] }) : null,
    card.is_breaking ? el("span", { class: "badge breaking", text: "속보" }) : null,
    card.difficulty ? el("span", { class: "badge difficulty", text: card.difficulty }) : null,
    card.pricing_tier ? el("span", { class: "badge pricing-" + card.pricing_tier, text: PRICING_LABELS[card.pricing_tier] || card.pricing_tier }) : null,
  ]);

  const metaParts = [];
  if (card.source && card.source.name) metaParts.push(card.source.name);
  if (card.published_at) metaParts.push(formatRelativeTime(card.published_at));
  if (card.fts_rank || card.vec_rank) metaParts.push("검색 순위 " + (card.fts_rank || "-") + "/" + (card.vec_rank || "-"));
  const meta = el("div", { class: "card-meta" }, [metaParts.join(" · ")]);
  const top = el("div", { class: "card-top" }, [badges, meta]);

  const titleLink = href
    ? el("a", { href, target: "_blank", rel: "noopener noreferrer", text: card.title_ko || "(제목 없음)" })
    : el("span", { text: card.title_ko || "(제목 없음)" });
  const title = el("h3", { class: "card-title" }, [titleLink]);

  const orig = el("details", { class: "card-orig" }, [
    el("summary", { text: "원문 제목" }),
    el("span", { text: card.title_orig || "" }),
  ]);

  const summaryList = lines.length ? el("ul", { class: "card-summary" }, lines.map((line) => el("li", { text: line }))) : null;
  const why = summary.why_it_matters
    ? el("p", { class: "card-why" }, [el("strong", { text: "왜 중요할까 · " }), summary.why_it_matters])
    : null;
  const tip = summary.action_tip
    ? el("p", { class: "card-tip" }, [el("strong", { text: "바로 해볼 것 · " }), summary.action_tip])
    : null;

  const scoreBits = [];
  if (card.score !== null && card.score !== undefined) scoreBits.push(el("span", { class: "score-pill", text: "점수 " + Math.round(Number(card.score) || 0) }));
  if (card.utility_score !== null && card.utility_score !== undefined) scoreBits.push(el("span", { text: "실용 " + card.utility_score + "/10" }));
  if (card.hype_score !== null && card.hype_score !== undefined) scoreBits.push(el("span", { text: "과장 " + card.hype_score + "/10" }));
  if (card.votes) scoreBits.push(el("span", { text: "👍 " + card.votes }));
  const scores = scoreBits.length ? el("div", { class: "scores" }, scoreBits) : null;

  const snippets = buildSnippets(card.snippets);
  const related = buildRelated(card.related);

  const tagButtons = [];
  const tagList = Array.isArray(card.tags) ? card.tags.slice(0, 6) : [];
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
  const tags = tagButtons.length ? el("div", { class: "tags" }, tagButtons) : null;

  const bookmarkBtn = el("button", {
    class: "btn small ghost",
    type: "button",
    text: isBookmarked(card.id) ? "★ 저장됨" : "☆ 북마크",
    onClick: () => {
      const added = toggleBookmark(card);
      bookmarkBtn.textContent = added ? "★ 저장됨" : "☆ 북마크";
      showToast(added ? "북마크에 저장했습니다." : "북마크에서 제거했습니다.");
    },
  });

  const copyBtn = el("button", {
    class: "btn small ghost",
    type: "button",
    text: "🔗 링크 복사",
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
  });

  const actionButtons = [bookmarkBtn, copyBtn];
  if (!options.hideVote && card.id) {
    const voteBtn = el("button", {
      class: "btn small ghost",
      type: "button",
      text: "👍 유용해요" + (card.votes ? " " + card.votes : ""),
      onClick: () => handleVote(card, voteBtn),
    });
    actionButtons.push(voteBtn);
  }
  const actions = el("div", { class: "card-actions" }, actionButtons);

  const children = [top, title, orig, summaryList, why, tip, scores, snippets, related, tags, actions];
  const node = el("article", { class: "card" + (options.top5 ? " top5-card" : ""), dataset: options.rank ? { rank: String(options.rank) } : undefined }, children);
  return node;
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
    button.textContent = "👍 유용해요 " + data.votes + (data.already_voted ? " (이미 투표)" : "");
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
function applyStackBoost(items) {
  if (!state.stackTags.length) return items.slice();
  const tags = state.stackTags.map((t) => t.toLowerCase());
  const scored = items.map((item) => {
    const summary = item.summary || {};
    const hay = [
      item.title_ko || "",
      item.title_orig || "",
      (item.tags || []).join(" "),
      (summary.summary_3lines || []).join(" "),
      summary.why_it_matters || "",
    ]
      .join(" ")
      .toLowerCase();
    let boost = 0;
    for (let i = 0; i < tags.length; i++) {
      if (hay.indexOf(tags[i]) !== -1) boost += 8;
    }
    return { item, boost };
  });
  scored.sort((a, b) => (Number(b.item.score) || 0) + b.boost - ((Number(a.item.score) || 0) + a.boost));
  return scored.map((s) => s.item);
}

function renderTop5() {
  const container = $("top5");
  if (!container) return;
  container.replaceChildren();
  const items = state.feed.top5 || [];
  if (!items.length) {
    container.appendChild(el("p", { class: "muted", text: "오늘의 Top 5 가 아직 없습니다. 첫 배치가 끝나면 채워집니다." }));
    return;
  }
  for (let i = 0; i < items.length; i++) {
    container.appendChild(createCard(items[i], { top5: true, rank: i + 1 }));
  }
  const generated = $("generated-at");
  if (generated && state.feed.generatedAt) generated.textContent = "배치 " + formatDateTime(state.feed.generatedAt);
}

function renderFeed() {
  const container = $("feed");
  if (!container) return;
  container.replaceChildren();
  const items = state.feed.sort === "score" ? applyStackBoost(state.feed.items) : state.feed.items;
  if (!items.length) {
    container.appendChild(el("p", { class: "muted", text: "표시할 기사가 없습니다." }));
    return;
  }
  for (let i = 0; i < items.length; i++) container.appendChild(createCard(items[i]));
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
    if (container) container.replaceChildren(el("p", { class: "muted", text: "불러오는 중…" }));
  }

  try {
    const data = await fetchNews({
      category: feed.category,
      sort: feed.sort,
      cursor: feed.cursor,
      limit: 20,
    });
    const items = Array.isArray(data.items) ? data.items : [];
    if (reset) {
      feed.items = items;
      feed.top5 = Array.isArray(data.top5) ? data.top5 : items.slice(0, 5);
      feed.generatedAt = data.generated_at || (data.cached ? feed.generatedAt : null);
      renderTop5();
      if (audioPlayer) audioPlayer.load(feed.top5);
    } else {
      feed.items = feed.items.concat(items);
    }
    feed.cursor = data.next_cursor || null;
    feed.done = !data.next_cursor;
    renderFeed();
    if (loadMoreBtn) {
      loadMoreBtn.classList.toggle("hidden", feed.done);
      loadMoreBtn.textContent = "더 보기";
    }
  } catch (err) {
    const container = $("feed");
    if (container) container.replaceChildren(el("p", { class: "muted", text: "피드를 불러오지 못했습니다: " + (err && err.message ? err.message : "오류") }));
    showToast("피드를 불러오지 못했습니다.", true);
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
    resultsEl.appendChild(el("p", { class: "muted", text: "검색어를 입력하세요." }));
    return;
  }
  resultsEl.appendChild(el("p", { class: "muted", text: "하이브리드 검색 중…" }));
  try {
    const data = await searchNews({ q: query, limit: 20 });
    const items = Array.isArray(data.items) ? data.items : [];
    if (metaEl) {
      const modeText = data.mode === "hybrid" ? "하이브리드(FTS+Vector)" : "전문검색(FTS)";
      const sem = data.semantic && data.semantic.status === "unavailable" ? " · 시맨틱 일시 불가" : "";
      metaEl.textContent = modeText + sem + " · " + items.length + "건";
    }
    resultsEl.replaceChildren();
    if (!items.length) {
      resultsEl.appendChild(el("p", { class: "muted", text: "검색 결과가 없습니다." }));
      return;
    }
    for (let i = 0; i < items.length; i++) resultsEl.appendChild(createCard(items[i]));
  } catch (err) {
    resultsEl.replaceChildren(el("p", { class: "muted", text: "검색에 실패했습니다: " + (err && err.message ? err.message : "오류") }));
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
  const textColor = (styles.getPropertyValue("--text") || "#e2e8f0").trim();
  const borderColor = (styles.getPropertyValue("--border") || "#23314f").trim();

  ctx.lineWidth = 1.5;
  ctx.strokeStyle = borderColor;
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
  ctx.font = "600 13px sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("도입 추천 (adopt)", cx, cy - maxR - 8);
  ctx.fillText("테스트 추천 (trial)", cx, cy - maxR * 0.66 - 8);
  ctx.fillText("관망 (assess)", cx, cy - maxR * 0.33 - 8);

  const ringRadius = { adopt: maxR * 0.84, trial: maxR * 0.5, assess: maxR * 0.18 };
  const colors = { up: "#34d399", new: "#38bdf8", down: "#f87171", same: "#93a4bf" };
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
    ctx.arc(x, y, 8, 0, Math.PI * 2);
    ctx.fillStyle = colors[item.delta] || colors.same;
    ctx.fill();
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 2;
    ctx.stroke();
    const name = String(item.tool_name || "");
    const label = name.length > 14 ? name.slice(0, 13) + "…" : name;
    ctx.fillStyle = textColor;
    ctx.fillText(label, x + 11, y + 4);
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
  if (summaryEl) summaryEl.replaceChildren(el("p", { class: "muted", text: "상태를 불러오는 중…" }));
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
          el("span", { class: "muted small-text", text: "격리(OPEN) 소스" }),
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
    if (summaryEl) summaryEl.replaceChildren(el("p", { class: "muted", text: "상태를 불러오지 못했습니다." }));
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
    container.appendChild(el("p", { class: "muted", text: "저장한 기사가 없습니다. 기사 카드의 ☆ 북마크 버튼을 눌러 보세요." }));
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
      placeholder: "내 메모 (한 줄)",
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
      class: "btn small ghost",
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
  const navLinks = document.querySelectorAll(".nav-link");
  for (let i = 0; i < navLinks.length; i++) {
    navLinks[i].classList.toggle("active", navLinks[i].dataset.nav === view);
  }

  if (view === "feed") {
    if (!state.feed.items.length) loadFeed(true);
    else renderFeed();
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

  const sortSelect = $("sort-select");
  if (sortSelect) {
    sortSelect.addEventListener("change", () => {
      state.feed.sort = sortSelect.value;
      loadFeed(true);
    });
  }

  const loadMoreBtn = $("load-more");
  if (loadMoreBtn) {
    loadMoreBtn.addEventListener("click", () => {
      loadMoreBtn.textContent = "불러오는 중…";
      loadFeed(false);
    });
  }

  const top5Listen = $("top5-listen");
  if (top5Listen && audioPlayer) {
    top5Listen.addEventListener("click", () => {
      if (!state.feed.top5.length) {
        showToast("브리핑을 만들 Top 5 가 아직 없습니다.", true);
        return;
      }
      audioPlayer.load(state.feed.top5);
      audioPlayer.toggle();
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
      if (panel && !panel.classList.contains("hidden")) panel.classList.add("hidden");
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

  audioPlayer = new BriefingPlayer({
    barEl: $("audio-bar"),
    titleEl: $("audio-title"),
    statusEl: $("audio-status"),
    playBtn: $("audio-play"),
    stopBtn: $("audio-stop"),
  });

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

  renderCategoryChips();
  renderStackChips();
  onRouteChange();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
