# ai-vibe-news v1.0.0 — 아키텍처 & 운영 가이드

> 월 유지비 0원(Always Free)으로 AI·바이브 코딩 데일리 뉴스를 수집·요약·검색하는
> 풀스택 구조와 실제 코드 기준 운영 방법입니다.

---

## 1. 전체 아키텍처

```text
[수집 소스 — D1 crawl_sources 활성 행 (현재 82개, YouTube 34개 포함)]
  · Hacker News Algolia API ×4      · Hugging Face Daily Papers / Trending Models
  · GitHub Trending + Releases Atom  · AI 기업 공식 블로그·개발도구·미디어·커뮤니티 RSS
  · Google News 쿼리 피드            · 국내 AI·IT·바이브코딩 YouTube 채널 34곳 (feeds/videos.xml RSS)
        │
        ▼  GitHub Actions  cron: KST 00:30·07·12·18·23 (UTC 15:30,22,03,09,14) · concurrency: crawl-pipeline
[Python 3.12 — 파이프라인]
  ├─ Circuit Breaker: 소스별 asyncio wait_for 8s(YouTube 30s), 3회 연속 실패 → OPEN(180분 쿨다운)
  ├─ Agent 1 Extractor: trafilatura 원문 본문 메모리 추출(최대 3,000자, 디스크/DB 미저장)
  │                     + 규칙 기반 CLI/패키지/URL 후보 추출 + Exact/Regex 원문 교차 검증
  ├─ Agent 2 Cluster  : URL 정규화(utm/ref/fbclid 제거) SHA-256 + 제목 토큰 Jaccard ≥ 0.72 클러스터링
  ├─ Agent 3 Analyst  : Gemini 2.5 Flash → Groq openai/gpt-oss-120b → GitHub Models 3단 폴백
  │                     Pydantic 엄격 스키마(항목별 실패 시 pending) · 8건 배치 · <article_content> 샌드박스
  ├─ Scorer           : 소스 가중치 + 최신성 감쇠(반감기 18h) + 커뮤니티 반응 + 바이브 키워드
  │                     + 실용/과장(Hype) 보정 + 클러스터/투표 가산 → 0~100
  └─ 임베딩(배치)     : Workers AI @cf/baai/bge-m3 (1024d, REST 50건 청크)
        │
        ▼  Cloudflare REST API 직접 적재 (Git 커밋 없음)
        D1(articles · source_health · crawl_sources · crawler_runs · vote_ledger · users · user_bookmarks)
        + Vectorize upsert + KV 핫캐시 4키(today_top5 · home_page1 · dates_index · latest_meta)
        │
        ▼
[Cloudflare Pages (public/) + Pages Functions (functions/api/)]
  ├─ SPA/PWA: 모바일 퍼스트 반응형(라이트 기본·다크 지원) 에디토리얼 기사 리스트
  │           날짜(KST)·카테고리 9종 필터, 커스텀 달력, 최신순|인기순, 회원가입/로그인, 북마크, 관리자 #/admin
  │           스크롤 중 상단 고정(슬림 헤더 + 분류·날짜·정렬 필터) · 좌우 터치 스와이프로 분류 전환
  ├─ Functions: news · dates · search · vote(Turnstile) · health · auth · bookmarks · admin/status · admin/sources
  ├─ D1 (5GB): articles + articles_fts(FTS5, 3종 트리거) + source_health + crawl_sources + crawler_runs
  │            + vote_ledger + users + user_bookmarks
  ├─ KV (일 10만 읽기, 일 1,000 쓰기): 핫캐시 4키만 사용(배치 5회 × 4키 = 20 쓰기/일)
  ├─ Vectorize: 1024차원(cosine) 인덱스 — EMBEDDING_SPACE=bge-m3-1024
  └─ Workers AI: 질의 임베딩 1회(@cf/baai/bge-m3) + 배치 임베딩(REST)
```

---

## 2. 파이프라인 상세

### 2-1. 수집 (`scripts/main.py::fetch_all`)

- 소스 목록은 D1 `crawl_sources` 의 `enabled = 1` 행을 우선 사용하고, 테이블이 비었거나
  `--dry-run` 이면 `scripts/config/sources.yaml` 로 폴백합니다(`scripts/storage/d1_client.py`).
