"""Ailor — 독립형 QA/코멘트 리뷰 백엔드 (FastAPI + SQLite, 의존성 최소).

theus(sfcmo)에 내장돼 있던 dev-comment / QA-session 백엔드를 그대로 떼어와 자립화한 것.
- 자체 SQLite(ailor.db) — 외부 앱 DB에 안 묶임
- /api/comments* (핀 코멘트 CRUD·export·screenshot·similar·재앵커)
- /api/qa/*       (배치 라이프사이클: requested→processing(claim)→in_review→done)
- AI 협업 루프: claim → GET /api/qa/next(한 건씩) → POST /comments/{id}/address(증빙 필수) → 사람 verify

실행:  pip install -r requirements.txt && uvicorn app:app --reload --port 8400
"""
from __future__ import annotations

import base64
import json as _json
import os
import re
import subprocess
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Iterator, Optional

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import PlainTextResponse, Response
from pydantic import BaseModel
from sqlalchemy import JSON, Boolean, DateTime, Float, ForeignKey, Integer, String, Text, create_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker

# ─────────────────────────── DB ───────────────────────────
DB_PATH = Path(__file__).parent / "ailor.db"
engine = create_engine(f"sqlite:///{DB_PATH}", future=True, connect_args={"check_same_thread": False})
SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False, future=True)


# SQLite는 기본적으로 FK를 강제하지 않음 → ondelete=CASCADE 가 작동하게 연결마다 PRAGMA 켬(고아 row 방지).
from sqlalchemy import event as _sa_event


@_sa_event.listens_for(engine, "connect")
def _enable_sqlite_fk(dbapi_conn, _rec):
    cur = dbapi_conn.cursor()
    cur.execute("PRAGMA foreign_keys=ON")
    cur.close()


def _now() -> datetime:
    return datetime.utcnow()


class Base(DeclarativeBase):
    pass


class DevComment(Base):
    __tablename__ = "dev_comments"
    id: Mapped[int] = mapped_column(primary_key=True)
    parent_id: Mapped[Optional[int]] = mapped_column(ForeignKey("dev_comments.id", ondelete="CASCADE"), nullable=True, index=True)
    project: Mapped[str] = mapped_column(String(64), default="default", index=True)
    route: Mapped[str] = mapped_column(String(255), default="/", index=True)
    anchor_selector: Mapped[Optional[str]] = mapped_column(String(512))
    anchor_id: Mapped[Optional[str]] = mapped_column(String(128))
    component_hint: Mapped[Optional[str]] = mapped_column(String(128))
    ancestor_hints: Mapped[list] = mapped_column(JSON, default=list)
    anchor_label: Mapped[Optional[str]] = mapped_column(String(280))
    anchor_tag: Mapped[Optional[str]] = mapped_column(String(40))
    rel_x: Mapped[float] = mapped_column(Float, default=0.5)
    rel_y: Mapped[float] = mapped_column(Float, default=0.5)
    vp_x: Mapped[float] = mapped_column(Float, default=0.5)
    vp_y: Mapped[float] = mapped_column(Float, default=0.5)
    author: Mapped[str] = mapped_column(String(64), default="me")
    body: Mapped[str] = mapped_column(Text, default="")
    resolved: Mapped[bool] = mapped_column(Boolean, default=False, index=True)
    status: Mapped[str] = mapped_column(String(16), default="open", index=True)  # open|addressed|verified|failed|reopened|needs_info
    dev_note: Mapped[Optional[str]] = mapped_column(Text)
    # 에이전트가 "모호해서 추측 불가"라 판단해 사용자에게 띄운 되묻기 질문(status=needs_info일 때). 답하면 비움.
    clarification: Mapped[Optional[str]] = mapped_column(Text)
    batch_id: Mapped[Optional[int]] = mapped_column(ForeignKey("qa_batches.id", ondelete="SET NULL"), nullable=True, index=True)
    kind: Mapped[Optional[str]] = mapped_column(String(24), default="general")
    priority: Mapped[Optional[str]] = mapped_column(String(4), default="P2")
    fix_evidence: Mapped[Optional[dict]] = mapped_column(JSON)
    element_rect: Mapped[Optional[dict]] = mapped_column(JSON)
    area_rect: Mapped[Optional[dict]] = mapped_column(JSON)
    screenshot: Mapped[Optional[str]] = mapped_column(Text)
    # 손그림 주석(빨간펜) — 이 코멘트에 귀속. {strokes:[{style,pts:[{x,y}]}], vw, vh, route}
    # 벡터로 저장 → 추후 멀티모달이 화살표·X·O·드래그를 구조화 스펙으로 해석하는 입력.
    drawing: Mapped[Optional[dict]] = mapped_column(JSON)
    # 코멘트 남긴 순간 React dev fiber에서 뽑은 정확한 소스 위치 {file,line,col,component,chain,confidence}
    # 에이전트가 grep 없이 해당 file:line으로 직행 → QA 해결 시간 단축의 핵심 입력.
    source: Mapped[Optional[dict]] = mapped_column(JSON)
    # before-snapshot(기준 상태: rect/스타일/이웃) + 휴리스틱 intent — 자가 검증·의도 정량화 입력.
    before: Mapped[Optional[dict]] = mapped_column("before_snap", JSON)  # 'before'는 SQL 키워드 → 컬럼명 분리
    intent: Mapped[Optional[dict]] = mapped_column(JSON)
    # 자가 검증(Phase C) 마지막 결과 {passed, checks:[{name,passed,detail}], changed_files, at}
    self_check: Mapped[Optional[dict]] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now, index=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=_now, onupdate=_now)


class QABatch(Base):
    __tablename__ = "qa_batches"
    id: Mapped[int] = mapped_column(primary_key=True)
    project: Mapped[str] = mapped_column(String(64), default="default", index=True)
    title: Mapped[str] = mapped_column(String(255), default="")
    status: Mapped[str] = mapped_column(String(16), default="requested", index=True)  # requested|processing|in_review|done
    summary: Mapped[Optional[str]] = mapped_column(Text)
    claimed_by: Mapped[Optional[str]] = mapped_column(String(64))
    requested_at: Mapped[datetime] = mapped_column(DateTime, default=_now, index=True)
    processed_at: Mapped[Optional[datetime]] = mapped_column(DateTime)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=_now, onupdate=_now)


Base.metadata.create_all(engine)

# 경량 마이그레이션 — 기존 ailor.db에 drawing 컬럼이 없으면 추가(SQLite ADD COLUMN)
with engine.begin() as _conn:
    _cols = {r[1] for r in _conn.exec_driver_sql("PRAGMA table_info(dev_comments)").fetchall()}
    if "drawing" not in _cols:
        _conn.exec_driver_sql("ALTER TABLE dev_comments ADD COLUMN drawing JSON")
    if "source" not in _cols:
        _conn.exec_driver_sql("ALTER TABLE dev_comments ADD COLUMN source JSON")
    if "before_snap" not in _cols:
        _conn.exec_driver_sql("ALTER TABLE dev_comments ADD COLUMN before_snap JSON")
    if "intent" not in _cols:
        _conn.exec_driver_sql("ALTER TABLE dev_comments ADD COLUMN intent JSON")
    if "self_check" not in _cols:
        _conn.exec_driver_sql("ALTER TABLE dev_comments ADD COLUMN self_check JSON")
    if "clarification" not in _cols:
        _conn.exec_driver_sql("ALTER TABLE dev_comments ADD COLUMN clarification TEXT")


@contextmanager
def get_session() -> Iterator[Session]:
    s = SessionLocal()
    try:
        yield s
        s.commit()
    except Exception:
        s.rollback()
        raise
    finally:
        s.close()


# ─────────────────────────── App ───────────────────────────
app = FastAPI(title="Ailor QA API")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
_PRIO_RANK = {"P0": 0, "P1": 1, "P2": 2}
# 속도 우선: 비전 PNG 강제 열람·렌더-검증 게이트를 끔(정확도용이나 느림). 실사용 시 True로.
_STRICT_GATES = False
# 배치 브라우저 Verifier — 패치된 앱이 도는 dev 서버. env 로 덮어쓰기.
_VERIFY_BASE_URL = os.environ.get("AILOR_VERIFY_URL", "http://localhost:5173")
_VERIFY_HEADLESS = os.environ.get("AILOR_VERIFY_HEADLESS", "1") != "0"
_HI = ("anchor_selector", "anchor_id", "component_hint", "anchor_label", "anchor_tag", "route")


_SURROGATE = re.compile(r"[\ud800-\udfff]")


def _desur(obj):
    """문자열의 외톨이 surrogate(잘린 이모지 절반) 제거 — JSON/UTF-8 직렬화 크래시 방지."""
    if isinstance(obj, str):
        return _SURROGATE.sub("", obj) if _SURROGATE.search(obj) else obj
    if isinstance(obj, list):
        return [_desur(x) for x in obj]
    if isinstance(obj, dict):
        return {k: _desur(v) for k, v in obj.items()}
    return obj


def _cdto(c: DevComment) -> dict:
    return _desur({
        "id": c.id, "parent_id": c.parent_id, "project": c.project, "route": c.route,
        "anchor_selector": c.anchor_selector, "anchor_id": c.anchor_id, "component_hint": c.component_hint,
        "ancestor_hints": c.ancestor_hints or [], "anchor_label": c.anchor_label, "anchor_tag": c.anchor_tag,
        "rel_x": c.rel_x, "rel_y": c.rel_y, "vp_x": c.vp_x, "vp_y": c.vp_y,
        "author": c.author, "body": c.body, "resolved": c.resolved, "status": c.status,
        "dev_note": c.dev_note, "clarification": c.clarification, "batch_id": c.batch_id, "kind": c.kind or "general", "priority": c.priority or "P2",
        "fix_evidence": c.fix_evidence, "element_rect": c.element_rect, "area_rect": c.area_rect,
        "has_screenshot": bool(c.screenshot), "drawing": c.drawing, "source": c.source,
        "before": c.before, "intent": c.intent, "self_check": c.self_check,
        "created_at": c.created_at.isoformat() if c.created_at else None,
    })


def _bcomments(s: Session, bid: int) -> list[DevComment]:
    return (s.query(DevComment).filter(DevComment.batch_id == bid, DevComment.parent_id.is_(None))
            .order_by(DevComment.created_at.asc()).all())


def _bdto(b: QABatch, comments: list[DevComment] | None = None) -> dict:
    counts = {"total": 0, "open": 0, "addressed": 0, "verified": 0, "failed": 0, "reopened": 0}
    cdtos = None
    if comments is not None:
        cdtos = [_cdto(c) for c in comments]
        counts["total"] = len(comments)
        for c in comments:
            counts[c.status] = counts.get(c.status, 0) + 1
    return {
        "id": b.id, "project": b.project, "title": _desur(b.title), "status": b.status, "summary": _desur(b.summary),
        "claimed_by": b.claimed_by,
        "requested_at": b.requested_at.isoformat() if b.requested_at else None,
        "processed_at": b.processed_at.isoformat() if b.processed_at else None,
        "counts": counts, "comments": cdtos,
    }


def _tgt_str(t: dict) -> str:
    name = t.get("hint") or t.get("selector") or t.get("tag") or "?"
    lab = t.get("label")
    role = t.get("role")
    nth = t.get("nth")
    pre = f"[{role}] " if role else ""
    suf = f' "{lab[:24]}"' if lab else ""
    nths = f" ({nth}번째)" if isinstance(nth, int) and nth > 1 else ""
    return f"{pre}{name}{suf}{nths}"


def _rect_center(r):
    try:
        return (float(r["x"]) + float(r["w"]) / 2, float(r["y"]) + float(r["h"]) / 2)
    except (TypeError, ValueError, KeyError):
        return None


def _contains(outer, inner) -> bool:
    """outer rect가 inner를 (거의) 포함 → 조상-자손 관계(이동이 아니라 중첩)."""
    try:
        return (float(outer["x"]) <= float(inner["x"]) + 2 and float(outer["y"]) <= float(inner["y"]) + 2
                and float(outer["x"]) + float(outer["w"]) >= float(inner["x"]) + float(inner["w"]) - 2
                and float(outer["y"]) + float(outer["h"]) >= float(inner["y"]) + float(inner["h"]) - 2)
    except (TypeError, ValueError, KeyError):
        return False


