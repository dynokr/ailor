"""Anchor Verifier + Deterministic Transform Compiler (제안서 §3.4·§3.5).
- Anchor Verifier: ast-helper(verify) 로 노드가 소스에 **존재+유일**함을 증명. 아니면 거부.
- Transform Compiler: PrimitivePlan + VerifiedAnchor → 실제 파일 변경.
  · TSX = AST(ts-morph via scripts/ast-helper.mjs)
  · CSS = `/* ailor-ticket-N */` 마커 블록 append(원시 문자열 replace 를 JSX 주수단으로 쓰지 않음)

티켓-특화 0: 모든 셀렉터/타깃/값은 plan.params(=관찰된 evidence)에서 온다.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
from pathlib import Path

# 앱 하위폴더(app.py·evidence.py 와 동일 규칙) — 외부 사이트는 AILOR_APP_SUBDIR 로 지정.
_APP_SUBDIR = os.environ.get("AILOR_APP_SUBDIR", "app")


def _src_dir(repo_root: Path) -> Path:
    return (repo_root / _APP_SUBDIR / "src") if _APP_SUBDIR else (repo_root / "src")


_HELPER = "scripts/ast-helper.mjs"
# 헬퍼 스크립트 + ts-morph(node_modules)는 항상 실제 repo 에서 resolve.
# (held-out 테스트는 타깃 파일을 임시 트리에 두지만 node 모듈은 실제 app/ 에만 있음.)
_REAL_REPO = Path(__file__).resolve().parent.parent


def _node(repo_root: Path, payload: dict, timeout: int = 30) -> dict:
    try:
        proc = subprocess.run(
            ["node", str(_REAL_REPO / _HELPER)],
            input=json.dumps(payload), text=True, capture_output=True,
            cwd=str(_REAL_REPO / "app"), timeout=timeout,
        )
    except (subprocess.TimeoutExpired, FileNotFoundError) as e:
        return {"ok": False, "error": f"node helper 실행 실패: {type(e).__name__}: {e}"}
    if proc.returncode != 0:
        return {"ok": False, "error": (proc.stderr or "non-zero exit")[:400]}
    try:
        return json.loads(proc.stdout.strip().splitlines()[-1])
    except (json.JSONDecodeError, IndexError):
        return {"ok": False, "error": f"helper 출력 파싱 실패: {proc.stdout[:200]}"}


def verify_anchor(repo_root: Path, file_rel: str, target: dict) -> dict:
    """노드 존재+유일 증명. {found, unique, count, matches} 또는 {ok:False}."""
    if not file_rel:
        return {"ok": False, "error": "source.file 없음 — 앵커 검증 불가"}
    r = _node(repo_root, {"cmd": "verify", "file": str(repo_root / file_rel), "target": target})
    if not r.get("ok"):
        return r
    return {"ok": True, "found": r.get("count", 0) > 0, "unique": bool(r.get("unique")),
            "count": r.get("count", 0), "matches": r.get("matches", [])}


def _apply_ast(repo_root: Path, file_rel: str, ops: list[dict]) -> dict:
    return _node(repo_root, {"cmd": "apply", "file": str(repo_root / file_rel), "ops": ops})


_MARKER = "ailor-ticket-{id}"


def append_css_marker(css_abs: Path, ticket_id, selector: str, declarations: str) -> dict:
    """CSS 파일 끝에 마커 블록을 append(또는 기존 블록 교체) — 멱등."""
    try:
        text = css_abs.read_text(encoding="utf-8")
    except OSError as e:
        return {"ok": False, "error": f"CSS 읽기 실패: {e}"}
    mk = _MARKER.format(id=ticket_id)
    block = f"/* {mk} */\n{selector} {{ {declarations.strip().rstrip(';')}; }}\n/* /{mk} */"
    pat = re.compile(r"/\* " + re.escape(mk) + r" \*/.*?/\* /" + re.escape(mk) + r" \*/", re.S)
    new = pat.sub(block, text) if pat.search(text) else (text.rstrip() + "\n\n" + block + "\n")
    if new == text:
        return {"ok": True, "changed": False}
    css_abs.write_text(new, encoding="utf-8")
    return {"ok": True, "changed": True, "selector": selector}


def _style_prop_from_body(body: str) -> str:
    return "background-color" if re.search(r"배경|background", body or "") else "color"


def compile_and_apply(plans: list[dict], ev: dict, repo_root: Path, ticket_id, dry_run: bool = False) -> dict:
    """fast_path plan 들을 결정적으로 적용. 반환: 적용/변경파일/실패/LLM필요 여부."""
    applied, changed_files, failed = [], [], []
    needs_llm = False
    css_dir = _src_dir(repo_root)

    for p in plans:
        prim = p["primitive"]
        if not p.get("fast_path"):
            needs_llm = True
            failed.append({"primitive": prim, "reason": "needs_llm", "missing": p.get("missing", [])})
            continue
        params = p.get("params") or {}

        if prim == "delete_node":
            file_rel = params.get("file")
            v = verify_anchor(repo_root, file_rel, params.get("target") or {})
            if not v.get("ok") or not v.get("found"):
                needs_llm = True
                failed.append({"primitive": prim, "reason": "anchor_not_found", "detail": v})
                continue
            if not v.get("unique"):
                needs_llm = True
                failed.append({"primitive": prim, "reason": "anchor_not_unique", "count": v.get("count")})
                continue
            if dry_run:
                applied.append({"primitive": prim, "file": file_rel, "dry_run": True, "verified": v.get("matches")})
                continue
            r = _apply_ast(repo_root, file_rel, [{"op": "delete_jsx", "target": params["target"]}])
            (applied if r.get("ok") and r.get("changed") else failed).append(
                {"primitive": prim, "file": file_rel, "result": r})
            if r.get("ok") and r.get("changed"):
                changed_files.append(file_rel)

        elif prim in ("suppress_pseudo_state", "append_css_rule"):
            css_file = params.get("css_file")
            if not css_file:
                hits = list(css_dir.rglob("*.css"))
                css_file = str(hits[0].relative_to(repo_root)) if hits else None
            if not css_file:
                needs_llm = True
                failed.append({"primitive": prim, "reason": "no_css_file"})
                continue
            selector = params.get("selector")
            declarations = params.get("declarations")
            if not declarations:  # style_change: 본문에서 속성 클래스 파생 + 명시값
                val = params.get("value")
                if not val or not selector:
                    needs_llm = True
                    failed.append({"primitive": prim, "reason": "no_value_or_selector"})
                    continue
                declarations = f"{_style_prop_from_body(ev.get('body'))}: {val}"
            if dry_run:
                applied.append({"primitive": prim, "css": css_file, "selector": selector,
                                "declarations": declarations, "dry_run": True})
                continue
            r = append_css_marker(repo_root / css_file, ticket_id, selector, declarations)
            if r.get("ok") and r.get("changed"):
                applied.append({"primitive": prim, "css": css_file, "selector": selector})
                changed_files.append(css_file)
            elif r.get("ok"):
                applied.append({"primitive": prim, "css": css_file, "note": "이미 적용됨(멱등)"})
            else:
                failed.append({"primitive": prim, "result": r})
        else:
            needs_llm = True
            failed.append({"primitive": prim, "reason": "no_compiler_for_primitive"})

    return {"applied": applied, "changed_files": sorted(set(changed_files)),
            "failed": failed, "needs_llm": needs_llm}
