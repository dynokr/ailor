# Ailor QA 엔진 — 일반화 가능한 "와우 속도 + 높은 성공률" 제안서
(Claude + Codex 공동 합의, 2026-06-28. 다음 세션 빌드 플랜.)

## 0. 왜 이 문서가 있나 (지난 세션의 교훈)
- 목표: **처음 보는(NEW) 코멘트를 빠르고 정확하게 코드로 수정.** 사람 검수는 전제로 유지, 줄일 건 "코멘트→동작하는 수정"까지의 시간.
- ❌ **하지 말 것(지난 실수)**: 이 데모 8개 티켓의 답을 미리 알고 `키워드→정확한 CSS/코드`로 박은 `_auto_patch` lookup. 4ms가 나왔지만 **새 티켓엔 무용 = 눈속임.** 사전주입 레시피·하드코딩 셀렉터/값/문자열 전부 금지.
- ✅ **진짜 일반 자산(유지)**: React-fiber 소스 매핑(file:line), 그림 인식(획→정규화 path samples·주체→도착·타깃 라벨), 재사용 런타임 헬퍼(라이브러리로서, 키워드 선택 ❌), 일반 패치 레이어, 브라우저 렌더-검증, 클러파이 게이트.

## 1. 불변 원칙
1. **앵커/클래스/값은 반드시 그 티켓의 *관찰된* 소스·CSS·DOM·그림에서 발견.** 답을 알고 작성한 분기·문자열 0.
2. 첫-시도 성공률 높게 **AND** 배치 벽시계 와우-빠르게.
3. 사람 검수는 유지 — 검수자는 "증거로 뒷받침된 통과작"만 보게.

## 2. 정직한 기준점 (이 데모 8티켓, 사용자 측정)
| 차수 | 시간 | 성공률 | 비고 |
|---|---|---|---|
| 1차 | 10:24 | 50% | 원래 엔진 |
| 2차 | 4:23 | 62.5% | 주체+클러파이 |
| 3차 | 4:14 | 70% | (정직 최고점) |
| 4차 | 8:26 | 미확인 | 공정 모드인데 *과도하게 다 떼서* regression |
| (가짜) | 73s/4ms | — | 사전주입 lookup — **폐기** |

→ **개선 기준은 3차(4:14/70%).** 여기서 *일반화를 지키며* 더 빠르고 정확하게.

## 3. 컴포넌트 아키텍처 (전부 일반, 티켓-특화 0)
1. **Ticket Evidence Builder** — in: body·fiber file/line/component·before snapshot·matched CSS·그림 타깃·path samples. out: `TicketEvidence`(검증된 앵커·관찰된 셀렉터/클래스·소스 스팬·주체/도착 역할·before 기하/스타일·samples). **수정 코드 없음.**
2. **Intent Classifier** — in: TicketEvidence. out: `IntentSpec{class, trigger, subject, destination, desired_change, confidence, missing_fields}`. **의도 *분류*만**(셀렉터·CSS값·코드 생성 ❌). 휴리스틱 또는 소형 모델.
   - 의도 taxonomy: `style_change · style_suppression · motion_effect · path_motion · element_removal · existing_control_wiring · stateful_new_behavior · layout_move · resize · text_change · ambiguous`
3. **Primitive Registry** — in: IntentSpec+Evidence. out: `PrimitivePlan[]`(전제조건 + 필요한 *관찰된* 파라미터). 일반 프리미티브 예:
   - `append_css_rule(selector_from_evidence, declarations_from_intent_or_existing_style)`
   - `suppress_pseudo_state(selector, property_from_observed_delta, neutral_value_from_before_style)`
   - `delete_node(verified_ast_anchor)` · `wrap_existing_handler(anchor, helper_call)` · `insert_import(module, symbol)` · `attach_ref(anchor)`
   - `invoke_motion_helper(helper_id, subject_anchor, destination_anchor, samples)` · `modify_existing_control_binding(state_binding, computed_expr)`
   - 레지스트리는 "path motion은 path-follow 헬퍼"까지만 알고, **앱 셀렉터/라벨/값/핸들러 문자열은 사전에 모름.**
