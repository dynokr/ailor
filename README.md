# Ailor

> 실행 중인 웹앱 위에 **핀 코멘트**를 찍고 **빨간펜으로 그림**(화살표·O·X·곡선)을 그리면,
> AI 에이전트(Claude Code·Codex 등)가 그 위치·요소·의도를 읽어 **정확한 코드로 고치고**,
> 사람이 **통과/반려**로 검수하는 QA·디자인 피드백 루프.

말로 "여기 이렇게 바꿔줘"를 화면에 직접 찍으면 → 코드가 바뀐다. 핵심 목표는 **코멘트 → 동작하는 올바른 코드까지의 시간 최소화 + 첫 시도 성공률**.

---

## 빠른 시작

```bash
./scripts/dev.sh        # 백엔드(:8400) + 데모 호스트(:5173) 동시 기동
```
최초 실행 시 자동으로 ① `server/.venv` + `requirements.txt` ② `playwright install chromium`(검증용 헤드리스 브라우저) ③ `app/` npm 설치 → `server/.venv/.deps-ready` 표식 생성(이후 스킵).
요구사항: **Python 3.10+ · Node 18+**.

- 데모: 위 명령으로 **내 PC에서 띄운 뒤** 브라우저에서 `http://localhost:5173` 열기 — 대시보드 / 폼·입력 / 갤러리·장바구니 3페이지 (공개 주소가 아니라 각자 로컬에서만 열린다)
- 우하단 **💬 버튼** → 코멘트 모드 ON → 화면 클릭=핀, 드래그=영역, 빨간펜=그림, "일괄 개선 요청"=QA 배치

---

## 동작 원리 (엔진)

코멘트 한 건이 코드가 되기까지 — **Ground → Lane → Verify**:

1. **Ground (증거 수집)** · `server/evidence.py`
   클릭 위치를 React fiber `_debugSource`로 **정확한 `file:line`**에 앵커링하고, 그 요소의 소스 스니펫·기하·스타일·매칭 CSS·그림(방향/곡선 samples/X 타깃)을 **관찰 사실만** 구조화한다. *정답을 아는 분기·하드코딩 0.*

2. **Skillset (정석 레시피)** · `server/skills.py`
   "호버하면 자라기", "담기→장바구니 비행", "X 표시 삭제" 같은 표준 UI 인터랙션 **25+종**을 `must`/`forbid` 규칙으로 보유. 코멘트가 매칭되면 그 레시피가 즉흥 구현을 막는다. (예: 막대 자라기 = `scaleY + transform-origin:bottom`, `translateY` **금지**.)

3. **Lane (라우트별 병렬 패킷)** · `server/lanes.py`
   같은 라우트의 코멘트들을 묶어, 각 코멘트를 **짧은 구현 계약 + 매칭 스킬 + 그림 의도**로 정규화한 패킷을 만든다. 라우트=병렬 단위 → 충돌 없이 동시 수정.
   빨간펜 그림 경로는 `[along, perp]`(진행도·수직이탈) 좌표로 주고, **정확한 투영 공식**까지 계약에 박는다: `P(t) = 출발 + along·V + perp·rot90(V)` (`V`=도착−출발 런타임 측정).

4. **Verify (정직한 검증)** · `server/verify2.py`·`verifier.py`
   삭제=형제수 델타, 모션=실제 움직임, 스타일=속성 변화 등 **불변식**으로 확인. 동적/그림 티켓은 Playwright로 실제 트리거를 돌려 "코드엔 있으나 화면엔 안 보임"을 사람 검수 전에 차단.

최종 단계는 항상 **사람의 통과/반려** — AI는 첫 시도를 정확히 잡고, 판단은 사람이 한다.

---

## 내 Claude Code 환경에 연동

이 레포 자체가 **에이전트 작업장**이다. Claude Code로 이 폴더를 열면:

1. 브라우저(데모 또는 내 사이트)에서 코멘트를 찍고 **"일괄 개선 요청"** → QA 배치 생성.
2. Claude Code가 큐를 읽어 구현:
   - `POST /api/qa/batches/{id}/lanes` → 라우트별 **레인 패킷**(증거+스킬+계약) 수령
   - 라우트마다 서브에이전트가 **패킷만 보고** 해당 `page.tsx` + `*.lane.css`를 수정 (탐색·추측 금지)
   - `POST /api/comments/{id}/address` 로 바꾼 파일·근거 **증빙** 제출 → 상태 `addressed`
3. 브라우저로 돌아가 **통과/반려**. 반려 사유는 다음 시도 패킷에 반영된다.

작업 큐를 직접 읽는 엔드포인트:
- `GET /api/comments/export` — 라우트별 마크다운(컴포넌트/라벨/셀렉터)
- `GET /api/qa/next` — 점유한 배치의 다음 한 건(우선순위 순) + writeback 계약

`.mcp.json` 에 **Figma Dev Mode MCP**(`127.0.0.1:3845`)가 연결돼 있어, 디자인 원본 대조가 필요할 때 쓴다(선택).

---

## 내 Codex 환경에 연동

엔진은 **에이전트 중립**이다 — 백엔드는 평범한 로컬 HTTP API + 파일 편집이라, 셸 실행과 파일 수정이 되는 코딩 에이전트면 무엇이든 똑같이 루프를 돈다. **OpenAI Codex CLI**(또는 `codex` 플러그인)로도 동일하게:

1. Codex로 이 레포(또는 `AILOR_PROJECT_ROOT`로 가리킨 내 프로젝트)를 연다.
2. Claude Code와 **같은 큐 엔드포인트**를 읽는다:
   - `POST /api/qa/batches/{id}/lanes` → 레인 패킷(증거+스킬+계약)
   - `GET /api/comments/export` · `GET /api/qa/next` → 처리할 코멘트
3. 패킷대로 파일을 수정하고 `POST /api/comments/{id}/address` 로 증빙 제출 → 사람 통과/반려.

**교차검증 패턴(권장)**: 한쪽이 구현하고 다른 쪽이 리뷰 — 예) Claude Code가 레인을 구현하고 Codex가 동시 리뷰(`/codex` rescue)로 교차 점검, 또는 그 반대. 두 에이전트가 같은 API·같은 패킷을 보므로 결과가 호환된다.

> 같은 `project` 식별자만 공유하면 어떤 에이전트로 작업하든 코멘트·배치 상태가 한 DB(`server/ailor.db`)에서 이어진다.

---

## 내가 개발 중인 사이트에 붙이기

Ailor는 **드롭인**이다. 위젯(프런트) + 백엔드(엔진) 두 갈래만 내 프로젝트로 향하게 하면 된다.

### 1) 위젯 마운트 (프런트)
`widget/`을 내 앱으로 가져와 마운트 — `app/src/AilorMount.tsx` 가 참고 예시:
```tsx
import CommentLayer from '@widget/CommentLayer'   // 또는 복사한 경로
<CommentLayer
  apiBase="http://127.0.0.1:8400"  // Ailor 백엔드
  project="my-site"                 // 프로젝트 식별자(코멘트 네임스페이스)
  route={location.pathname}         // react-router면 현재 경로 주입
  onNavigate={(to) => navigate(to)} // 라우터 연동(없으면 생략 — 자체 history 패치)
/>
```
> ⚠️ **반드시 dev 빌드에서** 실행해야 한다. 코멘트→`file:line` 매핑은 fiber `_debugSource`에 의존하고, 이는 `@vitejs/plugin-react`(또는 jsx-dev-runtime)가 dev에서만 주입한다. 프로덕션 빌드에선 위치 매핑이 흐려진다.

