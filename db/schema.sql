-- =====================================================================
-- ai-vibe-news v3.1 Hardened — Cloudflare D1 (SQLite) schema
-- 카테고리 9종: llm, opensource, coding, agent, infra, local, security, cases, youtube
-- ---------------------------------------------------------------------
-- 설계 원칙 (v3.1 하드닝):
--   * articles.views 컬럼 없음: 조회수는 DB에 쓰지 않는다(Cloudflare Web
--     Analytics 사용). D1 쓰기는 배치 Upsert 와 '유용해요' 투표(+ Turnstile)
--     로만 한정한다.
--   * articles_fts(FTS5 external content) 는 AFTER INSERT / UPDATE / DELETE
--     3종 트리거로 articles 와 원자적으로 동기화된다.
--   * URL 해시(url_hash) UNIQUE + INSERT OR IGNORE 로 파이프라인 재실행이
--     멱등(idempotent)하다.
--   * source_health 로 소스별 Circuit Breaker(3회 연속 실패 → OPEN) 상태를
--     관리한다.
--   * 90일 초과 기사는 scripts/pipeline/cold_tier.py 가 R2로 아카이브한 뒤
--     D1 에서 삭제한다(FTS 트리거가 인덱스도 함께 정리).
-- =====================================================================

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------
-- 1. 기사 테이블
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS articles (
  id                     TEXT PRIMARY KEY,             -- sha256(url_norm)[:16]
  url_hash               TEXT NOT NULL UNIQUE,         -- sha256(normalized url)
  cluster_id             TEXT,                         -- 같은 이슈 클러스터 대표 id
  title_ko               TEXT NOT NULL,
  title_orig             TEXT NOT NULL,
  summary_json           TEXT NOT NULL,                -- {summary_3lines, why_it_matters, action_tip}
  category               TEXT NOT NULL DEFAULT 'cases'
                         CHECK (category IN ('llm', 'opensource', 'coding', 'agent', 'infra', 'local', 'security', 'cases', 'youtube')),
  difficulty             TEXT NOT NULL DEFAULT '실전'
                         CHECK (difficulty IN ('입문', '실전', '심화')),
  tags_json              TEXT NOT NULL DEFAULT '[]',
  source_name            TEXT NOT NULL,
  source_id              TEXT NOT NULL,
  source_tier            INTEGER NOT NULL DEFAULT 3,
  source_lang            TEXT NOT NULL DEFAULT 'en',
  url                    TEXT NOT NULL UNIQUE,
  related_urls_json      TEXT NOT NULL DEFAULT '[]',   -- [{name,url,tier}] 클러스터 추가 출처
  score                  REAL NOT NULL DEFAULT 0,
  votes                  INTEGER NOT NULL DEFAULT 0,   -- '유용해요' 투표만 기록
  published_at           TEXT NOT NULL,                -- ISO-8601 UTC
  created_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  summary_status         TEXT NOT NULL DEFAULT 'done'
                         CHECK (summary_status IN ('done', 'pending', 'fallback')),
  utility_score          INTEGER NOT NULL DEFAULT 5 CHECK (utility_score BETWEEN 1 AND 10),
  hype_score             INTEGER NOT NULL DEFAULT 3 CHECK (hype_score BETWEEN 1 AND 10),
  pricing_tier           TEXT NOT NULL DEFAULT 'freemium'
                         CHECK (pricing_tier IN ('free', 'freemium', 'paid')),
  is_breaking            INTEGER NOT NULL DEFAULT 0 CHECK (is_breaking IN (0, 1)),
  extracted_snippets_json TEXT NOT NULL DEFAULT '{}',  -- 원문 교차 검증 통과분만 저장
  week_key               TEXT NOT NULL,                -- ISO week, 예: '2026-W51'
  embedding_status       TEXT NOT NULL DEFAULT 'pending'
                         CHECK (embedding_status IN ('pending', 'done', 'failed')),
  raw_excerpt_hash       TEXT                          -- 원문 발췌 해시(본문 원문은 저장하지 않음)
);

-- ---------------------------------------------------------------------
-- 2. FTS5 전문 검색 (external content + 3종 트리거)
-- ---------------------------------------------------------------------
CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(
  title_ko,
  title_orig,
  summary_json,
  tags_json,
  content='articles',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);

-- INSERT 트리거: 새 기사 rowid 를 그대로 인덱싱
CREATE TRIGGER IF NOT EXISTS articles_ai AFTER INSERT ON articles BEGIN
  INSERT INTO articles_fts (rowid, title_ko, title_orig, summary_json, tags_json)
  VALUES (new.rowid, new.title_ko, new.title_orig, new.summary_json, new.tags_json);
