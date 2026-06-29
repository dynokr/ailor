# 데스크톱 작업 학습·자동화 에이전트 — 제품 기획서
> Claude Code에서 빌드하기 위한 컨텍스트 문서.
> 이전 대화에서 정제된 핵심 설계 결정을 모두 포함함.
> 각 섹션의 *반드시 지킬 원칙*은 빌드 중에 드리프트 방지용.

---

## 0. 한 줄 정의
**"옆에서 일하는 모습을 보고, 가끔 물어보면서 사용자 방식 그대로 일을 대신해주는 AI 도제(徒弟)."**

기존 RPA·매크로·Cursor류와의 결정적 차이:
- 통계 학습이 아닌 **대화 기반 룰 추출**
- 별도 학습 세션 없이 **작업 중 실시간 능동 질문**으로 학습
- 사용자가 쓰는 그 앱 안에서, 사용자 방식 그대로 실행

---

## 1. 제품 비전

### 1.1 사용자 경험 카피
> *"100번 학습 안 시켜요. 두 번도 따로 안 시켜요. 그냥 평소처럼 작업하세요. 가끔 옆에서 물어볼게요. 그게 학습의 전부예요."*

### 1.2 타겟
- 1차: 한국 콘텐츠 크리에이터·마케터·1인 운영자
- 2차: SMB 사장님·소호 창업자
- 디스트리뷰션: Aether/Pith 커뮤니티 + 클로드 앰배서더 채널

### 1.3 핵심 가치
| 사용자가 느끼는 것 | 기술적 메커니즘 |
|---|---|
| "내 작업 방식을 알아주네" | 실시간 능동 질문으로 룰 명시화 |
| "내가 쓰는 도구 그대로 쓰네" | 외부 파이프라인 ❌, 사용자 환경 안에서 실행 |
| "투명하게 협상 가능하네" | 사람이 읽고 편집 가능한 Style Card |
| "쓸수록 알아서 해주네" | 룰 누적으로 자율성↑, 질문 빈도↓ |

---

## 2. 반드시 지킬 핵심 원칙 (드리프트 방지)

### 원칙 1: N=2 온보딩
- 학습에 100개 샘플 ❌. 2번 작업이면 사용 가능해야 함.
- 통계 학습 ❌, 명시적 룰 추출 ✅
- 의문점은 LLM의 추상화 능력으로 가설 세우고 사용자 답변으로 확정

### 원칙 2: 작업 중 실시간 질문 (배치 인터뷰 ❌)
- "녹화 끝나고 인터뷰" 모델 ❌
- 모호한 결정 직후, 자연스러운 pause에 즉시 질문
- 학습 = 작업의 부산물, 사용자가 학습에 쓰는 추가 시간 = 0

### 원칙 3: 사용자 환경에서 사용자 방식 재현
- 외부 파이프라인(예: ffmpeg 직접 처리) ❌
- 사용자가 쓰는 그 앱(Premiere, Vrew, Excel, Notion 등) 안에서 동작
- 마우스/키 직접 조작 또는 그 앱이 알아듣는 명령(스크립트)으로

### 원칙 4: 투명한 룰셋
- 블랙박스 ML 모델 ❌
- 학습 결과물 = 사람이 읽고 편집 가능한 텍스트 파일 (Style Card)
- 사용자가 직접 수정·삭제·추가 가능

### 원칙 5: 자동화는 학습 후의 결과
- "자동화 도구 만들기"는 충분한 룰이 쌓인 후의 부수효과
- 1차 가치는 *학습된 어시스턴트*, 2차 가치는 *생성된 자동화 스크립트*

---

## 3. 아키텍처

### 3.1 전체 4계층

```
┌─────────────────────────────────────┐
│  App Shell (Swift native macOS)     │  권한 / 트래커 / UI / 브랜드
└─────────────────────────────────────┘
              ↓
┌─────────────────────────────────────┐
│  Agent SDK Runtime                  │  추론 / 실행 / 룰 업데이트
│  (Claude Agent SDK in Node)         │
└─────────────────────────────────────┘
              ↓
┌─────────────────────────────────────┐
│  Custom MCP Layer                   │  데스크톱 컨트롤 / 활동 조회 / 스킬 저장
└─────────────────────────────────────┘
              ↓
┌─────────────────────────────────────┐
│  Tracking Layer                     │  화면 / 입력 / 접근성 / 앱 상태
└─────────────────────────────────────┘
```