def _stroke_subject(st: dict) -> str | None:
    """획의 targets에서 '주체(start)→도착(end)'를 추론. role이 없으면 순서(첫=start, 끝=end)로 폴백.
    start/end가 충분히 떨어져 있고(>120px) 중첩(조상-자손) 아니면 이동/지시로 본다 → 그 외엔 단일 주체."""
    tg = [t for t in (st.get("targets") or []) if isinstance(t, dict)]
    if not tg:
        return None
    frm = next((t for t in tg if t.get("role") == "start"), None) or tg[0]
    to = next((t for t in tg if t.get("role") == "end"), None) or (tg[-1] if len(tg) > 1 else None)
    fk = frm.get("selector") or frm.get("hint")
    tk = (to.get("selector") or to.get("hint")) if to else None
    if to and tk != fk:
        fr, tr = frm.get("rect"), to.get("rect")
        fc, tc = _rect_center(fr), _rect_center(tr)
        nested = (isinstance(fr, dict) and isinstance(tr, dict)
                  and (_contains(tr, fr) or _contains(fr, tr)))
        far = bool(fc and tc and ((fc[0] - tc[0]) ** 2 + (fc[1] - tc[1]) ** 2) ** 0.5 > 120)
        if far and not nested:
            return f"🎯 주체(start): {_tgt_str(frm)} → 도착(end): {_tgt_str(to)}"
    return f"🎯 대상: {_tgt_str(frm)}"


# 대상 프로젝트 루트/앱 위치 — 외부 사이트에 붙일 땐 환경변수로 가리킨다.
#   AILOR_PROJECT_ROOT : 소스 읽기·AST 편집을 허용할 루트(기본=이 레포)
#   AILOR_APP_SUBDIR   : 그 루트 아래 프런트 앱 폴더(기본 "app"; src가 루트 직하면 "")
# 소스 디렉터리 = <root>/<subdir>/src  (기본 ".../Ailor/app/src")
_REPO_ROOT = Path(os.environ.get("AILOR_PROJECT_ROOT") or Path(__file__).resolve().parent.parent).resolve()
_APP_SUBDIR = os.environ.get("AILOR_APP_SUBDIR", "app")
_APP_SRC = (_REPO_ROOT / _APP_SUBDIR / "src") if _APP_SUBDIR else (_REPO_ROOT / "src")


def _safe_repo_path(file_rel: str) -> str:
    """file_rel 이 repo 내부인지 검증 — '..'·절대경로로 repo 밖 파일을 쓰는 경로 탈출 차단."""
    if not file_rel or not isinstance(file_rel, str):
        raise HTTPException(400, "file 경로 누락")
    try:
        p = (_REPO_ROOT / file_rel).resolve()
        rel = p.relative_to(_REPO_ROOT)  # repo 밖이면 ValueError
    except (ValueError, OSError):
        raise HTTPException(400, f"허용되지 않은 경로(repo 밖): {file_rel}")
    return str(rel)


def _norm_source(src):
    """소스 매핑 정규화: 크기 가드 + 절대경로를 repo-상대로(덜 새고 이식성↑)."""
    if not isinstance(src, dict):
        return None
    try:
        if len(_json.dumps(src)) > 4000:
            return None
    except (TypeError, ValueError):
        return None
    f = src.get("file")
    if isinstance(f, str):
        try:
            src = {**src, "file": str(Path(f).resolve().relative_to(_REPO_ROOT))}
        except (ValueError, OSError):
            src = {**src, "file": None}  # repo 밖 경로 → 드롭(임의 파일 경로 노출/읽기 차단)
    return src


def _cap_json(d, limit: int):
    """JSON dict 크기 가드 — 과대 페이로드는 버림(작아야 정상)."""
    if not isinstance(d, dict):
        return None
    try:
        return d if len(_json.dumps(d)) <= limit else None
    except (TypeError, ValueError):
        return None


def _intent_str(c: DevComment) -> str | None:
    i = c.intent if isinstance(c.intent, dict) else None
    if not i or not i.get("type"):
        return None
    if i.get("type") == "other" or i.get("needs_clarification"):
        return "🎯 의도: 불명확 — 확인 필요(휴리스틱 신뢰도 낮음, raw 코멘트로 판단)"
    bits = [str(i["type"])]
    if i.get("trigger"):
        bits.append(f"@{i['trigger']}")
    if i.get("magnitude"):
        bits.append("↑" if i["magnitude"] == "up" else "↓")
    if i.get("direction"):
        bits.append(f"→{i['direction']}")
    if i.get("value"):
        bits.append(f"={i['value']}")
    if i.get("reference"):
        bits.append("(기준요소 비교)")
    conf = i.get("confidence")
    return f"🎯 의도(추정): {' '.join(bits)}" + (f" · conf {conf}" if conf is not None else "")


def _baseline_str(c: DevComment) -> str | None:
    b = c.before if isinstance(c.before, dict) else None
    if not b:
        return None
    st = b.get("style") or {}
    r = b.get("rect") or {}
    bits = []
    if st.get("fontSize"):
        bits.append(f"font {st['fontSize']}")
    if r.get("w") is not None:
        bits.append(f"{r.get('w')}×{r.get('h')}")
    if st.get("color"):
        bits.append(f"color {st['color']}")
    if st.get("gap") and st.get("gap") not in ("normal", "0px"):
        bits.append(f"gap {st['gap']}")
    return ("📐 기준: " + " · ".join(bits)) if bits else None


# ── Phase D: 영향 범위(blast-radius) — 공용 컴포넌트 과편집 경고 ──
_BLAST_CACHE: dict[str, dict | None] = {}  # 컴포넌트→결과(반복 grep 비용 절감; 프로세스 수명 동안)


def _blast_radius(c: DevComment) -> dict | None:
    """컴포넌트가 여러 파일에서 쓰이면 공용일 가능성 → 안 적힌 화면 회귀 주의. repo grep(캐시·짧은 타임아웃)."""
    s = c.source if isinstance(c.source, dict) else None
    comp = (s or {}).get("component") if s else None
    if not comp or not comp[:1].isupper():  # 컴포넌트(대문자)만, 소문자 host 태그 제외
        return None
    if comp in _BLAST_CACHE:
        return _BLAST_CACHE[comp]
    src_dir = _APP_SRC
    if not src_dir.exists():
        return None
    try:
        out = subprocess.run(
            ["grep", "-rlE", rf"\b{re.escape(comp)}\b", "--include=*.tsx", "--include=*.jsx", "--include=*.ts", str(src_dir)],
            capture_output=True, text=True, timeout=3,
        )
    except (subprocess.SubprocessError, OSError):
        return None
    files = [ln for ln in out.stdout.splitlines() if ln.strip()]
    rels = []
    for f in files[:8]:
        try:
            rels.append(str(Path(f).relative_to(_REPO_ROOT)))
        except ValueError:
            rels.append(f)
    result = {"component": comp, "count": len(files), "files": rels}
    _BLAST_CACHE[comp] = result
    return result


def _blast_str(c: DevComment) -> str | None:
    br = _blast_radius(c)
    if not br or br["count"] <= 1:
        return None
    return f"⚠️ 영향 범위: <{br['component']}> {br['count']}개 파일에서 사용 — 공용 컴포넌트일 수 있음(인스턴스 단위로 신중히, 안 적힌 화면 회귀 주의)"


# ── Phase C: 자가 검증(acceptance contract) ──
def _numpx(v):
    if isinstance(v, (int, float)):
        return float(v)
    if not isinstance(v, str):
        return None
    m = re.match(r"\s*(-?\d+(?:\.\d+)?)", v)
    return float(m.group(1)) if m else None


def _area(r):
    if not isinstance(r, dict):
        return None
    w, h = _numpx(r.get("w")), _numpx(r.get("h"))
    return (w * h) if (w is not None and h is not None) else None


_DYNAMIC_RE = re.compile(
    r"인터[렉랙]션|애니메이션|효과|호버|마우스\s*오버|클릭하면|누르면|눌르면|드래그|슬라이[딩드]|"
    r"올라오|올라가|떠오|날아가|날라가|채워질|채워지|움직|부드럽게|"
    r"interaction|animation|hover|on\s*click|slide|fly|float|grow|transition|drag"
)

# 무엇을·어떻게 바꿀지가 비어있는 '소망형' 요청(끝 상태 미지정) — 추측하면 빗나간다.
# 추측해서 구현할 '실행 가능한 신호'(트리거/방향/구체 동작). 하나라도 있으면 질문하지 않고 구현한다.
# (틀린 구현은 반려 한 번이면 끝 — 쉬운 걸 되묻는 마찰이 더 비싸다. 사용자 피드백 반영.)
_ACTIONABLE_RE = re.compile(
    r"누르면|눌르면|클릭|탭|호버|마우스\s*오버|드래그|스와이프|채워질|채워지|열리|닫히|로드|진입|불러올|"   # 트리거
    r"위로|위쪽|아래|좌측|우측|왼쪽|오른쪽|가운데|중앙|상단|하단|"                                       # 방향
    r"색|컬러|배경|굵게|얇게|크게|작게|키워|키우|줄여|줄이|늘려|넓|좁|간격|여백|패딩|마진|정렬|맞춰|"     # 속성/크기/정렬
    r"삭제|없애|지워|제거|이동|옮겨|옮기|만들|생성|추가|연결|넣어|붙여|바꿔|교체|"                        # 동작
    r"hover|click|drag|slide|fly|float|left|right|up|down|color|background|delete|remove|move|align|bigger|smaller|connect|add|create"
)


def _clarify_question(i: dict, typ: str, body: str) -> str:
    """무엇이 비었는지로 '딱 1개'의 되물음을 생성. 동적 요청이면 시작↔끝 상태부터."""
    if typ == "interaction" or _DYNAMIC_RE.search(body):
        return "원하는 인터랙션의 '발동(트리거)'과 '끝 상태'를 한 줄로 확정해 주세요 (예: '+ 클릭 → 이모지가 0.3s 동안 위로 떠서 장바구니 아이콘으로 빨려 들어감')."
    if typ == "move":
        return "어느 방향으로 얼마나 옮길까요? (예: 오른쪽 16px)"
    if typ == "resize":
        return "얼마나 키울/줄일까요? (예: 16px → 20px)"
    if typ == "restyle":
        return "어떤 값으로 바꿀까요? (예: 색 #2F6BFF · 굵게)"
    return "정확히 무엇을, 어떤 최종 상태로 바꾸길 원하나요? 대상 1가지·원하는 결과 1가지만 알려주세요."


def _clarify(c: DevComment) -> dict | None:
    """되묻기는 '추측조차 불가능한' 코멘트에만(보수적). 신호가 하나라도 있으면 구현하게 둔다.
    질문 조건(모두 충족): ① 그림 없음 ② 구체값(px/색)·방향·트리거 intent 없음 ③ 분류가 'other'(미분류)
    ④ 본문에 실행 가능한 동작 단서(_ACTIONABLE_RE)도 전혀 없음. → 그제서야 '진짜 막막'으로 판단."""
    if c.drawing:
        return None
    i = c.intent if isinstance(c.intent, dict) else {}
    body = c.body or ""
    typ = i.get("type") or "other"
    if typ != "other":              # 이미 실행 가능한 유형(move/resize/restyle/interaction/delete/…)으로 분류됨 → 구현
        return None
    if i.get("value") or i.get("direction") or i.get("trigger"):
        return None
    if _ACTIONABLE_RE.search(body):  # 본문에 트리거/방향/구체 동작 단서가 있음 → 추측 가능, 구현
        return None
    return {"question": _clarify_question(i, typ, body)}


def _contract(c: DevComment) -> dict:
    """intent → 통과해야 할 단언 목록.
    동적(인터렉션/애니메이션/호버/클릭) 요청은 정적 before/after 스냅샷으로 검증 불가 → manual(사람 검증).
    그림이 있는 코멘트도 시각 의도라 manual. 정적 시각 변경만 자동 self-check."""
    i = c.intent if isinstance(c.intent, dict) else {}
    typ = i.get("type") or "other"
    if c.drawing or typ in ("interaction", "other") or _DYNAMIC_RE.search(c.body or ""):
        return {"type": typ, "magnitude": i.get("magnitude"), "direction": i.get("direction"), "checks": ["manual"]}
    checks = {
        "resize": ["size_changed"], "move": ["position_changed"], "delete": ["removed"],
        "restyle": ["style_changed"], "text": ["text_changed"], "spacing": ["spacing_changed"],
        "align": ["alignment_changed"],
    }.get(typ, ["manual"])
    return {"type": typ, "magnitude": i.get("magnitude"), "direction": i.get("direction"), "checks": checks}


# 트리거 '클래스' 키워드(키워드→정확코드 ❌ — 어떤 상호작용을 거는지의 분류만).
_HOVER_RE = re.compile(r"호버|마우스\s*(오버|올리|대|갖다)|hover|mouseover")
_DRAG_RE = re.compile(r"드래그|슬라이[딩드]|drag|slid")
_CLICK_RE = re.compile(r"클릭|누르면|눌르면|누를|탭|버튼|담기|click|tap|press")
# suppression: '바뀌지/변하지 않게 유지' — 트리거를 걸어도 값이 그대로여야.
_SUPPRESS_RE = re.compile(r"안\s*(변|바뀌|바꾸)|변하지\s*않|바뀌지\s*않|유지|그대로|없게|않게|disable|no\s*hover")