END;

-- DELETE 트리거: external content 규약에 맞는 'delete' 커맨드로 제거
CREATE TRIGGER IF NOT EXISTS articles_ad AFTER DELETE ON articles BEGIN
  INSERT INTO articles_fts (articles_fts, rowid, title_ko, title_orig, summary_json, tags_json)
  VALUES ('delete', old.rowid, old.title_ko, old.title_orig, old.summary_json, old.tags_json);
END;

-- UPDATE 트리거: 변경 전 레코드를 'delete' 후 새 레코드를 삽입 (원자적 동기화)
CREATE TRIGGER IF NOT EXISTS articles_au AFTER UPDATE OF
  title_ko, title_orig, summary_json, tags_json ON articles
BEGIN
  INSERT INTO articles_fts (articles_fts, rowid, title_ko, title_orig, summary_json, tags_json)
  VALUES ('delete', old.rowid, old.title_ko, old.title_orig, old.summary_json, old.tags_json);
  INSERT INTO articles_fts (rowid, title_ko, title_orig, summary_json, tags_json)
  VALUES (new.rowid, new.title_ko, new.title_orig, new.summary_json, new.tags_json);
END;

-- ---------------------------------------------------------------------
-- 3. 소스 상태 / Circuit Breaker
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS source_health (
  source_id            TEXT PRIMARY KEY,
  source_name          TEXT NOT NULL,
  last_success_at      TEXT,
  last_attempt_at      TEXT,
  last_http_status     INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  circuit_state        TEXT NOT NULL DEFAULT 'CLOSED'
                       CHECK (circuit_state IN ('CLOSED', 'OPEN', 'HALF_OPEN')),
  opened_at            TEXT,
  last_error           TEXT,
  total_success        INTEGER NOT NULL DEFAULT 0,
  total_failure        INTEGER NOT NULL DEFAULT 0,
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- ---------------------------------------------------------------------
-- 4. 주간 기술 레이더 (Tech Radar) — 미사용 레거시(레이더 기능 제거, 테이블만 유지)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tech_radar (
  week_key     TEXT NOT NULL,                         -- 예: '2026-W51'
  tool_name    TEXT NOT NULL,
  ring         TEXT NOT NULL CHECK (ring IN ('adopt', 'trial', 'assess')),
  delta        TEXT NOT NULL DEFAULT 'same'
               CHECK (delta IN ('up', 'down', 'new', 'same')),
  reason       TEXT NOT NULL DEFAULT '',
  score        REAL NOT NULL DEFAULT 0,
  mention_count INTEGER NOT NULL DEFAULT 0,
  url          TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  PRIMARY KEY (week_key, tool_name)
);

-- ---------------------------------------------------------------------
-- 5. 주간 다이제스트
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS weekly_digests (
  week_key       TEXT PRIMARY KEY,
  title          TEXT NOT NULL,
  report_md      TEXT NOT NULL,
  top_tools_json TEXT NOT NULL DEFAULT '[]',
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- ---------------------------------------------------------------------
-- 6. Web Push 구독 (발송은 GitHub Actions 의 pywebpush 가 담당)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id           TEXT PRIMARY KEY,
  endpoint     TEXT NOT NULL UNIQUE,
  p256dh       TEXT NOT NULL,
  auth         TEXT NOT NULL,
  user_agent   TEXT,
  active       INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  fail_count   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- ---------------------------------------------------------------------
-- 7. 뉴스레터/매직링크 구독자
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS subscribers (
  id                TEXT PRIMARY KEY,
  email             TEXT NOT NULL UNIQUE,
  verified          INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
  verify_token      TEXT,
  unsubscribe_token TEXT NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  verified_at       TEXT
);

-- ---------------------------------------------------------------------
-- 8. 크롤러 실행 기록 (/api/health 노출용)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS crawler_runs (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at        TEXT NOT NULL,
  finished_at       TEXT,
  status            TEXT NOT NULL DEFAULT 'running'
                    CHECK (status IN ('running', 'ok', 'partial', 'failed')),
  sources_total     INTEGER NOT NULL DEFAULT 0,
  sources_ok        INTEGER NOT NULL DEFAULT 0,
  sources_failed    INTEGER NOT NULL DEFAULT 0,
  sources_skipped   INTEGER NOT NULL DEFAULT 0,
  items_fetched     INTEGER NOT NULL DEFAULT 0,
  items_new         INTEGER NOT NULL DEFAULT 0,
  items_summarized  INTEGER NOT NULL DEFAULT 0,
  items_pending     INTEGER NOT NULL DEFAULT 0,
  vectors_upserted  INTEGER NOT NULL DEFAULT 0,
  notes             TEXT
);

-- ---------------------------------------------------------------------
-- 9. 투표 원장 (동일 IP 중복 투표 방지)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS vote_ledger (
  article_id TEXT NOT NULL,
  voter_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  PRIMARY KEY (article_id, voter_hash),
  FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE
) WITHOUT ROWID;

-- ---------------------------------------------------------------------
-- 10. 인덱스
-- ---------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_articles_score            ON articles(score DESC);
CREATE INDEX IF NOT EXISTS idx_articles_published_at     ON articles(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_category_score   ON articles(category, score DESC);
CREATE INDEX IF NOT EXISTS idx_articles_cluster_id       ON articles(cluster_id);
CREATE INDEX IF NOT EXISTS idx_articles_summary_status   ON articles(summary_status);
CREATE INDEX IF NOT EXISTS idx_articles_embedding_status ON articles(embedding_status);
CREATE INDEX IF NOT EXISTS idx_articles_week_key         ON articles(week_key);
CREATE INDEX IF NOT EXISTS idx_articles_created_at       ON articles(created_at);
CREATE INDEX IF NOT EXISTS idx_source_health_circuit     ON source_health(circuit_state);
CREATE INDEX IF NOT EXISTS idx_tech_radar_week_score     ON tech_radar(week_key, score DESC);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_active ON push_subscriptions(active);
CREATE INDEX IF NOT EXISTS idx_crawler_runs_started      ON crawler_runs(started_at DESC);

-- ---------------------------------------------------------------------
-- 11. 사용자 계정 (일반 회원가입·로그인 + 관리자 role)
-- ---------------------------------------------------------------------
-- password_hash 형식: 'salt_hex:hash_hex' (PBKDF2-SHA256 10,000회, 16바이트 랜덤 솔트, 32바이트 파생키)
-- Cloudflare Workers 무료 CPU 10ms 예산 안에서 검증되도록 반복 횟수를 10,000회로 유지한다.
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- ---------------------------------------------------------------------
-- 12. 사용자별 클라우드 북마크 (로그인 시 localStorage 북마크를 병합·동기화)
-- ---------------------------------------------------------------------
-- articles.id 는 sha256(url_norm)[:16] 인 TEXT(16자 hex) 이므로 article_id 도 TEXT 로 맞춘다.
-- (SQLite 정수 선언으로 두면 전부 숫자로만 이루어진 hex id 가 정수로 변환돼 조인·삭제가 어긋날 수 있다.)
CREATE TABLE IF NOT EXISTS user_bookmarks (
  user_id    INTEGER NOT NULL,
  article_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  PRIMARY KEY (user_id, article_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_user_bookmarks_user ON user_bookmarks(user_id, created_at DESC);

-- ---------------------------------------------------------------------
-- 13. 동적 크롤링 소스 관리 (관리자 #/admin 화면에서 추가·수정·켜기/끄기·삭제)
-- ---------------------------------------------------------------------
-- * sources.yaml 의 초기 시드(86개 = 활성 83 + 비활성 3)가 INSERT OR IGNORE 로 적재된다.
-- * 파이프라인은 D1 환경변수가 있으면 enabled = 1 인 행을 우선 사용하고,
--   비어 있거나 --dry-run 이면 sources.yaml 로 폴백한다.
-- * source_type: rss · atom · github_releases · youtube · hn_algolia · hf_papers · hf_models · github_trending
--   (유튜브는 관리자 화면에서 @핸들/채널 URL 을 입력하면 서버가 channel_id 를 추출해
--    https://www.youtube.com/feeds/videos.xml?channel_id=UC... RSS URL 로 변환해 저장한다.)
-- * category_hint: llm · opensource · coding · agent · infra · local · security · cases · youtube
-- * keyword_filter_json: JSON 문자열 배열(예: ["AI","Claude","MCP"]) 또는 NULL
CREATE TABLE IF NOT EXISTS crawl_sources (
  id                  TEXT PRIMARY KEY,                 -- 예: yt_jocoding, custom_a1b2c3d4
  name                TEXT NOT NULL,
  source_type         TEXT NOT NULL DEFAULT 'rss',
  url                 TEXT NOT NULL,
  category_hint       TEXT,
  tier                TEXT DEFAULT 'tier2',
  lang                TEXT DEFAULT 'en',
  enabled             INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  keyword_filter_json TEXT,
  notes               TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_crawl_sources_enabled ON crawl_sources(enabled, category_hint);