### 3.2 App Shell (Swift Native macOS)

**왜 Swift Native:**
- macOS 권한 3종(Screen Recording, Accessibility, Input Monitoring) 안정적 처리
- Electron보다 시스템 API 접근 깔끔
- 브랜드·UX 자유도

**책임:**
- 권한 부여 플로우
- 트래커 프로세스 관리
- 사용자 UI (타임라인, Style Card 편집기, 질문 카드)
- Agent SDK 서브프로세스 호스팅
- 로컬 SQLite DB 관리 (이벤트, 스크린샷 썸네일, 룰셋)

### 3.3 Tracking Layer (Swift)

세 종류 동시 캡처:

**시각 레이어**
- ScreenCaptureKit으로 N초마다 프레임 (활성 영역 우선)
- 차분 비교로 변화 없으면 스킵 (저장공간·비용 절약)
- 키 액션 직후엔 무조건 캡처 (결정 시점 기록)

**입력 레이어**
- CGEventTap으로 키·마우스 이벤트
- 타임스탬프 + 좌표 + 활성 윈도우 메타데이터

**시맨틱 레이어**
- AXObserver로 활성 앱 / 윈도우 제목 / 포커스된 UI 요소
- AX 트리 부실한 앱(일부 Electron)은 OCR 폴백

저장:
- SQLite (`events`, `screenshots`, `accessibility_tree`)
- 스크린샷은 압축 + 30일 후 자동 삭제 (옵션)
- 모두 `~/.[appname]/` 로컬 저장

### 3.4 MCP Layer (직접 제작 3개)

#### MCP 1: `desktop-control`
- `screenshot()` - 현재 화면
- `click(x, y, button)` - 마우스 클릭
- `type(text)` - 키보드 입력
- `key(combo)` - 단축키 (Cmd+S 등)
- `get_active_window()` - 활성 윈도우 메타
- 모든 액션에 사용자 컨펌 콜백 노출 (App Shell이 다이얼로그 띄움)

#### MCP 2: `activity-mcp`
- `query_events(from, to, app?)` - 트래커 DB read-only
- `find_repeated_sequences(min_count)` - 반복 패턴 후보
- `get_screenshot(timestamp)` - 특정 시점 스크린샷
- `get_decision_context(timestamp)` - 결정 시점의 입력+화면 묶음

#### MCP 3: `skills-mcp`
- `save_rule(domain, rule)` - Style Card 룰 추가
- `update_rule(rule_id, changes)` - 룰 수정
- `save_skill(name, script, trigger)` - 결정적 자동화 저장
- `run_skill(name, args)` - 저장된 스킬 실행
- `list_skills(domain?)` - 스킬 목록

### 3.5 Agent SDK Runtime

```typescript
import { query } from "@anthropic-ai/claude-agent-sdk"

for await (const msg of query({
  prompt: userIntent,
  options: {
    cwd: `~/.[appname]/users/${userId}/workspace`,
    mcpServers: { desktop, activity, skills },
    permissionMode: "acceptEdits",  // 데스크톱 액션은 별도 컨펌 UI
  }
})) { ... }
```

각 사용자 워크스페이스 폴더 구조:

```
~/.[appname]/users/{userId}/workspace/
├── CLAUDE.md              # Agent 컨텍스트
├── style_cards/           # 도메인별 Style Card
│   ├── video_editing.yaml
│   ├── content_writing.yaml
│   └── data_entry.yaml
├── skills/                # 결정적 자동화 스크립트
│   ├── instagram_repost.py
│   └── invoice_organize.command
└── pending_questions.json # 사용자에게 물어볼 질문 큐
```

---

## 4. Style Card 포맷

