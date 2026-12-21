# ai-vibe-news v3.1 Hardened — 아키텍처 & 운영 가이드

> 월 유지비 0원(Always Free)을 지키면서 실제 무료 티어 운영에서 터지는 7가지 병목·한도 폭탄·보안 허점을
> 사전에 제거한 풀스택 AI·바이브 코딩 데일리 뉴스 플랫폼의 설계도입니다.

---

## 1. 전체 아키텍처

```text
[수집 소스 30+ (공식 API / 공식 RSS·Atom / GitHub Releases·Trending)]
  · Hacker News Algolia API ×4      · Hugging Face Daily Papers / Trending Models
  · GitHub Trending + Releases Atom ×7  · OpenAI / Google AI / DeepMind / Cloudflare / Vercel / Supabase
  · GitHub / Hugging Face / VS Code / LangChain / Meta AI / Simon Willison / Latent Space
  · GeekNews / arXiv cs.AI / TechCrunch AI / The Verge AI / Ars Technica AI / Google News(Anthropic)
        │
        ▼  GitHub Actions  cron: KST 07·12·18·23 (UTC 22,03,09,14) · concurrency: crawl-pipeline · cancel-in-progress: false
[Python 3.12 — 4단 멀티 에이전트 파이프라인]
  ├─ Circuit Breaker: 소스별 asyncio wait_for 8s 타임아웃, 3회 연속 실패 → OPEN(180분 쿨다운) + 텔레그램 경보
  ├─ Agent 1 Extractor: trafilatura 원문 본문 메모리 추출(최대 3,000자, 디스크/DB 미저장)
  │                     + 규칙 기반 CLI/패키지/URL/MCP 설정 후보 추출 + Exact/Regex 원문 교차 검증
  ├─ Agent 2 Cluster  : URL 정규화(utm/ref/fbclid 제거) SHA-256 + 제목 토큰 Jaccard ≥ 0.72 클러스터링
  ├─ Agent 3 Analyst  : Gemini 2.5 Flash → Groq Llama-3.3-70B → GitHub Models 3단 폴백
  │                     Pydantic 엄격 스키마(항목별 실패 시 pending) · 8건 배치 · <article_content> 샌드박스
  ├─ Scorer           : 소스 가중치 + 최신성 감쇠(반감기 18h) + 커뮤니티 반응 + 바이브 키워드
  │                     + 실용/과장(Hype) 보정 + 클러스터/투표 가산 → 0~100
  ├─ 임베딩(배치)     : Gemini text-embedding-004 (768d) — Workers AI Neurons 미사용
  └─ Agent 4 Radar    : 주간 도구 언급 집계 → adopt/trial/assess 4분면 + delta + 주간 다이제스트
        │
        ├─► Cloudflare REST API 직접 적재 (Git 커밋 없음)
        │     D1(articles · source_health · crawler_runs · tech_radar · weekly_digests)
        │     + Vectorize upsert + KV 핫캐시 4키 + R2(90일 아카이브)
        ├─► Telegram Bot (90점+ 속보 · Circuit OPEN 경보 · 전체 실패 경보)
        └─► Web Push (Actions 안 Python pywebpush, VAPID + AES-GCM) — 07시 데일리 Top 5 + 속보
        │
        ▼
[Cloudflare Pages (public/) + Pages Functions (functions/api/)]
  ├─ SPA/PWA: 모바일 퍼스트 반응형(라이트 기본·다크 지원) 에디토리얼 기사 리스트, 날짜(KST)·카테고리 필터, 기술 레이더 canvas, AI 질문(RAG) 패널, 북마크/메모
  ├─ Functions: news · search · chat(SSE) · vote(Turnstile) · radar · push · health
  ├─ D1 (5GB): articles + articles_fts(FTS5, 3종 트리거) + source_health + tech_radar + push/subs
  ├─ KV (읽기 10만/일, 쓰기 1,000/일): today_top5 · home_page1 · tech_radar · latest_meta 만 사용
  ├─ Vectorize: 768d(gemini-768) 또는 1024d(bge-m3-1024) 코사인 인덱스
  ├─ Workers AI: 기본 모드에서 0회 호출(bge-m3-1024 모드에서만 실시간 질의 임베딩 1회)
  └─ R2 (10GB): archive/YYYY-MM.json.gz 월별 콜드 아카이브
```

