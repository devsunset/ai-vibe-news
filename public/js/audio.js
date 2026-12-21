// 3분 오디오 브리핑 — 브라우저 내장 TTS(Web Speech API) 로 Top 5 를 연속 재생
// (별도 유료 TTS 없이 무료로 동작. 지원하지 않는 브라우저에서는 안내만 표시)

export class BriefingPlayer {
  constructor(elements) {
    this.barEl = elements.barEl;
    this.titleEl = elements.titleEl;
    this.statusEl = elements.statusEl;
    this.playBtn = elements.playBtn;
    this.stopBtn = elements.stopBtn;
    this.segments = [];
    this.index = 0;
    this.state = "idle"; // idle | playing | paused
    this.supported = typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined";

    if (this.playBtn) this.playBtn.addEventListener("click", () => this.toggle());
    if (this.stopBtn) this.stopBtn.addEventListener("click", () => this.stop());
    if (this.supported) {
      window.addEventListener("beforeunload", () => window.speechSynthesis.cancel());
    }
  }

  load(cards) {
    this.stop();
    const list = Array.isArray(cards) ? cards.slice(0, 5) : [];
    const segments = [];
    if (!list.length) {
      this.segments = [];
      return false;
    }
    segments.push("AI 바이브 코딩 데일리 뉴스, 오늘의 브리핑을 시작합니다.");
    for (let i = 0; i < list.length; i++) {
      const card = list[i];
      const summary = card.summary || {};
      const lines = Array.isArray(summary.summary_3lines) ? summary.summary_3lines : [];
      let text = (i + 1) + "번 소식. " + (card.title_ko || "") + ". ";
      if (lines.length) text += lines.join(" ");
      if (summary.action_tip) text += " 바로 해볼 것: " + summary.action_tip;
      segments.push(text);
    }
    segments.push("이상 오늘의 브리핑이었습니다.");
    this.segments = segments;
    this.index = 0;
    this.state = "idle";
    if (this.barEl) this.barEl.classList.remove("hidden");
    if (this.titleEl) this.titleEl.textContent = "3분 오디오 브리핑 · " + list.length + "건";
    this._updateUI();
    return true;
  }

  toggle() {
    if (!this.supported) {
      this._setStatus("이 브라우저는 음성 합성을 지원하지 않습니다.");
      return;
    }
    if (this.state === "playing") {
      window.speechSynthesis.pause();
      this.state = "paused";
      this._updateUI();
      return;
    }
    if (this.state === "paused") {
      window.speechSynthesis.resume();
      this.state = "playing";
      this._updateUI();
      return;
    }
    if (!this.segments.length) {
      this._setStatus("먼저 브리핑을 불러와 주세요.");
      return;
    }
    this.index = 0;
    this._speakNext();
  }

  stop() {
    if (this.supported) window.speechSynthesis.cancel();
    this.state = "idle";
    this.index = 0;
    this._updateUI();
  }

  _speakNext() {
    if (!this.supported || this.index >= this.segments.length) {
      this.state = "idle";
      this.index = 0;
      this._setStatus("재생 완료");
      this._updateUI();
      return;
    }
    const utterance = new SpeechSynthesisUtterance(this.segments[this.index]);
    utterance.lang = "ko-KR";
    utterance.rate = 1.02;
    utterance.pitch = 1.0;
    utterance.onend = () => {
      if (this.state === "idle") return;
      this.index += 1;
      this._speakNext();
    };
    utterance.onerror = () => {
      this.state = "idle";
      this._setStatus("음성 재생 중 오류가 발생했습니다.");
      this._updateUI();
    };
    this.state = "playing";
    this._setStatus("재생 중 · " + Math.min(this.index + 1, this.segments.length) + " / " + this.segments.length);
    this._updateUI();
    window.speechSynthesis.speak(utterance);
  }

  _setStatus(text) {
    if (this.statusEl) this.statusEl.textContent = text;
  }

  _updateUI() {
    if (this.playBtn) {
      this.playBtn.textContent = this.state === "playing" ? "❚❚ 일시정지" : this.state === "paused" ? "▶ 계속" : "▶ 재생";
    }
    if (this.state === "idle" && this.statusEl && this.statusEl.textContent.indexOf("재생 완료") === -1) {
      this.statusEl.textContent = "대기 중";
    }
  }
}
