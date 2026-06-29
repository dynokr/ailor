"""Primitive Registry (제안서 §3.3) — IntentSpec + Evidence → PrimitivePlan[].
일반 프리미티브만 안다. **앱 셀렉터/라벨/값/핸들러 문자열은 사전에 모른다** — 전부 관찰된
evidence 에서 채운다. 전제조건이 충족되면 fast_path(무-LLM 결정적), 아니면 needs_llm.

레지스트리는 "path_motion → path-follow 헬퍼"까지만 알고, 앱-특화 목적지/핸들러는 모른다.
그래서 모션/새동작/와이어링은 대개 needs_llm 으로 떨어진다(제안서 §5 정직).
"""
from __future__ import annotations

import re

_CAMEL2KEBAB = re.compile(r"([a-z0-9])([A-Z])")


def _kebab(prop: str) -> str:
    return _CAMEL2KEBAB.sub(r"\1-\2", prop).lower()


def _camel(prop: str) -> str:
    parts = prop.strip().split("-")
    return parts[0] + "".join(p.title() for p in parts[1:])


# CSS shorthand → before.style(camel) 키 별칭(관찰된 휴식값을 중립값으로 쓸 때).
_PROP_ALIAS = {"background": "backgroundColor", "border": "borderColor",
               "border-color": "borderColor", "box-shadow": "boxShadow"}


def _neutral_from_before(prop: str, before_style: dict):
    for key in (_camel(prop), _PROP_ALIAS.get(prop, "")):
        if key and before_style.get(key) is not None:
            return before_style.get(key)
    return None


def _plan(primitive, fast, missing, params, rationale):
    return {"primitive": primitive, "fast_path": bool(fast and not missing),
            "missing": missing, "params": params, "rationale": rationale}


def _anchor_target(ev: dict) -> dict:
    """관찰된 anchor → ast-helper 가 쓰는 JSX 디스크립터(앱 문자열 하드코딩 0)."""
    a = ev.get("anchor") or {}
    src = ev.get("source") or {}
    t = {}
    if a.get("tag"):
        t["tag"] = a["tag"]
    if a.get("component"):
        t["classIncludes"] = a["component"]
    if a.get("anchor_id"):
        t["idAttr"] = a["anchor_id"]
    if src.get("component"):
        t["component"] = src["component"]
    # 관찰된 React fiber source.line 이 가장 정밀한 discriminator. 있으면 그걸 쓰고,
    # 런타임 label(보간으로 소스 텍스트와 불일치 가능)은 textIncludes 로 넣지 않는다.
    if src.get("line"):
        t["line"] = src["line"]
    elif a.get("label"):
        t["textIncludes"] = (a["label"] or "").strip()[:24]
    return t


def _suppress_params(ev: dict):
    """suppression: 매칭된 pseudo 규칙의 속성 + 중립값(before/non-pseudo 에서 파생)."""
    css = ev.get("matched_css") or []
    comp = (ev.get("anchor") or {}).get("component")
    pseudo = next((r for r in css if r.get("pseudo") and comp and comp in r["selector"]), None)
    if not pseudo:
        return None, ["pseudo_rule"]
    base = next((r for r in css if not r.get("pseudo") and comp and comp in r["selector"]), None)
    before_style = (ev.get("before") or {}).get("style") or {}
    decls = []
    for chunk in pseudo["declarations"].split(";"):
        if ":" not in chunk:
            continue
        prop = chunk.split(":")[0].strip()
        if not prop:
            continue
        neutral = None
        if base:  # 같은 컴포넌트의 non-hover 규칙에서 같은 속성
            bm = re.search(re.escape(prop) + r"\s*:\s*([^;]+)", base["declarations"])
            if bm:
                neutral = bm.group(1).strip()
        if neutral is None:  # before(관찰된 휴식 상태) 스타일 — shorthand 별칭 포함
            neutral = _neutral_from_before(prop, before_style)
        if neutral is not None:
            decls.append(f"{_kebab(prop)}: {neutral}")
    if not decls:
        return None, ["neutral_value"]
    return {"selector": pseudo["selector"], "declarations": "; ".join(decls) + ";",
            "css_file": pseudo["file"]}, []