---

## 2. v3.1 프로덕션 하드닝 7가지 상세

### ① Functions CPU 10ms 한도 방어

| 위험 작업 | 이동/경량화 | 코드 |
| --- | --- | --- |
| VAPID ECDSA P-256 + AES-GCM Web Push 암호화 | Functions 는 D1 구독 저장만, 발송은 GitHub Actions Python `pywebpush` | `functions/api/push.js`, `scripts/pipeline/push_notify.py` |
| FTS+Vector 대용량 병합 | D1 FTS5 top15 + Vectorize top15 만 RRF(k=60) 병합 | `functions/api/_lib/rrf.js`, `_lib/retrieval.js` |
| RAG 챗봇 응답 버퍼링 | Gemini `streamGenerateContent?alt=sse` 바이트 청크 패스스루(Transform 없이 enqueue) | `functions/api/chat.js` |

- SSE 이벤트 계약: `event: sources` → Gemini SSE `data:` 청크(그대로) → `event: done`(또는 `event: error`).
- 클라이언트(`public/js/api.js → streamChat`)가 `event:`/`data:` 블록을 파싱해 `textContent` 로 점진 렌더링합니다.

### ② KV 일 1,000 쓰기 한도 보존 — 핫캐시 전용

- 배치 종료 시 `Publisher.write_hot_cache()` 가 **4키**만 PUT: `today_top5`, `home_page1`, `tech_radar`, `latest_meta`.
  하루 4회 배치 기준 **16회/일** (< 20회 보장).
- Rate Limit 은 KV 를 쓰지 않습니다. `functions/api/_middleware.js` → `_lib/rate_limit.js` 가
  **Cloudflare Cache API(`caches.default`)** 에 합성 GET 키(`https://ratelimit.ai-vibe-news.internal/<rule>/<ip>/<bucket>`)
  로 고정 윈도 카운터를 저장합니다(캐시 쓰기는 무료·무제한).
  | 경로 | 한도 |
  | --- | --- |
  | `POST /api/vote` | 10회 / 60초 / IP |
  | `POST·DELETE /api/push` | 20회 / 300초 / IP |
  | `POST /api/chat` | 20회 / 60초 / IP |
  | `GET /api/search` | 60회 / 60초 / IP |
- 1차 방어는 **Cloudflare WAF 무료 규칙 5개**(대시보드 설정, 아래 7-1 참고).

### ③ Workers AI Neurons 보존 & 임베딩 공간 계약

**발견한 스펙 모순**: v3.1 은 "배치 = Gemini `text-embedding-004`(768d), 질의 = Workers AI `bge-m3`(1024d)" 를
지정하지만 두 모델은 **차원(768 vs 1024)과 임베딩 공간이 모두 달라** 같은 Vectorize 인덱스에서 벡터 비교가
성립하지 않습니다. 그래서 `EMBEDDING_SPACE` 하나로 배치·질의를 같은 공간에 묶었습니다.

| `EMBEDDING_SPACE` | 배치 (`pipeline/embeddings.py`) | 질의 (`functions/api/_lib/embed.js`) | Vectorize 차원 | Workers AI Neurons |
| --- | --- | --- | --- | --- |
| `gemini-768` **(기본)** | Gemini `text-embedding-004` `:batchEmbedContents` (100건/요청, taskType `RETRIEVAL_DOCUMENT`) | Gemini `text-embedding-004` `:embedContent` (`RETRIEVAL_QUERY`) | 768 | **0 소모** |
| `bge-m3-1024` | Workers AI REST `@cf/baai/bge-m3` (50건/청크) | `env.AI.run("@cf/baai/bge-m3", {text:[q]})` (`RETRIEVAL_QUERY`) | 1024 | 질의 임베딩만 소량 |

- RAG 챗봇 LLM 답변은 둘 다 **Gemini 2.5 Flash 무료 API** 로 위임하므로 Workers AI 추론 할당량을 쓰지 않습니다.
- `VECTOR_DIM` env 가 `EMBEDDING_SPACE` 차원과 다르면 `resolve_space()` 가 즉시 오류를 내 배포 실수를 막습니다.
- Wrangler 인덱스 생성: `--dimensions=768`(기본) 또는 `--dimensions=1024`(bge-m3 모드).

