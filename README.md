# ⚡ ai-vibe-news v3.1 Hardened

**월 유지비 0원(Always Free) 풀스택 AI·바이브 코딩 데일리 뉴스 큐레이션 플랫폼**

GitHub Actions 가 하루 4회(KST 07·12·18·23시) **83개 활성 수집 소스**(OpenAI·Anthropic·Google·Meta·xAI·Mistral·DeepSeek 등 메이저 AI 공식 채널 + 국내 IT·AI 미디어 + 개발자 도구·커뮤니티 + 국내 AI·바이브코딩 YouTube 채널 34곳)를 수집해
한국어 3줄 요약·실용/과장 지수·CLI/코드 스니펫을 만들고, Cloudflare 의 엣지 스택
(Pages Functions · D1 · KV · Vectorize · Workers AI · R2) 으로 **Git 커밋 없이 직접 적재**한다.

```
GitHub (코드 전용) ──► Cloudflare Pages (SPA/PWA + Functions API)
GitHub Actions (크롤링 · 4단 에이전트 · 임베딩) ──► Cloudflare D1 + Vectorize + KV + R2
```

---

## 1. 핵심 기능

| 기능 | 설명 |
| --- | --- |
| 📰 **오늘의 뉴스** | 크롤링 기사 중심 메인 화면 — 상단 필터 딱 2줄: 카테고리 1줄 가로 스와이프 밑줄 탭 **9종**(`llm` LLM·신규모델 / `opensource` 오픈소스·논문 / `coding` 코딩도구·IDE / `agent` 에이전트·MCP / `infra` 인프라·호스팅 / `local` 로컬AI·하드웨어 / `security` 보안·규제 / `cases` 활용·사례 / `youtube` 유튜브 + 전체)과 **커스텀 달력 팝오버**(월 이동, 오늘·어제·전체 보기 빠른 선택, 기사가 있는 날 점 표시·건수 툴팁, KST 기준) × **정렬**(최신순·인기순), 첫 페이지 40건(최대 100) + 커서 기반 무한 스크롤 |
| 🔎 **하이브리드 검색** | D1 FTS5(BM25) top15 + Vectorize 시맨틱 top15 → RRF 병합 |
| 👤 **회원가입 · 로그인** | 이메일/비밀번호 계정(`users` 테이블, `role` = `user`/`admin`), PBKDF2-SHA256 해시, HMAC-SHA256 서명 세션 쿠키(`aivn_session`, HttpOnly·Secure·SameSite=Lax·7일) |
| 🔖 **북마크 & 내 메모** | 비로그인 시 localStorage 저장 + JSON 내보내기/가져오기. **로그인 시 D1 클라우드 북마크(`user_bookmarks`)로 자동 병합·동기화** — 로그인 상태의 저장·삭제는 즉시 서버 반영, 로그아웃 시 로컬 상태 초기화. **북마크 화면에도 필터 2줄**: 9종 카테고리 밑줄 탭(건수 표시) + 커스텀 달력 팝오버(기본 **전체 보기**, 날짜 선택 시 해당 날짜 북마크만) + 정렬(최신순·인기순)으로 즉시 필터링되고 삭제·추가 시에도 현재 필터·건수가 바로 갱신된다 |
| 🛡 **관리자 상태 모니터링** | `role = 'admin'` 계정으로 로그인했을 때만 상단 메뉴에 **`상태`** 탭이 나타나 `#/status`(또는 `#/admin`)에서 소스별 Circuit 상태·마지막 배치·기사 수를 표시(`/api/admin/status`). 비로그인·일반 사용자는 메뉴가 보이지 않고 경로 접근 시 `#/feed`로 이동 |
| ⚙️ **관리자 동적 소스 관리** | `#/admin`에서 D1 `crawl_sources` 소스를 추가·수정·켜기/끄기·삭제(`GET/POST/PATCH/DELETE /api/admin/sources`, 모두 관리자 전용). 유튜브 `@핸들`·채널 URL을 입력하면 서버가 `channel_id(UC…)`를 추출해 `feeds/videos.xml` RSS URL로 자동 변환하고, 분류(9종)·상태(정상·오류·비활성) 칩 필터로 조회한다. 크롤러는 D1 환경변수가 있으면 `crawl_sources`의 `enabled=1` 소스를 우선 사용하고 비어 있거나 `--dry-run`이면 `sources.yaml`로 폴백 |
| 🔔 **텔레그램 알림** | 90점+ 속보·크롤러 장애 텔레그램 경보 (Web Push는 2026-12-21 제거) |
| 🧩 **과장(Hype) 필터** | 실용 지수(1~10) vs 과장 지수(1~10), 무료/무료 티어/유료 배지, 난이도 배지 |
| 🛠 **원클릭 스니펫** | 본문에서 검증된 CLI 명령·패키지·GitHub 저장소·MCP 설정 JSON 복사 |

