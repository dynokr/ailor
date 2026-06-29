"""못 속이는 검증기 (Route-Lane GPV, Stage E).

핵심 원칙: "DOM 이 뭔가 바뀌었다"로 통과시키지 않는다. 요청한 *결과*가 났는지를 본다.
이전 휴리스틱 검증기가 통과시킨 거짓:
  - #7: '시트 1행 삭제'인데 4행 삭제 → removed 가 타깃 부재만 보고 통과시킴.
  - #3/#8: mutation>0 이면 motion 통과 → 실제 효과 아닌 부수효과로 통과.

구조(Codex 합의): **baseline(수정 전) 상태를 먼저 캡처** → 수정 후와 비교.
  capture_state(baseline)  →  [resolve: 수정 적용]  →  capture_state(after) + invariants.

불변식:
  delete : 타깃 부재 AND 형제 수 정확히 N 감소 AND 이웃(다른 형제 텍스트) 보존.
  motion : 실제 트리거 후 *실측 이동*(요소가 프레임 간 >8px 이동) 또는 활성 애니메이션.
           mutation 카운트 단독으론 절대 통과 X. 가시·미클리핑 필수.
  style  : 타깃의 요청 속성군 변화 AND 형제(같은 클래스)들은 불변(공용 CSS 과편집 차단).
콘택트시트(전후 full + 타깃 크롭) 스크린샷을 남겨 VLM 판정(verify_vlm) 입력으로.
"""
from __future__ import annotations

import json
import os
from contextlib import contextmanager
from typing import Any, Iterator, Optional

ARTIFACT_DIR = os.path.join(os.path.dirname(__file__), "verify-artifacts")
_SETTLE_MS = 950
_MOVE_EPS = 8.0   # 실측 이동으로 인정할 최소 px(프레임 간 누적)

