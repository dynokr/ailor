# Ailor 엔진 개선 백로그

> 실사용(sfcmo 사이트 QA, 2026-06-28~29)에서 드러난 *엔진* 결함. 각 항목 = [증상 · 증거 · 근본원인(file:line) · 제안 수정].
>
> **✅ I3 = 즉시 수정됨(2026-06-29)** — "계속 티켓 다는데 stuck되면 위험"이라 안전망부터 적용. 자세히는 I3 섹션.
> 이제 *어떤 미래 티켓도 영구 stuck 안 됨*(변경파일 제출 시 사람 검증으로 강등). 나머지 I1·I2·I4는 **정확도 개선**(안전 블로커 아님) — 나중에 한 번에.
> 클라이언트(위젯) 의도 분류는 `~/Desktop/Ailor/widget/CommentLayer.tsx`가 생성해 POST(`create_comment`가 `intent=body.intent` 그대로 저장). I1은 거기(+드롭인 복사본) 수정 필요.

---

## I1 — `_MOVE` 정규식이 *방향/위치 단어*만으로 `layout_move` 오분류 ★

**증상**: 비-이동 변경(요소 *추가*·컨트롤 *교체*)인데, 본문에 방향어가 있으면 "move"로 찍힘.

**증거(실측 티켓)**:
- `#13` "로빈 프로필이 대화창 **왼쪽 상단**에 나오고 … 유지" → 실제 의도=메시지에 *아바타 추가*. 하지만 `왼쪽` 때문에 `layout_move`.
- `#8` "주요 언어를 **드롭다운** 해서 선택" → 실제 의도=input을 *드롭다운으로 교체*. (위젯/저장된 intent에서 "move →down"으로 표기됨.)

**근본원인**:
- `server/intent.py:29` `_MOVE = re.compile(r"옮겨|이동|옮기|왼쪽|오른쪽|위로|아래로|가운데|정렬|맞춰|move|left|right|align|center")` — *맨방향어*("왼쪽","상단(미포함이나 유사)","위로")가 단독 매치.
- `server/intent.py:42 classify()` if-elif 사슬에서 `_MOVE`(line 90)가 늦은 분기라, 앞의 분기들이 안 잡으면 방향어만으로 layout_move로 떨어짐.

**제안 수정**:
1. `_MOVE`를 *이동 동사 필수*로: `옮겨|이동|move|relocate` 등 동사가 있을 때만 move. 순수 방향어("왼쪽","상단")는 *위치 수식어*로 보고 단독으로 move 판정 금지.
2. 우선순위 추가(가산): **"요소 추가"**(프로필/아바타/아이콘/배지 + 나오게/보이게/표시/추가) → 신규 *시각요소 추가* 분기로(아래 I2). **"컨트롤 교체"**(드롭다운/셀렉트/선택할 수 있게) → style_change 또는 control-replace 분기로. 이 둘이 `_MOVE`보다 먼저.

---

## I2 — taxonomy에 "시각요소 추가" / "컨트롤 교체" 분기 부재

**증상**: 흔한 두 변경이 받을 클래스가 없어 `layout_move`/`ambiguous`로 샘.
- (a) "아바타/아이콘/배지를 *보이게/추가*" — `_NEW_BEHAVIOR`(모달/팝업 전용)에도 안 걸리고, 모션도 아님.
- (b) "input을 *드롭다운/셀렉트*로 교체" — style_change(색/굵기 전용)에도 안 걸림.

**근본원인**: `server/intent.py:5-7` taxonomy(11종)에 *정적 시각요소 추가*·*컨트롤 컴포넌트 교체* 항목 없음.

**제안 수정**: 두 클래스 신설 — 예 `element_addition`(정적 요소 추가, self-check=요소 존재/가시성), `control_restyle`(컨트롤 교체, self-check=수동 또는 태그/role 변화). 둘 다 self-check가 *위치 이동*을 요구하지 않게.

---

## I3 — 오분류 시 self-check 게이트가 *사람 verify까지* 하드블록 ★ ✅ 수정완료(2026-06-29)