### ④ D1 Write Lock / FTS5 인덱스 깨짐 / 용량 팽창 방지

- **조회수(views) 컬럼 없음**: 트래픽 통계는 Cloudflare Web Analytics(무료) 사용. D1 쓰기는
  (a) 신규 기사 `INSERT OR IGNORE`, (b) pending 요약 업데이트, (c) source_health / crawler_runs / radar,
  (d) '유용해요' 투표(Turnstile 검증 + `vote_ledger` 원장)로만 한정.
- **FTS5 3종 트리거** (`db/schema.sql`): `articles_ai`(AFTER INSERT), `articles_ad`(AFTER DELETE),
  `articles_au`(AFTER UPDATE OF title_ko, title_orig, summary_json, tags_json). external content 규약(`'delete'` 커맨드)을
  지켜 `INSERT INTO articles_fts(articles_fts) VALUES('integrity-check')` 가 통과합니다.
- **90일 콜드 티어링** (`scripts/pipeline/cold_tier.py`):
  1) `published_at < now-90d` 를 200건씩 조회 → 2) 월별 `archive/YYYY-MM.json.gz` 로 R2 기존 파일과 id 병합 →
  3) R2 업로드 성공 후에만 D1 `DELETE`(트리거가 FTS 정리, `vote_ledger` ON DELETE CASCADE) →
  4) Vectorize `delete_by_ids`. 일요일 배치에서 자동 실행되며 `--cold-tier` 로 강제할 수 있습니다.

### ⑤ AI Slopsquatting 방어 (결정적 원문 교차 검증)

- LLM 이 `snippets` 로 제안한 CLI 명령·패키지·URL·저장소·MCP 설정은 **신뢰하지 않습니다.**
- `pipeline/extractor.py` 의 `verify_candidates()` 가 항목별로:
  1. **형태 검증**(`_shape_ok`): CLI 는 알려진 패키지 매니저로 시작 + 공백 포함, 패키지명은 `@scope/name` 형태,
     저장소는 `owner/repo`, URL 은 `http(s)://`, 설정은 `"mcpServers"` 포함.
  2. **Exact 매칭**: 공백 정규화 후 후보 문자열이 원문 본문에 그대로 존재하는지.
  3. **Regex 경계 매칭**: `(?<![A-Za-z0-9_./@-])<escaped>(?![A-Za-z0-9_./@-])` 로 토큰 경계까지 확인.
- 통과분만 `extracted_snippets_json` 에 저장하고, 탈락분은 `rejected` 로 리포트에 남깁니다.
- dry-run 픽스처의 모의 LLM 은 실제 스니펫과 함께 `npx ghost-slopsquat-tool --install`,
  `ghost-slopsquat-pkg`, `https://github.com/ghost/slopsquat-hallucinated` 를 고의로 섞어 전부 탈락하는지 검증합니다.

### ⑥ Git 코드/데이터 분리 · 동시성 · 멱등성

- GitHub 저장소에는 소스 코드만 커밋합니다. Actions 는 D1/KV/Vectorize/R2 **REST API** 로 직접 적재합니다
  (`scripts/pipeline/publisher.py`, `embeddings.py`, `cold_tier.py`). 저장소 용량이 늘지 않습니다.
- `concurrency: { group: crawl-pipeline, cancel-in-progress: false }` 로 Cron 지연으로 배치가 겹쳐도 순차 실행.
- 기사 id = `sha256(정규화 URL)[:16]`, `url_hash` UNIQUE + `INSERT OR IGNORE` 로 재실행이 멱등.
  요약 실패 기사는 `summary_status='pending'` 으로 적재되고 다음 배치가 `pending_articles()` 로 재처리합니다.
- ETag/Last-Modified 조건부 요청 캐시(`scripts/state/etags.json`)는 Actions cache 로만 보관(gitignore).

### ⑦ 크롤링 Circuit Breaker

- `scripts/main.py::fetch_all()`: 소스별 `asyncio.wait_for(..., timeout=8+1s)` + httpx `Timeout(8s)` 이중 타임아웃,
  `asyncio.gather` 로 전 소스 병렬 수집, 소스 하나의 예외가 다른 소스를 막지 않습니다.