사람이 읽고 편집 가능한 YAML. 학습의 결과물.

### 예시: 영상 편집 도메인

```yaml
domain: video_editing
user: jongwon
version: 3
last_updated: 2026-05-10

cut_decisions:
  - rule: "BGM 다운비트 우선, 없으면 음성 끝점"
    confidence: high
    examples: [{video: "vlog_03", timestamps: ["0:42", "1:15"]}]
  - rule: "정적 구간 0.3초 이상 무조건 컷"
    confidence: high

subtitle_style:
  font: NotoSans Bold
  size: 32px
  position: bottom 15%
  fade_in: 0.15s

color_grading:
  outdoor_warm: { temperature: +5, saturation: +3 }
  indoor_night: { shadows: -10, highlights: +3 }

export_presets:
  youtube: { resolution: 1080p, codec: H.264, bitrate: 8Mbps }
  reels: { resolution: 1080x1920, source: youtube, auto_reframe: true }
```

**중요:**
- 모든 룰은 신뢰도(`high` / `medium` / `low`) 표시
- 룰의 근거가 된 예시 작업 참조
- 사용자가 직접 편집 가능 (편집기 UI 제공)

---

## 5. 사용자 인터랙션 플로우

### 5.1 첫 사용

1. 앱 설치 → 권한 3종 승인 플로우
2. 도메인 선택 (영상 편집 / 콘텐츠 글쓰기 / 스마트스토어 운영 / 자유)
3. *"평소처럼 작업하세요"* 메시지
4. 트래킹 시작

### 5.2 작업 중

1. 사용자가 평소대로 작업
2. Agent가 결정 시점마다 가설 N개 생성
3. 신뢰도 계산:
   - 자명함 → 조용히 룰화 (Style Card 자동 추가)
   - 모호함 → 질문 큐에 적재
4. 자연스러운 pause 감지 (클립 컷 직후, 익스포트 전 등) → 질문 카드 표시

### 5.3 질문 카드 UX

```
┌─────────────────────────────────┐
│ ⏸ 잠깐, 확인 하나               │
│                                 │
│ 방금 컷이 BGM 다운비트랑 정확히 │
│ 일치했어요. 룰로 잠글까요?      │
│                                 │
│ [네, 항상]  [가끔]  [우연이었음] │
│                                 │
│ ↓ 음성으로 답하기              │
└─────────────────────────────────┘
```

- 비차단 (모달 ❌, 사이드바·미니 카드)
- 무시 가능 (답 안 하면 보류)
- 음성 답변 지원 (한국 크리에이터엔 큼)
- "나중에" 버튼 항상 존재

### 5.4 실행 모드 전환

룰이 충분히 누적되면 사용자가 모드 전환:

- **관찰 모드** (기본): 학습만, 질문만
- **제안 모드**: "이거 자동으로 해드릴까요?" 제안
- **실행 모드**: 위임받은 작업은 직접 수행 (각 액션 컨펌)
- **자율 모드**: 사용자가 잠금 푼 작업은 알림만 보내고 실행

---

## 6. 도메인 사례: 영상 편집

본인이 가장 친숙하고 데모 임팩트 큰 도메인.

### 학습 가능 패턴
- **컷 결정**: 어느 프레임 (음성 끝점? 표정? BGM 박자?)
- **테이크 선택**: 같은 장면 N테이크 중 어느 것
- **페이싱**: 컷 평균 길이, 정적 빈도
- **트랜지션**: 컷 / 디졸브 / J-cut·L-cut 사용 빈도
- **자막**: 폰트, 위치, 등장·퇴장 타이밍
- **색감**: 어떤 톤에 어떤 보정
- **음악**: 무드별 곡 선택, 컷-박자 동기화
- **익스포트**: 플랫폼별 설정

### 실행 방식

사용자가 쓰는 NLE 안에서 작동:
- Premiere → ExtendScript / UXP (마우스도 가능)
- Final Cut → FCPXML 생성 + 마우스
- DaVinci → Python API + 마우스
- Vrew → CSV/SRT 입출력