- fetcher 종류(`scripts/fetchers/`): `rss`·`atom`(YouTube RSS 포함) · `hn_algolia` ·
  `hf_papers` · `hf_models` · `github_releases`(Atom) · `github_trending`.
- ETag/Last-Modified 조건부 요청 캐시는 `scripts/state/etags.json` 에 두고 GitHub Actions cache 로 유지합니다.
- 소스별 타임아웃 기본 8초, YouTube RSS 는 30초 + 1초 간격 직렬 요청(503 재시도),
  Google News 소스는 0.8초 간격으로 출발시켜 429 를 피합니다.
- 서비스 시작일(`MIN_PUBLISHED_DATE`, 기본 `2026-12-21` KST) 이전 기사는 수집 단계에서 제외합니다.
- Circuit Breaker(`scripts/pipeline/circuit_breaker.py`): 실패 시 `consecutive_failures` 증가,
  3회 연속 실패 → `circuit_state = 'OPEN'`(180분 쿨다운), 쿨다운 후 `HALF_OPEN` 프로브 1회 허용,
  성공 시 `CLOSED` 복귀. 상태는 D1 `source_health` 에 저장됩니다.

### 2-2. 중복 제거·클러스터링 (`scripts/pipeline/dedup_cluster.py`)

- URL 추적 파라미터(`utm_*`·`ref`·`fbclid` 등)·프래그먼트·끝 슬래시를 제거하고 SHA-256 해시로
  `url_hash` 와 기사 id(`sha256(url)[:16]`)를 만듭니다.
- 제목 토큰 Jaccard 유사도 ≥ 0.72 이면 같은 클러스터로 묶어 대표 1건 + 관련 출처 N건으로 저장합니다.
- 이미 발행된 `url_hash` 는 상한 계산 전에 제외하고, 회당 최대 `MAX_ARTICLES`(기본 80)건을
  선별합니다. YouTube 클러스터는 별도 상한(기본 20)으로 먼저 선별합니다.

### 2-3. 요약 (`scripts/pipeline/summarizer.py`)

- 폴백 체인: ① Gemini(`GEMINI_MODEL`, 기본 `gemini-2.5-flash`) → ② Groq(`GROQ_MODEL`, 기본 `openai/gpt-oss-120b`)
  → ③ GitHub Models(`GITHUB_MODELS_MODEL`, 기본 `openai/gpt-4o-mini`, Actions 자동 `GITHUB_TOKEN` 사용).
- 응답은 Pydantic 으로 엄격 검증하며, 모든 공급자가 실패하면 `summary_status = 'pending'` 으로
  저장하고(파이프라인은 멈추지 않음) 다음 배치가 최대 80건까지 재처리합니다.
- 기사 본문은 `<article_content>` XML 샌드박스로만 전달하고 태그 탈출·제로폭 문자를 제거하며
  System Instruction 을 항상 우선합니다.
- 출력 필드: `title_ko`, `summary_3lines`(정확히 3줄), `why_it_matters`, `action_tip`, `category`(9종),
  `difficulty`, `tags`, `utility_score`(1~10), `hype_score`(1~10), `pricing_tier`, `is_breaking`.
- YouTube 소스에서 들어온 항목은 요약 결과와 무관하게 `category = 'youtube'` 로 고정합니다.

### 2-4. 점수 (`scripts/pipeline/scorer.py`)

소스 가중치(최대 30) + 최신성(반감기 18시간, 최대 25, 7일 이상 0) + 커뮤니티 반응(최대 15)
+ 바이브 키워드(최대 20) + 실용/과장 보정 + 클러스터 가산(최대 9) + 투표 가산(최대 4)을 합산해
0~100 으로 클램프합니다. 이 점수와 `votes` 가 `인기순` 정렬에 쓰입니다.

### 2-5. 임베딩·하이브리드 검색

- 현재 운영 설정은 `EMBEDDING_SPACE = bge-m3-1024`, `VECTOR_DIM = 1024` — Vectorize 인덱스는
  1024차원·cosine 입니다.
  - 배치: Workers AI REST `@cf/baai/bge-m3` 50건 청크 (`scripts/pipeline/embeddings.py`)
  - 질의: Pages Functions `env.AI.run("@cf/baai/bge-m3")` (`functions/api/_lib/embed.js`)