- `scripts/pipeline/circuit_breaker.py`:
  - 실패 시 `consecutive_failures += 1`, `last_error`, `last_http_status`, `total_failure` 갱신.
  - 3회 연속 실패 → `circuit_state='OPEN'`, `opened_at` 기록, 텔레그램 경보 1회 전송.
  - `OPEN` 인 소스는 쿨다운(180분) 동안 `skipped` 처리. 쿨다운 경과 시 `HALF_OPEN` 프로브 1회 허용.
  - 성공 시 카운터 0, `CLOSED` 복귀 (`circuit_closed` 이벤트).
- 상태는 D1 `source_health` 에 저장되고 `/api/health` 와 대시보드 "소스·상태" 탭에 노출됩니다.

---

## 3. 데이터 모델 (db/schema.sql)

| 테이블 | 역할 | 주요 컬럼 |
| --- | --- | --- |
| `articles` | 기사 카드 | `id`, `url_hash` UNIQUE, `cluster_id`, `title_ko/orig`, `summary_json`, `category`(llm/opensource/coding/agent/infra/local/security/cases 8종 — 과거 models→llm, tools→coding, mcp→agent 로 정규화), `difficulty`, `tags_json`, `source_*`, `url` UNIQUE, `related_urls_json`, `score`, `votes`, `published_at`, `summary_status`(done/pending/fallback), `utility_score`, `hype_score`, `pricing_tier`, `is_breaking`, `extracted_snippets_json`, `week_key`, `embedding_status` — **views 없음** |
| `articles_fts` | FTS5 external content | `title_ko, title_orig, summary_json, tags_json`, `content='articles'`, `content_rowid='rowid'`, `unicode61 remove_diacritics 2` |
| `source_health` | Circuit Breaker | `source_id` PK, `circuit_state`(CLOSED/OPEN/HALF_OPEN), `consecutive_failures`, `opened_at`, `last_*`, `total_*` |
| `tech_radar` | 주간 레이더 | PK(`week_key`, `tool_name`), `ring`(adopt/trial/assess), `delta`(up/down/new/same), `reason`, `score`, `mention_count`, `url` |
| `weekly_digests` | 주간 리포트 | `week_key` PK, `title`, `report_md`, `top_tools_json` |
| `push_subscriptions` | Web Push 구독 | `id` PK, `endpoint` UNIQUE, `p256dh`, `auth`, `active`, `fail_count`, `last_seen_at` |
| `subscribers` | 뉴스레터/매직링크(선택) | `id`, `email` UNIQUE, `verified`, `verify_token`, `unsubscribe_token` |
| `crawler_runs` | 배치 실행 기록 | `status`(running/ok/partial/failed), 소스/기사/벡터 카운트, `notes` |
| `vote_ledger` | 중복 투표 방지 | PK(`article_id`, `voter_hash`), FK CASCADE |

인덱스: `score`, `published_at`, `(category, score)`, `cluster_id`, `summary_status`, `embedding_status`,
`week_key`, `created_at`, `source_health.circuit_state`, `(tech_radar.week_key, score)`, `push_subscriptions.active`,
`crawler_runs.started_at`.

---

## 4. API 명세

### GET `/api/news`
| 파라미터 | 설명 |
| --- | --- |
| `category` | `llm` \| `opensource` \| `coding` \| `agent` \| `infra` \| `local` \| `security` \| `cases` (과거 models→llm, tools→coding, mcp→agent 로 정규화) |
| `sort` | `latest`(최신, 기본값) \| `score`(중요도) \| `trending`(votes→score) |
| `cursor` / `limit` | keyset 커서(URL 인코딩 JSON) / 1~50 (기본 20) |
| `tag`, `source`, `tier` | 태그·소스 id·소스 티어 필터 |

- 필터 없는 첫 페이지의 `sort=latest`(기본값)는 KV `home_page1`(60건, `published_at DESC`) + `today_top5` 로 응답(`cached:true`). `sort=score`·`trending` 은 D1 에서 조회한다.
- 커서 필드: score → `{s,p,i}`, latest → `{p,i}`, trending → `{v,s,p,i}`.
- 응답: `{items:[card...], next_cursor, cached, top5?, generated_at?}`.

