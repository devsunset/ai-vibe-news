# ⚡ ai-vibe-news v1.0.0

**월 유지비 0원(Always Free) AI·바이브 코딩 데일리 뉴스 큐레이션 플랫폼**

GitHub Actions 가 하루 5회(KST 00:30·07·12·18·23시) D1 `crawl_sources` 에 등록된 활성 수집 소스(현재 82개 — 메이저 AI 공식 채널·국내 IT·AI 미디어·개발자 도구·커뮤니티·국내 AI·바이브코딩 YouTube 채널 34곳 포함)를 수집해
한국어 요약(`핵심 한줄 요약`·`3줄 요약`·`바로 해볼 것`)과 실용/과장 점수·가격 배지를 만들고, Cloudflare 엣지 스택
(Pages Functions · D1 · KV · Vectorize · Workers AI)에 **Git 커밋 없이 REST API 로 직접 적재**한다.

```
GitHub (코드 전용) ──► Cloudflare Pages (SPA/PWA + Functions API)
GitHub Actions (크롤링 · 요약 · 점수 · 임베딩) ──► Cloudflare D1 + Vectorize + KV
```

---

## 1. 핵심 기능

### 📰 오늘의 뉴스

- 크롤링 기사 중심 메인 화면 — 상단 필터는 딱 2줄
- **상단 고정 구조**: 스크롤 중에도 `뉴스·북마크·상태 + 검색` 슬림 바와 그 아래 2줄 필터(분류 탭 + 날짜·정렬)가 불투명 배경·1px hairline 으로 상단에 고정되어 언제든 분류를 바꾸고 검색할 수 있다. `오늘의 AI·바이브 코딩 뉴스` 히어로와 모바일의 `AI·VIBE NEWS` 브랜드·계정·테마 행은 스크롤되면 위로 사라진다. 모바일 360×800 기준 고정 영역은 약 145px(뷰포트의 약 18%)이다
- **1줄 카테고리 밑줄 탭 9종 + `전체`**: `llm` LLM·신규모델 / `opensource` 오픈소스·논문 / `coding` 코딩도구·IDE / `agent` 에이전트·MCP / `infra` 인프라·호스팅 / `local` 로컬AI·하드웨어 / `security` 보안·규제 / `cases` 활용·사례 / `youtube` 유튜브 (좁은 화면은 가로 스와이프)
- **좌우 터치 스와이프로 분류 전환**: 기사 목록(북마크 화면은 북마크 목록)에서 왼쪽으로 밀면 다음 분류, 오른쪽으로 밀면 이전 분류(`전체 → LLM → 오픈소스 → … → 유튜브`). 최소 이동 52px·가로 우세 `|dx| ≥ |dy| × 1.25`·화면 좌우 20px 시스템 제스처 데드존 제외이며, 세로 스크롤과 가로 스크롤 요소(분류 탭 바·표·코드·칩·입력창·달력 팝오버·로그인 모달)에서는 발동하지 않는다. 전환 시 선택 탭이 탭 바 가운데로 부드럽게 스크롤되고, 응답을 기다리는 동안에는 기존 목록을 살짝 흐리게 유지해 번쩍이지 않는다
- **커스텀 달력 팝오버** (KST 기준): 월 이동, `오늘`·`어제`·`전체 보기` 빠른 선택, 기사가 있는 날은 점 표시 · 정확한 건수는 툴팁과 날짜 트리거에 표시
- **자정 직후 자동 폴백**: 기본 '오늘' 화면을 열었는데 오늘 기사가 아직 0건이면, 기사가 있는 가장 최근 날짜를 먼저 보여 주고 `오늘(YYYY-MM-DD) 기사가 아직 없어 최신(YYYY-MM-DD) 기사를 먼저 보여 드려요.` 안내를 표시한다 (달력에서 날짜를 직접 고르면 폴백 없이 그 날짜 그대로)
- **`최신순 | 인기순` 세그먼트 토글** — 첫 페이지 40건(최대 100), 커서 기반 `기사 더 보기`

