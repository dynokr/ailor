"""Held-out 수용 테스트 (제안서 §7) — 일반화 증명.
두 축으로 "답을 사전주입하지 않았음"을 증명한다:

  A. 정적 검사 — 엔진 모듈(evidence/intent/primitives/compiler) 소스에 데모-특화
     클래스/셀렉터/값 리터럴이 **하나도 없음**. (있으면 그 티켓에 과적합된 lookup.)
  B. 기능 검사 — 데모 클래스를 *처음 보는 이름*으로 rename 한 복제본에서도
     suppression·delete fast-path 가 **관찰된 evidence 만으로** 동작.
     (셀렉터·중립값이 rename 된 새 이름/값을 그대로 따라가면 = 하드코딩 0.)

실행:  cd server && ./.venv/bin/python heldout_test.py
clean baseline(.demo-baseline 또는 현재 app/src)을 임시로 복제해 쓰고, 원본은 안 건드림.
"""
from __future__ import annotations

import re
import shutil
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import evidence as ev_mod  # noqa: E402
import intent as intent_mod  # noqa: E402
import primitives as prim_mod  # noqa: E402
import compiler as comp_mod  # noqa: E402

REPO = Path(__file__).resolve().parent.parent
ENGINE_FILES = ["evidence.py", "intent.py", "primitives.py", "compiler.py"]
# 엔진 소스에 절대 없어야 할 데모-특화 리터럴(앱 클래스/id/구체값). 있으면 과적합.
FORBIDDEN = [
    "product-card", "summary-card", "chart__bar", "segmented", "ws-budget",
    "field__range", "btn--primary", "flyToCart", "cartRef",
    "rgb(241, 243, 245)", "var(--surface)", "#6366f1",
]
PASS, FAIL = "✅", "❌"


def static_check() -> bool:
    print("── A. 정적: 엔진 소스에 데모 리터럴 0 ──")
    ok = True
    for fn in ENGINE_FILES:
        text = (Path(__file__).resolve().parent / fn).read_text(encoding="utf-8")
        hits = [lit for lit in FORBIDDEN if lit in text]
        mark = PASS if not hits else FAIL
        print(f"  {mark} {fn}: {'깨끗' if not hits else '리터럴 발견 → ' + ', '.join(hits)}")
        ok = ok and not hits
    return ok


def _mk_tree(renames: dict[str, str]) -> Path:
    """app/src 복제 + 클래스/식별자 rename(처음 보는 이름). repo_root 호환 구조로."""
    tmp = Path(tempfile.mkdtemp(prefix="ailor-heldout-"))
    dst = tmp / "app" / "src"
    src = REPO / "app" / "src"
    shutil.copytree(src, dst)
    for path in list(dst.rglob("*.tsx")) + list(dst.rglob("*.css")):
        t = path.read_text(encoding="utf-8")
        for old, new in renames.items():
            t = t.replace(old, new)
        path.write_text(t, encoding="utf-8")
    return tmp