### 수집 소스 (83개 활성 / 86개 정의)

- **메이저 AI 공식 채널**: OpenAI, Google AI·DeepMind·Google Developers, Meta AI, xAI·DeepSeek·Anthropic(Google News 경유), Mistral AI, Hugging Face Blog·Daily Papers·Trending Models, AWS ML Blog
- **국내 IT·AI 미디어**: 요즘IT, 카카오 테크, 토스 테크, Geek News, AI Times, Google News 국내 바이브 코딩·로컬·보안
- **개발자 도구·커뮤니티**: Cursor Changelog, Ollama Blog, GitHub Blog·Trending, Cloudflare Blog, Vercel Blog, Supabase Blog, VS Code Blog, LangChain Blog, Simon Willison, Latent Space, Hacker News(AI, MCP, LLM, Vibecoding), Reddit(LocalLLaMA, ClaudeAI, Vibecoding), GitHub Releases(OpenAI Codex, Claude Code, Gemini CLI, Ollama, llama.cpp, OpenHands, Cline, vLLM, MCP Servers), TechCrunch·The Verge·Ars Technica AI, arXiv cs.AI
- **국내 AI·바이브코딩 YouTube 채널 (34곳 · 공식 채널 RSS)**: 조코딩, 테디노트, 노마드 코더, 바이브랩스, 낭만빌더 김스듴, 오웬 | 게으른 빌더, 찐AI, 실밸개발자, Repocast, 한국인공지능아카데미, AI 겸임교수 이종범, 나교장의 AI사장학교, 2분코딩, 파파팟 AI, 코드팩토리, 이동훈의 루트AI, AI싱크클럽, 짐코딩, 나도코딩, NAVER D2, SKplanet Tacademy, ZeroCho TV, 얄팍한 코딩사전, 코딩앙마 + 추가 조사 10곳(CONNECT AI LAB, AgentOS, 김플립 - LLM 코딩, 신영선의 AI탐구, 헤이제임스, 시민개발자 구씨, 편집자P, 코드깎는노인, 메타코드M, 빵형의 개발도상국). YouTube 카테고리(`youtube`)로 고정 수집되고, `/shorts/` 영상은 제목 앞 `[쇼츠]` 힌트가 붙으며, 종합 코딩 채널은 `keyword_filter`(AI·LLM·바이브·GPT·Claude·Gemini·Cursor·Codex·MCP·에이전트·자동화 등)로 비-AI 영상을 걸러낸다

## 2. 프로덕션 하드닝 (코드 반영 위치)

