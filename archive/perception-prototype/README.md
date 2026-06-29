# Ailor — Week 0 Perception Prototype

> 데스크톱 작업 학습 에이전트의 가장 첫 번째 검증: **AI가 사용자 작업을 정확히 인지하는가?**
> 패턴 추출·인계·자동화 생성 같은 후속 기능은 이 프로토가 통과한 다음에야 시작됨.

## 검증 목적

사용자가 본인 작업 한 세션을 녹화 → Claude가 시간순 스크린샷 + 활성 윈도우 정보를 보고 *"무엇을 했는지"*를 한국어로 기술 → 사용자가 "맞다 / 놓쳤다 / 틀렸다" 판정.

이게 안 되면 N=2 학습·인계·자동화는 다 모래성. 이게 되면 Week 1로 진행.

## 사전 요구사항

- macOS (현재 Darwin 24.6.0에서 검증)
- Node 20+
- 터미널 앱(Terminal/iTerm/VS Code 통합 터미널 등)에 다음 **세 권한 모두 필수**:
  - **Screen Recording** — 시스템 설정 > 개인정보 보호 및 보안 > 화면 녹화
  - **Accessibility (손쉬운 사용)** — 활성 윈도우 메타·AX 트리 조회용
  - **Input Monitoring (입력 모니터링)** — 마우스/키보드 이벤트 캡처용 (uiohook-napi)
  - 세 권한 모두 부여 후 **그 터미널 앱을 한 번 종료(Cmd+Q)하고 다시 열기**
  - Accessibility 없으면 모든 프레임이 fail-closed 보호로 스킵 (의도된 동작)
  - Input Monitoring 없으면 events.jsonl이 비어 분석에 입력 이벤트 정보 없음
- Xcode Command Line Tools (Swift 컴파일러) — AX 트리 조회 헬퍼 빌드용. `npm install` 시 자동 컴파일 시도.
- Anthropic API key (BYOK)

## 설치

```bash
npm install
```

## 1단계: API 키 설정 (한 번만)

```bash
npm run config
```

CLI 메뉴가 뜨고, Anthropic API 키를 입력하면 **macOS 키체인 (service=ailor)** 에 저장됨. 평문 파일 ❌, 환경변수 ❌. 추후 다른 API(예: 음성 STT, 외부 MCP)도 같은 메뉴에 추가됨.

> 향후 Swift 앱 셸에선 정식 Settings 창이 같은 키체인 엔트리를 읽고 씀. 지금은 그 CLI 버전.

### 환경변수 fallback (제한적)

| 상황 | 동작 |
|---|---|
| 키체인 정상 + 키 등록됨 | 키체인 키 사용 |
| 키체인 정상 + 키 미등록 + `ANTHROPIC_API_KEY` 있음 | env 키 사용 (identity 모호성 없음) |
| 키체인 정상 + 키 등록됨 + 읽기 실패 (권한/잠금/OS) | **에러** — env로 silent switch ❌ (BYOK billing 보호) |
| 키체인 binding 로드 실패 + `ANTHROPIC_API_KEY` 있음 | `AILOR_ALLOW_ENV_FALLBACK=1` 명시할 때만 env 사용. 안 하면 에러 |

키체인 binding이 죽었으면 `npm run config`는 동작 안 함. 그 경우 binding(아키텍처 미스매치/prebuild 누락) 자체를 고치거나, `ANTHROPIC_API_KEY`와 `AILOR_ALLOW_ENV_FALLBACK=1`을 같이 export해서 우회.

## 2단계: 녹화

평소 작업을 시작하면서 다른 터미널에서:

```bash
npm run record -- "지금 무엇을 하고 있는지 한 줄 설명"
```

예:
```bash
npm run record -- "노션에서 회의록 정리해서 슬랙에 공유"
```

녹화 중 일어나는 일:
- 2초마다 화면 + 활성 앱/윈도우 캡처 → `sessions/<timestamp>/`
- **민감 앱(1Password, 키체인, Bitwarden, 시스템 설정 등) frontmost 시점은 캡처 자체를 생략** (파일 저장 ❌, API 전송 ❌)
- 캡처 전후 활성 윈도우가 바뀐 경우 `focus-shift` 플래그 기록 (메타 신뢰도 표시용)

**Ctrl+C로 종료.** 종료 시 `meta.json` 봉인. 이후 추가 캡처 없음.

## 3단계: 분석

```bash
npm run analyze -- sessions/<timestamp>/
```

