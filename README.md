# ⚡ ai-vibe-news v3.1 Hardened

**월 유지비 0원(Always Free) 풀스택 AI·바이브 코딩 데일리 뉴스 큐레이션 플랫폼**

GitHub Actions 가 하루 4회(KST 07·12·18·23시) 30+ 공식 API/RSS 소스를 수집해
한국어 3줄 요약·실용/과장 지수·CLI/코드 스니펫을 만들고, Cloudflare 의 엣지 스택
(Pages Functions · D1 · KV · Vectorize · Workers AI · R2) 으로 **Git 커밋 없이 직접 적재**한다.

```
GitHub (코드 전용) ──► Cloudflare Pages (SPA/PWA + Functions API)
GitHub Actions (크롤링 · 4단 에이전트 · 임베딩 · Web Push) ──► Cloudflare D1 + Vectorize + KV + R2
```

---

## 1. 핵심 기능

| 기능 | 설명 |
| --- | --- |
| 📰 **오늘의 뉴스** | 크롤링 기사 중심 메인 화면 — 상단 필터 딱 2줄(카테고리 1줄 가로 스와이프 밑줄 탭 8종: LLM·신규모델 / 오픈소스·논문 / 코딩도구·IDE / 에이전트·MCP / 인프라·호스팅 / 로컬AI·하드웨어 / 보안·규제 / 활용·사례 + 전체, 날짜 드롭다운(오늘·어제·지난 날짜·전체, KST) × 정렬(최신순·인기순)), 첫 페이지 40건(최대 100) + 커서 무한 스크롤, 날짜별·카테고리별 건수 표시 |
| 🔎 **하이브리드 검색** | D1 FTS5(BM25) top15 + Vectorize 시맨틱 top15 → RRF 병합 |
| 💬 **RAG 뉴스 챗** | 기사 Top 5 를 근거로 Gemini 2.5 Flash 답변을 SSE 스트리밍으로 인용 |
| 🧭 **주간 기술 레이더** | 도입 추천/테스트 추천/관망 4분면 + 전주 대비 delta(상승/하락/신규) + 주간 다이제스트 |
| 🔔 **Web Push · 텔레그램** | VAPID Web Push(아침 Top 5 + 속보), 90점+ 속보·크롤러 장애 텔레그램 경보 |
| 🧩 **과장(Hype) 필터** | 실용 지수(1~10) vs 과장 지수(1~10), 무료/무료 티어/유료 배지, 난이도 배지 |
| 🛠 **원클릭 스니펫** | 본문에서 검증된 CLI 명령·패키지·GitHub 저장소·MCP 설정 JSON 복사 |
| 🔖 **북마크 & 내 메모** | 로그인 없이 localStorage + JSON 내보내기/가져오기 |

## 2. v3.1 프로덕션 하드닝 7가지 (코드 반영 위치)

| # | 하드닝 포인트 | 구현 |
| --- | --- | --- |
| ① | **Functions CPU 10ms 방어** | Web Push 암호화·발송은 `scripts/pipeline/push_notify.py`(Actions, pywebpush). RRF 는 top15+top15 경량 병합(`functions/api/_lib/rrf.js`). RAG 챗봇은 SSE 패스스루(`functions/api/chat.js`) |
| ② | **KV 일 4회 배치 핫캐시 전용** | KV 쓰기는 `publisher.write_hot_cache()` 4키 × 4회 = 16회/일. Rate Limit 은 WAF 무료 규칙 + `caches.default` IP 버킷(`_lib/rate_limit.js`) |
| ③ | **Workers AI Neurons 보존** | 배치 임베딩은 Gemini `text-embedding-004`(`pipeline/embeddings.py`), 실시간 질의만 Workers AI `bge-m3` 경로(`_lib/embed.js`) — 아래 "임베딩 공간 계약" 참고 |
| ④ | **D1 Write Lock / 팽창 방지** | 조회수 DB 쓰기 없음. FTS5 `AFTER INSERT/UPDATE/DELETE` 3종 트리거(`db/schema.sql`). 90일 콜드 티어링 R2 아카이브(`pipeline/cold_tier.py`) |
| ⑤ | **AI Slopsquatting 방어** | LLM/규칙 추출 스니펫 전부 원문 Exact/Regex 교차 검증 통과분만 노출(`pipeline/extractor.py`) |
| ⑥ | **Git 코드/데이터 분리** | 수집 결과는 Cloudflare REST API 로 직접 적재. `concurrency` 그룹 락 + `INSERT OR IGNORE`(url_hash) 멱등성 |
| ⑦ | **크롤링 Circuit Breaker** | `asyncio` 병렬 + 소스별 8s 타임아웃 + `source_health` 3회 연속 실패 시 `OPEN` 격리 + 텔레그램 경보(`pipeline/circuit_breaker.py`) |