- `VECTOR_DIM` 이 `EMBEDDING_SPACE` 차원과 다르면 `resolve_space()` 가 즉시 오류를 냅니다.
- 검색(`functions/api/_lib/retrieval.js`): FTS5(`bm25()` 상위 15) + Vectorize(topK 15) 결과를
  RRF(k=60)로 병합합니다. FTS 는 토큰 AND 매칭 후 0건이면 OR 로 완화합니다.
  벡터 검색·임베딩 실패 시 FTS 단독으로 폴백합니다(`semantic.status: "unavailable"`).

### 2-6. 적재 (`scripts/pipeline/publisher.py`)

- GitHub 저장소에는 코드만 커밋하고, Actions 는 Cloudflare REST API 로 D1·KV·Vectorize 에 직접 씁니다.
- D1: `INSERT OR IGNORE`(url_hash UNIQUE) 멱등 적재, pending 요약 업데이트, `source_health`·`crawler_runs` 기록.
- Vectorize: 신규 `summary_status='done'` 기사 벡터 upsert 후 `embedding_status='done'` 표시
  (실패 시 `failed` 로 남기고 배치는 계속 진행).
- KV: 배치 종료 시 `write_hot_cache()` 가 4키(`today_top5`, `home_page1`, `dates_index`, `latest_meta`)만
  TTL 36시간으로 덮어씁니다.

---

## 3. 데이터 모델 (현재 사용 중인 테이블)

| 테이블 | 역할 | 주요 컬럼 |
| --- | --- | --- |
| `articles` | 기사 카드 | `id`, `url_hash` UNIQUE, `cluster_id`, `title_ko/orig`, `summary_json`, `category`(llm/opensource/coding/agent/infra/local/security/cases/youtube 9종), `difficulty`, `tags_json`, `source_*`, `url` UNIQUE, `related_urls_json`, `score`, `votes`, `published_at`, `summary_status`(done/pending/fallback), `utility_score`, `hype_score`, `pricing_tier`, `is_breaking`, `extracted_snippets_json`, `week_key`, `embedding_status`, `raw_excerpt_hash` — **views 없음** |
| `articles_fts` | FTS5 external content | `title_ko, title_orig, summary_json, tags_json`, `content='articles'`, `content_rowid='rowid'`, `unicode61 remove_diacritics 2` |
| `source_health` | Circuit Breaker | `source_id` PK, `circuit_state`(CLOSED/OPEN/HALF_OPEN), `consecutive_failures`, `opened_at`, `last_*`, `total_*` |
| `crawl_sources` | 동적 소스 관리 | `id` PK, `name`, `source_type`, `url`, `category_hint`, `tier`, `lang`, `enabled`, `keyword_filter_json`, `notes` |
| `crawler_runs` | 배치 실행 기록 | `status`(running/ok/partial/failed), 소스/기사/벡터 카운트, `notes` |
| `vote_ledger` | 중복 투표 방지 | PK(`article_id`, `voter_hash`), FK CASCADE |
| `users` | 회원 계정 | `id` PK, `email` UNIQUE, `password_hash`(`salt_hex:hash_hex`), `role`(user/admin) |
| `user_bookmarks` | 클라우드 북마크 | PK(`user_id`, `article_id`), FK CASCADE |

트리거: `articles_ai`(AFTER INSERT), `articles_ad`(AFTER DELETE), `articles_au`(AFTER UPDATE OF
`title_ko, title_orig, summary_json, tags_json`) 3종이 `articles_fts` 를 원자적으로 동기화합니다.

인덱스: `score`, `published_at`, `(category, score)`, `cluster_id`, `summary_status`, `embedding_status`,
`week_key`, `created_at`, `source_health.circuit_state`, `crawler_runs.started_at`,
`user_bookmarks(user_id, created_at DESC)`, `crawl_sources(enabled, category_hint)`.

> `db/schema.sql` 에는 초기 설계 당시의 과거 테이블 정의도 함께 남아 있지만, 현재 운영 코드는 위 테이블만 읽고 씁니다.

---

## 4. API 명세

### GET `/api/news`

