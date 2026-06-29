"""에이전트 자가검증 도구 (POST /api/qa/check) — "내 수정이 유저 제스처에 실제로 먹히나?"

설계 의도(사용자): 별도 검증 스테이지를 붙이는 대신, 에이전트가 자기 작업을 *보고*
맞을 때까지 고친 뒤 완료하게 → 검증이 구현에 내재돼 외부 검증이 불필요.

빠르게(단일 티켓, ~3–5초) 실제 브라우저에서:
  유저가 가리킨 그 요소를 그 제스처로 트리거 → 페이지 전역으로 무슨 일이 났는지 관찰
  → 사람이 읽는 *글*로 반환(+전후 스크린샷). 에이전트가 글만 봐도 고칠 수 있게.

핵심: 효과가 앵커와 다른 요소(body-level fly 등)에서 나도 페이지 전역을 보므로 놓치지 않음.
"""
from __future__ import annotations

import os
import re
from contextlib import contextmanager
from typing import Any, Iterator, Optional

ARTIFACT_DIR = os.path.join(os.path.dirname(__file__), "verify-artifacts", "check")

_JS = r"""
(() => {
  if (window.__obs) return;
  const txt=(el)=>(el.textContent||'').replace(/\s+/g,' ').trim();
  const cls1=(el)=>{const c=(el.className&&el.className.baseVal!==undefined?el.className.baseVal:el.className)||'';return String(c).trim().split(/\s+/).filter(Boolean)[0]||'';};
  const SK=['color','backgroundColor','boxShadow','transform','opacity','filter','borderColor','visibility','display','width','height'];
  function styleOf(el){const cs=getComputedStyle(el),o={};for(const k of SK)o[k]=cs[k];const r=el.getBoundingClientRect();o._rect={x:r.left,y:r.top,w:r.width,h:r.height};return o;}
  // 유저가 가리킨 트리거 요소 찾기: 라벨 텍스트 일치하는 클릭가능 요소 우선, 없으면 anchor.
  function findTrigger(spec){
    const {anchor_id,selector,comp,label,named,tag,gesture}=spec;
    const clickable='button,[role=button],input,a,[class*=btn],[class*=stepper]';
    // 1) named(본문이 말한 요소 텍스트)와 일치하는 클릭가능 요소
    if(named){
      const want=named.replace(/[\s'"]/g,'');
      const cands=Array.from(document.querySelectorAll(clickable)).filter(e=>{
        const t=txt(e).replace(/\s/g,''); return t&&(t===want||t.includes(want)||want.includes(t));});
      if(cands.length) return {el:cands[0],how:'named:'+named};
      // ＋/플러스/+ → 텍스트가 '+'/'＋'인 버튼(스테퍼) 우선
      if(/[+＋]|플러스/.test(named)){
        const plus=Array.from(document.querySelectorAll(clickable)).find(e=>{const t=txt(e);return t==='+'||t==='＋'||/^[+＋]$/.test(t);});
        if(plus) return {el:plus,how:'plus-btn'};
        const st=document.querySelector('[class*=stepper]:last-of-type,[class*=stepper] button:last-of-type');
        if(st) return {el:st,how:'stepper'};
      }
      if(/바|슬라이더|range/.test(named)){const r=document.querySelector('input[type=range]');if(r)return{el:r,how:'range'};}
    }
    // 2) anchor 자체
    if(anchor_id){const e=document.getElementById(anchor_id);if(e)return{el:e,how:'anchor_id'};}
    if(selector){try{const e=document.querySelector(selector);if(e)return{el:e,how:'selector'};}catch(_){}}
    if(comp&&label){const w=label.replace(/\s+/g,' ').trim();const e=Array.from(document.querySelectorAll('.'+comp)).find(x=>{const t=txt(x);return t===w||t.startsWith(w);});if(e)return{el:e,how:'comp+label'};}
    if(comp){const e=document.querySelector('.'+comp);if(e)return{el:e,how:'comp'};}
    return {el:null,how:null};
  }
  window.__obs={
    bodyKids:()=>document.body.querySelectorAll('*').length,
    fixedTop:()=>Array.from(document.querySelectorAll('body>*,body *')).filter(e=>{const cs=getComputedStyle(e);return cs.position==='fixed'&&e.getBoundingClientRect().width>4;}).length,
    overlays:()=>Array.from(document.querySelectorAll('[role=dialog],[aria-modal=true],[class*=modal],[class*=overlay],[class*=dialog],[class*=drawer]')).filter(e=>e.getBoundingClientRect().width>40).length,
    textPresent:(s)=>document.body.innerText.includes(s),
    anyAnim:()=>{try{return document.getAnimations().some(a=>a.playState==='running'&&a.effect);}catch(e){return false;}},
    prep:(spec)=>{const f=findTrigger(spec);if(!f.el){window.__obs._t=null;return{found:false};}f.el.setAttribute('data-obs','1');window.__obs._t=f.el;return{found:true,how:f.how,tag:f.el.tagName.toLowerCase(),text:txt(f.el).slice(0,30),style:styleOf(f.el)};},
    after:()=>{const el=window.__obs._t;return el?styleOf(el):null;},
  };
})();
"""