### GET `/api/search`
- `q`(필수, ≤200자), `category`, `from`/`to`(YYYY-MM-DD), `limit`(≤30).
- FTS5: 질의 토큰(영문/숫자/한글 음절) → `"tok"*` AND 매칭, 0건이면 OR 완화, `bm25()` 상위 15.
- Vectorize: `EMBEDDING_SPACE` 에 맞는 질의 임베딩 → topK 15 (+ category/published_at_ts 메타데이터 필터).
- RRF(k=60) 병합 후 D1 에서 카드 조회. 각 카드에 `rrf_score`, `fts_rank`, `vec_rank` 첨부.
- Vectorize/임베딩 오류 시 FTS 단독 폴백(`semantic.status:"unavailable"`).

### POST `/api/chat`
- 요청 `{question: "≤500자", history?: [{role:"user"|"assistant", content}]}` (최근 4개, 각 800자).
- 하이브리드 검색 Top 5 → `<context>` XML 로 감싼 프롬프트 → Gemini SSE 스트림 패스스루.
- 응답 `text/event-stream`: `event: sources` → Gemini `data:` 청크 → `event: done`.
  검색 결과 0건이면 LLM 호출 없이 안내 메시지 청크를 반환. `GEMINI_API_KEY` 미설정 시 503 JSON.

### POST `/api/vote`
- 요청 `{article_id: "^[a-f0-9]{16}$", turnstile_token}` (헤더 `cf-turnstile-response` 도 허용).
- `TURNSTILE_SECRET` 미설정 → 503 `turnstile_not_configured`, 검증 실패 → 403.
- `voter_hash = sha256(ip + "|" + (VOTE_SALT || 기본값))[:32]`.
- 응답 `{ok, article_id, votes, already_voted}`. 투표 원장은 `INSERT OR IGNORE`, 증가는 `UPDATE ... RETURNING votes`.

### GET `/api/radar?week=YYYY-Www`
- week 미지정 시 KV `tech_radar` → D1 최신 주차. 응답 `{week_key, items:[...], digest:{title, report_md, top_tools}}`.

### `/api/push`
- `GET` → `{enabled, publicKey}` (VAPID 공개키).
- `POST` → `{subscription:{endpoint, keys:{p256dh, auth}}}` (같은 형태를 최상위에 보내도 허용).
  endpoint 는 https·공인 호스트만, 키는 base64url 검증 후 D1 upsert → 201.
- `DELETE` → `{endpoint}` → `active=0`.

### GET `/api/health`
- `{status: ok|degraded|down, time, meta, totals:{articles, articles_last_24h}, circuit_open_count,
  turnstile_site_key, sources:[...], last_run:{...}}`.

---

## 5. 프론트엔드 (public/)

| 파일 | 역할 |
| --- | --- |
| `index.html` | 시맨틱 SPA 셸(뉴스 피드·레이더·북마크·검색·상태 뷰, 챗 패널, 토스트). 인라인 스크립트/스타일 없음 |
| `_headers` | CSP(`default-src 'self'`, `script-src 'self' https://challenges.cloudflare.com`, `frame-ancestors 'none'` 등), HSTS, X-Frame-Options DENY, Permissions-Policy |
| `manifest.json` | PWA 매니페스트(standalone, SVG 아이콘 any/maskable) |
| `sw.js` | 앱 셸 오프라인 캐시(정적 자산·내비게이션 모두 network-first — 성공 시 캐시 갱신, 오프라인 시에만 캐시 폴백, API network-only), `push` / `notificationclick` / `pushsubscriptionchange` |
| `js/api.js` | fetch 래퍼(45초 메모리 캐시), `safeHttpsUrl()`, SSE `streamChat()` 파서, 라벨 상수 |
| `js/app.js` | 해시 라우터, 날짜·카테고리 필터, 기사 리스트/레이더 canvas/상태/북마크 렌더링, Turnstile 투표, 테마, "/" 단축키 |
| `js/bookmarks.js` | localStorage 북마크 + 메모 + JSON 내보내기/가져오기(https URL·id 검증) |
| `js/chat.js` | RAG 챗 UI — sources/토큰 스트림 점진 렌더링, 출처 링크 https 검증 |
| `js/push.js` | PushManager 구독/해제, VAPID 공개키 변환, `/api/push` 등록 |

**보안 렌더링 규칙**: `innerHTML` 사용 금지, 모든 텍스트는 `textContent`, 링크는 `safeHttpsUrl()` 통과분만 `href` 로 설정.
Turnstile 스크립트는 투표 시점에만 동적 로드(CSP 허용 도메인 `https://challenges.cloudflare.com`).