| 파라미터 | 설명 |
| --- | --- |
| `date` | `YYYY-MM-DD` (KST 하루 범위 `[전날 15:00Z, 당일 15:00Z)`) |
| `category` | `llm` \| `opensource` \| `coding` \| `agent` \| `infra` \| `local` \| `security` \| `cases` \| `youtube` |
| `sort` | `latest`(최신, 기본값) \| `trending`(votes→score→published_at) \| `score`(중요도) |
| `cursor` / `limit` | keyset 커서(URL 인코딩 JSON) / 1~100 (기본 40) |
| `tag`, `source`, `tier` | 태그 · 소스 id · 소스 티어 필터 |

- 필터 없는 첫 페이지의 `sort=latest` 는 KV `home_page1`(60건, `published_at DESC`) 로 응답합니다(`cached:true`).
- 응답: `{items:[card...], next_cursor, cached, date, category, top5?, generated_at?}`.
- 요약 대기(`summary_status='pending'`) 기사는 제외합니다.

### GET `/api/dates` (또는 `/api/news?dates=1`)

- `{ timezone: "Asia/Seoul", today, dates: [{ date, total, categories: { 9종 } }], generated_at }`.
- KV `dates_index` 우선, 없거나 장애 시 D1 `GROUP BY` 집계로 폴백합니다.

### GET `/api/search`

- `q`(필수, ≤200자), `category`, `from`/`to`(YYYY-MM-DD), `limit`(≤30, 기본 20).
- D1 FTS5(BM25) top15 + Vectorize top15 → RRF(k=60) 병합.
- 응답: `{ query, filter, mode: "hybrid"|"fts", semantic: { status, provider, error }, counts, items }`.
  각 카드에 `rrf_score`, `fts_rank`, `vec_rank` 가 붙습니다.

### POST `/api/vote`

- 요청 `{article_id: "^[a-f0-9]{16}$", turnstile_token}` (헤더 `cf-turnstile-response` 도 허용).
- `TURNSTILE_SECRET` 미설정 → 503, 검증 실패 → 403.
- `voter_hash = sha256(ip + "|" + (VOTE_SALT || 기본값))[:32]` 를 `vote_ledger` 에 `INSERT OR IGNORE`.
- 응답 `{ ok, article_id, votes, already_voted }`.

### GET `/api/health`

- 공개 최소 정보만 반환: `{ status: "ok", turnstile_site_key }`.
- 소스별 상태·배치 상세는 관리자 전용 `/api/admin/status` 로 분리했습니다.

### 인증

- `POST /api/auth/register` — `{ email, password }` → `role='user'` 생성, 201 + 세션 쿠키(중복 409, 비밀번호 6~200자).
- `POST /api/auth/login` — `{ email, password }` → 200 + 세션 쿠키, `{ ok, authenticated, user }`.
- `POST /api/auth/logout` — 세션 쿠키 만료(`Max-Age=0`).
- `GET /api/auth/me` — `{ authenticated, user }`.
- 쿠키: `aivn_session=<payload>.<HMAC-SHA256>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`.
- 서명 검증 후에도 요청마다 D1 `users` 에서 최신 행을 읽어 계정 존재·`role` 을 확인합니다.

### 북마크

- `GET /api/bookmarks` — 로그인 필수. `{ ok, article_ids, items }`.
- `POST /api/bookmarks` — `{ article_id }` 또는 `{ article_ids: [...] }`(최대 500) → 존재하는 기사만 `INSERT OR IGNORE`.
- `DELETE /api/bookmarks` — `{ article_id }` 삭제.
- 모든 쿼리는 세션 `user.id` 로 한정합니다.

### 관리자 (모두 `role = 'admin'` 전용, 미인증 401 · 일반 사용자 403)

- `GET /api/admin/status` — `status`, `meta`(KV `latest_meta`), `totals{articles, articles_last_24h}`,
  `circuit_open_count`, `sources[]`(`source_health` + `crawl_sources` 메타), `last_run`.
- `GET /api/admin/sources` — `crawl_sources` 전체 + `source_health` 조인.
- `POST /api/admin/sources` — 새 소스 추가. 유튜브 `@핸들`/채널 URL/`source_type='youtube'` 이면
  서버가 채널 페이지에서 `channel_id` 를 추출해 `https://www.youtube.com/feeds/videos.xml?channel_id=UC…`
  로 저장하고 `channel_id`·`rss_url`·`channel_name` 을 반환합니다. `source_health` 초기 행도 생성합니다.