| # | 하드닝 포인트 | 구현 |
| --- | --- | --- |
| ① | **Functions CPU 10ms 방어** | RRF 는 top15+top15 경량 병합(`functions/api/_lib/rrf.js`). 비밀번호 해시는 Web Crypto PBKDF2-SHA256 **10,000회** + 16바이트 랜덤 솔트(`_lib/auth.js`) |
| ② | **KV 일 4회 배치 핫캐시 전용** | KV 쓰기는 `publisher.write_hot_cache()` 4키 × 4회 = 16회/일. Rate Limit 은 WAF 무료 규칙 + `caches.default` IP 버킷(`_lib/rate_limit.js`) |
| ③ | **Workers AI Neurons 보존** | 임베딩은 `EMBEDDING_SPACE` 하나로 배치·질의를 같은 공간에 묶는다. 현재 기본값 **`bge-m3-1024`** — 배치·질의 모두 `@cf/baai/bge-m3`(1024차원, 질의 `env.AI.run`, 배치 REST). 과거 `gemini-768`(Gemini `text-embedding-004`, 768차원)은 해당 모델 서비스 종료(404)로 더 이상 사용하지 않는다 |
| ④ | **D1 Write Lock / 팽창 방지** | 조회수 DB 쓰기 없음. FTS5 `AFTER INSERT/UPDATE/DELETE` 3종 트리거(`db/schema.sql`). 90일 콜드 티어링 R2 아카이브(`pipeline/cold_tier.py`). 사용자 쓰기는 회원가입·북마크 토글·투표로 한정 |
| ⑤ | **AI Slopsquatting 방어** | LLM/규칙 추출 스니펫 전부 원문 Exact/Regex 교차 검증 통과분만 노출(`pipeline/extractor.py`) |
| ⑥ | **Git 코드/데이터 분리** | 수집 결과는 Cloudflare REST API 로 직접 적재. `concurrency` 그룹 락 + `INSERT OR IGNORE`(url_hash) 멱등성 |
| ⑦ | **크롤링 Circuit Breaker** | `asyncio` 병렬 + 소스별 8s 타임아웃 + `source_health` 3회 연속 실패 시 `OPEN` 격리 + 텔레그램 경보(`pipeline/circuit_breaker.py`) |
| ⑧ | **인증·권한 분리** | 비밀번호는 PBKDF2-SHA256(`salt_hex:hash_hex`)만 저장. 세션은 HMAC-SHA256 서명 토큰을 `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800` 쿠키로 발급하고 요청마다 D1 `users` 행에서 최신 `role` 을 확인. `/api/admin/status` 는 미인증 401·일반 사용자 403, 공개 `/api/health` 는 `{ status, turnstile_site_key }` 최소 정보만 반환 |

> **임베딩 공간 계약 (중요)**
> 배치와 질의는 반드시 같은 `EMBEDDING_SPACE` 를 사용해야 한다(차원과 임베딩 공간이 다르면 같은 Vectorize 인덱스에서 비교 불가).
> - `bge-m3-1024` (현재 배포 기본): 배치·질의 모두 Workers AI `@cf/baai/bge-m3`(1024d).
> - `gemini-768` (레거시 옵션): 배치·질의 모두 Gemini `text-embedding-004`(768d) — 2026-12-21 해당 모델 404 종료.
>
> Vectorize 인덱스 생성 시 `--dimensions` 를 `EMBEDDING_SPACE` 와 일치시키세요(현재 1024).

## 3. 디렉터리 구조