---

## 6. GitHub Actions 워크플로 (`crawl-and-build.yml`)

- `on.schedule`: `0 22,3,9,14 * * *` (UTC) = KST 07:00, 12:00, 18:00, 23:00. `workflow_dispatch` 로 `dry_run`/`weekly`/`cold_tier`/`push_now` 옵션 실행.
- `concurrency: crawl-pipeline`, `cancel-in-progress: false` (Cron 지연 시 순차 실행).
- `permissions: contents: read, models: read` (GitHub Models 폴백에 필요).
- 서드파티 액션은 **커밋 SHA 핀닝**:
  - `actions/checkout@11d5960a326750d5838078e36cf38b85af677262` (v4.4.0)
  - `actions/setup-python@a26af69be951a213d495a4c3e4e4022e16d87065` (v5.6.0)
  - `actions/cache@5a3ec84eff668545956fd18022155c47e93e2684` (v4.2.3)
- `pip-audit -r scripts/requirements.txt --strict` 로 공급망 취약점 스캔.
- `scripts/state/etags.json` 은 Actions cache(`restore-keys: etags-${{ runner.os }}-`)로 유지.
- 실행 주기 메모: **아침 배치(KST 07시)** 에 데일리 Top 5 Web Push 를 보내고, 90점 이상/`is_breaking` 기사는
  어느 배치에서든 속보 푸시 + 텔레그램을 보냅니다. 일요일 배치에서 주간 레이더 갱신 + 90일 콜드 티어링이 자동 실행됩니다.

---

## 7. 설치 · 운영 가이드

### 7-1. Cloudflare WAF 무료 규칙 5개 (대시보드 → Security → WAF → Custom rules)

| # | 규칙 (표현식) | 동작 |
| --- | --- | --- |
| 1 | `(http.request.uri.path eq "/api/vote" and http.request.method eq "POST")` → Rate limit: 10 req / 1 min / IP | Block(또는 Managed Challenge) |
| 2 | `(http.request.uri.path eq "/api/chat" and http.request.method eq "POST")` → Rate limit: 20 req / 1 min / IP | Block |
| 3 | `(http.request.uri.path eq "/api/search")` → Rate limit: 60 req / 1 min / IP | Block |
| 4 | `(http.request.uri.path eq "/api/push")` → Rate limit: 20 req / 5 min / IP | Block |
| 5 | `(http.request.method eq "POST" and not http.request.uri.path in {"/api/vote" "/api/chat" "/api/push"})` 또는 봇 UA(`cf.client.bot` 아님 + 빈 UA) | Managed Challenge |

> 1~4 는 무료 플랜의 WAF Rate Limiting 규칙 1개(무료 1개 제공 또는 유료) 한도에 맞게 조정하세요.
> 무료 플랜에서 Rate Limiting 규칙 수가 제한되면 1번(투표)만 WAF 로 두고 나머지는 Functions 미들웨어의
> Cache API 레이트 리밋이 담당합니다. 5번은 Custom rule(무료 5개)로 충분합니다.

### 7-2. Cloudflare 리소스 생성

```bash
npx wrangler login

# D1
npx wrangler d1 create ai-vibe-news-db
npx wrangler d1 execute ai-vibe-news-db --remote --file=db/schema.sql
npx wrangler d1 execute ai-vibe-news-db --remote --command "SELECT name FROM sqlite_master WHERE type='trigger'"

# KV
npx wrangler kv namespace create AIVN_KV

# Vectorize — EMBEDDING_SPACE 와 차원 일치 (기본 gemini-768 → 768)
npx wrangler vectorize create vibe-news-vec --dimensions=768 --metric=cosine
#   bge-m3-1024 모드를 쓸 경우: --dimensions=1024

# R2
npx wrangler r2 bucket create ai-vibe-news-archive
#   R2 API Token(Account > R2 > Manage R2 API Tokens) 생성 → Access Key / Secret
#   CORS 는 브라우저가 R2 를 직접 읽지 않으므로 불필요

# Pages
npx wrangler pages project create ai-vibe-news --production-branch main
cp wrangler.toml.example wrangler.toml   # ID/값 입력 후
npx wrangler pages deploy public --project-name ai-vibe-news
```