### 🗂️ 기사 카드 구조

- **메타 줄**: 번호(피드·검색 순번) · 카테고리(클릭 시 해당 카테고리 필터) · 출처 · 상대 시간 · `완전 무료`/`무료 티어`/`유료` 배지
- **제목**: 한국어 제목. 유튜브 카드는 제목 앞에 `쇼츠`/`영상` 배지(`/shorts/` 링크로 구분)
- **원문 줄**(유튜브 제외): `원문 보기 ↗` + 원문 제목
- **`핵심 한줄 요약`**(소제목 + 본문) → **`3줄 요약`** → **`바로 해볼 것`**
- **`#태그` 칩**(클릭 시 검색) → 관련 출처가 있을 때만 접이식 목록
- **액션 버튼**: `북마크` · `유용해요` · `링크 복사` (북마크 화면 카드는 `유용해요` 생략)
- 패키지·저장소·명령어 같은 개발 정보 스니펫 박스는 화면에 표시하지 않는다

### 🔍 하이브리드 검색

- D1 FTS5(BM25) top15 + Vectorize 시맨틱 top15 → RRF 병합 (`#/search?q=`)
- Vectorize·임베딩 오류 시 FTS 단독으로 폴백

### 👤 회원가입 · 로그인

- 이메일/비밀번호 계정(`users` 테이블, `role` = `user`/`admin`), 비밀번호는 PBKDF2-SHA256 해시로만 저장
- HMAC-SHA256 서명 세션 쿠키 `aivn_session` (`HttpOnly · Secure · SameSite=Lax · Path=/ · 7일`)

### 🔖 북마크

- 비로그인 시 localStorage 저장 + JSON 내보내기/가져오기
- **로그인 시 D1 클라우드 북마크(`user_bookmarks`)로 자동 병합·동기화** — 로그인 상태의 저장·삭제는 즉시 서버 반영, 로그아웃 시 로컬 상태 초기화
- **북마크 화면 필터 2줄**(상단 고정): 9종 카테고리 밑줄 탭(탭에는 이름만 표시하고 건수는 표시하지 않음 — 현재 날짜 범위에 북마크가 없는 카테고리는 흐리게 표시) + 커스텀 달력 팝오버(기본 **전체 보기**, 날짜 선택 시 해당 날짜 북마크만) × `최신순 | 인기순` 세그먼트 토글. 북마크 목록에서도 좌우 스와이프로 분류를 넘길 수 있다
- 필터 변경 시 즉시 반영되고, 북마크 삭제·추가 시 현재 필터와 요약 건수도 바로 갱신
- 북마크 해제는 카드 액션 줄의 `저장됨` 토글(또는 피드 카드의 `북마크` 토글)로 바로 처리

### 🛡️ 관리자 상태 모니터링

- `role = 'admin'` 계정으로 로그인했을 때만 상단 메뉴에 **`상태`** 탭이 나타난다
- `#/admin`(또는 `#/status`)에서 요약 카드 4개(전체 상태 · 누적 기사 · 최근 24시간 신규 · 마지막 배치)와 소스별 수집 상태 표(유형 뱃지·이름·URL·분류·상태·연속 실패·마지막 성공·HTTP·관리)를 표시(`/api/admin/status`)
- 비로그인·일반 사용자는 메뉴가 보이지 않고 경로 접근 시 `#/feed`로 이동

### ⚙️ 관리자 동적 소스 관리