핵심: **사용자가 안 쓰는 새 파이프라인(예: ffmpeg 단독)으로 빼지 않음.**

### 데모 시나리오

> 본인이 평소처럼 vlog 1개 편집 → Agent가 옆에서 5~10개 질문 → Style Card 생성 → 다음 vlog raw 푸티지 던지면 본인 스타일로 1차 컷 → 본인이 미세 조정만 → 익스포트는 자동

---

## 7. 경쟁 환경

### 7.1 직접 경쟁

| 제품 | 핵심 기능 | 본인 제품과의 갭 |
|---|---|---|
| **Screenpipe** | 24/7 화면·오디오 캡처 + 스케줄 markdown 에이전트 | 능동 패턴 감지 ❌, 마우스 실행 메인 ❌, 질문형 학습 ❌ |
| **Anthropic Cowork** | 자율 위임형, 클라우드 | 학습형 ❌, 패턴 누적 ❌ |
| **Manus** | 자율 데스크톱 에이전트, 결과물 바탕화면 출력 | 학습형 ❌ |
| **Highlight AI** | 화면 인식 어시스턴트, 커스텀 액션 | 자율 실행 약함, 패턴 학습 약함 |

### 7.2 인접
- Computer Agent (computer-agent.ai) - Screenpipe 팀의 실행 전용 분리 제품
- Limitless (구 Rewind.ai) - 웨어러블로 피벗
- Microsoft Recall - Windows 11 한정, 검색만
- UiPath / Automation Anywhere / 삼성SDS Brity RPA - 엔터프라이즈, 미리 짜는 워크플로
- n8n / Lindy / Gumloop - API 워크플로, 화면 트래킹 ❌

### 7.3 한국 시장
직접 경쟁사 **0개**. 엔터프라이즈 RPA만 존재. 크리에이터·소호 대상 화면 학습 + 능동 자동화 도구 부재.

---

## 8. 차별점 4가지

### 8.1 기술 차별점
**능동 질문형 학습**: 작업 중 실시간으로 결정 의도 추출. 시장에 없음.

### 8.2 한국어 특화
- Hangul OCR 정확도 튜닝
- 한국 UI 컨벤션 (공동인증서, 카카오 인증, 네이버 캡차)에 VLM 프롬프트 튜닝
- 한국 크리에이터 워크플로 사전 빌트 스킬 (스마트스토어, 톡톡, Vrew, 네이버 블로그 등)

### 8.3 컴플라이언스
2026.01 시행 한국 AI 기본법 대응 (인벤토리·리스크 등급·감사 로그). 글로벌 제품엔 없음. B2B 진입 조건.

### 8.4 디스트리뷰션
- Aether / Pith 커뮤니티 시드
- 클로드 앰배서더 스토리
- Korean creator 신뢰 효과 (오픈소스 없이도 가능)

---

## 9. 기술 스택 결정

| 레이어 | 선택 | 이유 |
|---|---|---|
| App Shell | Swift Native macOS | 권한·접근성 안정, 브랜드 자유도 |
| Agent Runtime | Claude Agent SDK (TS, Node 서브프로세스) | 도구 루프·MCP·세션 관리 이미 구현됨 |
| 핫패스 (라벨링·분류) | Raw Anthropic API + Haiku | 고빈도 저비용 |
| Tracking | ScreenCaptureKit + AXObserver + CGEventTap | macOS 네이티브 |
| Storage | SQLite + 로컬 파일 | 100% 로컬, 프라이버시 |
| MCP Servers | TypeScript (Node) | Agent SDK와 동일 런타임 |

### 비용 모델
- 메인 두뇌(복잡 다단계, 스킬 생성, 패턴 분석) → Agent SDK
- 고빈도 분류(스크린샷 라벨링) → Raw API + Haiku
- 결정적 자동화 실행 → 스크립트 (LLM 호출 없음)

→ 이론적으로 sustainable. 초기엔 BYOK (사용자 본인 API 키) 권장.