Cloudflare 대시보드에서 할 일:
1. **Turnstile 위젯 생성** → 사이트 키는 `wrangler.toml [vars] TURNSTILE_SITE_KEY`, 비밀 키는 `TURNSTILE_SECRET` secret.
2. **Web Analytics** 활성화(무료) — 조회수는 DB 에 쓰지 않습니다.
3. **Pages → Settings → Variables and Secrets** 에 `GEMINI_API_KEY`, `TURNSTILE_SECRET`, `VOTE_SALT`, `VAPID_PUBLIC_KEY` 등록.
4. (선택) `ai-vibe-news.pages.dev` 커스텀 도메인 연결.

### 7-3. VAPID 키 생성

```bash
# Node 없이 Python 으로 생성 (py-vapid 는 pywebpush 의 의존성)
python3 - <<'PY'
from py_vapid import Vapid
import base64
v = Vapid(); v.generate_keys()
priv = v.private_key.private_bytes(
    encoding=__import__("cryptography.hazmat.primitives.serialization", fromlist=["Encoding"]).Encoding.PEM,
    format=__import__("cryptography.hazmat.primitives.serialization", fromlist=["PrivateFormat"]).PrivateFormat.PKCS8,
    encryption_algorithm=__import__("cryptography.hazmat.primitives.serialization", fromlist=["NoEncryption"]).NoEncryption(),
).decode()
pub = v.public_key.public_bytes(
    encoding=__import__("cryptography.hazmat.primitives.serialization", fromlist=["Encoding"]).Encoding.X962,
    format=__import__("cryptography.hazmat.primitives.serialization", fromlist=["PublicFormat"]).PublicFormat.UncompressedPoint,
)
print("VAPID_PRIVATE_KEY_B64URL=" + base64.urlsafe_b64encode(priv.encode()).decode().rstrip("="))
print("VAPID_PUBLIC_KEY=" + base64.urlsafe_b64encode(pub).decode().rstrip("="))
PY
```

- `VAPID_PRIVATE_KEY`(또는 base64url 로 감싼 PEM) → GitHub Actions Secret + Pages Secret `VAPID_PUBLIC_KEY` 는 공개키만.
- `push_notify.py::_normalize_pem()` 이 PEM 문자열 또는 base64url 래핑 PEM 을 모두 처리합니다.

### 7-4. GitHub Secrets / Variables 등록 체크리스트

**Secrets**: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `D1_DATABASE_ID`, `KV_NAMESPACE_ID`,
`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`(선택),
`TELEGRAM_BOT_TOKEN`(선택), `TELEGRAM_CHAT_ID`(선택), `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`.

**Variables**: `VECTORIZE_INDEX=vibe-news-vec`, `EMBEDDING_SPACE=gemini-768`, `VECTOR_DIM=768`,
`GEMINI_MODEL=gemini-2.5-flash`, `R2_BUCKET_NAME=ai-vibe-news-archive`, `VAPID_SUBJECT=mailto:devsunset@gmail.com`.

**CLOUDFLARE_API_TOKEN 권한**: Account → D1 Edit, Workers KV Storage Edit, Vectorize Edit, Cloudflare R2 Edit,
(선택) Account Settings Read. GitHub Actions 는 이 토큰으로 REST API 만 호출합니다.

### 7-5. 로컬 검증 명령

```bash
# Python 구문 검증
python3 -m py_compile $(find scripts -name "*.py")

# 파이프라인 dry-run 스모크 (네트워크/Cloudflare 불필요)
python3 scripts/main.py --dry-run

# 스키마 + FTS5 트리거 검증 (Python 내장 sqlite3 3.46+, FTS5 포함)
python3 - <<'PY'
import sqlite3, json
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

# JS 구문 검증 (Node 가 있으면 node --check, 없으면 esprima/quickjs)
#   for f in functions/api/*.js functions/api/_lib/*.js; do node --check "$f"; done
#   python3 -c "import esprima,pathlib; [esprima.parseModule(p.read_text()) for p in pathlib.Path('.').rglob('*.js')]"
```

### 7-6. 운영 체크리스트 / 트러블슈팅

