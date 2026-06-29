"""Batch Browser Verifier — 한 Playwright 세션으로 touched 라우트를 1회씩 열어
티켓별 render-contract 를 실제 브라우저에서 검증한다. (제안서 §3.8 / §6, 빌드순서 1)

설계 불변식 (제안서 §1):
  - 티켓-특화 0. 셀렉터·CSS값·코드 문자열을 *사전에* 모른다.
    입력 티켓의 관찰된 evidence(anchor 후보 · intent 파생 trigger/checks · 그림 path samples)만 쓴다.
  - 답을 알고 작성한 분기·하드코딩 문자열 없음. 모든 판정은 브라우저에서 관찰한 사실로.

핵심이 잡는 실패모드 — "코드에 있음 ≠ 화면에 보임":
  · 효과가 overflow:hidden 조상에 클리핑돼 안 보임            → visible_not_clipped
  · 트리거를 걸어도 DOM/스타일/기하 변화가 없음(죽은 핸들러)    → trigger_change
  · 삭제 요청인데 요소가 그대로                               → removed
  · suppression 요청인데 호버 시 여전히 값이 바뀜             → style_unchanged_on_trigger
  · 그림 곡선을 직선/임의 아치로 뭉갬                         → path_fidelity

사람 검수는 전제로 유지(제안서 §1.3). 이 게이트는 "증거로 뒷받침된 통과작"만
검수자에게 올려, 시각 실패가 검수 전에 잡히게 한다.
"""
from __future__ import annotations

import json
import os
import time
from contextlib import contextmanager
from typing import Any, Iterator, Optional

ARTIFACT_DIR = os.path.join(os.path.dirname(__file__), "verify-artifacts")

# 트리거 후 애니메이션/리렌더가 안정될 때까지 대기(ms). path 샘플 수집 창과 동일.
_SETTLE_MS = 950
# 기하 변화로 인정할 최소 px(서브픽셀 리플로우 노이즈 컷).
_GEO_EPS = 2.0