> **임베딩 공간 계약 (중요)**
> v3.1 문서의 "배치 = Gemini `text-embedding-004`(768차원), 질의 = Workers AI `bge-m3`(1024차원)" 조합은
> 두 모델의 **차원과 임베딩 공간이 모두 달라** 같은 Vectorize 인덱스에서 비교할 수 없습니다.
> 그래서 `EMBEDDING_SPACE` 하나로 배치·질의를 같은 공간에 묶었습니다.
> - `gemini-768` (기본): 배치·질의 모두 Gemini `text-embedding-004`(768d). Workers AI Neurons **0 소모**.
> - `bge-m3-1024`: 배치·질의 모두 Workers AI `@cf/baai/bge-m3`(1024d). 질의는 `env.AI.run`, 배치는 REST.
>
> Vectorize 인덱스 생성 시 `--dimensions` 를 `EMBEDDING_SPACE` 와 일치시키세요(기본 768).

## 3. 디렉터리 구조

```
ai-vibe-news/
├── .github/workflows/crawl-and-build.yml   # cron 일 4회 + workflow_dispatch, SHA 핀닝, pip-audit
├── db/schema.sql                           # D1 스키마 + FTS5 + 3종 트리거 + 인덱스
├── scripts/
│   ├── main.py                             # 파이프라인 엔트리 (--dry-run)
│   ├── requirements.txt
│   ├── config/sources.yaml                 # 30+ 공식 API/RSS/Atom 소스
│   ├── fetchers/                           # base · rss · hn(Algolia) · hf · github
│   ├── pipeline/
│   │   ├── circuit_breaker.py              # ⑦ 소스 격리(OPEN/HALF_OPEN/CLOSED)
│   │   ├── extractor.py                    # Agent 1: 본문 메모리 추출 + ⑤ 스니펫 교차 검증
│   │   ├── dedup_cluster.py                # Agent 2: URL 정규화 + 제목 Jaccard 클러스터링
│   │   ├── summarizer.py                   # Agent 3: Gemini→Groq→GitHub Models + Pydantic 검증
│   │   ├── scorer.py                       # 소스·신선도·반응·키워드·실용/과장 복합 점수
│   │   ├── embeddings.py                   # ③ 배치 임베딩 (Gemini text-embedding-004)
│   │   ├── radar.py                        # Agent 4: 주간 기술 레이더 + 다이제스트
│   │   ├── publisher.py                    # D1/KV/Vectorize REST 클라이언트 + dry-run SQLite
│   │   ├── cold_tier.py                    # ④ 90일 → R2 아카이브 후 D1/Vectorize 정리
│   │   ├── push_notify.py                  # ① pywebpush 발송 (Actions 전담)
│   │   └── notifier.py                     # 텔레그램 속보/장애 경보
│   ├── fixtures/dry_run_items.json         # dry-run 스모크 입력(중복·인젝션·환각 스니펫 포함)
│   └── state/.gitkeep                      # etags.json 로컬 캐시 위치(gitignore)
├── functions/api/
│   ├── _middleware.js                      # ② Cache API 레이트 리밋 + 보안 헤더
│   ├── _lib/{http,serialize,rate_limit,embed,rrf,retrieval}.js
│   ├── news.js  search.js  chat.js  vote.js  radar.js  push.js  health.js
├── public/
│   ├── index.html  _headers  manifest.json  sw.js
│   ├── css/style.css                       # 반응형 다크/라이트
│   ├── js/{app,api,bookmarks,audio,chat,push}.js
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
레이더 생성→KV 핫캐시(Noop)까지 전 단계를 실행하고 JSON 리포트를 출력합니다.

```bash
# 스키마 단독 검증 (Python 내장 sqlite3, FTS5 3종 트리거 동작 확인)
python3 - <<'PY'
import sqlite3
con = sqlite3.connect(":memory:")
con.executescript(open("db/schema.sql", encoding="utf-8").read())
print("schema ok:", [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='trigger'")])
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

# 3) Vectorize 인덱스 — 차원은 EMBEDDING_SPACE 와 일치!
#    gemini-768(기본) → 768 / bge-m3-1024 → 1024
npx wrangler vectorize create vibe-news-vec --dimensions=768 --metric=cosine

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
npx wrangler pages deploy public --project-name ai-vibe-news
# 또는 대시보드에서 GitHub 저장소(devsunset/ai-vibe-news)를 연결해 push 시 자동 배포
```

Functions Secrets 등록 (대시보드 또는 CLI):

```bash
npx wrangler pages secret put GEMINI_API_KEY --project-name ai-vibe-news
npx wrangler pages secret put TURNSTILE_SECRET --project-name ai-vibe-news
npx wrangler pages secret put VOTE_SALT --project-name ai-vibe-news
npx wrangler pages secret put VAPID_PUBLIC_KEY --project-name ai-vibe-news
# TURNSTILE_SITE_KEY 는 wrangler.toml [vars] 에 공개값으로 설정
```

### 4.3 GitHub Secrets / Variables 등록

저장소 `Settings → Secrets and variables → Actions`:

| 종류 | 이름 | 용도 |
| --- | --- | --- |
| Secret | `CLOUDFLARE_API_TOKEN` | D1 Edit · KV Storage Edit · Vectorize Edit · R2 Edit 권한 토큰 |
| Secret | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 계정 ID |
| Secret | `D1_DATABASE_ID` | D1 database id |
| Secret | `KV_NAMESPACE_ID` | KV namespace id |
| Secret | `GEMINI_API_KEY` | Google AI Studio 무료 키 (요약 + 임베딩 + RAG 챗) |
| Secret | `GROQ_API_KEY` | (권장) 1차 폴백 |
| Secret | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | (선택) 속보·장애 경보 |
| Secret | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Web Push (`npx web-push generate-vapid-keys` 로 생성) |
| Secret | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | 콜드 티어링 R2 업로드 |
| Variable | `VECTORIZE_INDEX` | 기본 `vibe-news-vec` |
| Variable | `EMBEDDING_SPACE` / `VECTOR_DIM` | 기본 `gemini-768` / `768` |
| Variable | `VAPID_SUBJECT` | `mailto:devsunset@gmail.com` |

> `GITHUB_TOKEN` 은 Actions 가 자동 제공하며 `permissions: models: read` 로 GitHub Models
> 2차 폴백에 사용됩니다(별도 등록 불필요).

### 4.4 배포 & 확인

1. `main` 브랜치에 push → Cloudflare Pages 가 `public/` + `functions/` 배포.
2. GitHub Actions 에서 `crawl-and-build` 를 `Run workflow` (또는 07시 첫 cron 대기).
3. 확인:
   - `https://ai-vibe-news.pages.dev/` — 오늘의 뉴스 / 주요 뉴스 5선
   - `https://ai-vibe-news.pages.dev/api/health` — 소스별 회로 상태
   - `https://ai-vibe-news.pages.dev/api/news?limit=5`
   - `https://ai-vibe-news.pages.dev/api/search?q=무료+우분투`
   - `https://ai-vibe-news.pages.dev/api/radar`

## 5. API 한눈에 보기

| 메서드 | 경로 | 설명 |
| --- | --- | --- |
| GET | `/api/news?category=&sort=latest\|score\|trending&cursor=&limit=&tag=&source=&tier=` | 피드(기본 정렬 `latest`, 필터 없는 첫 페이지는 KV 핫캐시) |
| GET | `/api/search?q=&category=&from=&to=&limit=` | FTS5 + Vectorize 하이브리드 RRF 검색 |
| POST | `/api/chat` | `{question, history?}` → SSE(`event: sources` → Gemini 패스스루 → `event: done`) |
| POST | `/api/vote` | `{article_id, turnstile_token}` — Turnstile 필수, IP 해시 원장 중복 방지 |
| GET | `/api/radar?week=YYYY-Www` | 주간 기술 레이더 + 다이제스트 (KV 핫캐시 우선) |
| GET/POST/DELETE | `/api/push` | VAPID 공개키 조회 / 구독 저장 / 구독 해제 (발송은 Actions) |
| GET | `/api/health` | 소스별 Circuit 상태 · 마지막 실행 · 기사 수 · Turnstile 공개키 |

## 6. 보안 설계 요약

- **XSS**: 프론트 전 코드가 `document.createElement` + `textContent` 만 사용, `innerHTML` 금지.
  링크는 `safeHttpsUrl()` 로 `https:` 스킴만 허용. CSP 는 `public/_headers` 에서 강제(`default-src 'self'`).
- **SQL Injection**: Functions·Python 모두 100% Prepared Statement(`.bind(...)`, `?`).
- **프롬프트 인젝션**: 기사 본문을 `<article_content>` XML 샌드박스로 격리하고 태그 탈출·제로폭 문자 제거,
  System Instruction 우선. (dry-run 픽스처에 실제 인젝션 문자열로 검증)
- **Slopsquatting**: 모든 CLI/패키지/URL 스니펫을 원문 Exact/Regex 교차 검증 통과분만 노출.
- **봇·어뷰징**: WAF 무료 규칙 5개 + Turnstile + Cache API 기반 IP 레이트 리밋.
- **비밀값**: 저장소에 키 없음. `.env`, `wrangler.toml`, `scripts/state/*.json` 은 gitignore.

상세 설계·WAF 규칙·트러블슈팅은 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 를 참고하세요.

## 7. 라이선스 / 운영 메모

- 개인 프로젝트용. 수집은 공식 RSS/API 만 사용하며 원문 본문은 저장하지 않습니다(요약 + 원문 링크만 제공).
- 각 소스의 robots.txt·이용약관을 존중하고 `User-Agent` 를 명시합니다.
- 무료 티어 한도(D1 5GB, KV 쓰기 1,000/일, Workers AI 10,000 Neurons/일 등)를 넘지 않도록
  v3.1 하드닝 규칙을 유지하세요.