def _named_from(body: str, trigger_phrase: Optional[str], anchor_label: Optional[str]) -> Optional[str]:
    if trigger_phrase:
        m = re.match(r"'([^']+)'", trigger_phrase)
        if m:
            return m.group(1)
    # 본문에서 'X 클릭/누르' 패턴
    m = re.search(r"([^\s,]{1,10})\s*(버튼|바)?\s*(를|을)?\s*(클릭|눌러|누르면)", body or "")
    if m:
        return (m.group(1) + (m.group(2) or "")).strip("를을이가에 ")
    if anchor_label and len(anchor_label) <= 14:
        return anchor_label
    return None


def _delta(a: dict, b: dict) -> list[str]:
    if not a or not b:
        return []
    return [k for k in a if k != "_rect" and str(a.get(k)) != str(b.get(k))]


@contextmanager
def _ctx(headless=True) -> Iterator[Any]:
    from playwright.sync_api import sync_playwright
    pw = sync_playwright().start()
    br = pw.chromium.launch(headless=headless)
    c = br.new_context(viewport={"width": 1400, "height": 900})
    try:
        yield c
    finally:
        c.close(); br.close(); pw.stop()


def observe(spec: dict, base_url: str, batch_id="check") -> dict:
    """spec: {id, route, body, kind, gesture, trigger_phrase, anchor:{anchor_id,selector,comp,label,tag},
             expect_removed_text?}  →  사람이 읽는 관찰 결과 + 스크린샷."""
    os.makedirs(os.path.join(ARTIFACT_DIR, str(batch_id)), exist_ok=True)
    url = base_url.rstrip("/") + (spec["route"] if spec["route"].startswith("/") else "/" + spec["route"])
    named = _named_from(spec.get("body") or "", spec.get("trigger_phrase"), (spec.get("anchor") or {}).get("label"))
    gesture = spec.get("gesture") or "click"
    kind = spec.get("kind")
    with _ctx() as ctx:
        page = ctx.new_page()
        page.goto(url, wait_until="networkidle", timeout=20000)
        page.add_init_script(_JS); page.evaluate(_JS)

        # 삭제: 트리거 없이 'X 표시한 그것'이 페이지에서 사라졌나
        if kind == "delete":
            tgt = (spec.get("anchor") or {}).get("label") or named or ""
            tgt_key = re.sub(r"[0-9\s]", "", tgt)[:6]
            still = page.evaluate("(s)=>s&&window.__obs.textPresent(s)", tgt_key) if tgt_key else None
            shot = os.path.join(ARTIFACT_DIR, str(batch_id), f"{spec['id']}.png")
            page.screenshot(path=shot)
            obs = (f"삭제 대상 '{tgt_key}' 텍스트가 페이지에 **아직 있음** — 안 지워짐" if still
                   else f"삭제 대상 '{tgt_key}' 텍스트 없음 — 지워진 듯 (이웃 보존은 화면 확인)")
            return {"id": spec["id"], "found": True, "gesture": "none(delete)",
                    "observed": obs, "ok_hint": (still is False),
                    "screenshot": os.path.relpath(shot, os.path.dirname(__file__))}

        ev = (spec.get("anchor") or {})
        prep = page.evaluate("(s)=>window.__obs.prep(s)", {**ev, "named": named, "gesture": gesture})
        if not prep.get("found"):
            return {"id": spec["id"], "found": False,
                    "observed": f"트리거 요소를 못 찾음(찾으려던 것: '{named or ev.get('label')}'). 본문이 가리킨 요소의 셀렉터/텍스트를 확인하라.",
                    "ok_hint": False, "screenshot": None}
        before = prep.get("style") or {}
        b_kids, b_fixed, b_ov = page.evaluate("()=>[window.__obs.bodyKids(),window.__obs.fixedTop(),window.__obs.overlays()]")
        sb = os.path.join(ARTIFACT_DIR, str(batch_id), f"{spec['id']}-before.png")
        page.screenshot(path=sb)

        # 트리거(유저 제스처)
        loc = page.locator('[data-obs="1"]').first
        try:
            if gesture == "hover":
                loc.hover(timeout=4000)
            elif gesture == "drag":
                loc.focus(timeout=4000)
                for _ in range(6):
                    page.keyboard.press("ArrowRight")
            else:  # click
                loc.click(timeout=4000, force=True)
        except Exception as e:
            return {"id": spec["id"], "found": True,
                    "observed": f"트리거 '{prep.get('text')}'({gesture}) 실행 실패: {type(e).__name__}. 요소가 가려졌거나 클릭 불가.",
                    "ok_hint": False, "screenshot": os.path.relpath(sb, os.path.dirname(__file__))}
        page.wait_for_timeout(250)
        anim_mid = page.evaluate("()=>window.__obs.anyAnim()")
        page.wait_for_timeout(450)
        a_kids, a_fixed, a_ov = page.evaluate("()=>[window.__obs.bodyKids(),window.__obs.fixedTop(),window.__obs.overlays()]")
        after = page.evaluate("()=>window.__obs.after()") or {}
        sa = os.path.join(ARTIFACT_DIR, str(batch_id), f"{spec['id']}-after.png")
        page.screenshot(path=sa)

        # 관찰 글 작성
        bits = []
        new_fixed = a_fixed - b_fixed
        new_ov = a_ov - b_ov
        delta = _delta(before, after)
        if new_ov > 0:
            bits.append(f"모달/오버레이 {new_ov}개 등장")
        if new_fixed > 0:
            bits.append(f"body-level 떠있는 요소 {new_fixed}개 새로 등장(fly/float 추정)")
        if anim_mid:
            bits.append("애니메이션 실행됨")
        if delta:
            bits.append(f"트리거 요소 스타일 변화: {', '.join(delta[:4])}")
        if not bits and (a_kids - b_kids) > 0:
            bits.append(f"DOM 노드 {a_kids-b_kids}개 추가(시각효과 불명확)")
        ok_hint = None
        if kind in ("motion", "behavior"):
            ok_hint = bool(new_fixed > 0 or new_ov > 0 or anim_mid)
            if not ok_hint:
                bits.append("❌ 유저 제스처에 **눈에 띄는 효과 없음** — 트리거 요소가 맞는지/효과가 보이는지 확인")
        if spec.get("suppress"):
            vis = [k for k in delta if k in ("color", "backgroundColor", "boxShadow", "transform", "filter", "borderColor")]
            ok_hint = (len(vis) == 0)
            bits = [f"호버 시 {', '.join(vis)} 바뀜 — 억제 실패(그 속성을 rest 값으로 고정해야)" if vis
                    else "호버 시 시각 속성 안 바뀜 — 억제 OK"]
        return {"id": spec["id"], "found": True, "trigger_el": f"{prep.get('text')}({prep.get('how')})",
                "gesture": gesture, "observed": " · ".join(bits) or "변화 관찰 안 됨",
                "ok_hint": ok_hint,
                "screenshot_before": os.path.relpath(sb, os.path.dirname(__file__)),
                "screenshot_after": os.path.relpath(sa, os.path.dirname(__file__))}