# ─────────────────────────── in-page 헬퍼(주입) ───────────────────────────
# 일반 로케이터 캐스케이드 + 가시성/클리핑 프로브 + 트리거 관찰자.
# 앱 셀렉터/라벨/값을 모름 — 전부 인자로 받은 evidence 로만 동작.
_PAGE_JS = r"""
(() => {
  if (window.__ailorV) return;
  // 'outline' 은 의도적으로 제외 — 키보드/클릭이 띄우는 브라우저 포커스 링이지 앱 효과가 아님
  // (이걸 신호로 치면 죽은 슬라이더/버튼도 '변화 있음'으로 오통과함).
  const STYLE_KEYS = ['color','backgroundColor','opacity','visibility','display','transform',
    'boxShadow','width','height','fontSize','fontWeight','borderColor','filter'];

  const txt = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim();
  const cssPath = (el) => {
    const parts = [];
    let n = el;
    while (n && n.nodeType === 1 && parts.length < 6) {
      let s = n.tagName.toLowerCase();
      if (n.id) { s += '#' + n.id; parts.unshift(s); break; }
      const cls = (n.className && n.className.baseVal !== undefined ? n.className.baseVal : n.className) || '';
      const c = String(cls).trim().split(/\s+/).filter(Boolean)[0];
      if (c) s += '.' + c;
      parts.unshift(s);
      n = n.parentElement;
    }
    return parts.join(' > ');
  };

  // evidence({anchor_id,selector,comp,label,tag}) → 첫 매칭 요소 + 전략 + 유일성.
  // 관찰된 후보를 순서대로 시도. 텍스트(label)는 startsWith 로 느슨 매칭(자식 노드 포함).
  function locate(ev) {
    const tries = [];
    if (ev.anchor_id) tries.push(['id', () => document.getElementById(ev.anchor_id)]);
    if (ev.selector) tries.push(['selector', () => { try { return document.querySelector(ev.selector); } catch (e) { return null; } }]);
    if (ev.comp && ev.label) tries.push(['comp+label', () => {
      const want = ev.label.replace(/\s+/g, ' ').trim();
      const els = Array.from(document.querySelectorAll('.' + ev.comp));
      return els.find(e => { const t = txt(e); return t === want || t.startsWith(want) || want.startsWith(t); }) || null;
    }]);
    if (ev.tag && ev.label) tries.push(['tag+label', () => {
      const want = ev.label.replace(/\s+/g, ' ').trim();
      const els = Array.from(document.getElementsByTagName(ev.tag));
      return els.find(e => txt(e).startsWith(want)) || null;
    }]);
    if (ev.comp) tries.push(['comp', () => document.querySelector('.' + ev.comp)]);
    for (const [strategy, fn] of tries) {
      const el = fn();
      if (el) {
        let unique = true;
        if (strategy === 'selector') { try { unique = document.querySelectorAll(ev.selector).length === 1; } catch (e) {} }
        else if (strategy === 'comp') { unique = document.querySelectorAll('.' + ev.comp).length === 1; }
        return { el, strategy, unique };
      }
    }
    return { el: null, strategy: null, unique: false };
  }

  // 가시성 + 클리핑: 조상 overflow 영역과 요소 bbox를 비교해 잘림 여부/잘린 조상을 보고.
  function visibility(el) {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const visible = cs.visibility !== 'hidden' && cs.display !== 'none' &&
      parseFloat(cs.opacity || '1') > 0.01 && r.width > 0.5 && r.height > 0.5;
    let clipped = false, clipped_by = null;
    let n = el.parentElement;
    while (n && n !== document.body) {
      const pcs = getComputedStyle(n);
      const ox = pcs.overflowX, oy = pcs.overflowY;
      const clips = (o) => o === 'hidden' || o === 'clip' || o === 'scroll' || o === 'auto';
      if (clips(ox) || clips(oy)) {
        const pr = n.getBoundingClientRect();
        // bbox 가 조상 클립영역을 의미있게(>4px) 벗어나면 잘림으로 간주.
        const out = (r.left < pr.left - 4) || (r.right > pr.right + 4) ||
                    (r.top < pr.top - 4) || (r.bottom > pr.bottom + 4);
        const fully = (r.right <= pr.left) || (r.left >= pr.right) ||
                      (r.bottom <= pr.top) || (r.top >= pr.bottom);
        if (out && (clips(ox) && ox !== 'visible' || clips(oy))) { clipped = true; clipped_by = cssPath(n); if (fully) break; }
      }
      n = n.parentElement;
    }
    const vp = (r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth);
    return { visible, in_viewport: vp, clipped, clipped_by, rect: { x: r.left, y: r.top, w: r.width, h: r.height } };
  }

  function styleSubset(el) {
    const cs = getComputedStyle(el);
    const o = {};
    for (const k of STYLE_KEYS) o[k] = cs[k];
    return o;
  }
  // 요소 상태 지문: 트리거 전후 변화 감지용(자식수·텍스트·outerHTML 길이).
  function sig(el) {
    return { kids: el.childElementCount, len: el.outerHTML.length, text: txt(el).slice(0, 120) };
  }

  function probe(id) {
    const ev = window.__ailorV.ev[id];
    if (!ev) return { error: 'no-evidence' };
    const { el, strategy, unique } = locate(ev);
    if (!el) return { found: false, strategy: null, unique: false };
    el.setAttribute('data-ailor-loc', String(id));  // 안정 핸들(트리거 액션용)
    return { found: true, strategy, unique, dom_path: cssPath(el),
             vis: visibility(el), style: styleSubset(el), sig: sig(el) };
  }

  // 트리거 직전 설치: data-ailor-ticket=id 마커 노드 등장 + 중심좌표 시계열을 기록.
  // 일반 contract — 어떤 패치든 모션 효과요소에 ticket 마커를 달면 path 충실도 측정 가능.
  function watch(id) {
    const rec = { appeared: false, samples: [], domMutations: 0 };
    window.__ailorV.watch[id] = rec;
    const mo = new MutationObserver((muts) => {
      for (const m of muts) rec.domMutations += m.addedNodes.length + m.removedNodes.length +
        (m.type === 'attributes' ? 1 : 0);
    });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['style', 'class', 'transform'] });
    const sel = '[data-ailor-ticket="' + id + '"]';
    const t0 = performance.now();
    const tick = () => {
      const m = document.querySelector(sel);
      if (m) { rec.appeared = true; const r = m.getBoundingClientRect();
        rec.samples.push({ t: performance.now() - t0, x: r.left + r.width / 2, y: r.top + r.height / 2 }); }
      if (performance.now() - t0 < 1100) requestAnimationFrame(tick); else mo.disconnect();
    };
    requestAnimationFrame(tick);
    return true;
  }

  window.__ailorV = { ev: {}, watch: {}, setEv: (id, ev) => { window.__ailorV.ev[id] = ev; },
    locate, probe, watch, watchResult: (id) => window.__ailorV.watch[id] || null };
})();
"""