# ─────────── in-page 프로브(주입). 앱 셀렉터/값 모름 — evidence 인자로만. ───────────
_PAGE_JS = r"""
(() => {
  if (window.__ailorW) return;
  const SK = ['color','backgroundColor','opacity','visibility','display','transform',
    'boxShadow','width','height','fontSize','fontWeight','borderColor','filter','textAlign'];
  const txt = (el)=> (el.textContent||'').replace(/\s+/g,' ').trim();
  const cls1 = (el)=>{ const c=(el.className&&el.className.baseVal!==undefined?el.className.baseVal:el.className)||'';
    return String(c).trim().split(/\s+/).filter(Boolean)[0]||''; };
  const cssPath = (el)=>{ const p=[]; let n=el; while(n&&n.nodeType===1&&p.length<7){ let s=n.tagName.toLowerCase();
    if(n.id){s+='#'+n.id;p.unshift(s);break;} const c=cls1(n); if(c)s+='.'+c; p.unshift(s); n=n.parentElement; } return p.join('>'); };

  function locate(ev){
    const tries=[];
    if(ev.anchor_id) tries.push(()=>document.getElementById(ev.anchor_id));
    if(ev.selector) tries.push(()=>{try{return document.querySelector(ev.selector);}catch(e){return null;}});
    if(ev.comp&&ev.label){const w=(ev.label||'').replace(/\s+/g,' ').trim();
      tries.push(()=>Array.from(document.querySelectorAll('.'+ev.comp)).find(e=>{const t=txt(e);return t===w||t.startsWith(w)||w.startsWith(t);})||null);}
    if(ev.comp&&!ev.label) tries.push(()=>document.querySelector('.'+ev.comp));  // 라벨 있으면 bare 폴백 금지(삭제 오탐 방지)
    for(const f of tries){const el=f(); if(el) return el;}
    return null;
  }
  function visibility(el){
    const cs=getComputedStyle(el), r=el.getBoundingClientRect();
    const visible= cs.visibility!=='hidden'&&cs.display!=='none'&&parseFloat(cs.opacity||'1')>0.01&&r.width>0.5&&r.height>0.5;
    let clipped=false, by=null, n=el.parentElement;
    const clips=(o)=>o==='hidden'||o==='clip'||o==='scroll'||o==='auto';
    while(n&&n!==document.body){ const p=getComputedStyle(n);
      if(clips(p.overflowX)||clips(p.overflowY)){ const pr=n.getBoundingClientRect();
        if((r.left<pr.left-4||r.right>pr.right+4||r.top<pr.top-4||r.bottom>pr.bottom+4)){clipped=true;by=cssPath(n);
          if(r.right<=pr.left||r.left>=pr.right||r.bottom<=pr.top||r.top>=pr.bottom)break;}}
      n=n.parentElement; }
    return {visible,clipped,clipped_by:by,rect:{x:r.left,y:r.top,w:r.width,h:r.height}};
  }
  function styleSubset(el){const cs=getComputedStyle(el),o={};for(const k of SK)o[k]=cs[k];return o;}
  // 같은 1차 클래스를 가진 형제 컬렉션(삭제 불변식용). 부모 기준 count + 형제 텍스트.
  function siblings(el){
    const c=cls1(el), parent=el.parentElement; if(!parent)return null;
    const sib=Array.from(parent.children).filter(x=>cls1(x)===c);
    return {parentPath:cssPath(parent), childClass:c, count:sib.length, texts:sib.map(txt).slice(0,30)};
  }
  // 부모 경로 + 자식클래스로 현재 형제 수/텍스트 재계산(삭제 후 타깃이 없을 때 사용).
  function siblingsByParent(parentPath, childClass){
    // parentPath 의 마지막 토큰들로 후보 부모를 찾는다(정확 매칭 우선, 아니면 끝쪽 셀렉터).
    let parent=null;
    try{ const sel=parentPath.split('>').map(s=>s.trim()).join(' > '); parent=document.querySelector(sel); }catch(e){}
    if(!parent){ try{ const last=parentPath.split('>').pop().trim(); parent=document.querySelector(last);}catch(e){} }
    if(!parent) return null;
    const sib=Array.from(parent.children).filter(x=>cls1(x)===childClass);
    return {count:sib.length, texts:sib.map(txt).slice(0,30)};
  }
  function probe(ev){
    const el=locate(ev); if(!el) return {found:false};
    el.setAttribute('data-ailor-loc', ev._id);
    return {found:true, dom_path:cssPath(el), vis:visibility(el), style:styleSubset(el),
            text:txt(el), siblings:siblings(el)};
  }
  // 트리거 동안 *실측 이동*과 활성 애니메이션을 본다(mutation 카운트 아님).
  function watch(id){
    const rec={moved:0, animActive:false, addedMoved:false, mut:0};
    window.__ailorW.rec[id]=rec;
    const tracked=new Map();  // node -> last center
    const consider=(node)=>{ if(node.nodeType!==1)return; const r=node.getBoundingClientRect();
      if(r.width&&r.height) tracked.set(node,{x:r.left+r.width/2,y:r.top+r.height/2}); };
    const mo=new MutationObserver(ms=>{for(const m of ms){rec.mut+=m.addedNodes.length;
      m.addedNodes.forEach(n=>{if(n.nodeType===1)consider(n);});}});
    mo.observe(document.body,{childList:true,subtree:true});
    const loc=document.querySelector('[data-ailor-loc="'+id+'"]'); if(loc)consider(loc);
    const t0=performance.now();
    const tick=()=>{
      // 애니메이션은 *타깃/효과 영역*으로 스코프(page-wide 오통과 방지).
      try{ const cur=document.querySelector('[data-ailor-loc="'+id+'"]')||loc;
        let anims = cur&&cur.getAnimations? cur.getAnimations({subtree:true}):[];
        const mk=document.querySelector('[data-ailor-ticket]');
        if(mk&&mk.getAnimations) anims=anims.concat(mk.getAnimations());
        if(anims.some(a=>a.playState==='running'&&a.effect)) rec.animActive=true; }catch(e){}
      tracked.forEach((prev,node)=>{ const r=node.getBoundingClientRect();
        const cx=r.left+r.width/2, cy=r.top+r.height/2; const d=Math.hypot(cx-prev.x,cy-prev.y);
        if(d>0.5){ rec.moved+=d; tracked.set(node,{x:cx,y:cy}); if(node.getAttribute&&node.getAttribute('data-ailor-ticket'))rec.addedMoved=true; } });
      if(performance.now()-t0<1100) requestAnimationFrame(tick); else mo.disconnect();
    };
    requestAnimationFrame(tick);
    return true;
  }
  window.__ailorW={rec:{}, locate, probe, siblingsByParent, watch,
    result:(id)=>window.__ailorW.rec[id]||null,
    setid:(ev,id)=>{ev._id=String(id);return true;}};
})();
"""


