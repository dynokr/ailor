# Ailor 독립 개발 — 인계 문서

theus(sfcmo)에 내장돼 있던 dev-comment/QA 도구를 **독립 제품 Ailor**로 떼어내는 작업.
백엔드(`server/app.py`)는 이미 자립·실행 검증됨. 남은 건 **프론트 위젯의 독립화 + 데모 호스트 + 드롭인화**.

## 현재 상태 (2026-06-26 갱신)
- ✅ `server/app.py` — 자립 FastAPI + 자체 SQLite. 코멘트 CRUD·export·screenshot·similar·재앵커 + QA 배치(create/list/claim/patch/verify/next/summary/export/address). 스모크 통과(:8400).
- ✅ `widget/CommentLayer.tsx` + `.css` + **`ailor-api.ts`** — theus 의존 제거. props 화: `apiBase`/`project`/`route`/`onNavigate`. `createApi(apiBase, project)`로 백엔드 분리. react-router 디커플(라우터 없으면 history 패치 자체 추적, 있으면 route/onNavigate 주입).
- ✅ **`app/` 데모 호스트** — Vite+React, 인터랙션 3페이지(대시보드/폼/갤러리) + `AilorMount`로 위젯 통합. `./scripts/dev.sh`로 백엔드+데모 동시 실행. 전체 루프(핀→앵커→QA 배치) 브라우저 검증 완료.
- ⬜ 남음: 드롭인 번들(스크립트 1줄), project 멀티화 심화, 스크린샷 캡처(html2canvas).

## 위젯 독립화 TODO (핵심)
1. **API 베이스 주입** — 지금 `fetch('/api/...')` 상대경로. theus는 Vite 프록시로 됐지만 독립앱은 안 됨.
   → `CommentLayer`에 `apiBase` prop(또는 context) 추가: `fetch(apiBase + '/api/...')`. 기본 `http://127.0.0.1:8400`.
   → theus의 `web/src/lib/api.ts`에서 comment/QA 메서드만 추려 `widget/ailor-api.ts`로 분리(현재 위젯은 `../lib/api` import 중 → 이 파일로 교체).
2. **react-router 디커플** — `useLocation`/`useNavigate` 사용 중. 두 가지 선택:
   - (a) react-router를 peer dep로 두고 그대로, 또는
   - (b) `route`를 `window.location.pathname`으로 읽고 네비게이션은 주입 콜백(`onNavigate`)으로 → 라우터 무관 드롭인.
   드롭인 목표면 (b) 권장.
3. **드롭인 패키징** — 어떤 dev 앱에든 끼우는 두 경로:
   - npm 컴포넌트(`<CommentLayer apiBase=... project=... />`) — React 앱용.
   - **프레임워크 무관 스크립트**(바닐라 번들 `ailor.js` + 한 줄 `<script>`) — React 아닌 앱도 오버레이. (위젯을 React로 자체 마운트하는 IIFE 번들)
4. **project 식별자** — 멀티프로젝트 대비. 위젯이 `project` prop을 모든 API 호출에 전달(서버는 이미 `project` 컬럼 지원).

## 데모 호스트 (개발·검증용)
- `app/` 에 작은 Vite+React 데모(샘플 화면 몇 개 + 라우트) 만들고 `<CommentLayer apiBase="http://127.0.0.1:8400" project="demo" />` 마운트.
- 이걸로 핀 찍기/QA 루프 전부 독립 검증.

## 데이터 모델 (server/app.py)
- **DevComment**: id, parent_id, project, route, anchor_selector/id, component_hint, ancestor_hints[], anchor_label/tag, rel_x/y, vp_x/y, author, body, resolved, **status**(open|addressed|verified|failed|reopened), dev_note, batch_id, kind, priority, fix_evidence{changed_files,rationale}, element_rect, area_rect, screenshot.
- **QABatch**: id, project, title, **status**(requested|processing|in_review|done), summary, claimed_by, requested_at, processed_at.

## API 한눈에
- 코멘트: `GET/POST /api/comments` · `PATCH/DELETE /api/comments/{id}` · `GET /api/comments/export` · `/api/comments/{id}/screenshot` · `/api/comments/similar`
- QA: `POST /api/qa/batches` · `GET /api/qa/batches[/{id}]` · `/api/qa/pending` · `POST .../claim` · `PATCH .../{id}` · `POST .../{id}/verify` · `POST /api/comments/{id}/address` · `GET /api/qa/next` · `/api/qa/summary` · `/api/qa/batches/{id}/export`

## AI 협업 루프 (이 도구의 존재 이유)
1. 사람: 화면에 핀 코멘트 → "일괄 개선 요청"(배치 생성, requested).
2. AI: `claim` → `GET /api/qa/next` 로 한 건씩 받음 → `export`/anchor로 코드 위치 grep → 수정 → `address`(증빙).
3. 사람: QA 창에서 통과/반려. 반려=reopened(주황)→다음 배치에 재포함.

## 우선순위 (다음 채팅에서)
1. 위젯 독립화(API 베이스 주입 + 라우터 디커플) + ailor-api.ts 분리.
2. 데모 호스트 앱 + 한 화면에서 전체 루프 검증.
3. 드롭인 번들(스크립트 1줄)로 임의 앱 오버레이.
4. (후속) 스크린샷 캡처(html2canvas), 스콥 가중 권장량, GitHub 이슈 export, 인증/멀티유저(원격 배포 시).

## 참고 원본 (theus/sfcmo)
- 위젯 출처: `/Users/dynomac/Desktop/sfcmo/web/src/components/CommentLayer.tsx` (+css)
- API 클라이언트 출처: `/Users/dynomac/Desktop/sfcmo/web/src/lib/api.ts` (comment/QA 메서드·타입)
- 백엔드 출처: `/Users/dynomac/Desktop/sfcmo/api/main.py` (comments+QA 라우트), `models.py`(DevComment/QABatch)
- 메모리: `dev-comment-layer` (전체 설계·코덱스 리뷰 반영 이력)