def _style_delta(a: dict, b: dict) -> list[str]:
    if not a or not b:
        return []
    return [k for k in a if str(a.get(k)) != str(b.get(k))]


def _geo_moved(a: dict, b: dict) -> bool:
    if not a or not b:
        return False
    return (abs((a.get("x") or 0) - (b.get("x") or 0)) > _GEO_EPS or
            abs((a.get("y") or 0) - (b.get("y") or 0)) > _GEO_EPS or
            abs((a.get("w") or 0) - (b.get("w") or 0)) > _GEO_EPS or
            abs((a.get("h") or 0) - (b.get("h") or 0)) > _GEO_EPS)


def _sig_changed(a: dict, b: dict) -> bool:
    if not a or not b:
        return False
    return a.get("kids") != b.get("kids") or a.get("text") != b.get("text") or \
        abs((a.get("len") or 0) - (b.get("len") or 0)) > 1


def _path_fidelity(samples: list[dict], expected: list[list[float]]) -> tuple[Optional[bool], str]:
    """마커 중심 시계열을 chord(start→end) 정규화해 기대 samples 와 비교.
    기대가 곡선(perp 편차 큰 경유점)인데 실제가 직선이면 fail. 기대 미제공이면 None(존재만 확인)."""
    pts = [(s["x"], s["y"]) for s in samples if "x" in s]
    if len(pts) < 4:
        return None, "샘플 부족 — path 충실도 미측정(마커 미등장 가능)"
    sx, sy = pts[0]
    ex, ey = pts[-1]
    dx, dy = ex - sx, ey - sy
    L = (dx * dx + dy * dy) ** 0.5 or 1.0
    nx, ny = -dy / L, dx / L  # chord 법선
    measured = []  # 각 점의 perp 비율
    for (x, y) in pts:
        measured.append(((x - sx) * nx + (y - sy) * ny) / L)
    max_perp = max(abs(m) for m in measured)
    if not expected:
        return (max_perp > 0.04), f"실측 최대 perp={max_perp:.3f} (기대 미제공 — 곡률 존재만 확인)"
    exp_perp = max(abs(p[1]) for p in expected)
    if exp_perp > 0.06:  # 기대가 곡선
        ok = max_perp > exp_perp * 0.4
        return ok, f"곡선 기대(perp~{exp_perp:.2f}) · 실측 perp={max_perp:.3f} → {'추종' if ok else '직선화 의심'}"
    return (max_perp <= exp_perp + 0.06), f"직선 기대 · 실측 perp={max_perp:.3f}"