def _trigger_for(c: DevComment) -> str:
    """관찰된 intent/본문에서 어떤 상호작용을 거는지 분류(앱 핸들러 문자열은 모름)."""
    body = c.body or ""
    typ = (c.intent or {}).get("type") if isinstance(c.intent, dict) else None
    if typ == "delete":
        return "none"
    # range/슬라이더 입력은 드래그(키 입력으로 input 발화)
    if (c.anchor_tag == "input") or _DRAG_RE.search(body):
        return "drag"
    if _HOVER_RE.search(body):
        return "hover"
    if _CLICK_RE.search(body):
        return "click"
    return "none"


def _render_contract(c: DevComment) -> dict:
    """티켓 → 브라우저에서 통과해야 할 render-contract.
    정적 self-check(_contract)가 못 보는 *동적·시각* 의도를 실제 트리거로 검증한다.
    티켓-특화 0: trigger/check는 의도 분류로 파생, 앵커/값은 관찰된 evidence에서만."""
    body = c.body or ""
    typ = (c.intent or {}).get("type") if isinstance(c.intent, dict) else None
    trigger = _trigger_for(c)
    dynamic = bool(c.drawing) or bool(_DYNAMIC_RE.search(body)) or trigger != "none"
    evidence = {"anchor_id": c.anchor_id, "selector": c.anchor_selector,
                "comp": c.component_hint, "label": c.anchor_label, "tag": c.anchor_tag}
    checks: list[str] = []
    suppress_prop = None
    if typ == "delete":
        checks = ["removed"]
        trigger = "none"
    elif _SUPPRESS_RE.search(body) and trigger in ("hover", "drag", "click"):
        # 호버해도 값이 안 바뀌어야(색·배경 등). 어떤 속성이든 시각 subset 불변을 본다.
        checks = ["style_unchanged_on_trigger"]
    elif dynamic:
        checks = ["visible_not_clipped", "trigger_change"]
        if _comment_path_samples(c) and trigger == "click":
            checks.append("path_fidelity")
    else:
        checks = ["visible_not_clipped"]  # 정적 시각 — 가시성 sanity(정밀 검증은 static self-check)
    return {"route": c.route, "trigger": trigger, "checks": checks,
            "evidence": evidence, "suppress_prop": suppress_prop,
            "path_samples": _comment_path_samples(c) or [], "dynamic": dynamic}


def _ticket_for_verify(c: DevComment) -> dict:
    """DevComment → BrowserVerifier 입력 티켓."""
    rc = _render_contract(c)
    return {"id": c.id, "route": rc["route"], "trigger": rc["trigger"], "checks": rc["checks"],
            "evidence": rc["evidence"], "suppress_prop": rc["suppress_prop"],
            "path_samples": rc["path_samples"]}


# ── QA 엔진 파이프라인(제안서 §3.1~3.6): Evidence→Intent→Primitive→(Anchor Verifier)→Compiler ──
# 일반 모션 헬퍼 API 문서 — LLM 폴백이 '창작' 대신 그대로 호출하게(앱 셀렉터/값은 LLM 이 소스서 확정).
_HELPER_API_DOCS = (
    "followPath(emoji:string, fromEl:Element|null, toEl:Element|null, samples:[along,perp][], ticket?:number): "
    "그림 곡선 경로를 따라 이모지가 fromEl→toEl 이동(직선 보간 금지). samples 는 chord 정규화 경유점. "
    "효과요소에 data-ailor-ticket=ticket 마커. | "
    "floatUp(emoji:string, fromEl:Element|null, ticket?:number): 작은 사본이 위로 떠올라 페이드. "
    "두 헬퍼는 일반 라이브러리(app/src/ailor-fx.ts) — 없으면 insert 후 사용."
)
# LLM 폴백이 반환해야 할 엄격 JSON 스키마(배치당 1콜).
_FALLBACK_OUTPUT_SCHEMA = {
    "type": "array",
    "items": {"ticket_id": "int", "file": "수정할 파일(allowed_files 중)",
              "op": "delete_jsx|set_attr|wrap_handler|ensure_import|ensure_const|append_css|replace_exact",
              "target": "{tag?,classIncludes?,textIncludes?,idAttr?,component?,line?} (JSX op)",
              "params": "op별 인자(name/value/code/declarations/selector/find/replace 등) — 전부 관찰된 evidence 에서",
              "rationale": "왜 이 수정인지(관찰 근거)"},
}


def _engine_analyze(c: DevComment, apply: bool = False):
    """한 티켓 파이프라인. apply=True 면 fast-path 를 결정적으로 실제 적용, 아니면 dry-run 분석."""
    from evidence import build_evidence
    from intent import classify
    from primitives import plan as plan_primitives
    from compiler import compile_and_apply
    ev = build_evidence(c, _REPO_ROOT)
    isp = classify(ev)
    plans = plan_primitives(isp, ev)
    comp = compile_and_apply(plans, ev, _REPO_ROOT, c.id, dry_run=(not apply))
    return ev, isp, plans, comp


def _fallback_packet(c: DevComment, ev: dict, isp: dict, plans: list) -> dict:
    """미해결 티켓의 LLM 폴백 패킷(Evidence + 허용 파일/스팬 + verifier 계약 + 헬퍼 문서)."""
    rc = _render_contract(c)
    src = ev.get("source") or {}
    allowed = [x for x in [src.get("file")] + [r.get("file") for r in (ev.get("matched_css") or [])] if x]
    return {
        "ticket_id": c.id, "route": c.route, "body": c.body,
        "intent": isp, "plan_hint": plans,
        "evidence": {"anchor": ev.get("anchor"), "source": {k: src.get(k) for k in ("file", "line", "col", "component")},
                     "source_snippet": src.get("snippet"), "before": ev.get("before"),
                     "matched_css": ev.get("matched_css"), "drawing": ev.get("drawing")},
        "allowed_files": list(dict.fromkeys(allowed)),
        "verifier_contract": {"trigger": rc["trigger"], "checks": rc["checks"]},
        "helper_api": _HELPER_API_DOCS,
        "output_schema": _FALLBACK_OUTPUT_SCHEMA,
        "rules": "앵커/클래스/값은 반드시 이 evidence 의 관찰된 소스·CSS·DOM·그림에서. 답을 알고 박은 문자열 ❌. "
                 "끝상태 불명확이면 op 대신 clarify.",
    }


def _cmp(x0, x1):
    if x0 is None or x1 is None:
        return 0
    return 1 if x1 > x0 else (-1 if x1 < x0 else 0)


def _eval_check(name: str, intent: dict, before: dict | None, after: dict | None, route: str | None = None):
    """(passed: bool|None, detail). None=수동확인. 방향/속성/크기 신호를 요청 의도로 좁혀 평가."""
    b, a = (before or {}), (after or {})
    resolved = a.get("resolved", True)
    bs, as_ = (b.get("style") or {}), (a.get("style") or {})
    br, ar = (b.get("rect") or {}), (a.get("rect") or {})
    pbs, pas = (b.get("parent_style") or {}), (a.get("parent_style") or {})
    mag = (intent or {}).get("magnitude")
    direction = (intent or {}).get("direction")
    value = (intent or {}).get("value")

    if name == "removed":
        if resolved is not False:
            return False, "요소가 아직 존재함 ✗"
        if route is not None and a.get("route") not in (None, route):
            return None, f"다른 라우트({a.get('route')})에서 캡처 — 올바른 페이지에서 삭제 재확인 필요"
        if a.get("page_ready") is False:
            return None, "페이지 준비 안 됨 — 삭제 확인 불가"
        return True, "요소 사라짐 ✓"

    # 이하 모든 체크는 같은 요소가 해결돼야 평가 가능(미해결=잘못 수정/사라짐)
    if resolved is False:
        return False, "after 스냅샷에서 요소 미해결 — 같은 요소 확인 불가(통과 불가)"

    if name == "size_changed":
        fb, fa = _numpx(bs.get("fontSize")), _numpx(as_.get("fontSize"))
        wb, wa = _numpx(bs.get("width")), _numpx(as_.get("width"))
        hb, ha = _numpx(bs.get("height")), _numpx(as_.get("height"))
        # fontSize·명시 width/height 델타만 신뢰(rect-area는 부모 리플로우 반영이라 단독 통과 불가)
        sigs = [_cmp(fb, fa), _cmp(wb, wa), _cmp(hb, ha)]
        want = 1 if mag == "up" else (-1 if mag == "down" else 0)
        ok = any(s == want for s in sigs) if want else any(s != 0 for s in sigs)
        return bool(ok), f"font {bs.get('fontSize')}→{as_.get('fontSize')} · w {bs.get('width')}→{as_.get('width')} · h {bs.get('height')}→{as_.get('height')}"

    if name == "position_changed":
        dx = (_numpx(ar.get("x")) or 0) - (_numpx(br.get("x")) or 0)
        dy = (_numpx(ar.get("y")) or 0) - (_numpx(br.get("y")) or 0)
        if direction == "left":
            ok = dx < -2
        elif direction == "right":
            ok = dx > 2
        elif direction == "up":
            ok = dy < -2
        elif direction == "down":
            ok = dy > 2
        else:
            ok = abs(dx) > 2 or abs(dy) > 2
        return bool(ok), f"이동 dx={dx:.0f} dy={dy:.0f} (요청 {direction or '임의'})"

    if name == "style_changed":
        diff_all = [k for k in bs if bs.get(k) != as_.get(k)]
        if value:  # 색상 값 요청 → color/backgroundColor가 바뀌어야
            changed = [k for k in ("color", "backgroundColor") if bs.get(k) != as_.get(k)]
            return (len(changed) > 0), f"색 변경: {', '.join(changed) or '없음'} (전체: {', '.join(diff_all[:5]) or '없음'})"
        if bs.get("fontWeight") != as_.get("fontWeight"):  # 굵기
            return True, f"fontWeight {bs.get('fontWeight')}→{as_.get('fontWeight')}"
        return (len(diff_all) > 0), f"바뀐 스타일: {', '.join(diff_all[:6]) or '없음'}"

    if name == "text_changed":
        return (b.get("text") != a.get("text")), f'"{(b.get("text") or "")[:18]}"→"{(a.get("text") or "")[:18]}"'

    if name == "spacing_changed":
        keys = ["gap", "marginTop", "marginRight", "marginBottom", "marginLeft", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft"]
        bb = {k: bs.get(k) for k in keys}
        aa = {k: as_.get(k) for k in keys}
        bb["parent.gap"], aa["parent.gap"] = pbs.get("gap"), pas.get("gap")
        diffs = [k for k in bb if bb.get(k) != aa.get(k)]
        if mag in ("up", "down"):
            want = 1 if mag == "up" else -1
            signed = [_cmp(_numpx(bb.get(k)), _numpx(aa.get(k))) for k in diffs]
            ok = any(s == want for s in signed)
        else:
            ok = len(diffs) > 0
        return bool(ok), f"간격 변화: {', '.join(diffs) or '없음'} (요청 {mag or '임의'})"

    if name == "alignment_changed":
        sigs = []
        if bs.get("textAlign") != as_.get("textAlign"):
            sigs.append(f"textAlign {bs.get('textAlign')}→{as_.get('textAlign')}")
        if pbs.get("justifyContent") != pas.get("justifyContent"):
            sigs.append("parent.justify")
        if pbs.get("alignItems") != pas.get("alignItems"):
            sigs.append("parent.align")
        dx = (_numpx(ar.get("x")) or 0) - (_numpx(br.get("x")) or 0)
        if abs(dx) > 2:
            sigs.append(f"x이동 {dx:.0f}")
        return (len(sigs) > 0), ("정렬 변화: " + ", ".join(sigs) if sigs else "정렬 변화 없음")

    return None, "자동 검증 대상 아님 — 수동/동작 확인 필요"


def _source_str(c: DevComment) -> str | None:
    """코멘트가 가리킨 정확한 소스 위치(file:line:col + 컴포넌트). 에이전트가 grep 없이 직행."""
    s = c.source if isinstance(c.source, dict) else None
    if not s or not s.get("file"):
        return None
    loc = str(s["file"])
    if s.get("line"):
        loc += f":{s['line']}" + (f":{s['col']}" if s.get("col") else "")
    comp = s.get("component")
    chain = s.get("chain") or []
    tail = f" — <{comp}>" if comp else ""
    if isinstance(chain, list) and len(chain) > 1:
        tail += f" (in {' › '.join(str(x) for x in chain[:4])})"
    if s.get("confidence") == "approx":
        tail += " ~근사(조상 추정)"
    return f"📍 `{loc}`{tail}"


def _source_snippet(c: DevComment, ctx: int = 14) -> list[str]:
    """source.file:line 주변 코드 ±ctx줄을 export에 인라인 — 에이전트가 파일을 Read 안 해도 되게(속도)."""
    s = c.source if isinstance(c.source, dict) else None
    if not s or not s.get("file") or not s.get("line"):
        return []
    try:
        ln = int(s["line"])
        lines = (_REPO_ROOT / s["file"]).read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError, ValueError, TypeError):
        return []
    start, end = max(1, ln - ctx), min(len(lines), ln + ctx)
    out = [f"    ```tsx  // {s['file']}  ({start}–{end}, 🎯={ln})"]
    for i in range(start, end + 1):
        out.append(f"    {'🎯' if i == ln else '  '}{i:>4}│ {lines[i - 1]}")
    out.append("    ```")
    return out