### 라이선스 / ToS 체크 필요
- Claude Agent SDK를 엔드유저 제품에 임베딩하는 약관 정독
- Anthropic APAC 라인에 확인 (Yeop)
- "사용자 본인 키" vs "본인 키 대리 호출" 분기점 확인

---

## 10. MVP 로드맵 (8주 가정)

### Week 1-2: Tracking + Storage
- Swift 트래커 3종 (화면·입력·접근성)
- SQLite 스키마 + 이벤트 적재
- 권한 부여 플로우 UI
- 타임라인 뷰어 (스크럽으로 과거 보기)

### Week 3-4: MCP Layer + Agent SDK 임베딩
- 3개 MCP 서버 작성
- Agent SDK Node 서브프로세스 호스팅
- 사용자 워크스페이스 폴더 구조

### Week 5: 능동 질문 시스템
- 결정 시점 감지 + 가설 생성 로직
- 질문 카드 UI (사이드바)
- 음성 답변 입력 (옵션)
- Style Card YAML 자동 갱신

### Week 6: Style Card 편집기
- YAML 보기/편집 UI
- 룰 신뢰도·근거 시각화
- 도메인별 분리

### Week 7: 첫 도메인 (영상 편집) + 실행 레이어
- Premiere / Final Cut / Vrew 중 하나 선정
- 마우스 컨트롤 + 스크립팅 하이브리드
- 사용자 컨펌 다이얼로그

### Week 8: 자동화 생성 + 데스크톱 출력
- 반복 패턴 감지 → 스킬 자동 생성
- `.command` 파일 바탕화면 배치
- (옵션) `.app` 번들 생성

### 출시 후
- Aether 30명 시드 베타
- 도메인 확장 (콘텐츠 글쓰기, 스마트스토어 등)
- 사용자 패턴 분석 → 한국 워크플로 사전 빌트 스킬 생성

---

## 11. 미해결 의사결정 (빌드 전 확정 필요)
- [ ] 제품명 (현재: TBD)
- [ ] 프로젝트 코드네임 (Clauso·Aether·Pith와의 관계)
- [ ] BYOK vs Anthropic 키 대리 (비용·UX 분기점)
- [ ] 첫 도메인 (영상 편집 vs 콘텐츠 글쓰기 vs 스마트스토어)
- [ ] 가격 모델 (월 구독 / 라이프타임 / 프리미엄 도메인)
- [ ] Open source 여부 (Screenpipe식 신뢰 전략 vs 클로즈드)
- [ ] Windows 지원 시점 (macOS-only로 시작 권장)
- [ ] 데이터 클라우드 동기화 옵션 (기본은 100% 로컬)
- [ ] Agent SDK 임베딩 ToS 최종 확인 (Anthropic APAC 컨택)

---

## 부록 A: 대화에서 확정된 비-결정 (앞으로 고려할 때 다시 보지 마)
- ❌ "100개 영상 학습" → N=2 작업 학습으로 대체됨
- ❌ "녹화 후 인터뷰" → 작업 중 실시간 질문으로 대체됨
- ❌ "ffmpeg 외부 파이프라인" → 사용자 환경 안에서 실행으로 대체됨
- ❌ "SaaS 통합 (네이버, 카카오 등)" → 화면 보고 클릭하므로 통합 불필요
- ❌ "Cowork 위에 빌드" → 자체 제품으로 빌드
- ❌ "Raw API로 Claude Code 재발명" → Agent SDK 위에 빌드
- ❌ "Screenpipe와 90% 동일" → 50%, 능동 학습·실행·도구 생성 영역은 비어있음

## 부록 B: Screenpipe 코드 활용 (선택)
Screenpipe는 MIT 라이선스. 무료로:
- 코드 학습·복사·수정·재배포·상업이용 가능
- 의무: 원본 라이선스 고지 표시
- 활용 옵션: (1) 트래킹 레이어만 포크해서 그 위에 빌드, (2) 코드 참고만 하고 자체 구현
- 본인이 결정: 빠른 검증(2개월) vs 완전 자유도(6개월)

GitHub: https://github.com/screenpipe/screenpipe
Docs: https://docs.screenpi.pe