- `PATCH /api/admin/sources` — `id` 기준 `name`·`url`·`source_type`·`category_hint`·`tier`·`lang`·
  `enabled`·`keyword_filter`(문자열 배열)·`notes` 수정. 유튜브 URL/핸들이 바뀌면 재해석합니다.
- `DELETE /api/admin/sources?id=…` — `crawl_sources` 와 `source_health` 에서 삭제.

### 레이트 리밋 (`functions/api/_middleware.js`, Cache API IP 버킷)

- `POST /api/vote` 10회/60초 · `GET /api/search` 60회/60초 · `POST /api/auth/login` 20회/60초 ·
  `POST /api/auth/register` 10회/300초 · `/api/bookmarks` 120회/60초 · `/api/admin/sources` 120회/60초.
- KV 를 쓰지 않고 `caches.default` 에 고정 윈도 카운터를 저장합니다(캐시 API 미지원 시 인메모리 폴백).

---

## 5. 프론트엔드 (`public/`)

| 파일 | 역할 |
| --- | --- |
| `index.html` | 시맨틱 SPA 셸(뉴스 피드·북마크·검색·관리자 상태, 로그인 모달, 토스트). 인라인 스크립트/스타일 없음 |
| `_headers` | CSP(`default-src 'self'`, `script-src 'self' https://challenges.cloudflare.com`, `frame-ancestors 'none'` 등), HSTS, X-Frame-Options DENY, Permissions-Policy |
| `manifest.json` | PWA 매니페스트(standalone, SVG 아이콘 any/maskable) |
| `sw.js` | Network-First 앱 셸 캐시(정적 자산·내비게이션 모두 네트워크 우선, 오프라인 시 캐시 폴백, `/api/*` network-only) |
| `js/api.js` | fetch 래퍼(45초 메모리 캐시), `safeHttpsUrl()`, 카테고리·가격 라벨 상수 |
| `js/app.js` | 해시 라우터(`#/feed`·`#/bookmarks`·`#/search?q=`·`#/status`·`#/admin`), 카테고리 탭, 커스텀 달력, 정렬 세그먼트, 기사 카드, 투표, 로그인 모달, 관리자 화면, 고정 헤더 오프셋(`--header-h`) 동기화·좌우 스와이프 분류 전환(세로 스크롤·가로 스크롤 요소 가드) |
| `js/bookmarks.js` | localStorage 북마크 + JSON 내보내기/가져오기, 로그인 시 `/api/bookmarks` 동기화 |
| `css/style.css` | 에디토리얼 라이트/다크 테마 · 카드 · 필터(상단 고정 sticky) · 관리자 표 · 반응형(모바일 720px 이하에서 브랜드·계정 행은 비고정) |

- 라우트 `#/status`·`#/admin` 은 관리자(`role='admin'`) 로그인 시에만 접근할 수 있고, 그 외에는 `#/feed` 로 이동합니다.
- **보안 렌더링 규칙**: `innerHTML` 사용 금지, 모든 텍스트는 `textContent`, 링크는 `safeHttpsUrl()` 통과분만 `href` 로 설정.
- Turnstile 스크립트는 투표 시점에만 동적 로드합니다(CSP 허용 도메인 `https://challenges.cloudflare.com`).

---

## 6. GitHub Actions 워크플로 (`crawl-and-build.yml`)

- `on.schedule`: `30 15 * * *` + `0 22,3,9,14 * * *` (UTC) = KST 00:30 · 07:00 · 12:00 · 18:00 · 23:00. `workflow_dispatch` 로 수동 실행과 `dry_run`(로컬 SQLite 스모크)을 지원합니다.
- `concurrency: crawl-pipeline`, `cancel-in-progress: false` (Cron 지연 시 순차 실행).
- `permissions: contents: read, models: read` (GitHub Models 3차 폴백에 필요).
- 서드파티 액션은 **커밋 SHA 핀닝**:
  - `actions/checkout@11d5960a326750d5838078e36cf38b85af677262` (v4.4.0)
  - `actions/setup-python@a26af69be951a213d495a4c3e4e4022e16d87065` (v5.6.0)
  - `actions/cache@5a3ec84eff668545956fd18022155c47e93e2684` (v4.2.3)
- `pip-audit -r scripts/requirements.txt --strict` 로 공급망 취약점을 스캔합니다.
- `scripts/state/etags.json` 은 Actions cache(`restore-keys: etags-${{ runner.os }}-`)로 유지합니다.
- 실행 명령: `python scripts/main.py --max-articles "$MAX_ARTICLES" --verbose`.