### 2) 백엔드를 내 프로젝트로 조준 (엔진)
백엔드는 환경변수로 **소스 읽기·수정 대상**과 **검증 URL**을 가리킨다:
```bash
cd server
AILOR_PROJECT_ROOT=/path/to/my-project \  # 소스/AST 편집을 허용할 루트
AILOR_APP_SUBDIR=apps/web \               # 그 아래 프런트 폴더(src가 루트 직하면 "")
AILOR_VERIFY_URL=http://localhost:3000 \  # 내 사이트 dev 서버(검증이 띄울 주소)
./.venv/bin/uvicorn app:app --reload --port 8400
# 소스 디렉터리 = <AILOR_PROJECT_ROOT>/<AILOR_APP_SUBDIR>/src
```
| 환경변수 | 기본값 | 의미 |
|---|---|---|
| `AILOR_PROJECT_ROOT` | 이 레포 | 소스 읽기·AST 편집을 허용할 루트(이 밖은 차단) |
| `AILOR_APP_SUBDIR` | `app` | 루트 아래 프런트 앱 폴더. `src`가 루트 직하면 `""` |
| `AILOR_VERIFY_URL` | `http://localhost:5173` | Playwright 검증이 띄우는 사이트 주소 |
| `AILOR_VERIFY_HEADLESS` | `1` | `0`이면 검증 브라우저를 띄워서 본다 |

그다음 Claude Code로 **내 프로젝트 폴더**를 열고 위 백엔드를 띄운 채 코멘트를 찍으면, 에이전트가 내 코드의 정확한 파일을 고친다. (결정적 AST 경로 `/apply-fallback`을 쓰려면 대상 앱에 `ts-morph`가 설치돼 있어야 한다 — 일반 에이전트 편집 경로에는 불필요.)

---

## 상태 보존 / 리셋

- 작업 상태(코멘트·배치·검증)는 `server/ailor.db`(SQLite) 한 파일. 폴더 복사 시 따라오고, 빈 DB면 첫 부팅에 테이블 자동 생성(`.gitignore` 대상이라 git엔 안 올라감).
- 데모를 개선 전으로 되돌리기:
  ```bash
  ./scripts/reset-demo.sh            # 데모 3페이지를 baseline 복원 + lane CSS 비움
  ./scripts/reset-demo.sh --comments # + 코멘트/배치까지 비워 깨끗한 큐로 시작
  ```

---

## 구조

```
Ailor/
├── server/              # FastAPI 백엔드 + 엔진 (자체 SQLite)
│   ├── app.py           #   /api/comments* + /api/qa/* 엔드포인트
│   ├── evidence.py      #   Ground: 증거 수집(fiber 소스맵·그림·CSS)
│   ├── skills.py        #   Skillset: 정석 UI 인터랙션 레시피 25+
│   ├── lanes.py         #   Lane: 라우트별 병렬 패킷 + 구현 계약
│   ├── verify2.py·verifier.py  # Verify: 불변식 + Playwright 검증
│   └── requirements.txt
├── widget/              # 드롭인 오버레이 위젯 (React)
│   ├── CommentLayer.tsx #   <CommentLayer apiBase= project= route= onNavigate= />
│   └── ailor-api.ts     #   createApi(apiBase, project)
├── app/                 # 데모 호스트 (Vite+React 3페이지 + 위젯 마운트)
├── scripts/
│   ├── dev.sh           #   백엔드+데모 동시 실행(최초 1회 자동 설치)
│   ├── reset-demo.sh    #   데모 baseline 복원
│   └── ast-helper.mjs   #   ts-morph AST 편집 헬퍼
├── .demo-baseline/      # 데모 페이지 원본(리셋 기준)
├── docs/                # 엔진 설계·계획 문서
└── archive/             # 옛 데스크톱 인지-프로토타입(코드 보존, 녹화는 제외)
```

---

## 한계 / 주의

- **dev 전용 소스맵**: `file:line` 매핑은 fiber `_debugSource`(dev 빌드)에 의존. 프로덕션 번들에선 정밀도 저하.
- **사람 검수 전제**: 엔진은 첫 시도를 정확히 잡는 데 집중하며, 최종 통과/반려는 사람이 한다.
- **로컬 우선**: 현재 로컬 개발 환경(localhost) 기준. 원격 배포·인증은 미포함.
</content>
</invoke>