- `#/admin`에서 D1 `crawl_sources` 소스를 추가·수정·켜기/끄기·삭제(`GET/POST/PATCH/DELETE /api/admin/sources`, 모두 관리자 전용)
- 유튜브 `@핸들`·채널 URL을 입력하면 서버가 `channel_id(UC…)`를 추출해 `feeds/videos.xml` RSS URL로 자동 변환(이름을 비우면 채널명 자동 추출)
- 소스 표에는 유형 뱃지(`YOUTUBE`·`RSS`·`ATOM`·`GITHUB` 등)와 이름·URL이 표시되고, **분류(전체+9종)·상태(전체·정상·오류·비활성) 칩 필터**(건수 표시, 데스크톱 1줄 정렬·좁은 화면은 가로 스크롤)로 조회
- 크롤러는 D1 환경변수가 있으면 `crawl_sources`의 `enabled=1` 소스를 우선 사용하고, 비어 있거나 `--dry-run`이면 `sources.yaml`로 폴백

### 🎯 점수 · 가격 배지 · 투표

- 실용 지수·과장 지수(1~10)는 백엔드 복합 점수(`scorer.py`)에 반영되어 `인기순` 정렬(투표수·점수)에 쓰인다
- 카드에는 `완전 무료`·`무료 티어`·`유료` 가격 배지가 표시된다
- `유용해요` 투표는 Turnstile 봇 검증 필수 + IP 해시 원장(`vote_ledger`)으로 중복 투표를 막는다

## 2. 주요 설계 (코드 반영 위치)

### ① Functions CPU 10ms 방어

- RRF 는 top15+top15 경량 병합 (`functions/api/_lib/rrf.js`)
- 비밀번호 해시는 Web Crypto PBKDF2-SHA256 **10,000회** + 16바이트 랜덤 솔트 (`_lib/auth.js`)

### ② KV 배치 핫캐시 전용(일 5회)

- KV 쓰기는 `publisher.write_hot_cache()` 4키(`today_top5`·`home_page1`·`dates_index`·`latest_meta`) × 5회 = 20회/일
- 레이트 리밋은 KV 를 쓰지 않고 `caches.default` IP 버킷을 사용한다 (`_lib/rate_limit.js`)

### ③ Workers AI 임베딩 (`bge-m3-1024`)

- `EMBEDDING_SPACE=bge-m3-1024`, `VECTOR_DIM=1024` — Vectorize 인덱스는 1024차원·cosine
- 배치: Workers AI REST `@cf/baai/bge-m3` (50건 청크, `pipeline/embeddings.py`)
- 질의: Pages Functions `env.AI.run("@cf/baai/bge-m3")` (`functions/api/_lib/embed.js`)
- `VECTOR_DIM` 이 `EMBEDDING_SPACE` 의 차원과 다르면 `resolve_space()` 가 오류를 내 배포 실수를 막는다

### ④ D1 Write Lock / 팽창 방지

- 조회수 DB 쓰기 없음(`articles.views` 컬럼 없음)
- FTS5 `AFTER INSERT/UPDATE/DELETE` 3종 트리거 (`db/schema.sql`)
- 사용자 쓰기는 회원가입·북마크 토글·투표로 한정, 그 외에는 배치 적재와 관리자 소스 관리만 D1 에 쓴다

### ⑤ AI Slopsquatting 방어

- 파이프라인이 추출한 CLI·패키지·URL 스니펫은 전부 원문 Exact/Regex 교차 검증을 통과한 것만 저장 (`pipeline/extractor.py`)
- 화면에는 스니펫 박스를 표시하지 않는다

### ⑥ Git 코드/데이터 분리

- 수집 결과는 Cloudflare REST API 로 직접 적재
- `concurrency` 그룹 락 + `INSERT OR IGNORE`(url_hash) 멱등성

### ⑦ 크롤링 Circuit Breaker

- `asyncio` 병렬 + 소스별 8초 타임아웃(YouTube RSS 30초)
- `source_health` 3회 연속 실패 시 `OPEN` 격리(180분 쿨다운 후 `HALF_OPEN` 프로브 1회), 성공 시 `CLOSED` 복귀 (`pipeline/circuit_breaker.py`)

### ⑧ 인증·권한 분리