---

## 7. 설치 · 운영 가이드

### 7-1. Cloudflare 리소스 생성

```bash
npx wrangler login

# D1
npx wrangler d1 create ai-vibe-news-db
npx wrangler d1 execute ai-vibe-news-db --remote --file=db/schema.sql
npx wrangler d1 execute ai-vibe-news-db --remote --command "SELECT name FROM sqlite_master WHERE type='trigger'"

# KV
npx wrangler kv namespace create AIVN_KV

# Vectorize — EMBEDDING_SPACE(bge-m3-1024) 와 차원 일치: 1024, cosine
npx wrangler vectorize create ai-vibe-news-vec --dimensions=1024 --metric=cosine

# Pages
npx wrangler pages project create ai-vibe-news --production-branch main
cp wrangler.toml.example wrangler.toml   # ID/값 입력 후
npx wrangler pages deploy public --project-name ai-vibe-news --branch main
```

- `wrangler.toml` 의 `vars` 는 `EMBEDDING_SPACE="bge-m3-1024"`, `VECTOR_DIM="1024"` 로 맞춥니다.
- 바인딩: `DB`(D1), `KV`(KV), `VECTORIZE`(Vectorize), `AI`(Workers AI).
- Pages Variables and Secrets: `AUTH_SESSION_SECRET`(Secret) · `TURNSTILE_SECRET`(Secret) ·
  `VOTE_SALT`(Secret) · `TURNSTILE_SITE_KEY`(plain) · `EMBEDDING_SPACE=bge-m3-1024`(plain) ·
  `VECTOR_DIM=1024`(plain) · `ENVIRONMENT=production`(plain).
- Turnstile 위젯을 만들고 사이트 키/비밀 키를 위 값에 넣습니다.
- Cloudflare 대시보드에서 Web Analytics(무료)를 활성화하면 조회수를 DB 에 쓰지 않고 트래픽을 볼 수 있습니다.

### 7-2. 관리자 계정

- D1 `users` 에 `role = 'admin'` 으로 두고, `password_hash` 에는
  `PBKDF2-HMAC-SHA256` 10,000회 + 16바이트 랜덤 솔트(32바이트 파생키)로 해시한
  `salt_hex:hash_hex` 를 저장합니다.
- 관리자로 로그인하면 헤더에 `상태` 탭이 나타나고 `#/admin` 에서 소스 관리·상태 모니터링을 할 수 있습니다.

### 7-3. GitHub Secrets / Variables (Actions)

**Secrets**: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `D1_DATABASE_ID`, `KV_NAMESPACE_ID`,
`GEMINI_API_KEY`, `GROQ_API_KEY`.

**Variables**: `EMBEDDING_SPACE=bge-m3-1024`, `VECTOR_DIM=1024`, `VECTORIZE_INDEX=ai-vibe-news-vec`,
`GEMINI_MODEL=gemini-2.5-flash`, `GROQ_MODEL=openai/gpt-oss-120b`, `MAX_ARTICLES=80`.

- `GITHUB_TOKEN` 은 Actions 가 자동 제공하며 GitHub Models 3차 폴백에 사용합니다(별도 등록 불필요).
- `MIN_PUBLISHED_DATE` 는 미설정 시 워크플로 기본값 `2026-12-21`(KST)로 동작합니다.
- `CLOUDFLARE_API_TOKEN` 권한: D1 Edit, Workers KV Storage Edit, Vectorize Edit, Workers AI 실행.
- `AUTH_SESSION_SECRET`·`TURNSTILE_SECRET`·`VOTE_SALT` 는 Pages Functions Secret 입니다.

### 7-4. 로컬 검증 명령