class BrowserVerifier:
    """한 브라우저 세션. 라우트별로 묶어 1회씩 열고 그 라우트의 모든 티켓을 검증."""

    def __init__(self, base_url: str, headless: bool = True, artifact_dir: str = ARTIFACT_DIR):
        self.base_url = base_url.rstrip("/")
        self.headless = headless
        self.artifact_dir = artifact_dir
        self._pw = None
        self._browser = None

    @contextmanager
    def _session(self) -> Iterator[Any]:
        from playwright.sync_api import sync_playwright
        self._pw = sync_playwright().start()
        self._browser = self._pw.chromium.launch(headless=self.headless)
        ctx = self._browser.new_context(viewport={"width": 1680, "height": 950})
        try:
            yield ctx
        finally:
            ctx.close()
            self._browser.close()
            self._pw.stop()

    def verify_tickets(self, tickets: list[dict], batch_id: int | str = "adhoc") -> dict[int, dict]:
        """tickets: [{id, route, trigger, evidence:{anchor_id,selector,comp,label,tag},
                     checks:[...], suppress_prop?, path_samples?}]
        반환: {ticket_id: result}."""
        by_route: dict[str, list[dict]] = {}
        for t in tickets:
            by_route.setdefault(t.get("route") or "/", []).append(t)
        out: dict[int, dict] = {}
        with self._session() as ctx:
            for route, group in by_route.items():
                page = ctx.new_page()
                try:
                    self._run_route(page, route, group, out, batch_id)
                finally:
                    page.close()
        return out

    def _run_route(self, page, route: str, group: list[dict], out: dict, batch_id) -> None:
        url = self.base_url + (route if route.startswith("/") else "/" + route)
        page.goto(url, wait_until="networkidle", timeout=20000)
        page.add_init_script(_PAGE_JS)
        page.evaluate(_PAGE_JS)  # 이미 로드된 문서에도 즉시 주입
        # evidence 등록
        for t in group:
            page.evaluate("([id, ev]) => window.__ailorV.setEv(id, ev)", [t["id"], t["evidence"]])
        for t in group:
            out[t["id"]] = self._verify_one(page, route, t, batch_id)

    def _verify_one(self, page, route: str, t: dict, batch_id) -> dict:
        tid = t["id"]
        trigger = t.get("trigger") or "none"
        checks: list[dict] = []
        res = {"ticket_id": tid, "route": route, "trigger": trigger,
               "locator": {"found": False}, "checks": checks,
               "evidence": {"reason": "", "dom_path": None, "computed": {}, "clipped_by": None, "screenshot": None}}
        want = set(t.get("checks") or [])

        # ── 삭제 티켓: 부재만 확인 — probe 가 요소를 못 찾는 게 *정상(성공)*이므로 미발견-실패보다 먼저 처리. ──
        if "removed" in want:
            still = page.evaluate(
                "(ev) => { try { return ev.anchor_id ? !!document.getElementById(ev.anchor_id) : (ev.selector ? !!document.querySelector(ev.selector) : null); } catch(e){ return null; } }",
                t["evidence"])
            if still is True:
                checks.append({"name": "removed", "passed": False, "detail": "요소가 아직 존재함 — 삭제 안 됨"})
                res["evidence"]["reason"] = "삭제 요청인데 타깃이 그대로 있음"
            elif still is False:
                checks.append({"name": "removed", "passed": True, "detail": "타깃 사라짐 ✓"})
            else:
                checks.append({"name": "removed", "passed": None, "detail": "selector 부재라 부재 확정 불가 — 수동 확인"})
            res["ok"] = not any(c["passed"] is False for c in checks)
            return res

        before = page.evaluate("(id) => window.__ailorV.probe(id)", tid)
        if not before or not before.get("found"):
            checks.append({"name": "exists", "passed": False, "detail": "요소를 찾지 못함(앵커 드리프트 또는 잘못된 라우트)"})
            res["evidence"]["reason"] = "로케이터 미해결 — 관찰된 anchor 후보가 현재 DOM에 없음"
            res["ok"] = False
            return res
        res["locator"] = {"found": True, "strategy": before.get("strategy"), "unique": before.get("unique")}
        res["evidence"]["dom_path"] = before.get("dom_path")
        res["evidence"]["computed"] = before.get("style") or {}

        # ── 가시성/클리핑(삭제 외 모든 티켓 공통) ──
        vis = before.get("vis") or {}
        if "visible_not_clipped" in want or trigger != "none":
            clip_ok = bool(vis.get("visible")) and not vis.get("clipped")
            detail = "보임 ✓" if clip_ok else (
                f"클리핑 — {vis.get('clipped_by')}(overflow)에 잘림" if vis.get("clipped")
                else "요소가 안 보임(opacity/visibility/zero-box)")
            checks.append({"name": "visible_not_clipped", "passed": clip_ok, "detail": detail})
            if vis.get("clipped_by"):
                res["evidence"]["clipped_by"] = vis.get("clipped_by")

        # ── 트리거 + 관찰 ──
        if trigger != "none":
            # click/drag: 포인터를 올리는 것 자체로 조상 :hover(그림자·translateY)가 켜진다.
            # 이는 클릭이 '한 일'이 아니므로, 클릭 전 호버 상태를 baseline 으로 잡아
            # '클릭이 호버 너머로 만든 변화'만 효과로 인정한다(조상 호버 오통과 차단).
            # hover 트리거는 호버 자체가 요청 효과이므로 rest(before) 기준 그대로.
            base = before
            if trigger in ("click", "drag"):
                try:
                    page.locator(f'[data-ailor-loc="{tid}"]').first.hover(timeout=3000)
                    page.wait_for_timeout(140)
                except Exception:
                    pass
                base = page.evaluate("(id) => window.__ailorV.probe(id)", tid) or before
            page.evaluate("(id) => window.__ailorV.watch(id)", tid)  # 호버 안정 후 설치 → 클릭 효과만 포착
            self._fire(page, tid, trigger)
            page.wait_for_timeout(_SETTLE_MS)
            after = page.evaluate("(id) => window.__ailorV.probe(id)", tid)
            watch = page.evaluate("(id) => window.__ailorV.watchResult(id)", tid) or {}

            if "style_unchanged_on_trigger" in want:  # suppression — rest↔트리거 비교(부수효과 포함이 맞음)
                prop = t.get("suppress_prop")
                bsty, asty = before.get("style") or {}, (after or {}).get("style") or {}
                if prop:
                    same = str(bsty.get(prop)) == str(asty.get(prop))
                    checks.append({"name": "style_unchanged_on_trigger", "passed": same,
                                   "detail": f"{prop}: {bsty.get(prop)} {'유지 ✓' if same else '→ ' + str(asty.get(prop)) + ' (여전히 바뀜 ✗)'}"})
                else:
                    delta = _style_delta(bsty, asty)
                    checks.append({"name": "style_unchanged_on_trigger", "passed": (len(delta) == 0),
                                   "detail": f"바뀐 속성: {', '.join(delta) or '없음 ✓'}"})
                if not checks[-1]["passed"]:
                    res["evidence"]["reason"] = "suppression 요청인데 트리거 시 값이 여전히 변함"

            if "trigger_change" in want:  # 동적 효과가 관찰돼야(호버 부수효과는 base 차감)
                bsty, asty = base.get("style") or {}, (after or {}).get("style") or {}
                brect, arect = (base.get("vis") or {}).get("rect"), ((after or {}).get("vis") or {}).get("rect")
                delta = _style_delta(bsty, asty)
                moved = _geo_moved(brect or {}, arect or {})
                sig_ch = _sig_changed(base.get("sig") or {}, (after or {}).get("sig") or {})
                marker = bool(watch.get("appeared"))
                muts = (watch.get("domMutations") or 0)
                changed = bool(delta) or moved or sig_ch or marker or muts > 0
                bits = []
                if marker: bits.append("ticket마커 등장")
                if delta: bits.append("스타일:" + ",".join(delta[:3]))
                if moved: bits.append("기하이동")
                if sig_ch: bits.append("DOM변형")
                if muts: bits.append(f"mutations={muts}")
                checks.append({"name": "trigger_change", "passed": changed,
                               "detail": ("관찰됨 ✓ — " + " · ".join(bits)) if changed else
                                         "트리거에 아무 변화 없음 ✗(죽은 핸들러/미연결)"})
                if not changed:
                    res["evidence"]["reason"] = f"{trigger} 트리거에 DOM/스타일/기하/마커 변화 0 — 효과 없음"

            if "path_fidelity" in want:
                ok, det = _path_fidelity(watch.get("samples") or [], t.get("path_samples") or [])
                checks.append({"name": "path_fidelity", "passed": ok, "detail": det})

            # 재가시성: 트리거 후에도 효과요소가 클리핑되면(마커 기준) 보고
            if after and (after.get("vis") or {}).get("clipped") and not (before.get("vis") or {}).get("clipped"):
                res["evidence"]["clipped_by"] = (after.get("vis") or {}).get("clipped_by")

        res["ok"] = not any(c.get("passed") is False for c in checks)
        if not res["ok"]:
            if not res["evidence"]["reason"]:
                fails = [c["name"] for c in checks if c.get("passed") is False]
                res["evidence"]["reason"] = "실패 체크: " + ", ".join(fails)
            res["evidence"]["screenshot"] = self._shot(page, before, batch_id, tid)
        return res

    def _fire(self, page, tid: int, trigger: str) -> None:
        loc = page.locator(f'[data-ailor-loc="{tid}"]').first
        try:
            if trigger == "hover":
                loc.hover(timeout=4000)
            elif trigger == "click":
                loc.click(timeout=4000, force=True)
            elif trigger == "drag":
                # range/슬라이더: 실제 키 입력으로 input 이벤트 발화(값 직접주입 아님).
                loc.focus(timeout=4000)
                for _ in range(6):
                    page.keyboard.press("ArrowRight")
            elif trigger == "type":
                loc.click(timeout=4000)
                loc.type("테스트", delay=20)
        except Exception:
            pass  # 트리거 실패도 관찰 결과(변화 0)로 자연히 fail 처리됨

    def _shot(self, page, probe: dict, batch_id, tid: int) -> Optional[str]:
        try:
            os.makedirs(os.path.join(self.artifact_dir, str(batch_id)), exist_ok=True)
            path = os.path.join(self.artifact_dir, str(batch_id), f"{tid}.png")
            rect = (probe.get("vis") or {}).get("rect") if probe else None
            if rect and rect.get("w", 0) > 0:
                pad = 24
                clip = {"x": max(0, rect["x"] - pad), "y": max(0, rect["y"] - pad),
                        "width": rect["w"] + pad * 2, "height": rect["h"] + pad * 2}
                page.screenshot(path=path, clip=clip)
            else:
                page.screenshot(path=path)
            return os.path.relpath(path, os.path.dirname(__file__))
        except Exception:
            return None


def verify_batch(tickets: list[dict], base_url: str, batch_id: int | str = "adhoc",
                 headless: bool = True) -> dict[int, dict]:
    """편의 진입점 — 한 번의 세션으로 티켓 전체를 검증."""
    return BrowserVerifier(base_url, headless=headless).verify_tickets(tickets, batch_id)


if __name__ == "__main__":
    import sys
    data = json.load(open(sys.argv[1])) if len(sys.argv) > 1 else {"tickets": [], "base_url": "http://localhost:5173"}
    r = verify_batch(data["tickets"], data.get("base_url", "http://localhost:5173"),
                     data.get("batch_id", "cli"), headless=data.get("headless", True))
    print(json.dumps(r, ensure_ascii=False, indent=2))