- 비밀번호는 PBKDF2-SHA256(`salt_hex:hash_hex`)만 저장
- 세션은 HMAC-SHA256 서명 토큰을 `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800` 쿠키로 발급하고 요청마다 D1 `users` 행에서 최신 `role` 을 확인
- `/api/admin/status`·`/api/admin/sources` 는 미인증 401·일반 사용자 403, 공개 `/api/health` 는 `{ status, turnstile_site_key }` 최소 정보만 반환

> **임베딩 공간 계약 (중요)**
> 배치와 질의는 반드시 같은 `EMBEDDING_SPACE` 를 사용해야 한다(차원과 임베딩 공간이 다르면 같은 Vectorize 인덱스에서 비교 불가).
> 현재 운영 설정은 `bge-m3-1024` — 배치·질의 모두 Workers AI `@cf/baai/bge-m3`(1024차원).
> Vectorize 인덱스 생성 시 `--dimensions` 를 `EMBEDDING_SPACE` 와 일치시키세요(현재 1024).

## 3. 디렉터리 구조

```
ai-vibe-news/
├── .github/workflows/crawl-and-build.yml   # cron 일 5회(KST 00:30·07·12·18·23) + workflow_dispatch, SHA 핀닝, pip-audit
├── db/schema.sql                           # D1 스키마: articles·articles_fts+3종 트리거·source_health·crawl_sources·crawler_runs·vote_ledger·users·user_bookmarks·인덱스
├── scripts/
│   ├── main.py                             # 파이프라인 엔트리 (--dry-run, --max-articles, --include-disabled)
│   ├── requirements.txt
│   ├── config/sources.yaml                 # 초기 시드 86개(활성 83 · YouTube 34) · D1 미사용/--dry-run 시 폴백 소스
│   ├── fetchers/                           # base · rss(YouTube RSS) · hn(Algolia) · hf(papers/models) · github(releases/trending)
│   ├── storage/d1_client.py                # D1 crawl_sources → 파이프라인 소스 변환(유튜브 RSS·params·시드)
│   ├── pipeline/
│   │   ├── circuit_breaker.py              # ⑦ 소스 격리(OPEN/HALF_OPEN/CLOSED)
│   │   ├── extractor.py                    # Agent 1: 본문 메모리 추출 + ⑤ 스니펫 교차 검증
│   │   ├── dedup_cluster.py                # Agent 2: URL 정규화 + 제목 Jaccard 클러스터링
│   │   ├── summarizer.py                   # Agent 3: Gemini→Groq→GitHub Models + Pydantic 검증
│   │   ├── scorer.py                       # 소스·신선도·반응·키워드·실용/과장 복합 점수
│   │   ├── embeddings.py                   # ③ 배치 임베딩 (bge-m3-1024)
│   │   └── publisher.py                    # D1/KV/Vectorize REST 클라이언트 + dry-run SQLite
│   ├── fixtures/dry_run_items.json         # dry-run 스모크 입력 13건(중복 클러스터 2쌍·프롬프트 인젝션·환각 스니펫 포함)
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

`--dry-run` 은 13개 픽스처(중복 클러스터 2쌍·프롬프트 인젝션·환각 스니펫 포함)로
수집→클러스터링(11개)→요약(모의 LLM)→Exact/Regex 스니펫 검증→점수→SQLite 적재→FTS5 검색→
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

# 3) Vectorize 인덱스 — 차원은 EMBEDDING_SPACE 와 일치! (현재 bge-m3-1024 → 1024)
npx wrangler vectorize create ai-vibe-news-vec --dimensions=1024 --metric=cosine

# 4) Pages 프로젝트
npx wrangler pages project create ai-vibe-news --production-branch main
```

`wrangler.toml.example` 을 `wrangler.toml` 로 복사해 바인딩(`DB`, `KV`, `VECTORIZE`, `AI`)과
`vars` 를 채운 뒤 배포합니다. 임베딩 관련 값은 현재 운영 설정과 맞춰
`EMBEDDING_SPACE = "bge-m3-1024"`, `VECTOR_DIM = "1024"` 로 둡니다:

```bash
cp wrangler.toml.example wrangler.toml   # ID/값 입력 (wrangler.toml 은 gitignore)
npx wrangler pages deploy public --project-name ai-vibe-news --branch main
```

Pages Functions Secrets / 공개 변수 (대시보드 또는 CLI):

```bash
# 세션 서명 키 — 32바이트 랜덤 hex (값은 화면/로그에 출력하지 말 것)
python3 -c "import secrets; print(secrets.token_hex(32))" | npx wrangler pages secret put AUTH_SESSION_SECRET --project-name ai-vibe-news
npx wrangler pages secret put TURNSTILE_SECRET --project-name ai-vibe-news
npx wrangler pages secret put VOTE_SALT --project-name ai-vibe-news
# 공개 변수(vars): TURNSTILE_SITE_KEY, EMBEDDING_SPACE=bge-m3-1024, VECTOR_DIM=1024, ENVIRONMENT=production
```

관리자 계정은 D1 `users` 에 `role = 'admin'` 으로 두고, 비밀번호는 `PBKDF2-HMAC-SHA256`
10,000회 + 16바이트 랜덤 솔트(32바이트 파생키)로 해시한 `salt_hex:hash_hex` 를
`password_hash` 에 저장합니다.

### 4.3 GitHub Secrets / Variables 등록 (현재 동작 기준)

저장소 `Settings → Secrets and variables → Actions`:

| 종류 | 이름 | 용도 |
| --- | --- | --- |
| Secret | `CLOUDFLARE_API_TOKEN` | D1 Edit · Workers KV Storage Edit · Vectorize Edit · Workers AI 실행 권한 토큰 |
| Secret | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 계정 ID |
| Secret | `D1_DATABASE_ID` | D1 database id |
| Secret | `KV_NAMESPACE_ID` | KV namespace id |
| Secret | `GEMINI_API_KEY` | Google AI Studio 무료 키 (요약 1차) |
| Secret | `GROQ_API_KEY` | Groq 무료 키 (요약 2차 폴백) |
| Variable | `VECTORIZE_INDEX` | `ai-vibe-news-vec` |
| Variable | `EMBEDDING_SPACE` / `VECTOR_DIM` | `bge-m3-1024` / `1024` |
| Variable | `GEMINI_MODEL` | `gemini-2.5-flash` |
| Variable | `GROQ_MODEL` | `openai/gpt-oss-120b` |
| Variable | `MAX_ARTICLES` | 회당 요약·적재 상한 (현재 `80`) |

> `AUTH_SESSION_SECRET`·`TURNSTILE_SECRET`·`VOTE_SALT`·`TURNSTILE_SITE_KEY` 는 Pages Functions 전용으로 Cloudflare Pages 프로젝트의 Variables and Secrets 에서 관리합니다(세션 서명·투표 봇 검증·투표 IP 해시에 사용).
> `GITHUB_TOKEN` 은 Actions 가 자동 제공하며 `permissions: models: read` 로 GitHub Models
> 3차 폴백(`openai/gpt-4o-mini`)에 사용됩니다(별도 등록 불필요).
> `MIN_PUBLISHED_DATE` 는 변수로 등록하지 않아도 워크플로 기본값 `2026-12-21`(KST)으로 동작하며, 이 날짜 이전 기사는 수집하지 않습니다.

### 4.4 배포 & 확인

1. 코드 변경은 `main` 브랜치에 push하고, Pages 는 `npx wrangler pages deploy public --project-name ai-vibe-news --branch main` 로 수동 배포합니다(현재 GitHub 저장소 자동 빌드 미연결).
2. GitHub Actions 에서 `crawl-and-build` 를 `Run workflow` (또는 다음 cron 대기).
3. 확인:
   - `https://ai-vibe-news.pages.dev/` — 오늘의 뉴스(9종 카테고리·달력 팝오버·정렬)
   - `https://ai-vibe-news.pages.dev/#/bookmarks` — 북마크(카테고리·날짜·정렬 필터)
   - `https://ai-vibe-news.pages.dev/api/health` — 공개 최소 상태 `{ status, turnstile_site_key }`
   - `https://ai-vibe-news.pages.dev/api/news?limit=5`
   - `https://ai-vibe-news.pages.dev/api/dates`
   - `https://ai-vibe-news.pages.dev/api/search?q=무료+우분투`
   - `https://ai-vibe-news.pages.dev/api/auth/me` — 로그인 상태
   - 관리자: 우측 상단 `로그인` → `role='admin'` 계정으로 로그인하면 상단 **`상태`** 탭 표시 → `#/admin`(또는 `#/status`)