def _suppression_variant() -> bool:
    """C. 다른 이름 + 다른 중립값 변형: 호버 색 억제. 새 클래스/새 중립값을 그대로 따라가야."""
    print("\n── B-1. suppression: 클래스 rename + 관찰된 중립값 ──")
    NEW = "xqz-purchase"               # 엔진이 알 리 없는 새 클래스명
    NEUTRAL = "rgb(7, 8, 9)"           # 알려진 토큰 아님 — before 에서만 파생돼야
    tmp = _mk_tree({"product-card__buy": NEW})
    try:
        # 관찰된 evidence 구성(앵커=새 이름, before.style=새 중립값)
        ev = ev_mod.build_evidence(_FakeC(
            anchor_selector=f".{NEW}:hover", component_hint=NEW, anchor_label="담기",
            anchor_tag="button", body="이거 담기는 호버하면 색상 안 변하게 해줄래?", route="/gallery",
            source={"file": "app/src/pages/Gallery.tsx", "component": "Gallery"},
            before={"style": {"backgroundColor": NEUTRAL}}, intent={"type": "restyle"},
        ), tmp)
        isp = intent_mod.classify(ev)
        plans = prim_mod.plan(isp, ev)
        comp = comp_mod.compile_and_apply(plans, ev, tmp, 901, dry_run=True)
        sup = next((a for a in comp["applied"] if a["primitive"] == "suppress_pseudo_state"), None)
        plan = plans[0]
        sel_ok = bool(sup) and NEW in (sup.get("selector") or "")
        neutral_ok = NEUTRAL in (plan["params"].get("declarations") or "")
        print(f"  {PASS if isp['class']=='style_suppression' else FAIL} class={isp['class']}")
        print(f"  {PASS if sel_ok else FAIL} 셀렉터가 새 이름 추종: {sup.get('selector') if sup else '—'}")
        print(f"  {PASS if neutral_ok else FAIL} 중립값이 관찰된 before 추종: {plan['params'].get('declarations')}")
        return bool(isp["class"] == "style_suppression" and sel_ok and neutral_ok)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _delete_variant() -> bool:
    """D. 다른 DOM 형태 변형: rename 된 행을 source.line 으로 삭제(런타임 라벨 비의존)."""
    print("\n── B-2. delete: 클래스 rename + source.line 앵커 ──")
    NEW = "zz-summary-row"
    tmp = _mk_tree({"summary-card__row": NEW})
    try:
        forms = tmp / "app" / "src" / "pages" / "Forms.tsx"
        # rename 된 '시트' 행의 실제 줄번호를 소스에서 관찰(=fiber 가 줄 신호)
        line = next(i for i, ln in enumerate(forms.read_text(encoding="utf-8").splitlines(), 1)
                    if NEW in ln and "<dt>시트</dt>" in ln)
        ev = ev_mod.build_evidence(_FakeC(
            component_hint=NEW, anchor_tag="div", anchor_label="시트3명",
            body="x 표시한 거 파트는 없애줘", route="/forms",
            source={"file": "app/src/pages/Forms.tsx", "component": "Forms", "line": line},
            intent={"type": "delete"},
        ), tmp)
        isp = intent_mod.classify(ev)
        plans = prim_mod.plan(isp, ev)
        comp = comp_mod.compile_and_apply(plans, ev, tmp, 902, dry_run=True)
        d = next((a for a in comp["applied"] if a["primitive"] == "delete_node"), None)
        verified = d and d.get("verified")
        row_ok = bool(verified) and any("시트" in (m.get("text") or "") for m in verified)
        print(f"  {PASS if isp['class']=='element_removal' else FAIL} class={isp['class']}")
        print(f"  {PASS if d else FAIL} delete_node fast-path 검증됨(line={line}, 새 클래스 {NEW})")
        print(f"  {PASS if row_ok else FAIL} 검증된 노드가 '시트' 행: {verified}")
        return bool(isp["class"] == "element_removal" and d and row_ok)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _ambiguity_variant() -> bool:
    """F. 모호성: 끝상태 없는 티켓 → 추측 말고 ambiguous(clarify)."""
    print("\n── B-3. ambiguity: 끝상태 불명확 → clarify ──")
    ev = ev_mod.build_evidence(_FakeC(body="이거 좀 더 멋지게 해줘", anchor_tag="div",
                                      component_hint="whatever", route="/"), REPO)
    isp = intent_mod.classify(ev)
    plans = prim_mod.plan(isp, ev)
    ok = isp["class"] == "ambiguous" and plans and plans[0]["primitive"] == "clarify"
    print(f"  {PASS if ok else FAIL} class={isp['class']} primitive={plans[0]['primitive'] if plans else '—'} (추측 금지)")
    return ok


class _FakeC:
    """DevComment 덕타이핑 — held-out 변형 evidence 구성용."""
    def __init__(self, **kw):
        defaults = dict(id=900, route="/", anchor_selector=None, anchor_id=None,
                        component_hint=None, ancestor_hints=[], anchor_label=None, anchor_tag=None,
                        body="", drawing=None, source={}, before={}, intent={})
        defaults.update(kw)
        for k, v in defaults.items():
            setattr(self, k, v)


def main() -> int:
    results = {
        "A. 정적(리터럴 0)": static_check(),
        "B-1. suppression rename+중립값": _suppression_variant(),
        "B-2. delete rename+line": _delete_variant(),
        "B-3. ambiguity clarify": _ambiguity_variant(),
    }
    print("\n══ held-out 요약 ══")
    for k, v in results.items():
        print(f"  {PASS if v else FAIL} {k}")
    allok = all(results.values())
    print(f"\n{'✅ 일반화 증명 통과 — 어떤 분기도 held-out 이름/값을 사전 참조하지 않음.' if allok else '❌ 일부 실패.'}")
    return 0 if allok else 1


if __name__ == "__main__":
    raise SystemExit(main())