```
ai-vibe-news/
├── .github/workflows/crawl-and-build.yml   # cron 일 4회(KST 07·12·18·23) + workflow_dispatch, SHA 핀닝, pip-audit
├── db/schema.sql                           # D1 스키마: articles·FTS5+3종 트리거·source_health·crawl_sources·push_subscriptions·users·user_bookmarks·인덱스
├── scripts/
│   ├── main.py                             # 파이프라인 엔트리 (--dry-run)
│   ├── requirements.txt
│   ├── config/sources.yaml                 # 83개 활성(86개 정의 중 3개 비활성) 공식 API/RSS/Atom 소스 (YouTube 34 포함)
│   ├── fetchers/                           # base · rss · hn(Algolia) · hf · github
│   ├── storage/d1_client.py                # D1 crawl_sources → 파이프라인 소스 변환(유튜브 RSS·params·시드)
│   ├── pipeline/
│   │   ├── circuit_breaker.py              # ⑦ 소스 격리(OPEN/HALF_OPEN/CLOSED)
│   │   ├── extractor.py                    # Agent 1: 본문 메모리 추출 + ⑤ 스니펫 교차 검증
│   │   ├── dedup_cluster.py                # Agent 2: URL 정규화 + 제목 Jaccard 클러스터링
│   │   ├── summarizer.py                   # Agent 3: Gemini→Groq→GitHub Models + Pydantic 검증
│   │   ├── scorer.py                       # 소스·신선도·반응·키워드·실용/과장 복합 점수
│   │   ├── embeddings.py                   # ③ 배치 임베딩 (bge-m3-1024)
│   │   ├── publisher.py                    # D1/KV/Vectorize REST 클라이언트 + dry-run SQLite
│   │   ├── cold_tier.py                    # ④ 90일 → R2 아카이브 후 D1/Vectorize 정리
│   │   └── push_notify.py                  # (미사용 · legacy) 과거 pywebpush 발송 모듈
│   │   └── notifier.py                     # 텔레그램 속보/장애 경보
│   ├── fixtures/dry_run_items.json         # dry-run 스모크 입력(중복·인젝션·환각 스니펫 포함)
│   └── state/.gitkeep                      # etags.json 로컬 캐시 위치(gitignore)
├── functions/api/
│   ├── _middleware.js                      # ② Cache API 레이트 리밋 + 보안 헤더
│   ├── _lib/{auth,dates,embed,http,rate_limit,retrieval,rrf,serialize}.js
│   ├── auth/{register,login,logout,me}.js  # 회원가입·로그인·로그아웃·내 정보 (세션 쿠키)
│   ├── admin/status.js                     # 관리자 전용 소스·배치·시스템 상세 상태 (crawl_sources 메타 포함)
│   ├── admin/sources.js                    # 관리자 전용 동적 소스 CRUD + 유튜브 @핸들 → channel_id/RSS 자동 변환
│   ├── bookmarks.js                        # 로그인 사용자 클라우드 북마크 (GET/POST/DELETE)
│   ├── news.js  dates.js  search.js  vote.js
│   └── health.js                           # 공개 최소 상태 { status, turnstile_site_key }
├── public/
│   ├── index.html  _headers  manifest.json  sw.js   # Network-First PWA Service Worker
│   ├── css/style.css                       # 에디토리얼 라이트/다크 테마 · 로그인 모달 · 북마크 필터 · 반응형
│   ├── js/{app,api,bookmarks}.js           # 라우팅·달력 팝오버·인증 모달·북마크 필터·동기화
│   └── icons/icon.svg  icon-maskable.svg
├── wrangler.toml.example
├── .env.example
├── docs/ARCHITECTURE.md                    # 상세 설계 · 설치 · 운영 가이드
└── README.md
```

## 4. 빠른 시작

### 4.1 로컬 스모크 테스트 (계정·키 없이)

Ubuntu 22.04+ / Python 3.12 기준:

```bash
# 1) 저장소 클론
git clone https://github.com/devsunset/ai-vibe-news.git
cd ai-vibe-news

# 2) (선택) 의존성 설치 — dry-run 은 표준 라이브러리 + PyYAML 만 있으면 동작
python3 -m pip install -r scripts/requirements.txt

# 3) 전체 파이프라인을 네트워크/Cloudflare 없이 로컬 SQLite(:memory:)로 실행
python3 scripts/main.py --dry-run
```

`--dry-run` 은 12개 픽스처(중복 클러스터 2쌍·프롬프트 인젝션·환각 스니펫 포함)로
수집→클러스터링→요약(모의 LLM)→Exact/Regex 스니펫 검증→점수→SQLite 적재→FTS5 검색→
KV 핫캐시(Noop)까지 전 단계를 실행하고 JSON 리포트를 출력합니다.

```bash
# 스키마 단독 검증 (Python 내장 sqlite3, FTS5 3종 트리거 + users/user_bookmarks 동작 확인)
python3 - <<'PY'
import sqlite3
con = sqlite3.connect(":memory:")
con.executescript(open("db/schema.sql", encoding="utf-8").read())
print("schema ok:", [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='trigger'")])
print("users cols:", [r[1] for r in con.execute("PRAGMA table_info(users)")])
print("user_bookmarks cols:", [r[1] for r in con.execute("PRAGMA table_info(user_bookmarks)")])
PY

# 90일 콜드 티어링 dry-run
cd scripts && python3 -m pipeline.cold_tier --dry-run --days 90
```