| 증상 | 확인 |
| --- | --- |
| `/api/health` `status: degraded` | `sources` 에서 `circuit_state: OPEN` 인 소스를 확인. 3회 연속 실패 후 180분 쿨다운. `last_error` 확인 후 소스 URL 점검·수정 |
| `/api/news` 가 `cached:false` | KV 핫캐시 미생성 → Actions 첫 배치가 성공했는지 `crawler_runs`/`latest_meta` 확인 |
| `/api/search` `semantic.status: unavailable` | `EMBEDDING_SPACE` 와 Vectorize 인덱스 차원 불일치 또는 `GEMINI_API_KEY`/AI 바인딩 누락 |
| `chat` 503 `llm_not_configured` | Pages Secret `GEMINI_API_KEY` 등록 |
| `vote` 503 `turnstile_not_configured` | Pages Secret `TURNSTILE_SECRET` + `[vars] TURNSTILE_SITE_KEY` 등록 |
| `vote` 403 `turnstile_failed` | 프론트 도메인과 Turnstile 위젯 도메인 설정 확인 |
| 요약이 `[요약 대기]` | Gemini 한도 소진 → Groq/GitHub Models 키 확인. 다음 배치에서 `pending_articles()` 가 자동 재처리 |
| Push 구독 실패 | `VAPID_PUBLIC_KEY` 는 Pages(공개), `VAPID_PRIVATE_KEY` 는 Actions Secret 인지 확인. HTTPS 필수 |
| Actions `pip-audit --strict` 실패 | 취약점이 보고된 패키지 버전을 `scripts/requirements.txt` 범위 내에서 올린 뒤 재실행 |
| 로컬 `python scripts/main.py` 가 `향후 배치에서...` | `.env` 누락 또는 Cloudflare 토큰 권한 부족(D1/KV/Vectorize/R2 Edit) |
| CORS/헤더 오류 | `public/_headers` 의 CSP 에 새 외부 도메인을 추가했는지 확인 |

---

## 8. 비용(Always Free) 요약

| 서비스 | 무료 한도 | 이 프로젝트의 사용량 |
| --- | --- | --- |
| Cloudflare Pages | 무제한 대역폭, 빌드 월 500회 | 정적 자산 + Functions 일 10만 요청 |
| Pages Functions | 일 100,000 요청, CPU 10ms | SSE 패스스루·RRF 경량 병합 |
| D1 | 5GB, 일 500만 읽기, 일 10만 쓰기 | 쓰기는 배치 upsert + 투표만 (조회수 쓰기 0) |
| KV | 일 10만 읽기, 일 1,000 쓰기 | 쓰기 16회/일(핫 캐시 4키 × 4배치) |
| Vectorize | 무료 플랜 벡터 한도 내 | 기사 1건당 1벡터, 90일 후 삭제 |
| Workers AI | 일 10,000 Neurons | 기본 모드 0회 |
| R2 | 10GB 저장, 송신료 0원 | 월별 gzip 아카이브 |
| GitHub Actions | Public 저장소 무제한 | 일 4회 × 2분 내외, `concurrency` 로 중복 방지 |
| Gemini / Groq / GitHub Models | 각 무료 티어 | 8건 배치 요약 + RAG 챗 |
| Telegram Bot / Web Push | 무제한 | 속보 + 일 1회 아침 푸시 |


## API 추가: 날짜·카테고리 아카이브 (v3.3)

- `GET /api/news?date=YYYY-MM-DD&category=&limit=40&sort=score|latest|trending&cursor=` — `date` 는 KST 하루 경계(전날 15:00Z ~ 당일 15:00Z, 상한 미포함)를 UTC ISO 범위로 변환해 `published_at` 을 필터한다. `limit` 기본 40, 최대 100.
- `GET /api/news?dates=1` / `GET /api/dates` — `{ timezone: "Asia/Seoul", today, dates: [{ date, total, categories: { llm, opensource, coding, agent, infra, local, security, cases } }] }` 반환(옛 models/tools/mcp 건수는 별칭으로 합산). KV `dates_index` 캐시 우선, 없으면 D1 `GROUP BY` 집계로 폴백.
- 배치: `.github/workflows/crawl-and-build.yml` 이 `--max-articles "$MAX_ARTICLES"` (기본 80, repo variable `MAX_ARTICLES`)로 실행하고, pending 재처리 상한 80, KV `home_page1` 에 60건·`dates_index` 를 함께 기록한다.