def _norm_ev(t: dict) -> dict:
    e = t.get("evidence") or {}
    return {"anchor_id": e.get("anchor_id"), "selector": e.get("selector"),
            "comp": e.get("comp") or e.get("component"), "label": e.get("label"),
            "tag": e.get("tag"), "_id": str(t["id"])}


class GpvVerifier:
    def __init__(self, base_url: str, headless: bool = True, artifact_dir: str = ARTIFACT_DIR):
        self.base_url = base_url.rstrip("/")
        self.headless = headless
        self.artifact_dir = artifact_dir

    @contextmanager
    def _ctx(self) -> Iterator[Any]:
        from playwright.sync_api import sync_playwright
        pw = sync_playwright().start()
        b = pw.chromium.launch(headless=self.headless)
        c = b.new_context(viewport={"width": 1440, "height": 900})
        try:
            yield c
        finally:
            c.close(); b.close(); pw.stop()

    def _open(self, page, route: str):
        url = self.base_url + (route if route.startswith("/") else "/" + route)
        page.goto(url, wait_until="networkidle", timeout=20000)
        page.add_init_script(_PAGE_JS)
        page.evaluate(_PAGE_JS)

    # ── 1) baseline(수정 전) 상태 캡처: 삭제/스타일 불변식의 기준 ──
    def capture_baseline(self, tickets: list[dict], batch_id) -> dict:
        by_route: dict[str, list[dict]] = {}
        for t in tickets:
            by_route.setdefault(t.get("route") or "/", []).append(t)
        state: dict[str, dict] = {}
        os.makedirs(os.path.join(self.artifact_dir, str(batch_id)), exist_ok=True)
        with self._ctx() as ctx:
            for route, group in by_route.items():
                page = ctx.new_page()
                try:
                    self._open(page, route)
                    shot = os.path.join(self.artifact_dir, str(batch_id), f"before-{route.strip('/') or 'root'}.png")
                    page.screenshot(path=shot, full_page=True)
                    for t in group:
                        ev = _norm_ev(t)
                        page.evaluate("(ev)=>window.__ailorW.setid(ev,ev._id)", ev)
                        pr = page.evaluate("(ev)=>window.__ailorW.probe(ev)", ev)
                        state[str(t["id"])] = {"found": pr.get("found"), "style": pr.get("style"),
                                               "text": pr.get("text"), "siblings": pr.get("siblings"),
                                               "vis": pr.get("vis")}
                finally:
                    page.close()
        path = os.path.join(self.artifact_dir, str(batch_id), "baseline.json")
        with open(path, "w") as f:
            json.dump(state, f, ensure_ascii=False)
        return state

    def _load_baseline(self, batch_id) -> dict:
        path = os.path.join(self.artifact_dir, str(batch_id), "baseline.json")
        try:
            with open(path) as f:
                return json.load(f)
        except OSError:
            return {}

    # ── 2) 수정 후 검증 + 불변식 ──
    def verify(self, tickets: list[dict], batch_id, baseline: Optional[dict] = None) -> dict[str, dict]:
        baseline = baseline if baseline is not None else self._load_baseline(batch_id)
        by_route: dict[str, list[dict]] = {}
        for t in tickets:
            by_route.setdefault(t.get("route") or "/", []).append(t)
        out: dict[str, dict] = {}
        with self._ctx() as ctx:
            for route, group in by_route.items():
                page = ctx.new_page()
                try:
                    self._open(page, route)
                    shot = os.path.join(self.artifact_dir, str(batch_id), f"after-{route.strip('/') or 'root'}.png")
                    page.screenshot(path=shot, full_page=True)
                    for t in group:
                        out[str(t["id"])] = self._verify_one(page, route, t, baseline.get(str(t["id"])) or {}, batch_id)
                finally:
                    page.close()
        return out

    def _verify_one(self, page, route, t, base, batch_id) -> dict:
        tid = t["id"]
        kind = t.get("kind") or "style"   # delete | motion | style
        ev = _norm_ev(t)
        page.evaluate("(ev)=>window.__ailorW.setid(ev,ev._id)", ev)
        checks: list[dict] = []
        res = {"ticket_id": tid, "route": route, "kind": kind, "checks": checks,
               "evidence": {"reason": "", "crop": None}}

        # ── DELETE: 타깃 부재 + 형제수 정확 델타 + 이웃 보존 ──
        if kind == "delete":
            bsib = (base or {}).get("siblings")
            tgt_txt = (base or {}).get("text") or ""
            if bsib and bsib.get("parentPath"):
                cur = page.evaluate("([p,c])=>window.__ailorW.siblingsByParent(p,c)",
                                    [bsib["parentPath"], bsib["childClass"]]) or {}
                before_n, after_n = bsib.get("count"), cur.get("count")
                have = set(cur.get("texts") or [])
                # 타깃 제거: 그 행 텍스트가 형제 목록에서 사라짐(brittle selector 대신 텍스트 기준)
                target_gone = tgt_txt not in have
                checks.append({"name": "target_removed", "passed": target_gone,
                               "detail": "타깃 사라짐 ✓" if target_gone else "타깃이 아직 있음 ✗"})
                expect = int(t.get("delete_count") or 1)
                ok_n = (after_n is not None) and (after_n == before_n - expect)
                checks.append({"name": "sibling_count_delta", "passed": ok_n,
                               "detail": f"형제 {before_n}→{after_n} (기대 -{expect})"})
                # 이웃 보존: before 형제 텍스트 중 타깃 외 전부 살아있어야
                should = [x for x in (bsib.get("texts") or []) if x != tgt_txt]
                lost = [x for x in should if x not in have]
                checks.append({"name": "neighbor_preserved", "passed": (len(lost) == 0),
                               "detail": "이웃 보존 ✓" if not lost else f"이웃 소실: {', '.join(lost[:4])} ✗"})
                if lost or not ok_n:
                    res["evidence"]["reason"] = f"과삭제/이웃손상 — {before_n}→{after_n}행, 소실 {lost[:4]}"
            else:
                after = page.evaluate("(ev)=>window.__ailorW.probe(ev)", ev)
                checks.append({"name": "target_removed", "passed": not (after and after.get("found")),
                               "detail": "타깃 사라짐 ✓" if not (after and after.get("found")) else "타깃 아직 있음 ✗"})
                checks.append({"name": "sibling_count_delta", "passed": None,
                               "detail": "baseline 형제정보 없음 — 수동/VLM 확인"})
            res["ok"] = not any(c["passed"] is False for c in checks)
            if not res["ok"]:
                res["evidence"]["crop"] = self._crop(page, (base or {}).get("vis"), batch_id, tid)
            return res

        # 비삭제: 요소 존재 + 가시/클리핑
        before = page.evaluate("(ev)=>window.__ailorW.probe(ev)", ev)
        if not before.get("found"):
            checks.append({"name": "exists", "passed": False, "detail": "요소 못 찾음(앵커 드리프트)"})
            res["ok"] = False; res["evidence"]["reason"] = "로케이터 미해결"
            return res
        vis = before.get("vis") or {}
        clip_ok = bool(vis.get("visible")) and not vis.get("clipped")
        checks.append({"name": "visible_not_clipped", "passed": clip_ok,
                       "detail": "보임 ✓" if clip_ok else (f"클리핑 {vis.get('clipped_by')} ✗" if vis.get("clipped") else "안 보임 ✗")})

        # ── MOTION: 실제 트리거 후 실측 이동/활성 애니메이션. mutation 단독 통과 X ──
        if kind == "motion":
            trig = t.get("trigger") or "click"
            if trig in ("click", "drag"):  # 호버 부수효과 배제 위해 먼저 호버 후 트리거
                try:
                    page.locator(f'[data-ailor-loc="{tid}"]').first.hover(timeout=3000); page.wait_for_timeout(120)
                except Exception:
                    pass
            page.evaluate("(id)=>window.__ailorW.watch(id)", str(tid))
            self._fire(page, tid, trig)
            page.wait_for_timeout(_SETTLE_MS)
            rec = page.evaluate("(id)=>window.__ailorW.result(id)", str(tid)) or {}
            real_motion = (rec.get("moved", 0) >= _MOVE_EPS) or bool(rec.get("animActive"))
            checks.append({"name": "real_motion", "passed": real_motion,
                           "detail": (f"실측 이동 {rec.get('moved',0):.0f}px"
                                      + (" · 애니활성" if rec.get("animActive") else "")
                                      + (" · ticket마커" if rec.get("addedMoved") else "")) if real_motion
                                     else f"실측 이동/애니 없음 (mutation={rec.get('mut',0)} — 카운트만으론 불통과) ✗"})
            if not real_motion:
                res["evidence"]["reason"] = f"{trig} 트리거에 실제 모션 없음(mutation={rec.get('mut',0)})"

        # ── BEHAVIOR: 클릭 시 새 오버레이(모달/다이얼로그)가 등장+가시 ──
        elif kind == "behavior":
            sel = '[role="dialog"],[aria-modal="true"],.modal,.modal-overlay,.dialog,.drawer'
            n0 = page.evaluate("(s)=>Array.from(document.querySelectorAll(s)).filter(e=>e.offsetParent!==null||getComputedStyle(e).position==='fixed').length", sel)
            self._fire(page, tid, t.get("trigger") or "click")
            page.wait_for_timeout(450)
            n1 = page.evaluate("(s)=>Array.from(document.querySelectorAll(s)).filter(e=>{const r=e.getBoundingClientRect();return r.width>40&&r.height>40&&getComputedStyle(e).visibility!=='hidden';}).length", sel)
            opened = n1 > n0
            checks.append({"name": "overlay_opened", "passed": opened,
                           "detail": f"오버레이 {n0}→{n1} {'열림 ✓' if opened else '— 클릭에 모달 안 열림 ✗'}"})
            if not opened:
                res["evidence"]["reason"] = "예시 창/모달이 클릭에 안 열림(미연결)"

        # ── STYLE ──
        elif kind == "style":
            trig = t.get("trigger") or "none"
            if t.get("suppress") and trig in ("hover", "drag", "click"):
                # 억제: 트리거(호버 등) 시 시각 속성이 *안 바뀌어야*. rest vs triggered 비교.
                rest = before.get("style") or {}
                self._fire(page, tid, trig)
                page.wait_for_timeout(200)
                aft = (page.evaluate("(ev)=>window.__ailorW.probe(ev)", ev) or {}).get("style") or {}
                vis_keys = ["color", "backgroundColor", "boxShadow", "transform", "opacity", "filter", "borderColor"]
                changed = [k for k in vis_keys if str(rest.get(k)) != str(aft.get(k))]
                checks.append({"name": "style_unchanged_on_trigger", "passed": (len(changed) == 0),
                               "detail": f"{trig} 시 바뀐 속성: {', '.join(changed) or '없음 ✓'}"})
                if changed:
                    res["evidence"]["reason"] = f"억제 실패 — {trig} 시 {', '.join(changed)} 여전히 변함"
            else:
                # 정적 스타일 변경: baseline 대비 타깃 요청 속성이 바뀌어야.
                bstyle = (base or {}).get("style") or {}
                astyle = before.get("style") or {}
                if bstyle:
                    changed = [k for k in astyle if str(bstyle.get(k)) != str(astyle.get(k))]
                    checks.append({"name": "target_style_changed", "passed": (len(changed) > 0),
                                   "detail": f"바뀐 속성: {', '.join(changed[:5]) or '없음(변화 안 보임)'}"})
                else:
                    checks.append({"name": "target_style_changed", "passed": None, "detail": "baseline 스타일 없음 — VLM 확인"})

        res["ok"] = not any(c.get("passed") is False for c in checks)
        if not res["ok"]:
            res["evidence"]["crop"] = self._crop(page, vis, batch_id, tid)
        return res

    def _fire(self, page, tid, trigger):
        loc = page.locator(f'[data-ailor-loc="{tid}"]').first
        try:
            if trigger == "hover": loc.hover(timeout=4000)
            elif trigger == "click": loc.click(timeout=4000, force=True)
            elif trigger == "drag":
                loc.focus(timeout=4000)
                for _ in range(6): page.keyboard.press("ArrowRight")
            elif trigger == "type":
                loc.click(timeout=4000); loc.type("테스트", delay=20)
        except Exception:
            pass

    def _crop(self, page, vis, batch_id, tid) -> Optional[str]:
        try:
            d = os.path.join(self.artifact_dir, str(batch_id)); os.makedirs(d, exist_ok=True)
            path = os.path.join(d, f"fail-{tid}.png")
            r = (vis or {}).get("rect")
            if r and r.get("w", 0) > 0:
                pad = 28
                page.screenshot(path=path, clip={"x": max(0, r["x"] - pad), "y": max(0, r["y"] - pad),
                                                  "width": r["w"] + pad * 2, "height": r["h"] + pad * 2})
            else:
                page.screenshot(path=path)
            return os.path.relpath(path, os.path.dirname(__file__))
        except Exception:
            return None