### 4.2 Cloudflare 리소스 생성 (모두 무료 플랜)

```bash
# Wrangler 로그인
npx wrangler login

# 1) D1 데이터베이스
npx wrangler d1 create ai-vibe-news-db
#   → 출력된 database_id 를 wrangler.toml / GitHub Secret D1_DATABASE_ID 에 기록
npx wrangler d1 execute ai-vibe-news-db --remote --file=db/schema.sql

# 2) KV 네임스페이스 (핫 캐시 전용)
npx wrangler kv namespace create AIVN_KV
#   → id 를 KV_NAMESPACE_ID 에 기록

# 3) Vectorize 인덱스 — 차원은 EMBEDDING_SPACE 와 일치! (현재 기본 bge-m3-1024 → 1024)
npx wrangler vectorize create ai-vibe-news-vec --dimensions=1024 --metric=cosine

# 4) R2 버킷 (90일 콜드 티어링 아카이브)
npx wrangler r2 bucket create ai-vibe-news-archive
#   → R2 API 토큰(객체 읽기/쓰기)을 만들어 R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY 로 등록

# 5) Pages 프로젝트
npx wrangler pages project create ai-vibe-news --production-branch main
```

`wrangler.toml.example` 을 `wrangler.toml` 로 복사해 바인딩(`DB`, `KV`, `VECTORIZE`, `AI`)과
`vars` 를 채운 뒤 배포합니다:

```bash
cp wrangler.toml.example wrangler.toml   # ID/값 입력 (wrangler.toml 은 gitignore)
npx wrangler pages deploy public --project-name ai-vibe-news --branch main
# 또는 대시보드에서 GitHub 저장소(devsunset/ai-vibe-news)를 연결해 push 시 자동 배포
```

Functions Secrets 등록 (대시보드 또는 CLI):

```bash
# 세션 서명 키 — 32바이트 랜덤 hex (값은 화면/로그에 출력하지 말 것)
python3 -c "import secrets; print(secrets.token_hex(32))" | npx wrangler pages secret put AUTH_SESSION_SECRET --project-name ai-vibe-news
npx wrangler pages secret put GEMINI_API_KEY --project-name ai-vibe-news
npx wrangler pages secret put GROQ_API_KEY --project-name ai-vibe-news
npx wrangler pages secret put TURNSTILE_SECRET --project-name ai-vibe-news
npx wrangler pages secret put VOTE_SALT --project-name ai-vibe-news
# TURNSTILE_SITE_KEY 는 wrangler.toml [vars] 에 공개값으로 설정
```

관리자 계정은 D1 `users` 에 `role = 'admin'` 으로 두고, 비밀번호는 `PBKDF2-HMAC-SHA256`
10,000회 + 16바이트 랜덤 솔트(32바이트 파생키)로 해시한 `salt_hex:hash_hex` 를
`password_hash` 에 저장합니다(예: `devsunset@gmail.com`).

### 4.3 GitHub Secrets / Variables 등록

저장소 `Settings → Secrets and variables → Actions`:

| 종류 | 이름 | 용도 |
| --- | --- | --- |
| Secret | `CLOUDFLARE_API_TOKEN` | D1 Edit · KV Storage Edit · Vectorize Edit · R2 Edit 권한 토큰 |
| Secret | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 계정 ID |
| Secret | `D1_DATABASE_ID` | D1 database id |
| Secret | `KV_NAMESPACE_ID` | KV namespace id |
| Secret | `GEMINI_API_KEY` | Google AI Studio 무료 키 (요약) |
| Secret | `GROQ_API_KEY` | (권장) 요약 1차 폴백 |
| Secret | `TURNSTILE_SECRET`, `VOTE_SALT` | 봇 검증 시크릿 · 투표 IP 해시 솔트 |
| Secret | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | (선택) 속보·장애 경보 (Web Push는 제거됨) |
| Secret | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | 콜드 티어링 R2 업로드 |
| Variable | `VECTORIZE_INDEX` | 기본 `ai-vibe-news-vec` |
| Variable | `EMBEDDING_SPACE` / `VECTOR_DIM` | 현재 `bge-m3-1024` / `1024` |