## 5. API 한눈에 보기

### 피드 · 날짜 · 검색

- **`GET /api/news`** — 피드 조회 (기본 정렬 `latest`, 필터 없는 첫 페이지는 KV 핫캐시, `date` 는 KST 하루 범위)
  - 쿼리: `date=YYYY-MM-DD` · `category=` · `sort=latest|trending|score` · `cursor=` · `limit=`(기본 40, 최대 100) · `tag=` · `source=` · `tier=`
  - 카테고리 9종: `llm`·`opensource`·`coding`·`agent`·`infra`·`local`·`security`·`cases`·`youtube`
  - `sort=trending` 은 투표수·점수 순
- **`GET /api/dates`** (`/api/news?dates=1`) — KST 날짜별·카테고리별 기사 건수 인덱스 (달력 팝오버용, KV `dates_index` 우선·D1 폴백)
- **`GET /api/search?q=&category=&from=&to=&limit=`** — FTS5 + Vectorize 하이브리드 RRF 검색 (limit 최대 30, 기본 20)

### 투표 · 상태

- **`POST /api/vote`** — `{article_id, turnstile_token}` · Turnstile 필수, IP 해시 원장 중복 방지 · 응답 `{ ok, article_id, votes, already_voted }`
- **`GET /api/health`** — **공개 최소 상태** `{ status: "ok", turnstile_site_key }` — 소스 오류·배치 상세 비노출

### 인증

- **`POST /api/auth/register`** — `{ email, password }` 회원가입(`role='user'`, 비밀번호 6자 이상, 중복 409) + 즉시 세션 쿠키
- **`POST /api/auth/login`** — `{ email, password }` 검증 후 세션 쿠키 발급 + `{ user: { id, email, role } }`
- **`POST /api/auth/logout`** — 세션 쿠키 만료 (`Max-Age=0`)
- **`GET /api/auth/me`** — `{ authenticated, user }` 현재 로그인 상태

### 북마크

- **`GET /api/bookmarks`** — 로그인 필수(미인증 401) · 내 북마크 `article_ids` + 기사 카드 `items`
- **`POST /api/bookmarks`** — 로그인 필수 · `{ article_id }` 단건 또는 `{ article_ids: [...] }` 일괄 병합(`INSERT OR IGNORE`, 최대 500개)
- **`DELETE /api/bookmarks`** — 로그인 필수 · `{ article_id }` 삭제

### 관리자 (전용)

- **`GET /api/admin/status`** — **관리자 전용**(미인증 401, 일반 사용자 403) · 소스별 Circuit 상태·마지막 배치·KV 메타·기사 수 요약 + `crawl_sources` 메타(`category_hint`·`source_type`·`url`·`enabled`·`keyword_filter`·`tier`·`lang`·`notes`)
- **`GET /api/admin/sources`** — **관리자 전용** · `crawl_sources` 전체 + `source_health` 조인 결과
- **`POST /api/admin/sources`** — **관리자 전용** · 새 소스 추가. `source_type='youtube'` 또는 `@핸들`/youtube.com URL이면 채널 페이지에서 `channel_id`를 추출해 `https://www.youtube.com/feeds/videos.xml?channel_id=UC…`로 저장하고 응답에 `channel_id`·`rss_url` 반환
- **`PATCH /api/admin/sources`** — **관리자 전용** · `id` 기준 `name`·`url`·`source_type`·`category_hint`·`tier`·`lang`·`enabled`·`keyword_filter`(문자열 배열)·`notes` 수정(유튜브 URL/핸들 변경 시 재해석)
- **`DELETE /api/admin/sources?id=…`** — **관리자 전용** · `crawl_sources` 및 `source_health` 에서 삭제

