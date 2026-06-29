"""Ticket Evidence Builder (제안서 §3.1) — 티켓의 *관찰된* 사실만 한 객체로 모은다.
수정 코드 없음. 답을 알고 작성한 분기·문자열 0. 입력의 anchor·소스 스팬·before 기하/스타일·
그림 타깃/samples·매칭 CSS 만 구조화한다. Intent Classifier·Primitive Registry·Verifier의 공통 입력.

`c` 는 DevComment(또는 같은 속성을 가진 객체) — getattr 로 덕타이핑해 app.py 와 디커플.
"""
from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any, Optional

# 앱 하위폴더(app.py 와 동일 규칙) — 외부 사이트는 AILOR_APP_SUBDIR 로 지정. src 가 루트 직하면 "".
_APP_SUBDIR = os.environ.get("AILOR_APP_SUBDIR", "app")


def _src_dir(repo_root: Path) -> Path:
    return (repo_root / _APP_SUBDIR / "src") if _APP_SUBDIR else (repo_root / "src")

_STYLE_GEO = ("width", "height", "fontSize", "fontWeight", "color", "backgroundColor",
              "display", "position", "borderRadius", "textAlign", "gap")


def _g(c: Any, name: str, default=None):
    return getattr(c, name, default) if not isinstance(c, dict) else c.get(name, default)


def _source_snippet(src: dict, repo_root: Path, ctx: int = 12) -> list[str]:
    if not src or not src.get("file") or not src.get("line"):
        return []
    try:
        ln = int(src["line"])
        lines = (repo_root / src["file"]).read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError, ValueError, TypeError):
        return []
    start, end = max(1, ln - ctx), min(len(lines), ln + ctx)
    return [f"{i}:{lines[i - 1]}" for i in range(start, end + 1)]


_CSS_CACHE: dict[str, list[Path]] = {}


def _matched_css(classes: list[str], repo_root: Path, cap: int = 10) -> list[dict]:
    classes = [x for x in dict.fromkeys(classes) if x]
    if not classes:
        return []
    key = str(repo_root)
    if key not in _CSS_CACHE:
        src = _src_dir(repo_root)
        _CSS_CACHE[key] = list(src.rglob("*.css")) if src.exists() else []
    out: list[dict] = []
    for path in _CSS_CACHE[key]:
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        rel = str(path.relative_to(repo_root))
        for cls in classes:
            for m in re.finditer(r"([^{}]*\." + re.escape(cls) + r"[^{}]*)\{([^{}]*)\}", text):
                sel = " ".join(m.group(1).split())
                decls = " ".join(m.group(2).split())
                rule = {"selector": sel, "declarations": decls, "file": rel,
                        "pseudo": (":hover" in sel or ":focus" in sel or ":active" in sel)}
                if rule not in out:
                    out.append(rule)
                if len(out) >= cap:
                    return out
    return out


# ── 그림(빨간펜) 해석 — 캡처된 stroke(shape/delta/pts/targets)를 사람이 읽는 스펙으로.
# (이전엔 죽은 interpretation 만 읽어 방향·곡선·O/X 를 전부 흘렸다. 여기서 stroke 에서 직접 surface.)
def _xy(p):
    try:
        return round(float(p["x"])), round(float(p["y"]))
    except (TypeError, ValueError, KeyError):
        return None