> `AUTH_SESSION_SECRET` 은 Pages Functions 전용 Secret 이다(빌드 단계가 아닌 런타임에서만 사용).
> `GITHUB_TOKEN` 은 Actions 가 자동 제공하며 `permissions: models: read` 로 GitHub Models
> 2차 폴백에 사용됩니다(별도 등록 불필요).

### 4.4 배포 & 확인

1. `main` 브랜치에 push → Cloudflare Pages 가 `public/` + `functions/` 배포.
2. GitHub Actions 에서 `crawl-and-build` 를 `Run workflow` (또는 07시 첫 cron 대기).
3. 확인:
   - `https://ai-vibe-news.pages.dev/` — 오늘의 뉴스(9종 카테고리·달력 팝오버·정렬)
   - `https://ai-vibe-news.pages.dev/#/bookmarks` — 북마크(카테고리·날짜·정렬 필터)
   - `https://ai-vibe-news.pages.dev/api/health` — 공개 최소 상태 `{ status, turnstile_site_key }`
   - `https://ai-vibe-news.pages.dev/api/news?limit=5`
   - `https://ai-vibe-news.pages.dev/api/search?q=무료+우분투`
   - `https://ai-vibe-news.pages.dev/api/auth/me` — 로그인 상태
   - 관리자: 우측 상단 `로그인` → `role='admin'` 계정으로 로그인하면 상단 **`상태`** 탭 표시 → `#/status`

## 5. API 한눈에 보기

| 메서드 | 경로 | 설명 |
| --- | --- | --- |
| GET | `/api/news?category=&sort=latest\|trending\|score&cursor=&limit=&tag=&source=&tier=` | 피드(기본 정렬 `latest`, 필터 없는 첫 페이지는 KV 핫캐시). 카테고리 9종: `llm`·`opensource`·`coding`·`agent`·`infra`·`local`·`security`·`cases`·`youtube` |
| GET | `/api/dates` (`/api/news?dates=1`) | KST 날짜별·카테고리별 기사 건수 인덱스 (달력 팝오버용) |
| GET | `/api/search?q=&category=&from=&to=&limit=` | FTS5 + Vectorize 하이브리드 RRF 검색 |
| POST | `/api/vote` | `{article_id, turnstile_token}` — Turnstile 필수, IP 해시 원장 중복 방지 |
| GET | `/api/health` | **공개 최소 상태** `{ status: "ok", turnstile_site_key }` — 소스 오류·배치 상세 비노출 |
| POST | `/api/auth/register` | `{ email, password }` 회원가입(`role='user'`, 비밀번호 6자 이상, 중복 409) + 즉시 세션 쿠키 |
| POST | `/api/auth/login` | `{ email, password }` 검증 후 세션 쿠키 발급 + `{ user: { id, email, role } }` |
| POST | `/api/auth/logout` | 세션 쿠키 만료 (`Max-Age=0`) |
| GET | `/api/auth/me` | `{ authenticated, user }` — 현재 로그인 상태 |
| GET | `/api/bookmarks` | 로그인 필수(미인증 401) — 내 북마크 `article_ids` + 기사 카드 `items` |
| POST | `/api/bookmarks` | 로그인 필수 — `{ article_id }` 단건 또는 `{ article_ids: [...] }` 일괄 병합(`INSERT OR IGNORE`) |
| DELETE | `/api/bookmarks` | 로그인 필수 — `{ article_id }` 삭제 |
| GET | `/api/admin/status` | **관리자 전용**(미인증 401, 일반 사용자 403) — 소스별 Circuit 상태·마지막 배치·KV 메타·기사 수 요약 + `crawl_sources` 메타(`category_hint`·`source_type`·`url`·`enabled`·`keyword_filter`) |
| GET | `/api/admin/sources` | **관리자 전용** — `crawl_sources` 전체 + `source_health` 조인 결과 |
| POST | `/api/admin/sources` | **관리자 전용** — 새 소스 추가. `source_type='youtube'` 또는 `@핸들`/youtube.com URL이면 채널 페이지에서 `channel_id`를 추출해 `https://www.youtube.com/feeds/videos.xml?channel_id=UC…`로 저장하고 응답에 `channel_id`·`rss_url` 반환 |
| PATCH | `/api/admin/sources` | **관리자 전용** — `id` 기준 `name`·`url`·`source_type`·`category_hint`·`tier`·`lang`·`enabled`·`keyword_filter_json`·`notes` 수정(유튜브 URL/핸들 변경 시 재해석) |
| DELETE | `/api/admin/sources?id=…` | **관리자 전용** — `crawl_sources` 및 `source_health`에서 삭제 |