```bash
# Python 구문 검증
python3 -m py_compile $(find scripts -name "*.py")

# 파이프라인 dry-run 스모크 (네트워크/Cloudflare 불필요, stdlib + PyYAML)
python3 scripts/main.py --dry-run

# 스키마 + FTS5 트리거 검증 (Python 내장 sqlite3)
python3 - <<'PY'
import sqlite3
con = sqlite3.connect(":memory:")
con.executescript(open("db/schema.sql", encoding="utf-8").read())
con.execute("""INSERT INTO articles (id,url_hash,title_ko,title_orig,summary_json,source_name,source_id,url,published_at,week_key)
VALUES ('a1','h1','클로드 코드 무료 업데이트','Claude Code free update','{}','HN','hn','https://e.com/1','2026-12-20T00:00:00Z','2026-W51')""")
assert con.execute("SELECT COUNT(*) FROM articles_fts WHERE articles_fts MATCH ?", ['"Claude"*']).fetchone()[0] == 1
con.execute("UPDATE articles SET title_ko='새 제목', tags_json='[\"새태그\"]' WHERE id='a1'")
assert con.execute("SELECT COUNT(*) FROM articles_fts WHERE articles_fts MATCH ?", ['"새태그"*']).fetchone()[0] == 1
con.execute("DELETE FROM articles WHERE id='a1'")
assert con.execute("SELECT COUNT(*) FROM articles_fts").fetchone()[0] == 0
con.execute("INSERT INTO articles_fts(articles_fts) VALUES('integrity-check')")
print("SQLite FTS5 trigger checks OK")
PY
```

### 7-5. 운영 체크리스트 / 트러블슈팅

| 증상 | 확인 |
| --- | --- |
| `#/admin` 상태가 `일부 지연`·`점검 필요` | `상태` 칩을 `오류`로 두고 `circuit_state: OPEN` 소스의 `last_error`·HTTP 상태 확인. 3회 연속 실패 후 180분 쿨다운, `수정`·`끄기`·`삭제` 가능 |
| `/api/news` 가 `cached:false` | KV 핫캐시 미생성 → Actions 마지막 배치 성공 여부와 `latest_meta` 확인 |
| `/api/search` `semantic.status: unavailable` | `EMBEDDING_SPACE=bge-m3-1024`·`VECTOR_DIM=1024` 와 Vectorize 인덱스 차원 일치 여부, Pages `AI` 바인딩 확인 |
| `vote` 503 `turnstile_not_configured` | Pages Secret `TURNSTILE_SECRET` + `TURNSTILE_SITE_KEY` 등록 |
| `vote` 403 `turnstile_failed` | 프론트 도메인과 Turnstile 위젯 도메인 설정 확인 |
| 요약이 `[요약 대기]`(pending) | Gemini 한도 소진 → Groq/GitHub Models 키·`models: read` 권한 확인. 다음 배치에서 최대 80건 자동 재처리 |
| 로그인 후 401/403 | Pages Secret `AUTH_SESSION_SECRET` 등록 여부, `users.role` 확인 |
| Actions `pip-audit --strict` 실패 | 취약점이 보고된 패키지 버전을 `scripts/requirements.txt` 범위 내에서 올린 뒤 재실행 |
| 로컬 `python scripts/main.py` 인증 오류 | `.env` 누락 또는 Cloudflare 토큰 권한(D1/KV/Vectorize/Workers AI) 부족 |
| CORS/헤더 오류 | `public/_headers` 의 CSP 에 새 외부 도메인을 추가했는지 확인 |

---

## 8. 비용(Always Free) 요약

| 서비스 | 무료 한도 | 이 프로젝트의 사용량 |
| --- | --- | --- |
| Cloudflare Pages | 무제한 대역폭, 빌드 월 500회 | 정적 자산 + Functions |
| Pages Functions | 일 100,000 요청, CPU 10ms | RRF 경량 병합 |
| D1 | 5GB, 일 500만 읽기, 일 10만 쓰기 | 쓰기는 배치 적재 + 상태 기록 + 회원가입·북마크·투표·관리자 소스 관리 |
| KV | 일 10만 읽기, 일 1,000 쓰기 | 핫캐시 4키 × 5배치 = 20 쓰기/일 |
| Vectorize | 무료 플랜 벡터 한도 내 | 기사 1건당 1벡터(1024차원) |
| Workers AI | 일 10,000 Neurons | 검색 질의 임베딩 + 신규 기사 배치 임베딩(`@cf/baai/bge-m3`) |
| GitHub Actions | Public 저장소 무제한 | 일 5회 × 2분 내외, `concurrency` 로 중복 방지 |
| Gemini / Groq / GitHub Models | 각 무료 티어 | 8건 배치 요약 (3단 폴백) |
| Cloudflare Turnstile | 무료 | 유용해요 투표 봇 검증 |