4. **Anchor Verifier** — in: 후보 + 소스 + AST/CSS 파스 + DOM 스냅샷. out: `VerifiedAnchor` 또는 거부 사유. 노드/규칙이 **존재+유일**함을 증명. 유일하지 않으면 → LLM/클러파이.
5. **Deterministic Transform Compiler** — in: PrimitivePlan+VerifiedAnchor. out: `{file, op, anchor, code_or_ast_patch, ticket_id}`. **TSX는 AST(ts-morph), CSS는 마커블록 append.** 원시 문자열 replace를 JSX 주 수단으로 쓰지 말 것.
6. **LLM Fallback Planner** — in: 미해결 티켓만 + Evidence + 헬퍼 API 문서 + 허용 파일/스팬 + verifier 계약. out: 엄격 JSON `{ticket_id, file, verified_anchor, op, code, rationale}`. **배치당 1콜.** 이전 패치·데모 답 절대 미노출.
7. **Patch Applier** — 한 트랜잭션, 파일별 그룹, 충돌 감지.
8. **Batched Browser Verifier** — 1세션으로 touched 라우트 1회씩 열어 티켓별 contract 검증(트리거·기하·가시성·클리핑·path 충실도; 실패 시에만 스크린샷). **addressed 전 게이트.**

## 4. 와우-빠른 파이프라인 (사전주입 없이) — 8개 NOVEL 티켓
1. export 로드+evidence: 2–5s
2. 의도 분류(전체): 3–8s
3. 프리미티브 매칭+앵커 검증: 5–12s
4. 결정적 컴파일(fast-path): 3–8s
5. **미해결 티켓 한 번에 구조화-JSON LLM 1콜**: 20–45s
6. 트랜잭션 적용(파일별): 2–6s
7. 타입체크: 8–15s
8. **배치 브라우저 검증 1패스**: 20–35s
9. (필요시) 기계적 실패 자동수리 1패스: 10–30s
10. 증거와 함께 addressed: 1–3s

**예상 총합(8 novel): best 45–75s · 혼합(LLM 2–3개) 75–130s · 수리 포함 110–170s.** → 3차(4:14)를 정직하게 깸. 핵심 이득은 코드 생성 속도가 아니라 **사람 반려/재실행 사이클 제거.**

## 5. Fast-path(무-LLM) 커버리지 — 현실
- 초기 45–65% → 레지스트리 성숙 후 60–75%.
- 무-LLM 후보: 관찰된 셀렉터+명시 속성/값의 style_change; before/non-hover에서 중립값 발견되는 suppression; 유일 AST 노드 delete; subject·trigger·destination·samples 다 있고 헬퍼 맞는 path/motion; state 바인딩+DOM 효과가 이미 있는 control polish.
- **항상 LLM 1콜 필요**: 새 모달/다이얼로그, 멀티-state 비즈니스 로직, 새 자료구조, 끝상태 불명확, 컴포넌트 경계 넘는 리팩터, 레지스트리에 없는 새 인터랙션.
- ⚠️ **"8개 중 7개 무-LLM"은 held-out 테스트 통과 전엔 정직한 수치 아님.** fast-path는 *전제조건으로 획득*해야지 가정 ❌.

## 6. 렌더-검증 (첫-시도 성공률↑)
- 적용+타입체크 후 1회 배치 실행. 티켓별 contract: route · trigger(click/hover/drag/type/none) · *검증된 evidence에서* 타깃 locator · 기대 관찰효과(style/geometry delta·제거·등장·텍스트·애니 마커·path 추종) · 실패 시 증거(사유·DOM경로·computed·클리핑 조상·스냅샷).
- 일반 체크: 가시성(존재·nonzero box·visible·불투명 아님) · **클리핑(조상 overflow 영역 vs bbox)** · 기하(전후 bbox/샘플) · 인터랙션(트리거가 DOM/state 바꿈) · **path 충실도(헬퍼 생성요소에 ticket 마커 → 프레임별 중심 샘플 → start/mid/end를 기대 정규화 path와 비교)** · suppression(유지돼야 할 속성 안 바뀜) · delete(타깃 미해결+주변 정상).
- 게이트: 동적/manual 티켓은 verifier 통과 없이 addressed 불가.

