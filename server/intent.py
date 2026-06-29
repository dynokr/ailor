"""Intent Classifier (제안서 §3.2) — TicketEvidence → IntentSpec.
의도 *분류*만 한다. 셀렉터·CSS값·코드를 만들지 않는다(그건 Primitive/Compiler 단계).
출력은 사람이 읽는 정규화 의도 + 트리거 + 주체/도착 + 빠진 신호. 휴리스틱(KO/EN).

taxonomy(11): style_change · style_suppression · motion_effect · path_motion ·
  element_removal · existing_control_wiring · stateful_new_behavior · layout_move ·
  resize · text_change · ambiguous
"""
from __future__ import annotations

import re

# 트리거 클래스(어떤 상호작용인지의 분류 — 정확코드 아님). verifier._trigger_for 와 정합.
_HOVER = re.compile(r"호버|마우스\s*(오버|올리|대|갖다)|hover|mouseover")
_DRAG = re.compile(r"드래그|슬라이[딩드]|drag|slid")
_CLICK = re.compile(r"클릭|누르면|눌르면|누를|탭|버튼|담기|click|tap|press")

_SUPPRESS = re.compile(r"안\s*(변|바뀌|바꾸)|변하지\s*않|바뀌지\s*않|유지|그대로|없게|않게|disable|no\s*hover")
# 그림 곡선/경유를 따라가는 이동(직선 아님)
_PATH = re.compile(r"날아가|날라가|슝|곡선|휘어|타고|경로|따라|path|curve|along")
# 새 요소가 등장/떠오름/상승 같은 모션
_MOTION = re.compile(r"떠오|올라오|올라가|나타나|등장|상승|튀어|fade|float|rise|appear|pop|grow|bounce")
_NEW_BEHAVIOR = re.compile(r"만들|생성|모달|다이얼로그|팝업|창|예시|연결해|추가해|새\s|modal|dialog|popup|create|new\s")
_WIRING = re.compile(r"연결\s*안|작동\s*안|동작\s*안|안\s*눌|안\s*돼|안돼|버그|먹통|dead|not\s*work|broken|wire|연결해")
_RESIZE_UP = re.compile(r"크게|키워|키우|larger|bigger|grow")
_RESIZE_DOWN = re.compile(r"작게|줄여|줄이|smaller|shrink")
_TEXT = re.compile(r"오타|문구|카피|맞춤법|텍스트\s*(바꿔|변경)|typo|wording|copy")
_STYLE = re.compile(r"색상|색깔|색을|색이|배경|컬러|굵게|얇게|볼드|투명|둥글|라운드|그림자|color|background|bold|opacity|radius|shadow")
_MOVE = re.compile(r"옮겨|이동|옮기|왼쪽|오른쪽|위로|아래로|가운데|정렬|맞춰|move|left|right|align|center")


def _trigger(body: str, tag: str | None) -> str | None:
    if tag == "input" or _DRAG.search(body):
        return "drag"
    if _HOVER.search(body):
        return "hover"
    if _CLICK.search(body):
        return "click"
    return None


def classify(ev: dict) -> dict:
    """TicketEvidence → IntentSpec{class, trigger, subject, destination, desired_change,
    confidence, missing_fields}. 분류만 — 코드/셀렉터/값 생성 ❌."""
    body = (ev.get("body") or "")
    raw = ev.get("intent_raw") or {}
    raw_type = raw.get("type")
    draw = ev.get("drawing") or {}
    anchor = ev.get("anchor") or {}
    tag = anchor.get("tag")
    trigger = _trigger(body, tag)
    has_path = bool(draw.get("path_samples")) and len(draw.get("path_samples") or []) >= 4

    subject = draw.get("subject") or anchor.get("label")
    destination = draw.get("destination")
    missing: list[str] = []
    cls = "ambiguous"
    conf = 0.5
    change = ""

    if raw_type == "delete" or re.search(r"삭제|없애|지워|제거|remove|delete|hide", body):
        cls, conf, change = "element_removal", 0.82, "타깃 요소(또는 그 행/블록)를 제거"
    elif _SUPPRESS.search(body) and (trigger in ("hover", "drag", "click")):
        cls, conf = "style_suppression", 0.75
        change = "트리거 시 시각 속성이 바뀌지 않게 유지(중립값은 before/non-hover에서 파생)"
        if not trigger:
            missing.append("trigger")
    elif has_path:
        cls, conf = "path_motion", 0.74
        change = f"그림의 곡선 경로를 따라 {subject or '요소'}가 {destination or '목적지'}로 이동(직선 보간 금지)"
        trigger = trigger or "click"
    elif _MOTION.search(body):
        cls, conf = "motion_effect", 0.7
        change = "트리거 시 모션 효과(요소 등장/상승/페이드 등)가 화면에 보이게"
        trigger = trigger or "click"
    elif _WIRING.search(body):
        cls, conf, change = "existing_control_wiring", 0.66, "이미 있는 컨트롤/핸들러를 의도한 동작에 연결"
        trigger = trigger or "click"
    elif _NEW_BEHAVIOR.search(body):
        cls, conf, change = "stateful_new_behavior", 0.6, "새 상태/요소(모달·다이얼로그 등)를 추가하고 트리거에 연결"
        missing.append("end_state")
    elif _TEXT.search(body):
        cls, conf, change = "text_change", 0.7, "텍스트/문구 교체"
    elif _RESIZE_UP.search(body):
        cls, conf, change = "resize", 0.75, "요소를 더 크게"
    elif _RESIZE_DOWN.search(body):
        cls, conf, change = "resize", 0.75, "요소를 더 작게"
    elif _STYLE.search(body):
        cls, conf, change = "style_change", 0.7, "관찰된 셀렉터에 스타일 속성 변경(값은 본문/기존 스타일에서)"
    elif _MOVE.search(body):
        cls, conf, change = "layout_move", 0.66, "요소를 이동/재정렬"
    else:
        cls, conf, change = "ambiguous", 0.25, "끝 상태가 불명확 — 추측 금지, clarify 필요"
        missing.append("end_state")

    # 끝상태 신호 부족(동적인데 방향/목적지/값 다 없음)
    if cls in ("motion_effect", "stateful_new_behavior") and not (destination or draw.get("displacement")):
        if "end_state" not in missing:
            missing.append("end_state")
    if raw.get("needs_clarification") and cls != "element_removal":
        conf = min(conf, 0.45)

    return {
        "class": cls,
        "trigger": trigger or "none",
        "subject": subject,
        "destination": destination,
        "desired_change": change,
        "confidence": round(conf, 2),
        "missing_fields": missing,
    }