def _explicit_value(ev: dict):
    """본문/intent 에 명시된 구체값(색/픽셀) — 없으면 None(추측 금지)."""
    raw = ev.get("intent_raw") or {}
    if raw.get("value"):
        return raw["value"]
    body = ev.get("body") or ""
    m = re.search(r"#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)|\b\d+px\b", body)
    return m.group(0) if m else None


def plan(intent_spec: dict, ev: dict) -> list[dict]:
    cls = intent_spec.get("class")
    plans: list[dict] = []
    target = _anchor_target(ev)

    if cls == "element_removal":
        # 유일성은 컴파일 시 Anchor Verifier(ast-helper verify)가 증명. label 있으면 fast 후보.
        has_locator = bool(target.get("line") or target.get("textIncludes") or target.get("idAttr"))
        plans.append(_plan("delete_node", has_locator, [] if has_locator else ["unique_locator"],
                           {"file": (ev.get("source") or {}).get("file"), "target": target},
                           "관찰된 anchor 로 유일 JSX 노드 삭제(verifier 가 유일성 증명)"))

    elif cls == "style_suppression":
        params, missing = _suppress_params(ev)
        plans.append(_plan("suppress_pseudo_state", params is not None, missing,
                           params or {}, "pseudo 규칙 속성을 before/non-hover 중립값으로 덮어써 변화 억제"))

    elif cls == "style_change":
        val = _explicit_value(ev)
        comp = (ev.get("anchor") or {}).get("component")
        plans.append(_plan("append_css_rule", bool(val and comp),
                           [] if (val and comp) else ["explicit_value"] if not val else ["selector"],
                           {"selector": f".{comp}" if comp else None, "value": val,
                            "css_file": (ev.get("matched_css") or [{}])[0].get("file")},
                           "관찰된 셀렉터에 명시값으로 스타일 규칙 append(값 없으면 추측 금지→LLM)"))

    elif cls == "path_motion":
        # 헬퍼 SHAPE 는 알지만 목적지 anchor 는 앱-특화 → 관찰된 evidence 에 없으면 needs_llm.
        draw = ev.get("drawing") or {}
        plans.append(_plan("invoke_motion_helper", False, ["destination_anchor"],
                           {"helper": "followPath", "subject": draw.get("subject"),
                            "destination": draw.get("destination"), "samples": draw.get("path_samples")},
                           "곡선 path-follow 헬퍼 호출(목적지 앵커는 LLM 이 소스에서 확정)"))

    elif cls == "motion_effect":
        plans.append(_plan("invoke_motion_helper", False, ["helper_lib", "trigger_wiring"],
                           {"helper": "floatUp", "subject": (ev.get("anchor") or {}).get("label"),
                            "target": target},
                           "등장/상승 모션 헬퍼를 트리거 핸들러에 연결(헬퍼 라이브러리+와이어링=LLM)"))

    elif cls == "existing_control_wiring":
        plans.append(_plan("wrap_existing_handler", False, ["handler_binding"],
                           {"target": target}, "기존 컨트롤의 핸들러를 의도 동작에 연결(바인딩=LLM)"))

    elif cls == "stateful_new_behavior":
        plans.append(_plan("stateful_behavior", False, ["new_state", "new_markup"],
                           {"target": target}, "새 상태/마크업(모달 등) 추가 — 창작 필요=LLM"))

    elif cls in ("resize", "layout_move"):
        # 구체 크기/위치값이 없으면 추측 금지(magnitude만으론 결정 불가) → LLM.
        val = _explicit_value(ev)
        plans.append(_plan("append_css_rule", bool(val), ["explicit_value"] if not val else [],
                           {"selector": f".{(ev.get('anchor') or {}).get('component')}", "value": val},
                           "명시 치수/위치값 있으면 CSS append, 없으면 LLM(magnitude 추측 금지)"))

    elif cls == "text_change":
        plans.append(_plan("replace_text", False, ["replacement_text"],
                           {"target": target}, "교체 문자열이 명시 안 되면 LLM"))

    else:  # ambiguous
        plans.append(_plan("clarify", False, ["end_state"], {},
                           "끝 상태 불명확 — 추측 금지, 사용자에게 clarify"))

    return plans
