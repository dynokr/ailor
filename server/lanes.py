"""라우트레인 플래너 (Route-Lane GPV, Stage B) — 얇게.
티켓을 풀지 않는다. 라우트별로 묶고, 각 코멘트를 (a) 짧은 구현 계약(코드 X)과
(b) verify2 티켓(kind/trigger/anchor)으로 정규화한다. 무거운 11-class taxonomy 폐기 —
검증에 필요한 최소 라벨(delete/motion/style)만.

한 라우트의 티켓들은 파일·CSS·컴포넌트를 공유 → 한 에이전트가 그 라우트를 한 번에 수정해야
일관·무충돌(Codex 합의). 라우트=병렬 단위.
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import evidence as _evidence
import skills as _skills

_DELETE = re.compile(r"삭제|없애|지워|제거|제외|빼|remove|delete|hide|exclude|omit")
_BEHAVIOR = re.compile(r"만들|생성|연결|창|모달|다이얼로그|팝업|예시|추가해|wire|modal|dialog|popup|connect|create")
_DYNAMIC = re.compile(r"인터[렉랙]션|애니메이션|효과|호버|클릭하면|누르면|드래그|슬라이[딩드]|"
                      r"올라오|올라가|떠오|날아가|날라가|채워|움직|슝|hover|animation|slide|fly|float|drag|click")
_HOVER = re.compile(r"호버|마우스\s*(오버|올리|대)|hover")
_DRAG = re.compile(r"드래그|슬라이[딩드]|drag|slid")
_CLICK = re.compile(r"클릭|누르면|눌르면|누를|탭|버튼|담기|click|tap|press")
_SUPPRESS = re.compile(r"안\s*(변|바뀌|바꾸)|변하지\s*않|바뀌지\s*않|유지|그대로|없게|않게|no\s*hover|disable")


def _g(c: Any, k, d=None):
    return c.get(k, d) if isinstance(c, dict) else getattr(c, k, d)


def classify_kind(c: Any) -> str:
    body = _g(c, "body") or ""
    typ = (_g(c, "intent") or {}).get("type") if isinstance(_g(c, "intent"), dict) else None
    if typ == "delete" or _DELETE.search(body):
        return "delete"
    if _BEHAVIOR.search(body):       # 새 동작/요소(모달·연결) — 클릭→오버레이 등장으로 검증
        return "behavior"
    if _SUPPRESS.search(body):       # '호버해도 안 변' = 억제 → style(트리거 시 불변)로
        return "style"
    if _g(c, "drawing") or _DYNAMIC.search(body):
        return "motion"
    return "style"


def trigger_of(c: Any) -> str:
    body = _g(c, "body") or ""
    if _g(c, "anchor_tag") == "input" or _DRAG.search(body):
        return "drag"
    if _HOVER.search(body):
        return "hover"
    if _CLICK.search(body):
        return "click"
    if classify_kind(c) == "behavior":  # 모달/연결은 버튼 클릭으로 열림
        return "click"
    return "none"


def verify_ticket(c: Any) -> dict:
    """DevComment → verify2 입력 티켓(kind/trigger/anchor)."""
    # 삭제 개수 = 그림 X 표시 수(없으면 1) — verify2 형제수 검사가 정확한 델타를 보게.
    _dr = _evidence._drawing_evidence(_g(c, "drawing"))
    del_n = (_dr.get("x_count") or 1) if (classify_kind(c) == "delete" and _dr.get("has_x_mark")) else 1
    return {
        "id": _g(c, "id"), "route": _g(c, "route"), "kind": classify_kind(c),
        "trigger": trigger_of(c), "delete_count": del_n,
        "suppress": bool(_SUPPRESS.search(_g(c, "body") or "")),
        "evidence": {"anchor_id": _g(c, "anchor_id"), "selector": _g(c, "anchor_selector"),
                     "comp": _g(c, "component_hint"), "label": _g(c, "anchor_label"),
                     "tag": _g(c, "anchor_tag")},
    }


# 본문이 명시한 트리거 '요소+제스처'를 그대로 뽑아 정확히 연결하게(엉뚱한 요소 추측 방지).
_TRIG_RE = re.compile(r"([^\s,]{1,12})\s*(버튼|바|슬라이더|영역|카드|행)?\s*(를|을|에|이|가)?\s*(클릭|눌러|누르면|눌르면|탭|호버|드래그|채워)")


def _trigger_phrase(body: str) -> str | None:
    m = _TRIG_RE.search(body)
    if m:
        el = (m.group(1) + (m.group(2) or "")).strip("를을이가에 ")
        return f"'{el}' {m.group(4)}"
    return None


def _contract(c: Any, kind: str, ev: dict) -> str:
    """짧은 구현 '계약'(코드 아님) — 관찰된 신호로만. 그림이 있으면 그 의미(방향·곡선·O/X)를 명시."""
    draw = ev.get("drawing") or {}
    sketch = f" ✏️그림: {draw['summary']}." if draw.get("has") and draw.get("summary") else ""
    if kind == "delete":
        xt = draw.get("x_targets") or []
        if xt:
            # ⭐ 사용자가 X 로 *명시 표시*한 게 1차 신호(핀 위치보다 우선). 그 N개를 지운다.
            return (f"그림에서 **X 표시한 {len(xt)}개**를 제거: 각각 텍스트 '{', '.join(xt)}'로 시작하는 행/요소. "
                    f"그 {len(xt)}개만 지우고 나머지는 모두 유지(과삭제 금지).{sketch}")
        anchor_lab = (ev.get("anchor") or {}).get("label")
        tgt = f"핀 위치 '{anchor_lab}'" if anchor_lab else "표시된 그 요소"
        return f"{tgt} 한 개(행/블록)만 제거. 이웃 형제는 그대로 유지(과삭제 금지).{sketch}"
    tp = _trigger_phrase(_g(c, "body") or "")
    trig_rule = (f" ⚠️트리거는 본문이 말한 {tp} — *바로 그 요소·제스처*에 연결(다른 버튼/하트/요소에 붙이지 말 것)." if tp
                 else "") + " 기존 클릭/탭/네비 동작은 깨지 말고 효과만 추가."
    if kind == "behavior":
        return f"본문이 가리킨 그 컨트롤을 클릭하면 예시 창/모달이 열리고 닫히게 연결.{trig_rule} 끝상태 불명확하면 합리적 기본 1개.{sketch}"
    if kind == "motion":
        base = f"트리거 시 실제로 보이는 모션 효과. overflow:hidden 에 잘리지 않게(필요하면 body-level fixed).{trig_rule}"
        if draw.get("path_samples"):
            shape = "곡선" if draw.get("path_curved") else "거의 직선"
            base += (f" **그림이 {shape} 경로를 그림(samples {len(draw['path_samples'])}점) — 그 경로/방향을 그대로 따라가라(직선/임의 보간·반대방향 금지).**"
                     " ⚠️samples 좌표계는 **[along, perp]** (화면 x,y가 아님): along=출발→도착 진행도 0→1,"
                     " perp=진행선에 수직인 부호있는 이탈(코드길이로 정규화한 곡선 휨)."
                     " 적용 공식 — V = 도착−출발(둘 다 런타임 getBoundingClientRect로 측정),"
                     " rot90(vx,vy) = (−vy, vx) 일 때 **P(t) = 출발 + along(t)·V + perp(t)·rot90(V)**."
                     " (along=1·perp=0 이면 정확히 도착점에 안착.) along을 x에·perp를 y에 직접 대입하는 것은 금지 — 그게 경로가 틀어지는 대표 오류다.")
        if draw.get("direction"):
            base += f" 이동 방향 = {draw['direction']}(그림 기준)."
        return base + sketch
    # style — 억제면 바뀌는 *그 속성*을 정확히 고정
    sup = ""
    if _SUPPRESS.search(_g(c, "body") or ""):
        comp = (ev.get("anchor") or {}).get("component")
        pseudo = next((r for r in (ev.get("matched_css") or []) if r.get("pseudo") and comp and comp in r["selector"]), None)
        props = []
        if pseudo:
            props = [p.split(":")[0].strip() for p in pseudo["declarations"].split(";") if ":" in p]
        hint = ", ".join(props) if props else "background·color·box-shadow 등"
        sup = f" ⚠️억제: 호버 시 시각 속성({hint})이 바뀜. 호버해서 실제 뭐가 바뀌는지 확인 후 바뀌는 *모든* 속성(특히 background)을 rest 값으로 고정 — color 하나만 고치는 실수 금지. 공용 클래스(.btn--secondary 등) 호버도 이 요소에서 덮어쓰기. 형제 영향 금지."
    return f"관찰된 셀렉터/스코프에만 스타일 변경.{sup}{trig_rule}{sketch}"


def build_lanes(comments: list[Any], repo_root: Path) -> list[dict]:
    """라우트별 레인 패킷."""
    by_route: dict[str, list[Any]] = {}
    for c in comments:
        by_route.setdefault(_g(c, "route") or "/", []).append(c)
    lanes = []
    for route, group in sorted(by_route.items()):
        # 파일별 정렬(source.file → line)로 한 번에 편집하기 좋게
        def keyf(c):
            s = _g(c, "source") if isinstance(_g(c, "source"), dict) else {}
            return (s.get("file") or "~", s.get("line") or 0)
        group = sorted(group, key=keyf)
        tickets, files = [], set()
        for c in group:
            ev = _evidence.build_evidence(c, repo_root)
            kind = classify_kind(c)
            src = ev.get("source") or {}
            if src.get("file"):
                files.add(src["file"])
            for r in (ev.get("matched_css") or []):
                if r.get("file"):
                    files.add(r["file"])
            # 반려 학습 신호: 직전 반려 사유(dev_note)를 패킷에 박아 수리 시 정확히 교정.
            dn = _g(c, "dev_note") or ""
            prior = [ln.strip() for ln in dn.split("\n") if "[반려]" in ln] if _g(c, "status") in ("reopened", "failed") else []
            skill_id = _skills.match_skill(c, kind)
            skill = _skills.skill_brief(skill_id, ev) if skill_id else None
            tickets.append({
                "id": _g(c, "id"), "body": _g(c, "body"), "kind": kind, "trigger": trigger_of(c),
                "trigger_phrase": _trigger_phrase(_g(c, "body") or ""),
                "contract": _contract(c, kind, ev),
                "skill": skill,  # ⭐ 매칭된 정석 레시피(must/forbid/params) — 즉흥 금지
                "prior_rejection": " ".join(prior) or None,
                "source": {"file": src.get("file"), "line": src.get("line"),
                           "component": src.get("component"), "snippet": src.get("snippet")},
                "anchor": ev.get("anchor"), "before": ev.get("before"),
                "matched_css": ev.get("matched_css"), "drawing": ev.get("drawing"),
                "verify_spec": verify_ticket(c),
            })
        lanes.append({"route": route, "files": sorted(files), "tickets": tickets,
                      "execution_contract": _EXEC_CONTRACT})
    return lanes


# 레인 실행계약 — 폭주(자가검증 토끼굴·골드플레이팅) 차단. 오케스트레이션은 timeout 으로 강제.
_EXEC_CONTRACT = {
    "budget_tool_calls": 16,
    "budget_seconds": 120,
    "rules": [
        "구현만. 자가검증·preview·브라우저·스크린샷·launch.json 생성 금지 — 검증은 시스템이 따로 한다.",
        "최소 구현. 요청에 없는 추가 애니/닫기경로/물리효과/리팩터 금지.",
        "막히면 그 티켓 부분구현하고 다음으로. 예산 초과 전 멈추고 가진 것 제출.",
        "본인 라우트의 page.tsx + {route}-lane.css 두 파일만 편집.",
    ],
}