_CSS_PATHS: list[Path] | None = None


def _css_rules(c: DevComment, cap: int = 8) -> list[str]:
    """component_hint/ancestor_hints 클래스에 매칭되는 CSS 규칙을 export에 인라인(스타일·애니메이션 작업 즉시)."""
    classes: list[str] = []
    if c.component_hint:
        classes.append(c.component_hint)
    if isinstance(c.ancestor_hints, list):
        classes += [x for x in c.ancestor_hints[:4] if isinstance(x, str)]
    classes = list(dict.fromkeys(classes))
    if not classes:
        return []
    global _CSS_PATHS
    if _CSS_PATHS is None:
        src = _APP_SRC
        _CSS_PATHS = list(src.rglob("*.css")) if src.exists() else []
    out: list[str] = []
    for path in _CSS_PATHS:
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        rel = path.relative_to(_REPO_ROOT)
        for cls in classes:
            # 선택자에 .cls 가 들어간 단순 규칙 블록(중첩 없는 flat CSS 가정)
            for m in re.finditer(r"([^{}]*\." + re.escape(cls) + r"[^{}]*)\{([^{}]*)\}", text):
                sel = " ".join(m.group(1).split())
                body = " ".join(m.group(2).split())
                rule = f"    {sel} {{ {body} }}"
                if rule not in out:
                    out.append(rule)
                if len(out) >= cap:
                    break
            if len(out) >= cap:
                break
        if len(out) >= cap:
            break
    return (["    ⟨매칭 CSS 규칙⟩"] + out) if out else []


def _xy(p) -> tuple[int, int] | None:
    try:
        return round(float(p["x"])), round(float(p["y"]))
    except (TypeError, ValueError, KeyError, IndexError):
        return None


