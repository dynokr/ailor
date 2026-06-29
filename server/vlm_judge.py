"""VLM 콘택트시트 판정 (Route-Lane GPV, Stage E 의 의미 레이어).

결정적 불변식은 '거짓말'(과삭제·mutation-only)을 잡지만, 모션의 *맞는 효과인지*는
요소가 앵커와 다를 때 판정 못 한다(false-negative). 그래서 사람처럼 '본다':
  올바른 컨트롤을 트리거 → 애니메이션 동안 다중 프레임 캡처 → 가로 콘택트시트로 타일링
  → 비전 판정자가 "요청한 효과가 났나" pass/uncertain/fail + 근거.

트리거 선택: 앵커의 카드형 조상 안의 버튼/range 컨트롤(앱 문자열 하드코딩 아님 —
요소 종류로 탐색). 핀 위치가 효과 트리거와 달라도(담기 버튼 등) 카드 안에서 찾는다.
"""
from __future__ import annotations

import os
from contextlib import contextmanager
from typing import Any, Iterator, Optional

from verify2 import _PAGE_JS, _norm_ev

ARTIFACT_DIR = os.path.join(os.path.dirname(__file__), "verify-artifacts")
_FRAMES_MS = [110, 230, 350, 470, 620]   # 트리거 후 캡처 시점


def _tile(frame_paths: list[str], out_path: str, labels: list[str], scale: float = 0.42):
    from PIL import Image, ImageDraw
    imgs = [Image.open(p).convert("RGB") for p in frame_paths]
    w = int(imgs[0].width * scale); h = int(imgs[0].height * scale)
    imgs = [im.resize((w, h)) for im in imgs]
    pad, lab = 6, 18
    sheet = Image.new("RGB", (w * len(imgs) + pad * (len(imgs) + 1), h + lab + pad * 2), (245, 246, 248))
    d = ImageDraw.Draw(sheet)
    for i, im in enumerate(imgs):
        x = pad + i * (w + pad)
        sheet.paste(im, (x, lab + pad))
        d.text((x + 2, 4), labels[i], fill=(40, 40, 40))
    sheet.save(out_path)
    return out_path


class StripCapturer:
    def __init__(self, base_url: str, headless: bool = True, artifact_dir: str = ARTIFACT_DIR):
        self.base_url = base_url.rstrip("/")
        self.headless = headless
        self.artifact_dir = artifact_dir

    @contextmanager
    def _ctx(self) -> Iterator[Any]:
        from playwright.sync_api import sync_playwright
        pw = sync_playwright().start()
        b = pw.chromium.launch(headless=self.headless)
        c = b.new_context(viewport={"width": 1280, "height": 820})
        try:
            yield c
        finally:
            c.close(); b.close(); pw.stop()

    def capture(self, tickets: list[dict], batch_id) -> dict[str, str]:
        """모션/behavior 티켓별 콘택트시트 PNG 경로(상대)."""
        by_route: dict[str, list[dict]] = {}
        for t in tickets:
            if (t.get("kind") in ("motion", "behavior")):
                by_route.setdefault(t.get("route") or "/", []).append(t)
        d = os.path.join(self.artifact_dir, str(batch_id), "strips")
        os.makedirs(d, exist_ok=True)
        out: dict[str, str] = {}
        with self._ctx() as ctx:
            for route, group in by_route.items():
                for t in group:
                    page = ctx.new_page()
                    try:
                        sheet = self._one(page, route, t, d)
                        if sheet:
                            out[str(t["id"])] = os.path.relpath(sheet, os.path.dirname(__file__))
                    finally:
                        page.close()
        return out

    def _one(self, page, route, t, d) -> Optional[str]:
        url = self.base_url + (route if route.startswith("/") else "/" + route)
        page.goto(url, wait_until="networkidle", timeout=20000)
        page.add_init_script(_PAGE_JS); page.evaluate(_PAGE_JS)
        tid = t["id"]; ev = _norm_ev(t)
        page.evaluate("(ev)=>window.__ailorW.setid(ev,ev._id)", ev)
        pr = page.evaluate("(ev)=>window.__ailorW.probe(ev)", ev)
        if not pr.get("found"):
            return None
        loc = page.locator(f'[data-ailor-loc="{tid}"]').first
        frames, labels = [], []
        def shot(label):
            p = os.path.join(d, f"{tid}-{len(frames)}.png")
            page.screenshot(path=p); frames.append(p); labels.append(label)
        shot("before")
        self._trigger(page, loc, t)
        prev = 0
        for ms in _FRAMES_MS:
            page.wait_for_timeout(ms - prev); prev = ms
            shot(f"+{ms}ms")
        return _tile(frames, os.path.join(d, f"sheet-{tid}.png"), labels)

    def _trigger(self, page, loc, t):
        """앵커의 카드 안에서 적절한 컨트롤을 트리거(요소 종류 기반, 앱 문자열 아님)."""
        trig = t.get("trigger") or "click"
        tid = t["id"]
        try:
            if trig == "hover":
                loc.hover(timeout=3000); return
            # 카드형 조상
            card = loc.locator(
                'xpath=ancestor-or-self::*[contains(@class,"card") or contains(@class,"item") '
                'or contains(@class,"wrap") or contains(@class,"product") or contains(@class,"field")][1]')
            if card.count() == 0:
                card = loc.locator("xpath=..")
            if trig == "drag":
                rng = page.locator(f'[data-ailor-loc="{tid}"]')
                if (t.get("evidence") or {}).get("tag") != "input":
                    cr = card.locator('input[type="range"]')
                    if cr.count():
                        rng = cr.first
                # segmented(형제 세그먼트 클릭) 케이스: range 없으면 형제 버튼 클릭
                if rng.count() == 0 or (t.get("evidence") or {}).get("comp", "").find("segment") >= 0:
                    sibs = card.locator("button")
                    if sibs.count() > 1:
                        sibs.nth(min(2, sibs.count() - 1)).click(force=True, timeout=3000); return
                rng.first.focus(timeout=3000)
                for _ in range(8):
                    page.keyboard.press("ArrowRight")
                return
            # click: 카드의 액션 버튼(하트/위시리스트 제외 = 보통 마지막 버튼)
            btns = card.locator("button")
            n = btns.count()
            if n == 0:
                loc.click(force=True, timeout=3000); return
            # 텍스트 있는 마지막 버튼(액션) 우선; 없으면 anchor
            btns.nth(n - 1).click(force=True, timeout=3000)
        except Exception:
            try:
                loc.click(force=True, timeout=2000)
            except Exception:
                pass