def _seglen(a, b):
    return ((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2) ** 0.5


def _resample(clean, n):
    if len(clean) <= n:
        return clean
    cum = [0.0]
    for i in range(1, len(clean)):
        cum.append(cum[-1] + _seglen(clean[i - 1], clean[i]))
    total = cum[-1] or 1.0
    out, j = [], 0
    for k in range(n):
        target = total * k / (n - 1)
        while j < len(cum) - 1 and cum[j + 1] < target:
            j += 1
        out.append(clean[min(j, len(clean) - 1)])
    return out


def _stroke_samples(strokes):
    """가장 긴 이동 stroke 를 chord 정규화 경유점 [along,perp] 으로(곡선 모양 보존)."""
    best, best_chord = None, 0.0
    for st in strokes:
        if not isinstance(st, dict):
            continue
        clean = [p for p in (_xy(q) for q in (st.get("pts") or [])) if p]
        if len(clean) < 3:
            continue
        chord = _seglen(clean[0], clean[-1])
        if chord > best_chord:
            best_chord, best = chord, clean
    if not best or best_chord < 60:
        return [], 0.0
    ax, ay = best[0]; bx, by = best[-1]
    ux, uy = (bx - ax) / best_chord, (by - ay) / best_chord
    nxx, nyy = -uy, ux
    wp = _resample(best, 9)
    samples = [[round(((x - ax) * ux + (y - ay) * uy) / best_chord, 3),
                round(((x - ax) * nxx + (y - ay) * nyy) / best_chord, 3)] for (x, y) in wp]
    max_perp = max((abs(s[1]) for s in samples), default=0.0)
    return samples, max_perp


def _dir_word(delta):
    if not isinstance(delta, dict):
        return None
    dx, dy = delta.get("x") or 0, delta.get("y") or 0
    if abs(dx) < 8 and abs(dy) < 8:
        return None
    parts = []
    if dy < -12:
        parts.append("위")
    elif dy > 12:
        parts.append("아래")
    if dx < -12:
        parts.append("왼쪽")
    elif dx > 12:
        parts.append("오른쪽")
    return "".join(parts) or None


def _clean_label(s):
    """타깃 라벨 정리 — 페이지 전체 텍스트 같은 거대 blob 제거, 짧고 의미있는 것만."""
    if not isinstance(s, str):
        return None
    s = s.replace("\n", " ").strip()
    return s if 0 < len(s) <= 24 else None


# 위젯의 gesture.shape 는 부정확(스와이프→cross, X→arrow) → pts 기하로 직접 재도출.
def _ccw(a, b, c):
    return (c[1] - a[1]) * (b[0] - a[0]) > (b[1] - a[1]) * (c[0] - a[0])


def _seg_cross(p1, p2, p3, p4):
    return _ccw(p1, p3, p4) != _ccw(p2, p3, p4) and _ccw(p1, p2, p3) != _ccw(p1, p2, p4)


def _polys_cross(a, b):
    for i in range(len(a) - 1):
        for j in range(len(b) - 1):
            if _seg_cross(a[i], a[i + 1], b[j], b[j + 1]):
                return True
    return False


def _pathlen(pts):
    return sum(_seglen(pts[i - 1], pts[i]) for i in range(1, len(pts))) if len(pts) > 1 else 0.0


def _drawing_evidence(d: Optional[dict]) -> dict:
    if not isinstance(d, dict):
        return {"has": False}
    raw = d.get("strokes") or []
    clean_strokes, labels_by_stroke, all_labels = [], [], []
    for st in raw:
        if not isinstance(st, dict):
            continue
        pts = [p for p in (_xy(q) for q in (st.get("pts") or [])) if p]
        labs = [l for l in (_clean_label(tg.get("label") if isinstance(tg, dict) else tg)
                            for tg in (st.get("targets") or [])) if l]
        clean_strokes.append(pts)
        labels_by_stroke.append(labs)
        all_labels += labs

    # X 마크: 서로 교차하는 두 '마크형(짧은)' 획 쌍. 긴 스와이프 제외.
    # 타깃 = 교차하는 두 획의 *공통* 라벨(=X 센트로이드 위 요소)으로 귀속(노이즈 컷).
    x_pairs, x_targets = 0, []
    short_idx = [i for i, s in enumerate(clean_strokes)
                 if len(s) >= 2 and _seglen(s[0], s[-1]) < 160 and _pathlen(s) < 240]
    for a in range(len(short_idx)):
        for b in range(a + 1, len(short_idx)):
            i, j = short_idx[a], short_idx[b]
            if _polys_cross(_resample(clean_strokes[i], 8), _resample(clean_strokes[j], 8)):
                x_pairs += 1
                common = [l for l in labels_by_stroke[i] if l in labels_by_stroke[j]]
                if common:
                    x_targets.append(common[0])   # 가장 구체적(첫=최단경로 자식) 공통 라벨
    has_x = x_pairs > 0
    x_targets = list(dict.fromkeys(x_targets))
    # O 마크: 닫힌 고리(끝점이 시작 근처 + 경로가 chord 보다 충분히 긴 단일 획)
    has_o = False
    for s in clean_strokes:
        if len(s) >= 6:
            chord, plen = _seglen(s[0], s[-1]), _pathlen(s)
            if plen > 80 and chord < 0.45 * plen:
                has_o = True; break

    samples, max_perp = _stroke_samples(raw)
    curved = max_perp > 0.08
    # 방향·주체·도착 = 가장 긴(이동) 획 기준
    longest_i, longest_chord = None, 0.0
    for i, s in enumerate(clean_strokes):
        if len(s) >= 2 and _seglen(s[0], s[-1]) > longest_chord:
            longest_chord, longest_i = _seglen(s[0], s[-1]), i
    direction, subject, destination = None, None, None
    if longest_i is not None and longest_chord > 40:
        s = clean_strokes[longest_i]
        direction = _dir_word({"x": s[-1][0] - s[0][0], "y": s[-1][1] - s[0][1]})
        labs = labels_by_stroke[longest_i]
        if labs:
            subject = labs[0]
            destination = labs[-1] if len(labs) > 1 else None
    if not subject and all_labels:
        subject = all_labels[0]

    # 사람이 읽는 요약 — 기하 기반(위젯 라벨 무시)
    bits = []
    if has_x:
        tgt = ", ".join(x_targets[:3]) if x_targets else (", ".join(dict.fromkeys(all_labels[:3])) or "대상")
        bits.append(f"X 표시 {x_pairs}개 → {tgt} (지목/삭제)")
    if has_o:
        bits.append(f"O 표시(강조) → {', '.join(dict.fromkeys(all_labels[:3])) or '대상'}")
    if longest_chord > 60:  # 이동/스와이프 획
        line = "이동 획"
        if subject and destination and subject != destination:
            line += f" {subject}→{destination}"
        elif subject:
            line += f" (주체 {subject})"
        if direction:
            line += f" · {direction} 방향"
        if samples:
            line += " · " + ("곡선 경로(직선 보간 금지, samples 따라)" if curved else "거의 직선")
        bits.append(line)
    return {"has": True, "targets": list(dict.fromkeys(all_labels))[:6],
            "subject": subject, "destination": destination, "direction": direction,
            "path_samples": samples, "path_curved": curved,
            "has_x_mark": has_x, "x_count": x_pairs, "x_targets": x_targets, "has_o_mark": has_o,
            "summary": " · ".join(bits) if bits else "그림 있음(형태 불명확)"}


def build_evidence(c: Any, repo_root: Path) -> dict:
    """DevComment → TicketEvidence(검증 전 관찰 사실의 구조화 묶음)."""
    src = _g(c, "source") if isinstance(_g(c, "source"), dict) else {}
    before = _g(c, "before") if isinstance(_g(c, "before"), dict) else {}
    style = (before.get("style") or {}) if isinstance(before, dict) else {}
    anc = _g(c, "ancestor_hints") or []
    classes = [_g(c, "component_hint")] + ([x for x in anc if isinstance(x, str)] if isinstance(anc, list) else [])
    return {
        "id": _g(c, "id"),
        "route": _g(c, "route"),
        "body": _g(c, "body") or "",
        "anchor": {
            "anchor_id": _g(c, "anchor_id"),
            "selector": _g(c, "anchor_selector"),
            "component": _g(c, "component_hint"),
            "label": _g(c, "anchor_label"),
            "tag": _g(c, "anchor_tag"),
            "ancestor_hints": [x for x in anc if isinstance(x, str)][:6] if isinstance(anc, list) else [],
        },
        "source": {
            "file": src.get("file"), "line": src.get("line"), "col": src.get("col"),
            "component": src.get("component"), "chain": src.get("chain"),
            "confidence": src.get("confidence"),
            "snippet": _source_snippet(src, repo_root),
        },
        "before": {
            "rect": before.get("rect") if isinstance(before, dict) else None,
            "style": {k: style.get(k) for k in _STYLE_GEO if k in style},
            "parent_style": before.get("parent_style") if isinstance(before, dict) else None,
            "text": before.get("text") if isinstance(before, dict) else None,
            "fp": before.get("fp") if isinstance(before, dict) else None,
        },
        "matched_css": _matched_css(classes, repo_root),
        "drawing": _drawing_evidence(_g(c, "drawing")),
        "intent_raw": _g(c, "intent") if isinstance(_g(c, "intent"), dict) else {},
    }
