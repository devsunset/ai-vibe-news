// RAG 뉴스 챗 — POST /api/chat SSE 스트림을 점진 렌더링(textContent 만 사용)

import { streamChat, safeHttpsUrl } from "./api.js?v=3.3.3";

export function initChat(options) {
  const toggleBtn = options.toggleBtn;
  const panel = options.panel;
  const closeBtn = options.closeBtn;
  const form = options.form;
  const input = options.input;
  const messagesEl = options.messagesEl;
  const onToast = options.onToast || function () {};

  if (!toggleBtn || !panel || !form || !input || !messagesEl) return null;

  let history = [];
  let streaming = false;
  let controller = null;

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function setOpen(open) {
    if (open) {
      panel.classList.remove("hidden");
      toggleBtn.setAttribute("aria-expanded", "true");
      input.focus();
    } else {
      panel.classList.add("hidden");
      toggleBtn.setAttribute("aria-expanded", "false");
    }
  }

  function appendMessage(role, text) {
    const bubble = document.createElement("div");
    bubble.className = "chat-msg " + role;
    bubble.textContent = text || "";
    messagesEl.appendChild(bubble);
    scrollToBottom();
    return bubble;
  }

  function appendSources(items) {
    if (!Array.isArray(items) || !items.length) return;
    const box = document.createElement("div");
    box.className = "chat-sources";
    const label = document.createElement("span");
    label.textContent = "참고 기사";
    box.appendChild(label);
    const list = document.createElement("ol");
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const li = document.createElement("li");
      const href = safeHttpsUrl(item.url);
      if (href) {
        const link = document.createElement("a");
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = item.title_ko || href;
        li.appendChild(link);
      } else {
        li.textContent = item.title_ko || "";
      }
      list.appendChild(li);
    }
    box.appendChild(list);
    messagesEl.appendChild(box);
    scrollToBottom();
  }

  toggleBtn.addEventListener("click", () => {
    setOpen(panel.classList.contains("hidden"));
  });
  if (closeBtn) {
    closeBtn.addEventListener("click", () => setOpen(false));
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const question = input.value.trim();
    if (!question || streaming) return;
    input.value = "";
    streaming = true;
    appendMessage("user", question);

    const assistantBubble = appendMessage("assistant", "…");
    let answerText = "";
    let gotSources = false;

    if (controller) {
      try {
        controller.abort();
      } catch (err) {
        // ignore
      }
    }
    controller = new AbortController();

    try {
      await streamChat({
        question,
        history: history.slice(-6),
        signal: controller.signal,
        onSources: (items) => {
          gotSources = true;
          const placeholder = document.createElement("div");
          placeholder.className = "chat-sources-placeholder";
          messagesEl.insertBefore(placeholder, assistantBubble);
          appendSources(items);
          if (placeholder.parentNode) placeholder.parentNode.removeChild(placeholder);
        },
        onDelta: (delta) => {
          if (answerText === "…") answerText = "";
          answerText += delta;
          assistantBubble.textContent = answerText;
          scrollToBottom();
        },
        onDone: () => {
          if (!answerText || answerText === "…") {
            assistantBubble.textContent = answerText === "…" ? "(응답이 비어 있습니다)" : answerText;
          }
          history.push({ role: "user", content: question });
          history.push({ role: "assistant", content: answerText.slice(0, 1200) });
          history = history.slice(-6);
          scrollToBottom();
        },
        onError: () => {
          assistantBubble.classList.add("error");
          if (!answerText || answerText === "…") assistantBubble.textContent = "응답 스트림이 중단되었습니다. 다시 시도해 주세요.";
        },
      });
      if (!gotSources) {
        // 검색 결과 없음 안내도 정상 응답으로 처리
      }
    } catch (err) {
      assistantBubble.classList.add("error");
      const message = err && err.message ? err.message : "AI 응답을 불러오지 못했습니다.";
      assistantBubble.textContent = message;
      if (onToast && err && err.status && err.status >= 500) onToast(message, true);
    } finally {
      streaming = false;
      controller = null;
      scrollToBottom();
    }
  });

  return {
    close: () => setOpen(false),
    open: () => setOpen(true),
  };
}