## 7. 일반화 증명 — 수용(held-out) 테스트
clean baseline 리셋 + 데모-튜닝 경로 비활성 후:
1. **컴포넌트/클래스 개명 변형** — path-motion이 알려진 클래스 문자열 없이 소스/DOM evidence로 성공.
2. **다른 state 변수 변형** — range 컨트롤이 다른 state·다른 fill식. AST로 바인딩 발견 + 드래그 후 검증.
3. **다른 중립값 변형** — hover-suppression의 중립값이 알려진 토큰 아님 → before/non-hover computed에서 파생.
4. **다른 DOM 형태 변형** — delete-by-drawing이 동일 JSX 라벨/레이아웃 아님 → 검증된 노드 삭제 또는 올바른 폴백.
5. **새 인터랙션 타입** — 레지스트리에 없는 요청 → LLM JSON 1콜 + verifier 통과(새 하드코딩 분기 ❌).
6. **모호성** — 끝상태 없는 모호 티켓 → 추측 말고 clarify.
- 합격: 어떤 분기도 held-out 이름/셀렉터/라벨/값을 *사전에* 언급 안 함. 성공은 타입체크+브라우저 검증 통과 후에만 카운트. fast-path vs LLM-path 분리 보고.

## 8. 정직한 예상 수치 (novel 티켓)
- 무-LLM fast-path: 초기 45–65% → 성숙 60–75%.
- 8개 벽시계: 보통 75–130s · best 45–75s · 수리/다중폴백 시 150–220s.
- 첫-시도 사람 통과율: fast-path+verifier 80–90% · 혼합 배치 전체 70–85%.
- 사람 반려 사이클은 시각 실패가 검수 전에 잡혀 raw 생성시간보다 더 크게 감소.

## 9. 가장 큰 리스크 + 완화
- **리스크**: Intent Classifier가 *높은 confidence로 틀린 프리미티브* 선택 → 기계적으론 유효하나 의미상 틀린 수정.
- **완화**: 프리미티브 전제조건 + 관찰된 evidence에 묶인 verifier 계약. confidence/앵커 유일성 약하면 → LLM/클러파이. **조용한 "best guess" fast-path 금지.**

## 10. 빌드 순서 (권장)
1. **배치 브라우저 Verifier**(가장 큰 비용=반려 사이클 제거) + render contract.
2. Evidence Builder + Intent Classifier(taxonomy).
3. Primitive Registry + Anchor Verifier + 결정적 Transform Compiler(ts-morph).
4. 구조화-JSON LLM Fallback(미해결 일괄 1콜).
5. 자동수리 루프(verifier 실패→재시도→안 되면 LLM, 사람 ❌).
6. held-out 수용 테스트로 일반화 증명 → 정직한 수치 재측정.

## 11. 다음 세션 시작 메모(현재 리포 상태)
- `server/app.py`: `_FAIR_MODE = True`(정직 모드 — `_impl_directive` 무효화, `auto_fix` 403). **`_auto_patch`(과적합 lookup)는 폐기 대상** — 위 아키텍처로 대체.
- `app/src/ailor-fx.ts` 제거됨(데모-특화 헬퍼). 일반 라이브러리로 재설계 시 다시.
- baseline: `.demo-baseline/`(pages + styles.css)에서 복원. ⚠️ `ailor-fx.ts`도 baseline 스냅샷에 있으니 일반화 작업 전 정리 필요.
- 데모 8티켓 = batch 1(project=demo, :8400). 그림 有 #1·3·4·7. 완료음(검수 전달 시)·QA desk 스크롤·클러파이·렌더-체크 헬퍼는 widget에 구현됨.
- **핵심 함정 재발 금지**: 키워드→정확코드, 하드코딩 셀렉터/값, 이전 패치 참조. 전부 *관찰된 evidence*에서만.