def _seglen(a, b) -> float:
    return ((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2) ** 0.5


def _resample_path(clean: list, n: int) -> list:
    """폴리라인을 arc-length 균등 n개 경유점으로 리샘플(곡선 모양 보존)."""
    if len(clean) <= n:
        return clean
    cum = [0.0]
    for i in range(1, len(clean)):
        cum.append(cum[-1] + _seglen(clean[i - 1], clean[i]))
    total = cum[-1]
    if total <= 0:
        return [clean[0]]
    out, j = [], 0
    for k in range(n):
        t = total * k / (n - 1)
        while j < len(clean) - 2 and cum[j + 1] < t:
            j += 1
        seg = (cum[j + 1] - cum[j]) or 1
        f = (t - cum[j]) / seg
        out.append((round(clean[j][0] + (clean[j + 1][0] - clean[j][0]) * f),
                    round(clean[j][1] + (clean[j + 1][1] - clean[j][1]) * f)))
    return out


def _path_spec(st: dict, indent: str) -> list[str]:
    """획의 실제 경로(곡률·방향·경유점)를 스펙으로 surface. 그림이 직선이 아니면
    '직선 보간 금지 + 경유점' 을 명시 → 에이전트가 그림의 흐름대로 곡선 애니메이션을 만들게.
    이동 획(시작↔끝이 충분히 떨어진 열린 획)에서만. 기존 pts로 동작(재캡처 불필요)."""
    pts = st.get("pts")
    if not isinstance(pts, list) or len(pts) < 3:
        return []
    clean = [p for p in (_xy(q) for q in pts) if p]
    if len(clean) < 3:
        return []
    arclen = sum(_seglen(clean[i - 1], clean[i]) for i in range(1, len(clean)))
    chord = _seglen(clean[0], clean[-1])
    if chord < 60 or arclen <= 0:
        return []  # 작은/닫힌 획 → 경로 의미 없음
    straightness = chord / arclen          # 1=완전 직선
    if straightness > 0.92:
        return []                          # 거의 직선이면 강조 불필요
    # 현(start→end) 대비 최대 수직 편차 = 아치 굽힘 크기/방향
    ax, ay = clean[0]
    bx, by = clean[-1]
    ux, uy = (bx - ax) / chord, (by - ay) / chord
    maxdev = 0.0
    for (x, y) in clean:
        cross = (x - ax) * uy - (y - ay) * ux     # 부호 = 현의 어느 쪽
        if abs(cross) > abs(maxdev):
            maxdev = cross
    # ── chord 정규화 경유점(회전·크기 불변) → live from→to에 그대로 매핑해 '그린 곡선' 재현.
    # along=현 방향 진행(0~1), perp=현 수직 편차(현 길이 비율, 부호=좌우). px 좌표가 아니라
    # 이 정규화 쌍을 줘야 에이전트가 실제 위치/스케일에 맞춰 같은 모양을 그릴 수 있다.
    nxx, nyy = -uy, ux                         # 현의 법선(perp 부호 기준)
    wp = _resample_path(clean, 9)
    samples = []
    for (x, y) in wp:
        rx, ry = x - ax, y - ay
        samples.append([round((rx * ux + ry * uy) / chord, 3), round((rx * nxx + ry * nyy) / chord, 3)])
    looped = straightness < 0.45              # 많이 휘면 루프/큰 곡선
    shape = "루프/큰 곡선" if looped else "곡선(아치)"
    sjson = "[" + ",".join(f"[{a},{p}]" for a, p in samples) + "]"
    return [
        f"{indent}    - 🛣️ 경로 모양: {shape} — 직선 아님(길이비 {straightness:.2f}, 1=직선) · 현 대비 최대 굽힘 {round(abs(maxdev))}px",
        f"{indent}      ⚠️ **translate(A→B) 직선 보간 금지.** 아래 정규화 경유점(chord 기준 [진행0~1, 수직±])을 live from→to에 매핑해 '그린 곡선 그대로' 움직여라(임의의 아치 ❌):",
        f"{indent}      samples = {sjson}",
        f"{indent}      // 재현(그대로 사용): from·to = 화면좌표(중심).",
        f"{indent}      // const dx=to.x-from.x, dy=to.y-from.y, L=Math.hypot(dx,dy)||1, nx=-dy/L, ny=dx/L;",
        f"{indent}      // const path = samples.map(([al,pe]) => [from.x+dx*al+nx*pe*L, from.y+dy*al+ny*pe*L]);",
        f"{indent}      // 그 path를 따라 이동(offset-path:path('M..L..') + offset-distance, 또는 path점들로 translate 키프레임).",
    ]


def _comment_path_samples(c: DevComment) -> list | None:
    """그림에서 가장 큰 이동 스트로크의 chord-정규화 경유점([along,perp]) — followPath 헬퍼 인자."""
    d = c.drawing
    strokes = d.get("strokes") if isinstance(d, dict) else None
    if not isinstance(strokes, list):
        return None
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
        return None
    ax, ay = best[0]
    bx, by = best[-1]
    ux, uy = (bx - ax) / best_chord, (by - ay) / best_chord
    nxx, nyy = -uy, ux
    wp = _resample_path(best, 9)
    return [[round(((x - ax) * ux + (y - ay) * uy) / best_chord, 3),
             round(((x - ax) * nxx + (y - ay) * nyy) / best_chord, 3)] for (x, y) in wp]


def _drawing_targets_brief(c: DevComment) -> str:
    """그림이 가리킨 주 대상들(스트로크별 start) 간략 나열."""
    d = c.drawing
    strokes = d.get("strokes") if isinstance(d, dict) else None
    out = []
    for st in (strokes or []):
        tg = [t for t in (st.get("targets") or []) if isinstance(t, dict)] if isinstance(st, dict) else []
        if not tg:
            continue
        t = next((x for x in tg if x.get("role") == "start"), tg[0])
        lab = t.get("label")
        name = t.get("hint") or t.get("tag") or "?"
        s = f'{name} "{lab[:10]}"' if lab else name
        if s and s not in out:
            out.append(s)
    return "; ".join(out[:5]) or "?"


def _drawing_lines(c: DevComment, indent: str = "    ") -> list[str]:
    """손그림(빨간펜)을 에이전트가 읽는 구조 텍스트로. 방향(시작→끝)·가리킨 요소·합성 이미지 안내.
    PATCH로 들어온 임의 dict라 모든 접근을 방어(export가 500나지 않게)."""
    d = c.drawing
    strokes = d.get("strokes") if isinstance(d, dict) else None
    if not isinstance(strokes, list) or not strokes:
        return []
    head = f"{indent}- ✏️ 손그림 {len(strokes)}획 · 화면 {d.get('vw')}×{d.get('vh')}"
    if c.screenshot:
        head += f" · 합성 PNG: GET /api/comments/{c.id}/screenshot (그림+화면, 비전으로 해석)"
    out = [head]
    # 캡처측에서 생성한 자연어 해석(주체→도착) — 화살표가 '무엇을' 움직이는지 명시(주체 오해 방지).
    interp = d.get("interpretation") if isinstance(d, dict) else None
    if isinstance(interp, str) and interp.strip():
        out.append(f"{indent}    - 📝 해석(주체→도착): " + interp.replace("\n", f"\n{indent}      "))
    for i, st in enumerate(strokes, 1):
        if not isinstance(st, dict):
            continue
        pts = st.get("pts")
        if not isinstance(pts, list) or not pts:
            continue
        a, b = _xy(pts[0]), _xy(pts[-1])
        if not a or not b:
            continue
        tgts = "; ".join(_tgt_str(t) for t in (st.get("targets") or []) if isinstance(t, dict)) or "?"
        pspec = _path_spec(st, indent)   # 곡선 이동 경로면 비어있지 않음
        gs = ""
        g = st.get("gesture") if isinstance(st.get("gesture"), dict) else None
        if g and g.get("shape"):
            # 곡선 이동 획은 제스처 분류(특히 cross/line)가 부정확 → '이동 경로'로 표기해 오해 방지.
            if pspec:
                gs = " · 제스처: 이동 경로(곡선 — 아래 경로 참조)"
            else:
                meaning = {"arrow": "이동", "circle": "지목/강조", "cross": "삭제", "line": "정렬/구분", "dot": "지점"}.get(g["shape"], g["shape"])
                gs = f" · 제스처: {g['shape']}({meaning})"
                dl = g.get("delta")
                if isinstance(dl, dict) and (dl.get("x") or dl.get("y")):
                    gs += f" Δ({dl.get('x')},{dl.get('y')})"
        out.append(f"{indent}    - 획{i}: ({a[0]},{a[1]})→({b[0]},{b[1]}){gs} · 대상: {tgts}")
        # 저장된 해석이 없는 기존 그림도 순서/변위로 주체→도착을 추론해 명시(재캡처 불필요).
        if not (isinstance(interp, str) and interp.strip()):
            subj = _stroke_subject(st)
            if subj:
                out.append(f"{indent}        {subj}")
        # 그림의 실제 경로(곡률·경유점) — 직선이 아니면 그대로 surface(에이전트가 흐름대로 곡선 구현).
        out += pspec
    return out


# ── 코멘트 ──
class CommentCreate(BaseModel):
    project: str = "default"
    route: str = "/"
    anchor_selector: str | None = None
    anchor_id: str | None = None
    component_hint: str | None = None
    ancestor_hints: list[str] = []
    anchor_label: str | None = None
    anchor_tag: str | None = None
    rel_x: float = 0.5
    rel_y: float = 0.5
    vp_x: float = 0.5
    vp_y: float = 0.5
    author: str = "me"
    body: str
    parent_id: int | None = None
    kind: str = "general"
    priority: str = "P2"
    element_rect: dict | None = None
    area_rect: dict | None = None
    source: dict | None = None
    before: dict | None = None
    intent: dict | None = None
    screenshot: str | None = None


class CommentPatch(BaseModel):
    body: str | None = None
    resolved: bool | None = None
    status: str | None = None
    dev_note: str | None = None
    kind: str | None = None
    priority: str | None = None
    anchor_selector: str | None = None
    anchor_id: str | None = None
    component_hint: str | None = None
    ancestor_hints: list[str] | None = None
    anchor_label: str | None = None
    anchor_tag: str | None = None
    rel_x: float | None = None
    rel_y: float | None = None
    vp_x: float | None = None       # 재앵커(핀 드래그 이동) 시 문서 기준 좌표 갱신
    vp_y: float | None = None
    element_rect: dict | None = None  # 재앵커 시 새 앵커 요소의 rect 갱신
    route: str | None = None
    drawing: dict | None = None
    source: dict | None = None      # 재앵커 시 새 요소 기준으로 갱신
    before: dict | None = None      # 재앵커 시 baseline 갱신(stale 방지)
    screenshot: str | None = None   # 그림+화면 합성 PNG(data URL) — 에이전트 비전용


@app.get("/api/comments")
def list_comments(project: str = "default", route: str | None = None, include_resolved: bool = True) -> list[dict]:
    with get_session() as s:
        q = s.query(DevComment).filter(DevComment.project == project)
        if route is not None:
            q = q.filter(DevComment.route == route)
        if not include_resolved:
            q = q.filter(DevComment.resolved.is_(False))
        return [_cdto(c) for c in q.order_by(DevComment.created_at.asc()).all()]


@app.post("/api/comments")
def create_comment(body: CommentCreate) -> dict:
    text = (body.body or "").strip()
    if not text:
        raise HTTPException(400, "코멘트 내용이 필요합니다.")
    if body.screenshot and len(body.screenshot) > 3_500_000:
        body.screenshot = None
    with get_session() as s:
        if body.parent_id is not None and not s.get(DevComment, body.parent_id):
            raise HTTPException(404, "parent not found")
        c = DevComment(
            parent_id=body.parent_id, project=body.project, route=body.route,
            anchor_selector=body.anchor_selector, anchor_id=body.anchor_id, component_hint=body.component_hint,
            ancestor_hints=body.ancestor_hints or [], anchor_label=body.anchor_label, anchor_tag=body.anchor_tag,
            rel_x=body.rel_x, rel_y=body.rel_y, vp_x=body.vp_x, vp_y=body.vp_y,
            author=(body.author or "me")[:64], body=text, kind=(body.kind or "general")[:24],
            priority=(body.priority or "P2")[:4], element_rect=body.element_rect, area_rect=body.area_rect,
            source=_norm_source(body.source), before=_cap_json(body.before, 12000),
            intent=_cap_json(body.intent, 2000), screenshot=body.screenshot,
        )
        s.add(c)
        s.flush()
        # 루트 코멘트는 자동으로 '열린(requested)' 개선 요청에 합류 — 페이지 무관, 한 세션 = 한 배치로 누적.
        # 열린 배치가 없으면(첫 코멘트거나 직전 배치가 이미 처리됨) 새로 #N 생성.
        if c.parent_id is None:
            open_batch = (s.query(QABatch)
                          .filter(QABatch.project == body.project, QABatch.status == "requested")
                          .order_by(QABatch.requested_at.asc()).first())
            if not open_batch:
                n = s.query(QABatch).filter(QABatch.project == body.project).count()
                open_batch = QABatch(project=body.project, status="requested", title=f"개선 요청 #{n + 1}")
                s.add(open_batch)
                s.flush()
            c.batch_id = open_batch.id
            s.flush()
        return _cdto(c)


@app.patch("/api/comments/{cid}")
def patch_comment(cid: int, body: CommentPatch) -> dict:
    with get_session() as s:
        c = s.get(DevComment, cid)
        if not c:
            raise HTTPException(404, "not found")
        if body.body is not None:
            c.body = body.body.strip()
        if body.resolved is not None:
            c.resolved = body.resolved
        if body.status is not None:
            if body.status == "addressed":
                raise HTTPException(400, "addressed 는 /address 로만 가능(self-check 게이트 우회 금지)")
            if body.status == "verified":
                raise HTTPException(400, "verified 는 /qa/batches/{id}/verify 로만 가능(검증 우회 금지)")
            c.status = body.status
            if body.status in ("open", "reopened"):
                c.resolved = False
        if body.dev_note is not None:
            c.dev_note = body.dev_note
        if body.kind is not None:
            c.kind = body.kind[:24]
        if body.priority is not None:
            c.priority = body.priority[:4]
        for f in _HI:
            v = getattr(body, f)
            if v is not None:
                setattr(c, f, v)
        if body.ancestor_hints is not None:
            c.ancestor_hints = body.ancestor_hints
        if body.rel_x is not None:
            c.rel_x = body.rel_x
        if body.rel_y is not None:
            c.rel_y = body.rel_y
        if body.vp_x is not None:
            c.vp_x = body.vp_x
        if body.vp_y is not None:
            c.vp_y = body.vp_y
        if body.element_rect is not None:
            c.element_rect = body.element_rect
        if body.drawing is not None:
            d = body.drawing or None  # 빈 dict면 null로(지우기)
            if d is not None and len(_json.dumps(d)) > 1_000_000:
                raise HTTPException(400, "drawing too large")
            c.drawing = d
        if body.source is not None:
            c.source = _norm_source(body.source)
        if body.before is not None:
            c.before = _cap_json(body.before, 12000)
        if body.screenshot is not None:
            c.screenshot = body.screenshot if (body.screenshot and len(body.screenshot) <= 3_500_000) else None
        # 앵커/베이스라인/본문이 바뀌면 이전 self-check는 무효(stale 재사용 차단)
        if any(v is not None for v in (body.anchor_selector, body.anchor_id, body.component_hint, body.anchor_label, body.source, body.before, body.body)):
            c.self_check = None
        s.flush()
        return _cdto(c)


@app.delete("/api/comments/{cid}")
def delete_comment(cid: int) -> dict:
    with get_session() as s:
        c = s.get(DevComment, cid)
        if not c:
            raise HTTPException(404, "not found")
        s.delete(c)
    return {"ok": True}


@app.get("/api/comments/{cid}/screenshot")
def comment_screenshot(cid: int):
    with get_session() as s:
        c = s.get(DevComment, cid)
        if not c or not c.screenshot:
            raise HTTPException(404, "no screenshot")
        data = c.screenshot
    if "," in data:
        head, b64 = data.split(",", 1)
        mime = head.split(";")[0].replace("data:", "") or "image/png"
    else:
        b64, mime = data, "image/png"
    try:
        raw = base64.b64decode(b64)  # binascii.Error 는 ValueError 하위
    except ValueError:
        raise HTTPException(422, "스크린샷 데이터 손상(base64 디코드 실패)")
    return Response(content=raw, media_type=mime)


@app.get("/api/comments/similar")
def similar_comments(project: str = "default", route: str = "", component_hint: str = "", body: str = "") -> list[dict]:
    btoks = {t for t in (body or "").lower().split() if len(t) > 1}
    with get_session() as s:
        rows = s.query(DevComment).filter(DevComment.project == project, DevComment.parent_id.is_(None),
                                          DevComment.status != "verified").all()
        out = []
        for c in rows:
            score = 0
            if route and c.route == route:
                score += 1
            if component_hint and c.component_hint == component_hint:
                score += 2
            if btoks:
                overlap = len(btoks & {t for t in (c.body or "").lower().split() if len(t) > 1})
                if overlap >= 2:
                    score += overlap
            if score >= 2:
                out.append({**_cdto(c), "_score": score})
        out.sort(key=lambda x: -x["_score"])
        return out[:5]


@app.get("/api/comments/export")
def export_comments(project: str = "default", include_resolved: bool = False):
    with get_session() as s:
        q = s.query(DevComment).filter(DevComment.project == project)
        if not include_resolved:
            q = q.filter(DevComment.status.notin_(("verified",)))
        rows = q.order_by(DevComment.route.asc(), DevComment.created_at.asc()).all()
        threads = [c for c in rows if c.parent_id is None]
        replies: dict[int, list] = {}
        for c in rows:
            if c.parent_id is not None:
                replies.setdefault(c.parent_id, []).append(c)
    if not threads:
        return PlainTextResponse("# Dev Comments\n\n(열린 코멘트 없음)\n")
    lines = [f"# Dev Comments — {project}", ""]
    cur = None
    for c in threads:
        if c.route != cur:
            cur = c.route
            lines.append(f"\n### {cur}")
        anchor = c.component_hint or c.anchor_id or c.anchor_tag or "?"
        lines.append(f"- [#{c.id}] **{c.status.upper()}** near `{anchor}`"
                     + (f' ("{c.anchor_label}")' if c.anchor_label else "") + f' — "{c.body}" · {c.author}')
        _sl = _source_str(c)
        if _sl:
            lines.append(f"    - {_sl}")
        for _x in (_intent_str(c), _baseline_str(c)):
            if _x:
                lines.append(f"    - {_x}")
        _cl = _clarify(c)
        if _cl:
            lines.append(f"    - ❓ 모호 — 추측 금지. 작업 전 사용자에게 딱 1개만 되물어라: {_cl['question']}")
        if c.ancestor_hints:
            lines.append(f"    - chain: `{' > '.join(c.ancestor_hints)}`")
        if c.anchor_selector:
            lines.append(f"    - selector: `{c.anchor_selector}`")
        lines += _drawing_lines(c)
        for r in replies.get(c.id, []):
            lines.append(f"    - ↳ {r.author}: \"{r.body}\"")
    return PlainTextResponse(_desur("\n".join(lines) + "\n"))


# ── QA 배치 ──
class BatchCreate(BaseModel):
    project: str = "default"
    route: str | None = None
    title: str | None = None


class BatchClaim(BaseModel):
    by: str = "claude"


class BatchPatch(BaseModel):
    status: str | None = None
    summary: str | None = None


class VerifyBody(BaseModel):
    comment_id: int
    passed: bool
    note: str | None = None
    # 구조화 반려 사유(학습 신호): wrong_target|wrong_size|broke_layout|not_enough|too_much|no_change|other
    fail_reason: str | None = None


class AddressBody(BaseModel):
    changed_files: list[str] = []
    rationale: str = ""
    dev_note: str | None = None
    vision_checked: bool = False  # 그림 있는 코멘트는 합성 PNG를 보고 고쳤다는 확인(필수)
    render_check: dict | None = None  # 동적/시각 변경: window.__ailorRenderCheck(id) 결과(실제로 보이는지)


class SelfCheckBody(BaseModel):
    after: dict | None = None        # 수정·리렌더 후 같은 앵커의 스냅샷(before와 동일 shape + resolved)
    changed_files: list[str] = []


class GpvBody(BaseModel):
    base_url: str | None = None          # dev 서버(미지정 시 _VERIFY_BASE_URL)
    comment_ids: list[int] | None = None # 일부만(미지정 시 배치 전체)


class CheckBody(BaseModel):
    comment_id: int                      # 자가검증할 코멘트
    base_url: str | None = None


class BrowserVerifyBody(BaseModel):
    base_url: str | None = None          # dev 서버(미지정 시 _VERIFY_BASE_URL)
    comment_ids: list[int] | None = None # 일부만 검증(미지정 시 배치 전체 동적 티켓)


class EnginePlanBody(BaseModel):
    apply: bool | None = None            # fast-path 결정적 적용 여부(기본 True)
    comment_ids: list[int] | None = None


class ApplyFallbackBody(BaseModel):
    file: str                            # 수정 파일(allowed_files 중)
    op: str                              # delete_jsx|set_attr|wrap_handler|ensure_import|ensure_const|append_css|replace_exact
    target: dict | None = None           # JSX op 의 앵커 디스크립터(관찰된 evidence)
    params: dict | None = None           # op별 인자
    rationale: str | None = None


class ClarifyBody(BaseModel):
    question: str                    # 에이전트가 사용자에게 띄울 되묻기(딱 1개)


class AnswerBody(BaseModel):
    answer: str                      # 사용자가 위젯에서 입력한 답변
    author: str = "me"


@app.post("/api/qa/batches")
def create_batch(body: BatchCreate) -> dict:
    with get_session() as s:
        q = (s.query(DevComment).filter(DevComment.project == body.project, DevComment.parent_id.is_(None),
                                        DevComment.status.in_(("open", "reopened", "failed")), DevComment.batch_id.is_(None)))
        if body.route:
            q = q.filter(DevComment.route == body.route)
        rows = q.order_by(DevComment.created_at.asc()).all()
        if not rows:
            raise HTTPException(400, "개선 요청할 열린 코멘트가 없습니다.")
        n = s.query(QABatch).filter(QABatch.project == body.project).count()
        b = QABatch(project=body.project, status="requested", title=(body.title or f"개선 요청 #{n + 1}")[:255])
        s.add(b)
        s.flush()
        ids = [c.id for c in rows]
        for c in rows:
            c.batch_id = b.id
        s.flush()
        return _bdto(b, _bcomments(s, b.id))


@app.get("/api/qa/batches")
def list_batches(project: str = "default") -> list[dict]:
    with get_session() as s:
        bs = s.query(QABatch).filter(QABatch.project == project).order_by(QABatch.requested_at.desc()).all()
        return [_bdto(b, _bcomments(s, b.id)) for b in bs]


@app.get("/api/qa/batches/{bid}")
def get_batch(bid: int) -> dict:
    with get_session() as s:
        b = s.get(QABatch, bid)
        if not b:
            raise HTTPException(404, "not found")
        return _bdto(b, _bcomments(s, b.id))


@app.get("/api/qa/pending")
def pending_batches(project: str = "default") -> list[dict]:
    with get_session() as s:
        bs = (s.query(QABatch).filter(QABatch.project == project, QABatch.status == "requested")
              .order_by(QABatch.requested_at.asc()).all())
        return [_bdto(b, _bcomments(s, b.id)) for b in bs]


@app.post("/api/qa/batches/{bid}/claim")
def claim_batch(bid: int, body: BatchClaim) -> dict:
    with get_session() as s:
        b = s.get(QABatch, bid)
        if not b:
            raise HTTPException(404, "not found")
        if b.status != "requested":
            raise HTTPException(409, f"이미 {b.status} (점유 불가)")
        b.status = "processing"
        b.claimed_by = body.by[:64]
        s.flush()
        return _bdto(b, _bcomments(s, b.id))


@app.patch("/api/qa/batches/{bid}")
def patch_batch(bid: int, body: BatchPatch) -> dict:
    with get_session() as s:
        b = s.get(QABatch, bid)
        if not b:
            raise HTTPException(404, "not found")
        if body.summary is not None:
            b.summary = body.summary
        if body.status is not None:
            if body.status not in ("requested", "processing", "in_review", "done"):
                raise HTTPException(400, f"알 수 없는 배치 상태: {body.status}")
            b.status = body.status
            if body.status == "in_review":
                b.processed_at = _now()
        s.flush()
        return _bdto(b, _bcomments(s, b.id))


@app.post("/api/qa/batches/{bid}/verify")
def verify_comment(bid: int, body: VerifyBody) -> dict:
    with get_session() as s:
        b = s.get(QABatch, bid)
        if not b:
            raise HTTPException(404, "batch not found")
        c = s.get(DevComment, body.comment_id)
        if not c or c.batch_id != bid:
            raise HTTPException(404, "comment not in batch")
        if body.passed:
            if c.status not in ("addressed", "failed", "verified"):
                raise HTTPException(409, "아직 처리되지 않은 코멘트는 검증 불가")
            c.status, c.resolved = "verified", True
        else:
            c.status, c.resolved = "reopened", False  # 배치엔 그대로 남긴다(재수정 후 다시 통과/반려 가능해야 함)
            _RR = {"wrong_target": "잘못된 타깃", "wrong_size": "크기 안 맞음", "broke_layout": "레이아웃 깨짐",
                   "not_enough": "변화 부족", "too_much": "과함", "no_change": "동작/모습 그대로", "other": "기타"}
            tag = _RR.get(body.fail_reason or "", body.fail_reason or "")
            label = " ".join(x for x in [f"({tag})" if tag else "", body.note or ""] if x).strip()
            if label:
                c.dev_note = (c.dev_note or "") + f"\n[반려] {label}"
        s.flush()
        rows = _bcomments(s, bid)
        if rows and all(x.status == "verified" for x in rows):
            b.status = "done"
        elif b.status == "done":
            b.status = "in_review"
        s.flush()
        return _bdto(b, rows)


def _gpv_comments(s, bid: int, only: set | None):
    rows = _bcomments(s, bid)
    return [c for c in rows if (only is None or c.id in only)]


@app.post("/api/qa/batches/{bid}/lanes")
def qa_lanes(bid: int, body: "GpvBody" = None) -> dict:
    """라우트레인 패킷(Stage B) — 라우트별로 묶인 코멘트 + evidence + 짧은 구현계약 + verify_spec.
    병렬 라우트 에이전트가 라우트당 1개씩 받아 그 페이지를 한 번에 수정한다(무거운 분류 없음)."""
    from lanes import build_lanes
    only = set(body.comment_ids) if body and body.comment_ids else None
    with get_session() as s:
        b = s.get(QABatch, bid)
        if not b:
            raise HTTPException(404, "batch not found")
        lanes = build_lanes(_gpv_comments(s, bid, only), _REPO_ROOT)
    return _desur({"batch_id": bid, "lane_count": len(lanes), "lanes": lanes,
                   "note": "라우트당 에이전트 1개로 동시 수정 → 머지 → POST capture-baseline(수정 전 1회) 후 verify2."})


@app.post("/api/qa/batches/{bid}/capture-baseline")
def qa_capture_baseline(bid: int, body: "GpvBody" = None) -> dict:
    """수정 전 baseline 상태 캡처(Stage E 전제) — 삭제 형제수·스타일 기준. **resolve 전에 1회 호출.**"""
    from verify2 import GpvVerifier
    from lanes import verify_ticket
    base_url = (body.base_url if body and body.base_url else _VERIFY_BASE_URL)
    only = set(body.comment_ids) if body and body.comment_ids else None
    with get_session() as s:
        b = s.get(QABatch, bid)
        if not b:
            raise HTTPException(404, "batch not found")
        tickets = [verify_ticket(c) for c in _gpv_comments(s, bid, only)]
    try:
        state = GpvVerifier(base_url, headless=_VERIFY_HEADLESS).capture_baseline(tickets, bid)
    except Exception as e:
        raise HTTPException(503, f"baseline 캡처 실패 — dev 서버({base_url}) 확인. {type(e).__name__}: {e}")
    return {"batch_id": bid, "captured": len(state), "base_url": base_url}


@app.post("/api/qa/batches/{bid}/verify2")
def qa_verify2(bid: int, body: "GpvBody" = None) -> dict:
    """못 속이는 검증(Stage E) — 삭제=형제수델타+이웃보존, 모션=실측이동/애니(미utation 단독 X),
    스타일=스코프 변화. capture-baseline 후 호출. 결과를 self_check.gpv 에 저장."""
    from verify2 import GpvVerifier
    from lanes import verify_ticket
    base_url = (body.base_url if body and body.base_url else _VERIFY_BASE_URL)
    only = set(body.comment_ids) if body and body.comment_ids else None
    with get_session() as s:
        b = s.get(QABatch, bid)
        if not b:
            raise HTTPException(404, "batch not found")
        rows = _gpv_comments(s, bid, only)
        tickets = [verify_ticket(c) for c in rows]
        try:
            results = GpvVerifier(base_url, headless=_VERIFY_HEADLESS).verify(tickets, bid)
        except Exception as e:
            raise HTTPException(503, f"검증 실패 — dev 서버({base_url}) 확인. {type(e).__name__}: {e}")
        ok_n = sum(1 for r in results.values() if r.get("ok"))
        for c in rows:
            r = results.get(str(c.id))
            if not r:
                continue
            sc = dict(c.self_check) if isinstance(c.self_check, dict) else {}
            sc["gpv"] = {"ok": r.get("ok"), "kind": r.get("kind"), "checks": r.get("checks"),
                         "evidence": r.get("evidence"), "at": _now().isoformat()}
            c.self_check = sc
        s.flush()
    return _desur({"batch_id": bid, "verified": len(tickets), "passed": ok_n,
                   "failed": len(tickets) - ok_n, "base_url": base_url, "results": results})


@app.post("/api/qa/check")
def qa_check(body: "CheckBody") -> dict:
    """에이전트 자가검증 — 한 코멘트의 *유저 제스처*를 실제 브라우저에서 걸어 무슨 일이 났는지 글로 반환.
    에이전트는 수정 후 이걸 부르고, observed 가 요청대로 안 됐으면 고치고 다시 부른다(맞을 때까지).
    별도 검증 스테이지를 대체 — 검증이 구현에 내재됨."""
    from observe import observe
    from lanes import classify_kind, trigger_of, _trigger_phrase, _SUPPRESS
    base_url = body.base_url or _VERIFY_BASE_URL
    with get_session() as s:
        c = s.get(DevComment, body.comment_id)
        if not c:
            raise HTTPException(404, "comment not found")
        kind = classify_kind(c)
        spec = {"id": c.id, "route": c.route, "body": c.body, "kind": kind,
                "gesture": trigger_of(c), "trigger_phrase": _trigger_phrase(c.body or ""),
                "suppress": bool(_SUPPRESS.search(c.body or "")),
                "anchor": {"anchor_id": c.anchor_id, "selector": c.anchor_selector,
                           "comp": c.component_hint, "label": c.anchor_label, "tag": c.anchor_tag}}
    try:
        r = observe(spec, base_url, batch_id=(c.batch_id or "check"))
    except Exception as e:
        raise HTTPException(503, f"check 실패 — dev 서버({base_url}) 확인. {type(e).__name__}: {e}")
    return _desur({"comment_id": c.id, "kind": kind, **r})


@app.post("/api/qa/batches/{bid}/finalize")
def qa_finalize(bid: int, body: "GpvBody" = None) -> dict:
    """GPV 구현 완료 핸드오프 — 배치의 미완 티켓을 addressed(증빙=source.file + lane CSS)로 전환하고
    batch 를 in_review 로. 레인 구현 후 오케스트레이션이 호출 → **위젯 QA desk 에 통과/반려가 뜬다.**
    (에이전트가 self-verify/address 하지 않게 만든 대신, 시스템이 이 단계로 핸드오프.)"""
    only = set(body.comment_ids) if body and body.comment_ids else None
    # 라우트 → 존재하는 lane CSS 파일(있으면 증빙에 포함)
    lane_css = {p.stem.replace("-lane", ""): str(p.relative_to(_REPO_ROOT))
                for p in _APP_SRC.glob("*-lane.css")} if _APP_SRC.exists() else {}
    with get_session() as s:
        b = s.get(QABatch, bid)
        if not b:
            raise HTTPException(404, "batch not found")
        rows = _bcomments(s, bid)
        n = 0
        for c in rows:
            if only and c.id not in only:
                continue
            # 새 구현 핸드오프 → 옛 통과/반려는 무효(stale). verified 도 재검수 대상으로.
            if c.status not in ("open", "reopened", "failed", "processing", "verified"):
                continue
            src = c.source if isinstance(c.source, dict) else {}
            files = [src["file"]] if src.get("file") else []
            base = (c.route or "/").strip("/") or "dashboard"
            for key, path in lane_css.items():
                if key in base or base in key or (base == "dashboard" and key in ("dashboard", "")):
                    files.append(path)
            c.status, c.resolved = "addressed", False
            c.fix_evidence = {"changed_files": list(dict.fromkeys(files)), "rationale": "Route-Lane GPV 구현"}
            n += 1
        b.status = "in_review"
        s.flush()
        rows2 = _bcomments(s, bid)
        return _bdto(b, rows2) | {"addressed_now": n}


@app.post("/api/qa/batches/{bid}/browser-verify")
def browser_verify(bid: int, body: "BrowserVerifyBody" = None) -> dict:
    """배치 브라우저 Verifier 1패스(제안서 §3.8) — 한 세션으로 touched 라우트를 1회씩 열어
    티켓별 render-contract(트리거·가시성·클리핑·기하·path 충실도·suppression·삭제)를 검증.
    동적/그림 티켓의 '코드엔 있으나 화면엔 안 보임' 실패를 사람 검수 전에 잡는다.
    결과를 각 코멘트 self_check.browser 에 저장하고 게이트로 쓸 수 있게 한다."""
    from verifier import verify_batch
    base_url = (body.base_url if body and body.base_url else _VERIFY_BASE_URL)
    only = set(body.comment_ids) if body and body.comment_ids else None
    with get_session() as s:
        b = s.get(QABatch, bid)
        if not b:
            raise HTTPException(404, "batch not found")
        rows = _bcomments(s, bid)
        if only:
            rows = [c for c in rows if c.id in only]
        # 동적/그림/트리거 있는 티켓만 — 순수 정적은 static self-check 담당.
        targets = [c for c in rows if _render_contract(c)["dynamic"] or
                   _render_contract(c)["checks"] != ["visible_not_clipped"]]
        if not targets:
            return {"batch_id": bid, "verified": 0, "results": {}, "note": "동적/그림 티켓 없음 — 브라우저 검증 대상 없음"}
        tickets = [_ticket_for_verify(c) for c in targets]
        try:
            results = verify_batch(tickets, base_url, batch_id=bid, headless=_VERIFY_HEADLESS)
        except Exception as e:  # dev 서버 미기동 등
            raise HTTPException(503, f"브라우저 검증 실패 — dev 서버({base_url}) 확인. {type(e).__name__}: {e}")
        ok_n = sum(1 for r in results.values() if r.get("ok"))
        for c in targets:
            r = results.get(c.id)
            if not r:
                continue
            sc = c.self_check if isinstance(c.self_check, dict) else {}
            sc = dict(sc)
            sc["browser"] = {"ok": r.get("ok"), "checks": r.get("checks"),
                             "evidence": r.get("evidence"), "trigger": r.get("trigger"),
                             "locator": r.get("locator"), "at": _now().isoformat()}
            c.self_check = sc
        s.flush()
        return {"batch_id": bid, "verified": len(targets), "passed": ok_n,
                "failed": len(targets) - ok_n, "base_url": base_url, "results": results}


@app.post("/api/qa/batches/{bid}/engine-plan")
def engine_plan(bid: int, body: "EnginePlanBody" = None) -> dict:
    """결정적 엔진 1패스(제안서 §3.1~3.5 + §4). 티켓별 Evidence→Intent→Primitive→Compiler.
    fast-path(전제조건 충족)는 무-LLM 으로 *실제* 적용(apply=True 기본), 나머지는 LLM 폴백 패킷으로.
    **사전주입 lookup 아님** — 모든 앵커/값은 관찰된 evidence 에서. 답 모름."""
    apply = True if (body is None or body.apply is None) else bool(body.apply)
    only = set(body.comment_ids) if body and body.comment_ids else None
    with get_session() as s:
        b = s.get(QABatch, bid)
        if not b:
            raise HTTPException(404, "batch not found")
        rows = _bcomments(s, bid)
        if only:
            rows = [c for c in rows if c.id in only]
        applied, needs_llm, changed = [], [], []
        analysis = []
        for c in rows:
            ev, isp, plans, comp = _engine_analyze(c, apply=apply)
            analysis.append({"ticket_id": c.id, "class": isp["class"], "trigger": isp["trigger"],
                             "confidence": isp["confidence"], "fast_path": bool(comp and comp["applied"])})
            if comp and comp["applied"]:
                applied.append({"ticket_id": c.id, "class": isp["class"],
                                "primitives": [a.get("primitive") for a in comp["applied"]],
                                "changed_files": comp["changed_files"]})
                changed += comp["changed_files"]
                if apply:
                    c.fix_evidence = {"changed_files": comp["changed_files"],
                                      "rationale": f"엔진 결정적 적용(fast-path): {isp['class']}"}
            if not comp or comp["needs_llm"] or not comp["applied"]:
                needs_llm.append(_fallback_packet(c, ev, isp, plans))
        s.flush()
        return _desur({"batch_id": bid, "applied": applied, "fast_path_count": len(applied),
                "llm_count": len(needs_llm), "changed_files": sorted(set(changed)),
                "analysis": analysis, "needs_llm": needs_llm,
                "note": "needs_llm 패킷을 한 번에 읽고 엄격 JSON 으로 POST /api/qa/comments/{cid}/apply-fallback. "
                        "적용 후 POST /api/qa/batches/{bid}/browser-verify 로 검증."})


@app.post("/api/qa/comments/{cid}/apply-fallback")
def apply_fallback(cid: int, body: "ApplyFallbackBody") -> dict:
    """LLM 폴백이 만든 단일 패치를 결정적으로 적용(제안서 §3.5·3.7). JSX op 은 앵커 유일성 검증 후.
    answer 는 엄격 JSON 한 항목 {file, op, target?, params?}. 답을 박은 게 아니라 evidence 로 만든 op 여야."""
    from compiler import verify_anchor, _apply_ast, append_css_marker
    with get_session() as s:
        c = s.get(DevComment, cid)
        if not c:
            raise HTTPException(404, "not found")
    file_rel = _safe_repo_path(body.file)  # 경로 탈출 차단
    op = body.op
    params = body.params or {}
    target = body.target or {}
    if op == "append_css":
        css = _REPO_ROOT / file_rel
        r = append_css_marker(css, cid, params.get("selector"), params.get("declarations", ""))
        return {"ticket_id": cid, "op": op, "result": r}
    if op in ("delete_jsx", "set_attr", "wrap_handler"):
        if target:
            v = verify_anchor(_REPO_ROOT, file_rel, target)
            if not v.get("ok") or not v.get("found"):
                raise HTTPException(409, f"앵커 미발견 — {v}. target 을 관찰된 evidence(line/class/text)로 좁혀라.")
            if not v.get("unique"):
                raise HTTPException(409, f"앵커 비유일(count={v.get('count')}) — line 또는 더 구체적 필터 추가.")
    if op not in ("delete_jsx", "set_attr", "wrap_handler", "ensure_import", "ensure_const", "replace_exact"):
        raise HTTPException(400, f"미지원 op: {op}")
    ast_op = {"op": op, **params}
    if target:
        ast_op["target"] = target
    r = _apply_ast(_REPO_ROOT, file_rel, [ast_op])
    if not r.get("ok"):
        raise HTTPException(409, f"AST 적용 실패: {r}")
    return {"ticket_id": cid, "op": op, "file": file_rel, "result": r,
            "applied": bool(r.get("changed")), "errors": r.get("errors")}


@app.post("/api/qa/batches/{bid}/repair")
def repair_batch(bid: int) -> dict:
    """자동수리 1패스(제안서 §3.5 step 9 / §10.5). 직전 browser-verify 에서 실패한 동적 티켓을
    재분석(앵커 재검증·fresh plan)해 LLM 재시도용 패킷과 실패 evidence 를 돌려준다(사람 개입 ❌)."""
    with get_session() as s:
        b = s.get(QABatch, bid)
        if not b:
            raise HTTPException(404, "batch not found")
        rows = _bcomments(s, bid)
        repairs = []
        for c in rows:
            bro = (c.self_check or {}).get("browser") if isinstance(c.self_check, dict) else None
            if not bro or bro.get("ok") is True:
                continue  # 통과했거나 미검증 → 수리 대상 아님
            ev, isp, plans, _ = _engine_analyze(c, apply=False)
            repairs.append({"ticket_id": c.id,
                            "prior_failure": bro.get("evidence"),
                            "failed_checks": [ck["name"] for ck in (bro.get("checks") or []) if ck.get("passed") is False],
                            "fresh_plan": plans,
                            "packet": _fallback_packet(c, ev, isp, plans)})
        return _desur({"batch_id": bid, "needs_repair": len(repairs), "repairs": repairs,
                "note": "각 packet 으로 다시 apply-fallback → 재-browser-verify. verifier 통과까지 반복(사람 ❌)."})


@app.post("/api/comments/{cid}/address")
def address_comment(cid: int, body: AddressBody) -> dict:
    files = [f.strip() for f in (body.changed_files or []) if f and f.strip()]
    rationale = (body.rationale or "").strip()
    if not files and not rationale:
        raise HTTPException(400, "fix_evidence 필요(changed_files 또는 rationale)")
    with get_session() as s:
        c = s.get(DevComment, cid)
        if not c:
            raise HTTPException(404, "not found")
        if c.status not in ("open", "reopened", "failed"):
            raise HTTPException(409, f"이미 {c.status}")
        # 축0 게이트(단호한 클러파이): 그림도 없이 모호한 코멘트는 추측 구현 금지 — 먼저 되묻고
        # 답을 받아야(=dev_note에 [답변] 누적) 처리 허용. 에이전트 재량으로 빗나간 구현 방지.
        _cl = _clarify(c)
        if _cl and "[답변]" not in (c.dev_note or ""):
            raise HTTPException(428,
                "모호 — 추측 구현 금지. 먼저 POST /api/comments/{}/clarify {{\"question\":\"…\"}} 로 되묻고, "
                "사용자 답변(POST /answer) 후에만 구현하라. 예시 질문: {}".format(cid, _cl["question"]))
        # 축1·축2 게이트(비전 PNG 열람 + 렌더-검증)는 정확도용이나 느림 → 속도 우선 모드에선 비차단.
        # 엔진이 텍스트 그림 스펙(주체·경로·타깃)을 이미 주므로 PNG/렌더-검증 없이도 진행. 실사용 시 _STRICT_GATES 재활성.
        if _STRICT_GATES:
            if c.drawing and not body.vision_checked:
                raise HTTPException(428, f"그림 있음 — 먼저 GET /api/comments/{cid}/screenshot 으로 빨간펜을 보고, address에 vision_checked=true 를 보내라")
            if bool(c.drawing) or _DYNAMIC_RE.search(c.body or ""):
                rc = body.render_check if isinstance(body.render_check, dict) else None
                if not rc:
                    raise HTTPException(428, f"렌더-검증 필요 — 브라우저에서 window.__ailorRenderCheck({cid}) 실행 후 그 결과를 address의 render_check로 보내라.")
                if rc.get("ok") is not True:
                    cl = rc.get("clipped") or []
                    det = ("; ".join(f"{x.get('effect')} @ {x.get('el')} → {x.get('clipped_by')}(overflow:hidden)에 잘림" for x in cl[:3])
                           if cl else (rc.get("note") or "변화가 화면에 안 보임"))
                    raise HTTPException(409, f"렌더-검증 실패 — 효과가 화면에 안 보임: {det}. 보이는 위치로 옮겨 재검증하라.")
        # Phase C 게이트: 자동 검증 가능한 의도(resize/move/delete/restyle/text/spacing)는
        # self-check 통과 후에만 addressed 허용. align/interaction/other는 manual이라 면제.
        # I3 안전망(2026-06-29): self-check가 없거나 미통과여도 *changed_files가 제출됐으면* 영구 차단 대신
        #   manual로 강등 — 사람이 통과/반려로 최종 판정. 위젯(클라이언트) 의도 오분류(예: 비-이동을 move로)로
        #   done인 티켓이 stuck돼 통과 버튼이 안 뜨던 문제 방지. 변경파일도 없으면(=실제 무변경=dead) 차단 유지.
        auto = "manual" not in _contract(c)["checks"]
        if auto:
            sc = c.self_check if isinstance(c.self_check, dict) else None
            cur_fp = (c.before or {}).get("fp") if isinstance(c.before, dict) else None
            stale = bool(cur_fp and sc and sc.get("before_fp") and cur_fp != sc.get("before_fp"))
            sc_ok = bool(sc) and sc.get("passed") is True and not stale
            if not sc_ok:
                if files:
                    why = ("self-check 없음" if not sc else
                           "앵커 변경(stale)" if stale else
                           "self-check 미통과(" + (", ".join(k["name"] for k in (sc.get("checks") or []) if k.get("passed") is False) or "pending") + ")")
                    c.dev_note = ((c.dev_note or "")
                                  + f"\n[자동검증 강등→사람검증] {why} · 변경파일 {len(files)}개. 의도 분류 오판 가능 — 사람이 통과/반려 판정.").strip()
                else:
                    raise HTTPException(428,
                        "self-check 미충족이고 changed_files도 없음 — 실제 변경 없음(dead). "
                        "코드 수정 후 self-check 하거나 changed_files를 제출하라.")
        # 배치 브라우저 Verifier 게이트(제안서 §6) — 동적/그림 티켓은 실제 트리거 검증을 통과해야 addressed.
        # 정적 self-check가 못 보는 '코드엔 있으나 화면엔 안 보임'(클리핑·죽은 핸들러)을 사람 검수 전에 차단.
        # 속도 우선 기조에선 기본 off(_STRICT_GATES). 켜면 먼저 POST /api/qa/batches/{bid}/browser-verify 필요.
        if _STRICT_GATES and _render_contract(c)["dynamic"]:
            bro = (c.self_check or {}).get("browser") if isinstance(c.self_check, dict) else None
            if not bro:
                raise HTTPException(428, f"브라우저 검증 필요 — 먼저 POST /api/qa/batches/{c.batch_id}/browser-verify 실행(동적 티켓).")
            if bro.get("ok") is not True:
                ev = bro.get("evidence") or {}
                clip = f" · {ev.get('clipped_by')}(overflow)에 잘림" if ev.get("clipped_by") else ""
                raise HTTPException(409, f"브라우저 검증 실패 — {ev.get('reason') or '효과가 화면에 안 보임'}{clip}. 보이게 고친 뒤 재검증하라.")
        c.status = "addressed"
        c.fix_evidence = {"changed_files": files, "rationale": rationale}
        if body.dev_note is not None:
            c.dev_note = body.dev_note
        s.flush()
        return _cdto(c)


@app.post("/api/comments/{cid}/clarify")
def clarify_comment(cid: int, body: ClarifyBody) -> dict:
    """에이전트가 '모호해서 추측 불가'로 판단 → 구현 대신 사용자에게 질문 1개를 띄운다.
    코멘트를 needs_info로 돌려 배치 처리 대기열에서 빼고(qa_next가 안 집음), 위젯에 질문을 노출.
    사용자가 /answer로 답하면 다시 open이 되어 에이전트가 그 답으로 구현."""
    q = (body.question or "").strip()
    if not q:
        raise HTTPException(400, "question 필요")
    with get_session() as s:
        c = s.get(DevComment, cid)
        if not c:
            raise HTTPException(404, "not found")
        if c.status not in ("open", "reopened", "failed"):
            raise HTTPException(409, f"이미 {c.status} — 처리 대기 상태에서만 되물을 수 있음")
        c.clarification = q[:1000]
        c.status = "needs_info"
        s.flush()
        return _cdto(c)


@app.post("/api/comments/{cid}/answer")
def answer_comment(cid: int, body: AnswerBody) -> dict:
    """사용자가 위젯에서 되묻기에 답함 → 답을 dev_note에 기록(에이전트가 export로 읽음)하고
    질문을 비운 뒤 다시 open으로(배치 처리 재개)."""
    a = (body.answer or "").strip()
    if not a:
        raise HTTPException(400, "answer 필요")
    with get_session() as s:
        c = s.get(DevComment, cid)
        if not c:
            raise HTTPException(404, "not found")
        if c.status != "needs_info":
            raise HTTPException(409, f"되묻기 상태가 아님(현재 {c.status})")
        q = c.clarification or ""
        # 에이전트가 export/qa_next에서 읽도록 Q&A를 노트에 누적(원문 body·앵커는 안 건드림)
        c.dev_note = ((c.dev_note or "") + f"\n[질문] {q}\n[답변] {a}").strip()
        c.clarification = None
        c.status = "open"
        s.flush()
        return _cdto(c)


@app.post("/api/comments/{cid}/self-check")
def self_check(cid: int, body: SelfCheckBody) -> dict:
    """수정·리렌더 후 same-anchor after 스냅샷을 받아 intent별 단언을 평가(사람 보기 전 자가 검증)."""
    with get_session() as s:
        c = s.get(DevComment, cid)
        if not c:
            raise HTTPException(404, "not found")
        contract = _contract(c)
        intent = c.intent if isinstance(c.intent, dict) else {}
        after = _cap_json(body.after, 12000) or (body.after if isinstance(body.after, dict) else {})
        b_fp = (c.before or {}).get("fp") if isinstance(c.before, dict) else None
        a_fp = after.get("fp")
        fp_warn = bool(b_fp and a_fp and b_fp != a_fp)
        # text 의도는 fp(텍스트 포함)가 바뀌는 게 정상 → 차단 제외. 그 외엔 fp 불일치=다른 요소.
        fp_block = bool(fp_warn and intent.get("type") != "text")
        # 비-delete 체크는 after에 resolved/rect/style이 있어야 함(누락 시 false-pass 방지)
        nondelete = [n for n in contract["checks"] if n not in ("removed", "manual")]
        payload_bad = bool(nondelete and (after.get("resolved") is not True
                                          or not isinstance(after.get("style"), dict)
                                          or not isinstance(after.get("rect"), dict)))
        results, hard = [], []
        for name in contract["checks"]:
            if name == "manual":
                results.append({"name": name, "passed": None, "detail": "자동 검증 불가 — 수동/동작 확인"})
                continue
            if name != "removed" and payload_bad:
                results.append({"name": name, "passed": False, "detail": "after 스냅샷 불완전(요소 미해결/필드 누락) — 통과 불가"})
                hard.append(False)
                continue
            if name != "removed" and fp_block:
                results.append({"name": name, "passed": False, "detail": f"앵커가 다른 요소를 가리킴(fp {b_fp}≠{a_fp}) — 같은 요소 아님"})
                hard.append(False)
                continue
            passed, detail = _eval_check(name, intent, c.before, after, c.route)
            results.append({"name": name, "passed": passed, "detail": detail})
            if passed is not None:
                hard.append(passed)
        overall = all(hard) if hard else None  # None = 자동검증 불가(수동)
        prev = c.self_check if isinstance(c.self_check, dict) else None
        attempt = (prev.get("attempt", 0) + 1) if prev else 1
        hist = (prev.get("history") if prev and isinstance(prev.get("history"), list) else [])
        hist = (hist + [{"passed": overall, "fails": [r["name"] for r in results if r["passed"] is False], "at": _now().isoformat()}])[-5:]
        rec = {"passed": overall, "checks": results, "fp_warning": fp_warn, "attempt": attempt,
               "before_fp": b_fp,  # address 게이트가 현재 앵커와 일치하는지 확인하는 데 사용
               "changed_files": [f.strip() for f in (body.changed_files or []) if f and f.strip()],
               "history": hist, "at": _now().isoformat()}
        c.self_check = rec
        s.flush()
        return rec


@app.post("/api/comments/{cid}/resolve")
def resolve_comment(cid: int) -> dict:
    """사람이 코멘트 상세창 ✓로 직접 통과/종결(수동 검증). 에이전트 self-check 게이트와 별개의 사람 결정."""
    with get_session() as s:
        c = s.get(DevComment, cid)
        if not c:
            raise HTTPException(404, "not found")
        c.status, c.resolved = "verified", True
        s.flush()
        # 배치 완료 재평가 — 이 통과로 배치의 모든 루트 코멘트가 verified면 done 처리.
        # (verify 엔드포인트와 동일 규칙. 없으면 상세창 ✓로 전부 통과시켜도 배치가 'requested'로
        #  남아, 다음 코멘트가 새 배치(#N+1)로 넘어가지 않는 버그가 난다.)
        if c.batch_id is not None:
            b = s.get(QABatch, c.batch_id)
            if b:
                rows = _bcomments(s, c.batch_id)
                if rows and all(x.status == "verified" for x in rows):
                    b.status = "done"
                s.flush()
        return _cdto(c)


@app.get("/api/qa/next")
def qa_next(project: str = "default") -> dict:
    with get_session() as s:
        processing = (s.query(QABatch).filter(QABatch.project == project, QABatch.status == "processing")
                      .order_by(QABatch.requested_at.asc()).all())
        if processing:
            bids = [b.id for b in processing]
            cands = (s.query(DevComment).filter(DevComment.batch_id.in_(bids), DevComment.parent_id.is_(None),
                                                DevComment.status.in_(("open", "reopened", "failed"))).all())
            if cands:
                cands.sort(key=lambda c: (_PRIO_RANK.get(c.priority or "P2", 2), c.created_at or datetime.min))
                c = cands[0]
                b = s.get(QABatch, c.batch_id)
                contract = _contract(c)
                auto = "manual" not in contract["checks"]
                rc = _render_contract(c)
                _cl = _clarify(c)
                return {"done": False, "action": "address", "comment": _cdto(c),
                        "batch": {"id": b.id, "title": b.title, "status": b.status},
                        "remaining_in_batch": len(cands),
                        "verification_required": auto, "contract": contract,
                        "render_contract": {"trigger": rc["trigger"], "checks": rc["checks"], "dynamic": rc["dynamic"]},
                        "vision_required": bool(c.drawing),
                        "screenshot_url": (f"/api/comments/{c.id}/screenshot" if c.drawing else None),
                        "clarification": (_cl["question"] if _cl else None),
                        "blast_radius": _blast_radius(c),
                        "prior_rejection": (c.dev_note if c.status in ("reopened", "failed") else None),
                        "writeback": (
                            (f"❓ 모호 — 추측하지 말고 `POST /api/comments/{c.id}/clarify {{\"question\":\"…\"}}` 로 질문 1개를 띄우고 이 티켓은 건너뛰어라(구현 금지). 예시 질문: {_cl['question']} " if _cl else "")
                            + (f"⚠️ 그림 있음 — 먼저 GET /api/comments/{c.id}/screenshot 으로 빨간펜(경로·방향·정확한 대상)을 보고 고쳐라. " if c.drawing else "")
                            + ("수정 → 리렌더 후 same-anchor after 스냅샷으로 POST /api/comments/{id}/self-check {after} (통과해야) → POST /api/comments/{id}/address {changed_files,rationale" + (",vision_checked:true" if c.drawing else "") + "}. " if auto else
                               "수정 후 POST /api/comments/{id}/address {changed_files,rationale" + (",vision_checked:true" if c.drawing else "") + "}(자동검증 면제, 동작/수동 확인). ")
                            + (f"🎬 동적 티켓({rc['trigger']} 트리거) — 배치 수정 후 한 번에 POST /api/qa/batches/{b.id}/browser-verify 로 실제 브라우저에서 효과가 보이는지(클리핑/죽은 핸들러) 검증하라. " if rc["dynamic"] else "")
                            + "다 끝나면 PATCH /api/qa/batches/{bid} {status:'in_review'}.")}
            return {"done": False, "action": "finish_batch", "batch_id": processing[0].id}
        req = (s.query(QABatch).filter(QABatch.project == project, QABatch.status == "requested")
               .order_by(QABatch.requested_at.asc()).first())
        if req:
            return {"done": False, "action": "claim", "batch_id": req.id,
                    "note": "POST /api/qa/batches/{id}/claim 후 다시 /api/qa/next"}
        return {"done": True, "note": "처리할 QA 항목 없음"}


@app.get("/api/qa/summary")
def qa_summary(project: str = "default") -> dict:
    with get_session() as s:
        bs = s.query(QABatch).filter(QABatch.project == project).order_by(QABatch.requested_at.desc()).all()
        items = []
        for b in bs:
            rows = _bcomments(s, b.id)
            items.append({"id": b.id, "status": b.status,
                          "counts": {"total": len(rows), "verified": sum(1 for x in rows if x.status == "verified"),
                                     "addressed": sum(1 for x in rows if x.status == "addressed")},
                          "updated_at": b.updated_at.isoformat() if b.updated_at else None})
        return {"batches": items, "in_review": sum(1 for b in bs if b.status == "in_review")}


@app.get("/api/qa/batches/{bid}/export")
def export_batch(bid: int):
    with get_session() as s:
        b = s.get(QABatch, bid)
        if not b:
            raise HTTPException(404, "not found")
        rows = _bcomments(s, bid)
        # 파일별로 묶어 한 번에 편집하게 정렬(속도) — source.file → line 순, source 없으면 route로
        rows = sorted(rows, key=lambda c: (
            (c.source.get("file") if isinstance(c.source, dict) else None) or "~" + (c.route or ""),
            (c.source.get("line") if isinstance(c.source, dict) else 0) or 0,
        ))
        lines = [f"# {b.title} — {b.status}", ""]
        if any(c.drawing for c in rows):
            lines += ["> 그림(✏️)은 **텍스트 스펙으로 충분히 해석돼 있다**: 🔧 구현 지시 + 🎯 주체/대상 + 🛣️ 경로 samples를 그대로 따르면 됨(빠르게).",
                      "> PNG(`GET /api/comments/{id}/screenshot`)는 텍스트가 애매할 때만 선택적으로.", ""]
        if b.summary:
            lines += [f"> {b.summary}", ""]
        for c in rows:
            anchor = c.component_hint or c.anchor_id or c.anchor_tag or "?"
            lines.append(f"## #{c.id} — {c.status}")
            lines.append(f"- route `{c.route}` · near `{anchor}`" + (f' ("{c.anchor_label}")' if c.anchor_label else ""))
            if c.drawing:
                lines.append(f"- 👁️ **그림 있음 — 고치기 전 필수 열람**: GET /api/comments/{c.id}/screenshot")
            _sl = _source_str(c)
            if _sl:
                lines.append(f"- {_sl}")
            for _x in (_intent_str(c), _baseline_str(c), _blast_str(c)):
                if _x:
                    lines.append(f"- {_x}")
            _cl = _clarify(c)
            if _cl:
                lines.append(f"- ❓ **모호 — 추측 금지.** 작업 전 사용자에게 딱 1개만 되물어라: {_cl['question']}")
            lines.append(f"- 요청: {c.body}")
            if c.status in ("reopened", "failed") and isinstance(c.dev_note, str) and c.dev_note:
                lines.append(f"- ↺ 이전 반려 사유: {c.dev_note}")  # 학습: 왜 반려됐는지
            lines += _drawing_lines(c, indent="")
            lines += _source_snippet(c)  # 소스 코드 인라인(파일 Read 불필요)
            lines += _css_rules(c)       # 매칭 CSS 규칙 인라인
            if c.fix_evidence:
                if c.fix_evidence.get("changed_files"):
                    lines.append(f"- 바꾼 파일: {', '.join(c.fix_evidence['changed_files'])}")
                if c.fix_evidence.get("rationale"):
                    lines.append(f"- 근거: {c.fix_evidence['rationale']}")
            if c.dev_note:
                lines.append(f"- 노트: {c.dev_note}")
            lines.append("")
    return PlainTextResponse(_desur("\n".join(lines)))


@app.get("/api/health")
def health() -> dict:
    return {"ok": True}