**세션 쿠키**: `aivn_session=<payload>.<HMAC-SHA256>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800` (7일).
**레이트 리밋**(`_middleware.js`, Cache API IP 버킷): `/api/vote` 10/60초, `/api/auth/login` 20/60초, `/api/auth/register` 10/300초, `/api/bookmarks` 120/60초, `/api/search` 60/60초, `/api/admin/sources` 120/60초.

## 6. 보안 설계 요약

- **비밀번호·세션**: 비밀번호는 Web Crypto PBKDF2-SHA256 **10,000회**(Workers CPU 10ms 예산) + 16바이트 랜덤 솔트, `salt_hex:hash_hex` 형식으로만 저장한다. 세션은 `AUTH_SESSION_SECRET` 으로 서명한 HMAC-SHA256 토큰(7일 만료)을 `HttpOnly; Secure; SameSite=Lax` 쿠키로 발급하며, 요청마다 D1 `users` 최신 행으로 계정 존재·`role` 을 확인한다. 로그인 실패 메시지는 이메일/비밀번호 구분 없이 동일하다.
- **권한**: `role = 'admin'` 만 `/api/admin/status` 200. 프론트에서도 관리자 로그인일 때만 상단 `상태` 탭을 노출하고 `#/status`·`#/admin` 을 허용하며, 그 외에는 즉시 `#/feed` 로 보낸다(서버 검증이 기준).
- **북마크 격리**: 모든 `/api/bookmarks` 쿼리는 세션 `user.id` 로 한정하며, `POST` 는 실제 `articles` 테이블에 존재하는 ID 만 저장한다.
- **XSS**: 프론트 전 코드가 `document.createElement` + `textContent` 만 사용, `innerHTML` 금지.
  링크는 `safeHttpsUrl()` 로 `https:` 스킴만 허용(원문 보기·태그 검색 등). CSP 는 `public/_headers` 에서 강제(`default-src 'self'`).
- **SQL Injection**: Functions·Python 모두 100% Prepared Statement(`.bind(...)`, `?`).
- **프롬프트 인젝션**: 기사 본문을 `<article_content>` XML 샌드박스로 격리하고 태그 탈출·제로폭 문자 제거,
  System Instruction 우선. (dry-run 픽스처에 실제 인젝션 문자열로 검증)
- **Slopsquatting**: 모든 CLI/패키지/URL 스니펫을 원문 Exact/Regex 교차 검증 통과분만 노출.
- **봇·어뷰징**: WAF 무료 규칙 5개 + Turnstile + Cache API 기반 IP 레이트 리밋(로그인·회원가입·북마크 포함).
- **비밀값**: 저장소에 키 없음. `.env`, `wrangler.toml`, `scripts/state/*.json` 은 gitignore.
  `AUTH_SESSION_SECRET`·`CLOUDFLARE_API_TOKEN` 등은 Cloudflare Pages Secret/Vault 에서만 관리한다.

상세 설계·WAF 규칙·트러블슈팅은 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 를 참고하세요.

## 7. 라이선스 / 운영 메모

- 개인 프로젝트용. 수집은 공식 RSS/API 만 사용하며 원문 본문은 저장하지 않습니다(요약 + 원문 링크만 제공).
- 각 소스의 robots.txt·이용약관을 존중하고 `User-Agent` 를 명시합니다.
- 무료 티어 한도(D1 5GB, KV 쓰기 1,000/일, Workers AI 10,000 Neurons/일 등)를 넘지 않도록
  v3.1 하드닝 규칙을 유지하세요.