플로우:
1. 세션 정보 + 샘플될 프레임 목록 + 추정 비용을 보여줌
2. **`[y/N]` 확인** — 거부 시 API 전송 0바이트
3. 승인 시 다운스케일 후 Claude Opus 4.7로 분석
4. 한국어 4개 섹션 출력 (목표 / 액션 시퀀스 / 결정 지점 / 인지 한계)
5. 실제 사용 토큰·비용 표시

샘플링은 세션 길이에 비례 (~30초당 1프레임), 최소 6 / 최대 24프레임.

## 4단계: 판정

본인이 출력 보고:
- ✅ 정확하면 → Week 1 진행 (Swift 트래커, MCP 레이어, 룰 추출)
- ❌ 결정적인 걸 놓쳤으면 → 무엇이 더 필요한지 (입력 이벤트? AX 트리? 더 짧은 간격?) 판단
- ❌ 환각이 심하면 → 도메인-비특화 LLM 인지 한계, 스코프 좁힐지 결정

## 보안·프라이버시 (v0.3)

| 항목 | 동작 | 한계 |
|---|---|---|
| 녹화 시작 | 명시적 `npm run record`. 백그라운드 트래킹 ❌ | — |
| 민감 앱 사전 차단 | frontmost가 1Password / Keychain / 비밀번호 매니저 / 시스템 설정이면 `screencapture` 호출 자체를 안 함 | 일반 앱 안의 비밀번호 필드는 못 잡음 (Swift+AX에서 보강) |
| 캡처 staging | 모든 PNG는 먼저 `os.tmpdir()/ailor-<session>-<rand>/` (mode 0700)에 씀. 안전 확인 후에만 `sessions/`로 atomic rename | staging 디렉토리에 잠시 존재. 단 `sessions/`엔 절대 들어가지 않음 |
| 캡처 중 포커스 이동 | 캡처 직후 post-focus가 민감 앱이면 staging 파일을 strict delete (실패 시 fatal) | 디스크 쓰기 자체는 일어남. 완전 차단은 Swift 네이티브 (in-memory 픽셀)에서만 가능 |
| Ctrl+C 종료 | `screencapture`를 `spawn`으로 띄워 child 추적, SIGINT 시 child를 SIGTERM로 즉시 종료. abort된 캡처의 staging 파일은 강제 삭제 | 종료 1틱 전에 시작된 캡처는 완료될 수 있음 (수 ms 단위) |
| API 키 저장 | `@napi-rs/keyring`으로 macOS Keychain Services API 직접 호출 — 비밀값이 argv에 노출되지 않음 | — |
| API 전송 | 분석 단계에서 `[y/N]` 명시 승인 후에만 | — |
| 세션 폐기 | `rm -rf sessions/<timestamp>/`. 자동 삭제는 미구현 | Time Machine·Spotlight 인덱스·디스크 캐시는 별도 |

## 알려진 한계 (v0.3)

- **입력 이벤트 캡처 ❌** — 마우스 클릭/키 입력은 Swift 네이티브 권한 필요. v0에선 화면 변화로 추론
- **AX 트리 ❌** — Swift 네이티브 단계로 미룸
- **2초 샘플링 + 가변 쪽수** — 빠른 액션은 놓칠 수 있음. 인지 한계 항목으로 모델이 표시
- **이미지·메타 비원자성** — 캡처와 osascript 호출이 순차적이라 Alt-Tab 타이밍에 어긋날 수 있음. focus-shift 플래그로 표시, Swift 단계에서 원자화
- **민감 앱 차단은 앱 단위** — 일반 앱 안의 비밀번호 필드는 잡지 못함 (Swift+AX에서 보강)
- **CLI 캡처는 디스크에 한 번 씀** — `screencapture`가 파일 출력만 지원해서 staging 디렉토리에 일단 PNG가 만들어짐. Time Machine·Spotlight 인덱스 노출 가능성은 Swift 네이티브 (in-memory 픽셀 처리) 단계에서만 완전 제거됨

## 다음 단계 (이 프로토 통과 후)

1. Swift 네이티브 트래커: 입력·AX 캡처, 이미지·메타 원자화
2. AX role=secure-text 단위 마스킹
3. 같은 작업 2~3회 녹화 → LLM이 공통 패턴 추출 시도
4. 인터럽트 질문 시스템 (작업 중 질문 카드)
5. Style Card YAML 생성 + 사용자 컨펌 흐름
6. Claude Agent SDK 통합으로 인계 모드
7. Swift 앱 셸의 Settings 창 (현재 `npm run config`의 정식 UI 버전)