**수정 내용**: `server/app.py` address 게이트 — auto 인텐트의 self-check가 없거나/미통과여도 `changed_files`가 제출됐으면 409/428로 하드블록하지 않고 **manual로 강등**(dev_note에 `[자동검증 강등→사람검증]` 기록 + status=addressed → 사람이 통과/반려). `changed_files`도 없으면(=실제 무변경=dead) 차단 유지. 검증: #8·#13(move 오분류)이 강등→addressed→통과/반려 활성. **이게 stuck 재발을 구조적으로 막는 안전망.** (아래는 원래 분석 — 근본 분류 정확도는 I1·I2로.)



**증상**: 코드가 done·화면검증 끝났는데도 티켓이 `open`에 머물러 **위젯의 통과/반려 버튼이 비활성**. 사람이 "통과"를 누를 길이 막힘.

**증거**: `#8`·`#13` — 코드 완료·브라우저 동작 확인됨에도 `/address`가 428(self-check 필요) → addressed 못 됨 → open 고정 → verify 버튼 안 뜸. (다른 6개는 addressed라 버튼 활성.)

**근본원인**:
- `server/app.py:455` `_contract`: `"move": ["position_changed"]`.
- `server/app.py:419` `_eval_check` `if typ == "move"` — 위치 안 바뀌면 fail.
- `server/app.py` address 게이트(~1659): auto 인텐트는 self-check `passed is True` 아니면 409/428.
- → 오분류로 "move"가 되면, 비-이동 정답은 self-check를 *원리적으로* 통과 못 함 → addressed 차단 → 사람 verify 단계 진입 자체가 막힘.

**제안 수정**:
1. (주) I1·I2로 분류를 바로잡으면 대부분 해소.
2. (방어) **오토 self-check 실패가 사람 verify를 막지 않게**: 에이전트가 `changed_files`를 제출했고 기대 델타가 관측 안 되면 → 하드블록(409) 대신 *manual 레인으로 강등*(사람이 ✓로 종결 가능). 미발화 게이트가 사람의 최종권한을 빼앗으면 안 됨. (현재도 `/resolve`로 사람이 직접 종결은 가능하나, 통과/반려 UX와 분리돼 있어 발견이 어려움 — 위젯에서 open 티켓에도 "직접 종결 ✓"를 노출하면 즉시 완화.)

---

## I4 — (인접) 앵커 단일 셀렉터 취약 (낮은 우선순위)

**증상**: 아이콘성 타깃이 단일 id 셀렉터로 앵커링.

**증거**: `#10` `anchor_id="#icon/delete-b"` (svg id 단독). README는 다중앵커(id→BEM+label→selector→BEM) 표방.

**제안 수정**: 아이콘/svg 타깃일 때 부모 BEM·라벨·route 폴백이 실제로 채워지는지 점검. 리렌더·id변경에 강하게.

---

## 배치 수정 순서(권장)
0. ~~**I3** 안전망(auto 실패→manual 강등)~~ — ✅ **완료(2026-06-29)**. stuck 재발 차단.
1. **I1**(_MOVE 동사필수 + 우선순위) — *위젯* CommentLayer.tsx(+드롭인 복사본)에서 오분류 대량 해소. (이제 정확도 개선; I3가 안전은 보장.)
2. **I2**(두 클래스 신설 + self-check 정의).
3. **I4**(앵커 폴백 점검).
※ I1 적용 시 위젯 원본(`~/Desktop/Ailor/widget/`)과 sfcmo 드롭인 복사본(`web/src/ailor/`) **둘 다** 수정(드롭인 중복).

검증: 수정 후 `#8`("input→드롭다운")·`#13`("아바타 추가, 왼쪽 상단")을 재분류해 *move가 아님* + `/address` 통과(또는 manual 종결 가능) 확인.

---
*출처: sfcmo 사이트 8티켓 QA 실측(2026-06-28). #8·#13만 open으로 남아 통과/반려 비활성 → 본 백로그 트리거.*