**세션 쿠키**: `aivn_session=<payload>.<HMAC-SHA256>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800` (7일).
**레이트 리밋**(`_middleware.js`, Cache API IP 버킷): `/api/vote` 10/60초, `/api/auth/login` 20/60초, `/api/auth/register` 10/300초, `/api/bookmarks` 120/60초, `/api/search` 60/60초, `/api/admin/sources` 120/60초.

## 6. 보안 설계 요약

- **비밀번호·세션**: 비밀번호는 Web Crypto PBKDF2-SHA256 **10,000회**(Workers CPU 10ms 예산) + 16바이트 랜덤 솔트, `salt_hex:hash_hex` 형식으로만 저장한다. 세션은 `AUTH_SESSION_SECRET` 으로 서명한 HMAC-SHA256 토큰(7일 만료)을 `HttpOnly; Secure; SameSite=Lax` 쿠키로 발급하며, 요청마다 D1 `users` 최신 행으로 계정 존재·`role` 을 확인한다. 로그인 실패 메시지는 이메일/비밀번호 구분 없이 동일하다.
- **권한**: `role = 'admin'` 만 `/api/admin/status`·`/api/admin/sources` 200. 프론트에서도 관리자 로그인일 때만 상단 `상태` 탭을 노출하고 `#/status`·`#/admin` 을 허용하며, 그 외에는 즉시 `#/feed` 로 보낸다(서버 검증이 기준).
- **북마크 격리**: 모든 `/api/bookmarks` 쿼리는 세션 `user.id` 로 한정하며, `POST` 는 실제 `articles` 테이블에 존재하는 ID 만 저장한다.
- **XSS**: 프론트 전 코드가 `document.createElement` + `textContent` 만 사용, `innerHTML` 금지.
  링크는 `safeHttpsUrl()` 로 `https:` 스킴만 허용(원문 보기·태그 검색 등). CSP 는 `public/_headers` 에서 강제(`default-src 'self'`).
- **SQL Injection**: Functions·Python 모두 Prepared Statement(`.bind(...)`, `?`)만 사용한다.
- **프롬프트 인젝션**: 기사 본문을 `<article_content>` XML 샌드박스로 격리하고 태그 탈출·제로폭 문자 제거,
  System Instruction 우선. (dry-run 픽스처에 실제 인젝션 문자열로 검증)
- **Slopsquatting**: 파이프라인이 추출한 CLI·패키지·URL 스니펫은 원문 Exact/Regex 교차 검증 통과분만 저장한다(화면 미표시).
- **봇·어뷰징**: Turnstile 봇 검증(유용해요) + Cache API 기반 IP 레이트 리밋(로그인·회원가입·북마크·검색·관리자 소스).
- **비밀값**: 저장소에 키 없음. `.env`, `wrangler.toml`, `scripts/state/*.json` 은 gitignore.
  `AUTH_SESSION_SECRET`·`CLOUDFLARE_API_TOKEN` 등은 Cloudflare Pages Secret / GitHub Secrets 에서만 관리한다.

상세 설계·트러블슈팅은 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 를 참고하세요.

## 7. 라이선스 / 운영 메모

- 개인 프로젝트용. 수집은 공식 RSS/API 만 사용하며 원문 본문은 저장하지 않습니다(요약 + 원문 링크만 제공).
- 각 소스의 robots.txt·이용약관을 존중하고 `User-Agent` 를 명시합니다.
- 무료 티어 한도(D1 5GB, KV 쓰기 1,000/일, Workers AI 10,000 Neurons/일 등)를 넘지 않도록
  위 설계 원칙을 유지하세요.
