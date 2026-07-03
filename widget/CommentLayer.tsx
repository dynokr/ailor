// Figma식 핀 코멘트 레이어 — 실행 중 화면의 정확한 위치에 코멘트를 찍으면
// Claude/Codex가 route+앵커+위치+텍스트를 읽어 코드 위치를 특정·수정한다.
//
// 모델(단순 토글): 코멘트 모드 ON = 콘텐츠 클릭하면 코멘트(핀 표시), 사이드바 클릭은
// 그대로 페이지 이동. OFF = 평소 앱(핀 숨김). 모드는 라우트 이동에도 유지(AppShell 상주).
// 앵커는 단일 셀렉터 의존 금지(코덱스): id→BEM+label→selector→BEM. 못 찾으면 pending 명시.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createApi, type DevComment, type QABatch } from './ailor-api'
import './CommentLayer.css'

// 코멘트로 가로채지 않을 영역(코멘트 UI + 사이드바 네비게이션은 그대로 작동)
const PASSTHROUGH = '.cmt-pin-wrap,.cmt-pin,.cmt-card,.cmt-input,.cmt-pop,.cmt-draw-canvas,.cmt-fab,.cmt-fab__request,.cmt-qa,.cmt-pending,.sidebar'

// 라우터 무관 위치 추적 — `route` prop이 오면 그걸 따르고(호스트 제어),
// 없으면 window.location + history.pushState 패치로 자체 추적(드롭인).
function patchHistoryOnce() {
  const w = window as unknown as { __ailorHistoryPatched?: boolean }
  if (w.__ailorHistoryPatched) return
  w.__ailorHistoryPatched = true
  for (const k of ['pushState', 'replaceState'] as const) {
    const orig = history[k]
    history[k] = function (this: History, ...args: Parameters<History['pushState']>) {
      const ret = orig.apply(this, args)
      // 비동기로 디스패치 — 호스트 앱/라이브러리가 렌더·insertion effect 중에 replaceState를
      // 호출하는 경우가 있어, 동기 디스패치→setPath(setState)가 React 19의
      // "useInsertionEffect must not schedule updates" 에러를 유발했다.
      setTimeout(() => window.dispatchEvent(new Event('ailor:locationchange')), 0)
      return ret
    } as History[typeof k]
  }
}

function useLocationPath(controlled?: string): string {
  const [path, setPath] = useState(() => controlled ?? window.location.pathname)
  useEffect(() => {
    if (controlled !== undefined) return
    patchHistoryOnce()
    const update = () => setPath(window.location.pathname)
    window.addEventListener('popstate', update)
    window.addEventListener('ailor:locationchange', update)
    return () => {
      window.removeEventListener('popstate', update)
      window.removeEventListener('ailor:locationchange', update)
    }
  }, [controlled])
  return controlled ?? path
}

// ── 앵커 신호 캡처 ─────────────────────────────────────────────
// 상태/유틸 클래스는 식별자로 부적합 → 제외. 그 외 *모든 클래스*를 식별에 사용
// (BEM `__`/`--` 우선, 없으면 단일 클래스 page-action 등도 잡음 — 안 그러면 핀이 엉뚱하게 붙음).
const STATE_RE = /^(is-|has-|cmt-)/
function classesOf(el: Element): string[] {
  return Array.from(el.classList || []).filter((c) => !STATE_RE.test(c))
}
function pickClass(cls: string[]): string | null {
  return cls.find((c) => c.includes('__')) || cls.find((c) => c.includes('--')) || cls[0] || null
}

function hintOf(el: Element | null): string | null {
  let e: Element | null = el
  for (let i = 0; i < 8 && e; i++) {
    const c = pickClass(classesOf(e))
    if (c) return c
    e = e.parentElement
  }
  return null
}

function ancestorHintsOf(el: Element | null): string[] {
  const out: string[] = []
  let e: Element | null = el
  for (let i = 0; i < 12 && e; i++) {
    const c = pickClass(classesOf(e))
    if (c && !out.includes(c)) out.push(c)
    e = e.parentElement
  }
  return out.slice(0, 6)
}

function cssPath(el: Element): string {
  const parts: string[] = []
  let e: Element | null = el
  for (let i = 0; i < 6 && e && e.nodeType === 1; i++) {
    if (e.id) {
      parts.unshift(`#${CSS.escape(e.id)}`)
      break
    }
    const cls = pickClass(classesOf(e))
    let sel = e.tagName.toLowerCase()
    if (cls) sel += `.${CSS.escape(cls)}`
    const parent = e.parentElement
    if (parent) {
      const sibs = Array.from(parent.children).filter((c) => c.tagName === e!.tagName)
      if (sibs.length > 1) sel += `:nth-of-type(${sibs.indexOf(e) + 1})`
    }
    parts.unshift(sel)
    e = e.parentElement
  }
  return parts.join(' > ')
}

// 코드포인트 단위로 자르기 — 이모지(서로게이트 쌍)를 중간에서 끊어 외톨이 surrogate가 생기는 것 방지.
// (외톨이 surrogate는 서버에서 UTF-8/JSON 직렬화 시 크래시를 유발함.)
function clip(s: string, n: number): string {
  const arr = Array.from(s)
  return arr.length > n ? arr.slice(0, n).join('') : s
}
function labelOf(el: Element): string {
  const aria = el.getAttribute('aria-label')
  if (aria) return clip(aria, 120)
  const txt = (el.textContent || '').trim().replace(/\s+/g, ' ')
  return clip(txt, 120)
}

// ── React dev fiber에서 정확한 소스 위치(file:line) 추출 ──
// dev 빌드에서만 _debugSource가 주입됨(@vitejs/plugin-react / jsx-dev-runtime).
// 못 찾으면 confidence='none' → 에이전트는 기존 DOM 힌트로 폴백.
type SourceInfo = {
  file: string | null; line: number | null; col: number | null
  component: string | null; chain: string[]; confidence: 'exact' | 'approx' | 'none'
}
function fiberOf(el: Element): any {
  const k = Object.keys(el).find((p) => p.startsWith('__reactFiber$') || p.startsWith('__reactInternalInstance$'))
  return k ? (el as any)[k] : null
}
function sourceFromEl(el: Element): SourceInfo {
  const out: SourceInfo = { file: null, line: null, col: null, component: null, chain: [], confidence: 'none' }
  let f: any = fiberOf(el)
  let src: any = null
  let srcDepth = -1
  for (let i = 0; i < 20 && f; i++) {
    // _debugSource만 사용(dev 전용). __source는 React가 props에서 스트립하므로 폴백 안 됨.
    if (!src && f._debugSource && f._debugSource.fileName) { src = f._debugSource; srcDepth = i }
    const t = f.type
    const name = typeof t === 'function' ? (t.displayName || t.name) : null
    if (name && !out.chain.includes(name)) out.chain.push(name)
    f = f.return
  }
  out.chain = out.chain.slice(0, 6)
  out.component = out.chain[0] || null
  if (src) {
    out.file = src.fileName ?? null
    out.line = src.lineNumber ?? null
    out.col = src.columnNumber ?? null
    // 클릭한 요소 자신의 fiber(depth 0)에서 나온 위치만 'exact'. 조상서 주워온 건 'approx'.
    out.confidence = srcDepth === 0 ? 'exact' : 'approx'
  }
  return out
}

// ── before-snapshot: 코멘트 시점 요소의 기준 상태(자가 검증의 기준선/의도 정량화 baseline) ──
const _STYLE_KEYS = ['fontSize', 'fontWeight', 'lineHeight', 'color', 'backgroundColor', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'gap', 'display', 'flexDirection', 'alignItems', 'justifyContent', 'width', 'height', 'borderRadius', 'boxSizing', 'position', 'textAlign'] as const
const _PARENT_STYLE_KEYS = ['display', 'flexDirection', 'gap', 'alignItems', 'justifyContent', 'paddingTop', 'paddingLeft'] as const
function _rr(r: DOMRect) { return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } }
function styleSubset(el: Element, keys: readonly string[] = _STYLE_KEYS): Record<string, string> {
  const cs = getComputedStyle(el as HTMLElement) as any
  const out: Record<string, string> = {}
  for (const k of keys) { const v = cs[k]; if (v != null && v !== '') out[k] = String(v) }
  return out
}
// 재렌더/리팩터에도 같은 요소인지 확인하기 위한 안정적 지문(Phase C self-check가 same-element 보장에 사용).
// 클래스는 restyle 시 바뀌므로 제외. tag|role|parentTag|text|형제인덱스로 식별(text는 text-edit 시에만 변함).
function fingerprintEl(el: Element): string {
  const parent = el.parentElement
  let idx = 0
  if (parent) { const sibs = Array.from(parent.children).filter((cc) => cc.tagName === el.tagName); idx = sibs.indexOf(el) }
  const parts = [
    el.tagName.toLowerCase(),
    el.getAttribute('role') || '',
    parent ? parent.tagName.toLowerCase() : '',
    clip((el.textContent || '').trim().replace(/\s+/g, ' '), 40),
    String(idx),
  ].join('|')
  let h = 5381
  for (let i = 0; i < parts.length; i++) h = ((h << 5) + h + parts.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}
type Box = { x: number; y: number; w: number; h: number }
type BeforeSnapshot = {
  fp: string; rect: Box; style: Record<string, string>; parent_style: Record<string, string>
  text: string; role: string | null
  parent_rect: Box | null; prev_rect: Box | null; next_rect: Box | null
  viewport: { w: number; h: number }; scroll: { x: number; y: number }; captured_at: string
}
function beforeSnapshot(el: Element): BeforeSnapshot {
  const p = el.parentElement, pv = el.previousElementSibling, nx = el.nextElementSibling
  return {
    fp: fingerprintEl(el),
    rect: _rr(el.getBoundingClientRect()),
    style: styleSubset(el),
    parent_style: p ? styleSubset(p, _PARENT_STYLE_KEYS) : {},
    text: clip((el.textContent || '').trim().replace(/\s+/g, ' '), 120),
    role: el.getAttribute('role'),
    parent_rect: p ? _rr(p.getBoundingClientRect()) : null,
    prev_rect: pv ? _rr(pv.getBoundingClientRect()) : null,
    next_rect: nx ? _rr(nx.getBoundingClientRect()) : null,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
    captured_at: new Date().toISOString(),
  }
}

// ── intent 분류: 모호한 코멘트 → 검증 가능한 typed spec. 방향/값/기준까지 추출. ──
// 순서 주의: align·spacing·text·restyle을 move·resize보다 먼저 봐야 "왼쪽 정렬"이 move로 오분류 안 됨.
type Intent = {
  type: string; magnitude: 'up' | 'down' | null
  direction: 'left' | 'right' | 'up' | 'down' | 'center' | null
  value: string | null; reference: boolean
  trigger: 'hover' | 'click' | 'drag' | 'load' | null  // 동적 의도의 발동 시점
  confidence: number; needs_clarification: boolean
}
function _trigger(t: string): Intent['trigger'] {
  if (/호버|마우스\s*오버|hover/.test(t)) return 'hover'
  if (/클릭하면|누르면|눌르면|클릭\s*시|on\s*click|\bclick/.test(t)) return 'click'
  if (/드래그|drag/.test(t)) return 'drag'
  if (/로드|불러올|진입|들어오면|\bload/.test(t)) return 'load'
  return null
}
// 동적(인터렉션/애니메이션) 의도 — 정적 before/after로 검증 불가. 정적 의도보다 먼저 잡아야 함.
const _DYNAMIC = /인터[렉랙]션|애니메이션|효과|슬라이[딩드]|올라오|올라가|떠오|날아|날라|채워질|채워지|움직|부드럽게|스르륵|슝|interaction|animation|slide|fly|float|grow|transition|effect/
function _direction(t: string): Intent['direction'] {
  if (/왼쪽|좌측|left/.test(t)) return 'left'
  if (/오른쪽|우측|right/.test(t)) return 'right'
  if (/가운데|중앙|센터|center/.test(t)) return 'center'
  if (/위로|위쪽|상단|up|top/.test(t)) return 'up'
  if (/아래|하단|down|bottom/.test(t)) return 'down'
  return null
}
function _value(t: string): string | null {
  // 한글 색 어간(특이) + 영어 색은 단어경계(blueprint 등 오탐 방지)
  const color = t.match(/#[0-9a-f]{3,8}\b|빨강|빨간|빨갛|빨개|파랑|파란|파랗|초록|노랑|노란|노랗|검정|검은|까만|까망|하양|하얀|하얗|흰색|회색|남색|보라|주황|분홍|핑크|\b(red|blue|green|yellow|black|white|gray|grey|pink|orange|purple)\b/)
  if (color) return color[0]
  const num = t.match(/-?\d+(\.\d+)?\s*(px|%|em|rem|pt)\b/)
  if (num) return num[0].replace(/\s+/g, '')
  return null
}
function classifyIntent(body: string): Intent {
  const t = (body || '').toLowerCase()
  const has = (...ws: string[]) => ws.some((w) => t.includes(w))
  const dir = _direction(t), val = _value(t), ref = /이거처럼|이것처럼|같게|처럼|동일하게|like this|match/.test(t)
  const trig = _trigger(t)
  const base = { magnitude: null as Intent['magnitude'], direction: dir, value: val, reference: ref, trigger: trig }
  let r: Omit<Intent, 'needs_clarification'>
  // 동적/인터렉션/애니메이션 요청은 정적 의도(move/resize/restyle/align)보다 먼저 → interaction(수동 검증).
  if (_DYNAMIC.test(t) || trig) r = { ...base, type: 'interaction', confidence: trig ? 0.72 : 0.62 }
  else if (has('삭제', '없애', '지워', '제거', 'remove', 'delete', 'hide')) r = { ...base, type: 'delete', confidence: 0.78 }
  else if (has('정렬', '맞춰', '맞추', 'align')) r = { ...base, type: 'align', confidence: 0.72 }
  else if (has('간격', '여백', '패딩', '마진', '띄', '붙여', 'spacing', 'gap', 'padding', 'margin')) {
    const sm = /줄여|좁|붙여|narrow|less|tight/.test(t) ? 'down' : /늘려|넓|띄|wider|more/.test(t) ? 'up' : null
    r = { ...base, type: 'spacing', magnitude: sm as Intent['magnitude'], confidence: 0.68 }
  } else if (has('오타', '문구', '카피', '맞춤법', 'typo', 'wording', 'copy')) r = { ...base, type: 'text', confidence: 0.7 }
  else if (has('색상', '색깔', '색을', '색이', '배경색', '컬러', '굵게', '얇게', '볼드', 'color', 'background', 'bold') || val) r = { ...base, type: 'restyle', confidence: val ? 0.75 : 0.68 }
  else if (has('크게', '키워', '키우', '늘려', 'larger', 'bigger')) r = { ...base, type: 'resize', magnitude: 'up', confidence: 0.75 }
  else if (has('작게', '줄여', '줄이', 'smaller')) r = { ...base, type: 'resize', magnitude: 'down', confidence: 0.75 }
  else if (has('옮겨', '이동', '옮기', 'move') || dir) r = { ...base, type: 'move', confidence: dir ? 0.72 : 0.6 }
  else if (has('안 눌', '안눌', '안 돼', '안돼', '작동', '동작', '버그', '오류', '깨짐', 'broken', 'error', 'fail', "doesn't")) r = { ...base, type: 'interaction', confidence: 0.6 }
  else r = { ...base, type: 'other', confidence: 0.2 }
  return { ...r, needs_clarification: r.confidence < 0.5 || r.type === 'other' }
}

// ── 드로잉 제스처 분류: 손그림 획 → 구조화 의미(화살표=이동, X=삭제, O=지목, 선=정렬/구분) ──
type Gesture = { shape: 'arrow' | 'circle' | 'cross' | 'line' | 'dot'; delta: { x: number; y: number } | null }
function classifyStroke(pts: Array<{ x: number; y: number }>): Gesture {
  if (!pts || pts.length < 3) return { shape: 'dot', delta: null }
  const a = pts[0], b = pts[pts.length - 1]
  const dx = b.x - a.x, dy = b.y - a.y
  const span = Math.hypot(dx, dy)
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, len = 0
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]
    minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y)
    if (i) len += Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y)
  }
  const diag = Math.hypot(maxX - minX, maxY - minY) || 1
  const straightness = span / (len || 1)            // 1=완전 직선
  const closed = span < diag * 0.3 && len > diag * 1.4  // 시작≈끝 + 충분히 돎
  let rev = 0
  for (let i = 2; i < pts.length; i++) {
    const s1 = Math.sign(pts[i].x - pts[i - 1].x), s0 = Math.sign(pts[i - 1].x - pts[i - 2].x)
    if (s1 && s0 && s1 !== s0) rev++
  }
  if (closed) return { shape: 'circle', delta: null }                 // 닫힌 루프 → 지목/강조
  if (rev >= 3 && len < diag * 5) return { shape: 'cross', delta: null } // 교차·지그재그 → 삭제
  if (straightness > 0.8) return { shape: 'arrow', delta: { x: Math.round(dx), y: Math.round(dy) } } // 직선 → 이동
  return { shape: 'line', delta: { x: Math.round(dx), y: Math.round(dy) } }
}

type Anchor = Pick<
  DevComment,
  | 'anchor_selector' | 'anchor_id' | 'component_hint' | 'ancestor_hints'
  | 'anchor_label' | 'anchor_tag' | 'rel_x' | 'rel_y' | 'vp_x' | 'vp_y' | 'route' | 'element_rect' | 'area_rect' | 'source' | 'before'
>

function captureAnchor(el: Element, clientX: number, clientY: number, route: string): Anchor {
  const r = el.getBoundingClientRect()
  // 레이아웃 루트(root/app 등)나 먼 조상 id는 앵커로 쓰지 않는다(전체 페이지로 잡힘 방지)
  const _ROOT_IDS = new Set(['root', 'app', '__next', 'app-root'])
  let idEl: Element | null = null
  let e2: Element | null = el
  for (let i = 0; i < 4 && e2; i++) {
    if (e2.id && !_ROOT_IDS.has(e2.id)) { idEl = e2; break }
    e2 = e2.parentElement
  }
  const docW = Math.max(document.documentElement.scrollWidth, window.innerWidth)
  const docH = Math.max(document.documentElement.scrollHeight, window.innerHeight)
  return {
    route,
    anchor_selector: cssPath(el),
    anchor_id: idEl ? (idEl as HTMLElement).id : null,
    component_hint: hintOf(el),
    ancestor_hints: ancestorHintsOf(el),
    anchor_label: labelOf(el),
    anchor_tag: el.tagName.toLowerCase(),
    rel_x: r.width ? (clientX - r.left) / r.width : 0.5,
    rel_y: r.height ? (clientY - r.top) / r.height : 0.5,
    vp_x: (clientX + window.scrollX) / docW,
    vp_y: (clientY + window.scrollY) / docH,
    element_rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
    area_rect: null,
    source: sourceFromEl(el),
    before: beforeSnapshot(el),
  }
}

// ── 앵커 → DOM 요소 재해결. 순서: 1 id · 2 라벨이 '유일'할 때만 BEM+라벨(리오더에 강함) ·
// 3 구체 셀렉터(nth-of-type 포함 → 동일 반복 요소 위치 판별) · 4 BEM 단일/첫매칭.
// ⚠️ 동일 반복 요소(상품카드 8개의 '담기' 버튼 등)에선 라벨이 모호하므로, 라벨 매칭이 여러 개면
//    라벨로 첫 요소를 잡지 말고 selector로 정확한 위치를 찾아야 함(안 그러면 항상 1번째에 핀이 찍힘).
function resolveEl(c: Pick<DevComment, 'anchor_id' | 'component_hint' | 'anchor_label' | 'anchor_selector'>): Element | null {
  let el: Element | null = null
  if (c.anchor_id) el = document.getElementById(c.anchor_id)
  if (!el && c.component_hint) {
    let cands: Element[] = []
    try { cands = Array.from(document.querySelectorAll(`.${CSS.escape(c.component_hint)}`)) } catch { /* */ }
    if (c.anchor_label) {
      const matches = cands.filter((e) =>
        (e.getAttribute('aria-label') === c.anchor_label) ||
        (e.textContent || '').replace(/\s+/g, ' ').includes(c.anchor_label!),
      )
      if (matches.length === 1) el = matches[0]  // 라벨이 유일할 때만 신뢰(반복 요소면 selector로)
    }
    if (!el && cands.length === 1) el = cands[0]
  }
  if (!el && c.anchor_selector) {
    try { el = document.querySelector(c.anchor_selector) } catch { /* invalid selector */ }
  }
  if (!el && c.component_hint) {
    try { el = document.querySelector(`.${CSS.escape(c.component_hint)}`) } catch { /* */ }
  }
  return el
}

// ── 앵커 → 현재 화면 좌표(뷰포트 기준, fixed 레이어용). null=pending ──
function resolvePosition(c: DevComment): { x: number; y: number; found: boolean } | null {
  const el = resolveEl(c)
  if (el) {
    const r = el.getBoundingClientRect()
    return { x: r.left + c.rel_x * r.width, y: r.top + c.rel_y * r.height, found: true }
  }
  return null // 못 찾음 → pending (조용히 표류 금지)
}

// ── 수정·리렌더 후 같은 앵커의 after 스냅샷(self-check 입력). 못 찾으면 resolved:false. ──
// route/page_ready 포함 → 'removed'(삭제) 판정 시 "잘못된 페이지라 못 찾음"과 "진짜 삭제"를 구분.
function recaptureFor(c: DevComment): { resolved: boolean; route: string; page_ready: boolean } & Partial<BeforeSnapshot> {
  const meta = { route: window.location.pathname, page_ready: document.readyState === 'complete' }
  const el = resolveEl(c)
  if (!el) return { resolved: false, ...meta }
  return { resolved: true, ...meta, ...beforeSnapshot(el) }
}

// ── 렌더-검증: "수정한 효과가 화면에 실제로 보이는가"를 검사(코드에 있음≠보임).
// 에이전트가 만든 인터랙션이 ① 화면에 있고 ② overflow:hidden에 잘리지 않는지 확인.
// 가장 흔한 실패 = box-shadow/scale/animation 같은 '밖으로 번지는' 효과를 빡빡한 overflow:hidden
// 컨테이너 안 요소에 줘서 안 보이는 것(#8 케이스). 그걸 잡아 address를 막는다.
const _CLIP_RE = /hidden|clip/
function _isClipped(e: Element): { clipped_by: string } | null {
  const er = e.getBoundingClientRect()
  let p = e.parentElement
  for (let i = 0; i < 10 && p; i++) {
    const ps = getComputedStyle(p)
    if (_CLIP_RE.test(ps.overflow) || _CLIP_RE.test(ps.overflowX) || _CLIP_RE.test(ps.overflowY)) {
      const pr = p.getBoundingClientRect()
      // 조상 박스가 효과 요소만큼 빡빡하면(상하/좌우 여유 거의 없음) 번지는 효과는 잘린다.
      if (pr.height <= er.height + 4 || pr.width <= er.width + 4) return { clipped_by: cssPath(p) }
      return null
    }
    p = p.parentElement
  }
  return null
}
function renderCheck(c: DevComment): {
  ok: boolean; resolved: boolean; in_viewport: boolean; effects: number
  clipped: Array<{ el: string; clipped_by: string; effect: string }>; note: string
} {
  const el = resolveEl(c)
  if (!el) return { ok: false, resolved: false, in_viewport: false, effects: 0, clipped: [], note: '요소를 못 찾음' }
  const r = el.getBoundingClientRect()
  const in_viewport = r.width > 1 && r.height > 1 && r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth
  // 효과가 앵커의 형제/자손에 들어가는 경우가 많아 컨테이너 단위로 스캔.
  const scope = el.closest('.field, .range-wrap, .product-card, .panel, .segmented, .chart') || el.parentElement || el
  const cands = [scope, ...Array.from(scope.querySelectorAll('*'))].slice(0, 300)
  const effectEls: Array<{ e: Element; kind: string }> = []
  for (const e of cands) {
    const s = getComputedStyle(e)
    const kinds: string[] = []
    if (s.animationName && s.animationName !== 'none') kinds.push('animation')
    if (s.boxShadow && s.boxShadow !== 'none') kinds.push('box-shadow')
    if (s.transform && s.transform !== 'none' && /matrix|scale|translate/.test(s.transform)) kinds.push('transform')
    if (kinds.length) effectEls.push({ e, kind: kinds.join('+') })
  }
  const clipped: Array<{ el: string; clipped_by: string; effect: string }> = []
  for (const { e, kind } of effectEls) {
    const c2 = _isClipped(e)
    if (c2) clipped.push({ el: cssPath(e), clipped_by: c2.clipped_by, effect: kind })
  }
  const ok = in_viewport && clipped.length === 0
  const note = !in_viewport ? '요소가 화면 밖/0크기 — 안 보임' : clipped.length ? '효과가 overflow:hidden에 잘림 — 화면에 안 보임' : '보임'
  return { ok, resolved: true, in_viewport, effects: effectEls.length, clipped, note }
}

function authorName(): string {
  // 혼자 쓰는 도구라 프롬프트 없음 — 기본값(필요 시 localStorage.cmt_author 로 변경)
  return localStorage.getItem('cmt_author') || 'me'
}

// 검수 전달(개선 완료) 시 짧은 상승 차임 — 다른 작업 중에도 듣고 바로 검수로. (에셋 없이 Web Audio)
// 끄려면 localStorage.cmt_sound = 'off'.
let _lastChimeAt = 0  // 쿨다운 — StrictMode 이중 effect/폴 레이스로 인한 중복 재생 방지
function playDoneChime(): void {
  if (localStorage.getItem('cmt_sound') === 'off') return
  const now = performance.now()
  if (now - _lastChimeAt < 3000) return  // 3초 내 중복 차단(실제 전달은 분 단위 간격)
  _lastChimeAt = now
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    const ctx = new Ctx()
    if (ctx.state === 'suspended') ctx.resume()
    const t0 = ctx.currentTime
    const notes: Array<[number, number]> = [[659.25, 0], [880, 0.1], [1318.5, 0.2]] // E5·A5·E6 상승
    for (const [freq, dt] of notes) {
      const o = ctx.createOscillator(), g = ctx.createGain()
      o.type = 'sine'; o.frequency.value = freq
      o.connect(g); g.connect(ctx.destination)
      const s = t0 + dt
      g.gain.setValueAtTime(0.0001, s)
      g.gain.exponentialRampToValueAtTime(0.16, s + 0.02)
      g.gain.exponentialRampToValueAtTime(0.0001, s + 0.35)
      o.start(s); o.stop(s + 0.4)
    }
    setTimeout(() => { try { ctx.close() } catch { /* */ } }, 1200)
  } catch { /* 오디오 불가 환경 무시 */ }
}

// QA desk 날짜 라벨 — "06/26 (오늘)". d는 YYYY-MM-DD.
function fmtQaDate(d: string): string {
  if (!d) return ''
  const [, mo, day] = d.split('-')
  if (!mo || !day) return d
  const today = new Date().toISOString().slice(0, 10)
  return `${mo}/${day}${d === today ? ' (오늘)' : ''}`
}

type Pos = { x: number; y: number; found: boolean }

// 한 번에 원활히 처리 가능한 권장 티켓 수(=100% 기준). 스콥 무관, 우선 개수만. 초과 가능하나 권장 X.

// "10m ago" 식 상대 시간 (서버 created_at 은 UTC naive → Z 보정)
function relativeTime(iso?: string | null): string {
  if (!iso) return ''
  const norm = /[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : iso + 'Z'
  const s = Math.max(0, (Date.now() - new Date(norm).getTime()) / 1000)
  if (s < 60) return 'just now'
  const m = Math.floor(s / 60); if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60); if (h < 24) return `${h}h ago`
  const d = Math.floor(h / 24); if (d < 7) return `${d}d ago`
  return `${Math.floor(d / 7)}w ago`
}

// 프로필 아바타 — 말풍선(pin/입력) 또는 원형(카드).
// plain=빈 검정(입력창 옆) · 사진 있으면 사진 · 없으면 이니셜.
function Avatar({ src, name, size, variant, plain }: { src?: string; name?: string; size: number; variant: 'bubble' | 'circle'; plain?: boolean }) {
  const [err, setErr] = useState(false)
  const photo = !plain && !!src && !err
  const radius = variant === 'bubble' ? `50% 50% ${Math.round(size * 0.216)}px 50%` : '50%'
  return (
    <span
      className={'cmt-avatar cmt-avatar--' + variant + (photo ? ' has-photo' : '')}
      style={{ width: size, height: size, borderRadius: radius, fontSize: Math.round(size * 0.42) }}
    >
      {photo
        ? <img className="cmt-avatar__img" src={src} alt="" onError={() => setErr(true)} />
        : plain
          ? null
          : <span className="cmt-avatar__initial">{(name || '?').slice(0, 1).toUpperCase()}</span>}
    </span>
  )
}

// 전송(↑) 아이콘 — btn/send
function SendArrow() {
  return (
    <svg width="17" height="17" viewBox="0 0 17 17" fill="none" aria-hidden="true">
      <path d="M8.5 13.2V4M8.5 4L4.2 8.3M8.5 4L12.8 8.3" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// 상세창 헤더 아이콘 — node 22:151 그룹(채움 경로, fill=currentColor=#1A1A1A)
function DrawIcon() {
  return (
    <svg width="12" height="13" viewBox="0 0 11 12" fill="none" aria-hidden="true">
      <path d="M7.84668 0.555649C8.07576 0.481266 8.32266 0.481309 8.55176 0.555649C8.71257 0.607898 8.8391 0.697773 8.94434 0.787094C9.04503 0.872597 9.15682 0.984936 9.27734 1.10545L10.3936 2.22166C10.5146 2.34275 10.6272 2.45471 10.7129 2.55565C10.8024 2.66108 10.892 2.78731 10.9443 2.94823C11.0187 3.17733 11.0187 3.42425 10.9443 3.65331C10.8921 3.81422 10.8024 3.94049 10.7129 4.04588C10.6272 4.1468 10.5146 4.25887 10.3936 4.37987L10.3896 4.38475L10.3887 4.38377L3.41992 11.3535C3.32616 11.4473 3.199 11.5 3.06641 11.5H0.5C0.367392 11.5 0.240253 11.4473 0.146484 11.3535C0.052753 11.2597 0 11.1326 0 11V8.43358C3.37271e-05 8.30102 0.0527447 8.1738 0.146484 8.08006L7.12207 1.10448C7.24237 0.984179 7.35362 0.872417 7.4541 0.787094C7.55941 0.697705 7.68579 0.607923 7.84668 0.555649ZM1 8.64061V10.5H2.85938L7.49219 5.86717L5.63281 4.0078L1 8.64061ZM8.15527 1.50682C8.16982 1.50208 8.15927 1.49987 8.10156 1.54881C8.03911 1.60183 7.9605 1.68011 7.82812 1.81249L6.33984 3.30077L8.19922 5.16014L9.69043 3.66893C9.8209 3.53845 9.89759 3.46039 9.9502 3.39842C9.99931 3.34055 9.99787 3.33032 9.99316 3.34471C10.0024 3.31627 10.0024 3.28519 9.99316 3.25682C9.99789 3.27136 9.99952 3.26123 9.9502 3.20311C9.89703 3.14049 9.8192 3.06137 9.68652 2.9287L8.57031 1.81249C8.43802 1.68019 8.35925 1.60176 8.29688 1.54881C8.23924 1.49993 8.22858 1.50208 8.24316 1.50682C8.21474 1.49759 8.18369 1.49759 8.15527 1.50682Z" fill="currentColor" />
    </svg>
  )
}
function PassIcon() {
  return (
    <svg width="13" height="13" viewBox="23.5 0 12 12" fill="none" aria-hidden="true">
      <path d="M29.5 0C32.8137 0 35.5 2.68629 35.5 6C35.5 9.31371 32.8137 12 29.5 12C26.1863 12 23.5 9.31371 23.5 6C23.5 2.68629 26.1863 0 29.5 0ZM29.5 1C26.7386 1 24.5 3.23858 24.5 6C24.5 8.76142 26.7386 11 29.5 11C32.2614 11 34.5 8.76142 34.5 6C34.5 3.23858 32.2614 1 29.5 1ZM31.4541 3.25C31.5922 3.01099 31.8976 2.92935 32.1367 3.06738C32.3757 3.2055 32.4574 3.51092 32.3193 3.75L29.4326 8.75C29.3549 8.88447 29.2194 8.97577 29.0654 8.99609C28.9113 9.01638 28.7564 8.96341 28.6465 8.85352L26.6465 6.85352C26.4512 6.65826 26.4512 6.34175 26.6465 6.14648C26.8417 5.95124 27.1583 5.95123 27.3535 6.14648L28.8926 7.68555L31.4541 3.25Z" fill="currentColor" />
    </svg>
  )
}
function CloseIcon() {
  return (
    <svg width="11" height="11" viewBox="48.4 1.4 10.2 10.2" fill="none" aria-hidden="true">
      <path d="M57.6464 1.64649C57.8417 1.45123 58.1582 1.45123 58.3535 1.64649C58.5487 1.84175 58.5487 2.15826 58.3535 2.35352L54.207 6.50001L58.3535 10.6465C58.5487 10.8418 58.5487 11.1583 58.3535 11.3535C58.1582 11.5488 57.8417 11.5487 57.6464 11.3535L53.5 7.20704L49.3535 11.3535C49.1582 11.5487 48.8417 11.5488 48.6464 11.3535C48.4512 11.1583 48.4512 10.8418 48.6464 10.6465L52.7929 6.50001L48.6464 2.35352C48.4512 2.15826 48.4512 1.84175 48.6464 1.64649C48.8417 1.45123 49.1582 1.45123 49.3535 1.64649L53.5 5.79298L57.6464 1.64649Z" fill="currentColor" />
    </svg>
  )
}
function UndoIcon() {
  return (
    <svg width="12" height="13" viewBox="0 0 10 11" fill="none" aria-hidden="true">
      <path d="M6.49996 3.44121H9.5V0.5M9.32556 8.35712C8.76646 9.20118 7.94607 9.84728 6.98483 10.2006C6.02359 10.5538 4.97208 10.5957 3.98479 10.3199C2.99751 10.0442 2.12656 9.46561 1.4995 8.66876C0.872445 7.87191 0.522553 6.89891 0.501054 5.8927C0.479556 4.88649 0.787423 3.90005 1.3799 3.07816C1.97237 2.25626 2.81803 1.64237 3.79268 1.32635C4.76732 1.01034 5.81972 1.00883 6.79521 1.32234C7.77069 1.63584 8.61798 2.24764 9.21265 3.06801" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// ── 그리기(빨간 펜) — 5종 연필 질감 a~e ──────────────────────
type DrawPt = { x: number; y: number }
type PencilStyle = 'a' | 'b' | 'c' | 'd' | 'e'
type DrawStroke = { style: PencilStyle; pts: DrawPt[]; targets?: TargetDesc[]; gesture?: Gesture }
const PEN = '#E5352B'                         // 빨간펜 색(픽스)
const PENCIL: PencilStyle = 'a'               // 연필 질감 — A(매끈펜)로 확정

const _d = (a: DrawPt, b: DrawPt) => Math.hypot(a.x - b.x, a.y - b.y)
// 결정적 노이즈(0..1) — 재렌더해도 질감이 흔들리지 않게 좌표 기반
function _noise(x: number, y: number, i: number) {
  const s = Math.sin(x * 12.9898 + y * 78.233 + i * 37.719) * 43758.5453
  return s - Math.floor(s)
}
function _smoothPath(ctx: CanvasRenderingContext2D, pts: DrawPt[]) {
  ctx.moveTo(pts[0].x, pts[0].y)
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i].x + pts[i + 1].x) / 2
    const my = (pts[i].y + pts[i + 1].y) / 2
    ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my)
  }
  const last = pts[pts.length - 1]
  ctx.lineTo(last.x, last.y)
}
function renderStroke(ctx: CanvasRenderingContext2D, s: DrawStroke) {
  const pts = s.pts
  if (!pts.length) return
  ctx.save()
  ctx.strokeStyle = PEN
  ctx.fillStyle = PEN
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  if (pts.length === 1) { ctx.beginPath(); ctx.arc(pts[0].x, pts[0].y, 1.8, 0, 7); ctx.fill(); ctx.restore(); return }
  switch (s.style) {
    case 'a': {                               // 매끈한 펜 — 균일 굵기, 중점 스무딩
      ctx.lineWidth = 3.2; ctx.beginPath(); _smoothPath(ctx, pts); ctx.stroke(); break
    }
    case 'b': {                               // 필압 — 속도 빠르면 얇게
      for (let i = 1; i < pts.length; i++) {
        ctx.lineWidth = Math.max(1.1, 5.6 - _d(pts[i - 1], pts[i]) * 0.34)
        ctx.beginPath(); ctx.moveTo(pts[i - 1].x, pts[i - 1].y); ctx.lineTo(pts[i].x, pts[i].y); ctx.stroke()
      }
      break
    }
    case 'c': {                               // 연필 — 그레인(반투명 점 + 결정적 지터)
      ctx.globalAlpha = 0.55
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i], d = Math.max(1, _d(a, b)), steps = Math.ceil(d / 1.1)
        for (let k = 0; k <= steps; k++) {
          const t = k / steps, x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t
          const jx = (_noise(x, y, i) - 0.5) * 2.4, jy = (_noise(y, x, i + 7) - 0.5) * 2.4
          ctx.globalAlpha = 0.30 + _noise(x, y, i + 3) * 0.4
          ctx.beginPath(); ctx.arc(x + jx, y + jy, 0.85, 0, 7); ctx.fill()
        }
      }
      break
    }
    case 'd': {                               // 마커 — 반투명 굵게(겹치면 진해짐)
      ctx.globalAlpha = 0.4; ctx.lineWidth = 8; ctx.beginPath(); _smoothPath(ctx, pts); ctx.stroke(); break
    }
    case 'e': {                               // 스케치 — 거친 다중선
      ctx.lineWidth = 1.5; ctx.globalAlpha = 0.72
      for (let pass = 0; pass < 2; pass++) {
        ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y)
        for (let i = 1; i < pts.length - 1; i++) {
          const n = (_noise(pts[i].x, pts[i].y, i + pass * 31) - 0.5) * 2.6
          const mx = (pts[i].x + pts[i + 1].x) / 2 + n
          const my = (pts[i].y + pts[i + 1].y) / 2 + n
          ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my)
        }
        ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y)  // 마지막 점까지(2점 획·끝 구간)
        ctx.stroke()
      }
      break
    }
  }
  ctx.restore()
}

// 획이 가리키는 DOM 요소 — 에이전트가 "이 버튼/이 섹션"을 실제 코드로 해석하는 근거.
// role=획 위 위치(start/mid/end) → 화살표의 '주체(start)'와 '도착(end)'을 구분(주체 오해 방지).
// nth=같은-클래스 형제 중 순번 → "3번째 상품카드" 같은 위치 식별.
type TargetRole = 'start' | 'mid' | 'end'
type TargetDesc = { role?: TargetRole; selector: string | null; label: string; tag: string; hint: string | null; nth?: number; rect: { x: number; y: number; w: number; h: number } }
const WIDGET_SEL = '.cmt-draw-canvas,.cmt-pop,.cmt-fab,.cmt-fab__request,.cmt-pencils,.cmt-pin-wrap,.cmt-card,.cmt-input,.cmt-qa,.cmt-pending'
// 같은 식별 클래스(또는 같은 tag)를 가진 형제 중 1-based 순번 — 반복 요소(카드/막대) 중 '몇 번째'인지.
function nthOf(el: Element): number {
  const parent = el.parentElement
  if (!parent) return 1
  const cls = pickClass(classesOf(el))
  const sibs = Array.from(parent.children).filter((c) => (cls ? c.classList.contains(cls) : c.tagName === el.tagName))
  const idx = sibs.indexOf(el)
  return idx >= 0 ? idx + 1 : 1
}
function describeEl(el: Element, role?: TargetRole): TargetDesc {
  const r = el.getBoundingClientRect()
  return {
    role, selector: cssPath(el), label: labelOf(el), tag: el.tagName.toLowerCase(), hint: hintOf(el), nth: nthOf(el),
    rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
  }
}
// 획의 시작·중간·끝 지점 아래 페이지 요소(위젯 UI 제외)를 role과 함께 캡처.
// start는 항상 보존(주체 신호). mid/end는 start와 같은 요소면 생략(자기 지목 제스처 중복 제거).
function strokeTargets(pts: DrawPt[]): TargetDesc[] {
  if (!pts.length) return []
  const slots: Array<[TargetRole, number]> = [['start', 0], ['mid', Math.floor(pts.length / 2)], ['end', pts.length - 1]]
  const seen = new Set<string>(); const out: TargetDesc[] = []
  for (const [role, i] of slots) {
    const p = pts[i]; if (!p) continue
    const el = document.elementsFromPoint(p.x, p.y).find((e) => !e.closest(WIDGET_SEL))
    if (!el || el === document.body || el === document.documentElement) continue
    const d = describeEl(el, role)
    const key = d.selector || d.hint || d.tag
    if (role !== 'start' && key && seen.has(key)) continue  // start는 무조건 유지, 나머지는 중복이면 생략
    if (key) seen.add(key)
    out.push(d)
  }
  return out
}

// ── 획 → 자연어 해석(주체→도착). 화살표가 '무엇을' 움직이는지 명시해 에이전트의 주체 오해를 막는다.
// 핵심: 획의 start 아래 요소 = 움직이는 '주체', end 아래 요소(또는 좌표) = '도착/대상'.
// 제스처 분류(arrow/cross)에 의존하지 않고 start/end 변위로 판단 → 곡선·지그재그 획도 견고.
function labelShort(t?: TargetDesc | null): string {
  if (!t) return '빈 공간/좌표'
  const base = t.hint || t.tag || '?'
  const lab = t.label ? ` "${clip(t.label, 18)}"` : ''
  const nth = typeof t.nth === 'number' && t.nth > 1 ? ` (${t.nth}번째)` : ''
  return `${base}${lab}${nth}`
}
function _center(r: { x: number; y: number; w: number; h: number }) { return { x: r.x + r.w / 2, y: r.y + r.h / 2 } }
function interpretStroke(s: DrawStroke): string {
  const ts = s.targets || []
  const from = ts.find((t) => t.role === 'start') || ts[0] || null
  const to = ts.find((t) => t.role === 'end') || (ts.length > 1 ? ts[ts.length - 1] : null)
  if (!from) return ''
  const fk = from.selector || from.hint
  const tk = to ? (to.selector || to.hint) : null
  if (to && tk !== fk) {
    const a = _center(from.rect), b = _center(to.rect)
    const dx = Math.round(b.x - a.x), dy = Math.round(b.y - a.y)
    return `주체(start)=${labelShort(from)} → 도착(end)=${labelShort(to)} · 변위(${dx},${dy})`
  }
  return `대상=${labelShort(from)} (start≈end — 그 요소 자체를 지목)`
}
function interpretDrawing(list: DrawStroke[]): string {
  return list.map((s, i) => { const v = interpretStroke(s); return v ? `획${i + 1}: ${v}` : '' }).filter(Boolean).join('\n')
}

export type CommentLayerProps = {
  /** 백엔드 주소. 기본 http://127.0.0.1:8400 */
  apiBase?: string
  /** 멀티프로젝트 식별자. 모든 API 호출에 전달. 기본 'default' */
  project?: string
  /** 현재 라우트(호스트가 제어). 생략 시 window.location.pathname 자체 추적. */
  route?: string
  /** 라우트 이동 콜백(호스트 라우터). 생략 시 history.pushState 로 이동. */
  onNavigate?: (to: string) => void
  /** 내 프로필 사진 URL. 없으면 #1E1E1E 아바타 + 이니셜. */
  profileSrc?: string
}

export default function CommentLayer({ apiBase = 'http://127.0.0.1:8400', project = 'default', route, onNavigate, profileSrc }: CommentLayerProps = {}) {
  const api = useMemo(() => createApi(apiBase, project), [apiBase, project])
  const pathname = useLocationPath(route)
  const navigate = useCallback((to: string) => {
    if (onNavigate) onNavigate(to)
    else { window.history.pushState({}, '', to); window.dispatchEvent(new Event('ailor:locationchange')) }
  }, [onNavigate])
  const [active, setActive] = useState(false)   // 코멘트 모드 ON/OFF (단일 토글)
  const [comments, setComments] = useState<DevComment[]>([])
  const [pos, setPos] = useState<Record<number, Pos>>({})
  const [draft, setDraft] = useState<{ x: number; y: number; anchor: Anchor } | null>(null)
  const [draftText, setDraftText] = useState('')
  const [openId, setOpenId] = useState<number | null>(null)
  const [replyText, setReplyText] = useState('')
  const [qaOpen, setQaOpen] = useState(false)
  const [batches, setBatches] = useState<QABatch[]>([])
  // 화면 핀은 *현재(가장 최근) 개선 요청*의 코멘트만. 이전 배치는 새 티켓이 시작되면 숨김(그 배치에 귀속·QA 히스토리 유지).
  const [currentBatchId, setCurrentBatchId] = useState<number | null>(null)
  const [rejectId, setRejectId] = useState<number | null>(null) // 반려 입력창 펼친 코멘트
  const [rejectText, setRejectText] = useState('')              // 반려 이유(자유 서술 — 어떻게 다시 해주길 원하는지)
  const [answerId, setAnswerId] = useState<number | null>(null) // 되묻기 답변 입력창 펼친 코멘트(needs_info)
  const [answerText, setAnswerText] = useState('')              // 되묻기 답변
  const [rejectReason, setRejectReason] = useState<string | null>(null) // 보조 분류 칩(선택)
  const [openBatch, setOpenBatch] = useState<number | null>(null)
  const [hoverId, setHoverId] = useState<number | null>(null)  // QA에서 호버한 코멘트 강조
  const [reviewInReview, setReviewInReview] = useState(0)    // 검증 대기 배치 수(알림 뱃지)
  const [totalOpen, setTotalOpen] = useState(0)             // 프로젝트 전체 미검증 코멘트 수(페이지 무관 토탈)
  const [pendingJump, setPendingJump] = useState<number | null>(null)  // route 이동 후 열 핀
  const [reanchorId, setReanchorId] = useState<number | null>(null)    // pending 복구: 재앵커 대기
  const [dragRect, setDragRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const [qaPos, setQaPos] = useState<{ x: number; y: number } | null>(null)  // QA 창 위치(드래그)
  const [qaMin, setQaMin] = useState(false)  // QA 창 최소화(헤더만)
  const [qaDateIdx, setQaDateIdx] = useState(0)  // QA 날짜 페이지(0=최신)
  const [tip, setTip] = useState<null | 'comment' | 'qa'>(null)  // FAB 호버 툴팁(1.5초 지연)
  const [hoverPin, setHoverPin] = useState<number | null>(null)  // 핀 호버 → 미리보기 카드
  const [popPos, setPopPos] = useState<{ x: number; y: number } | null>(null)  // 상세창 드래그 위치
  const [topWin, setTopWin] = useState<'pop' | 'qa'>('pop')      // 마지막으로 만진 창(클릭→포커스 z-index)
  const [confirmDel, setConfirmDel] = useState<number | null>(null)  // 삭제 2단계 확인 중인 코멘트
  const [toast, setToast] = useState<string | null>(null)       // 일시 안내(예: 개선요청 추가 확인)
  const toastTimer = useRef(0)
  const [menuId, setMenuId] = useState<number | null>(null)      // ••• 메뉴(Edit/Delete) 열린 코멘트
  const [editId, setEditId] = useState<number | null>(null)      // 인라인 수정 중인 코멘트
  const [editText, setEditText] = useState('')
  const [drawMode, setDrawMode] = useState(false)                // 그리기 모드
  const [strokes, setStrokes] = useState<DrawStroke[]>([])       // 확정된 빨간펜 획
  const [drawTip, setDrawTip] = useState<null | 'undo' | 'clear' | 'close' | 'draw' | 'pass' | 'closeWin'>(null)  // 헤더 아이콘 호버 툴팁(1초)
  const suppressClick = useRef(false)
  // 핀 드래그 이동 — 드는 중엔 커서를 따라가고, 놓으면 그 지점의 콘텐츠 요소로 재앵커(PATCH).
  const pinDrag = useRef<{ id: number; startX: number; startY: number; moved: boolean } | null>(null)
  const [pinDragPos, setPinDragPos] = useState<{ id: number; x: number; y: number } | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const curStroke = useRef<DrawPt[] | null>(null)                // 그리는 중인 획
  const drawDirty = useRef(false)                                // 저장 안 된 그림 변경 여부(닫기 전 확인용)
  const drawTipTimer = useRef(0)
  const captureTokens = useRef<Record<number, number>>({})       // 합성 캡처 레이스 가드(코멘트별)
  const dragCleanupRef = useRef<(() => void) | null>(null)       // 진행 중인 드래그 정리(unmount 중 드래그 리스너 누수 방지)
  const mountedRef = useRef(true)                                // 언마운트 후 비동기 setState 차단
  const tipTimer = useRef(0)
  const editCancelRef = useRef(false)   // 수정 취소(Escape) 시 onBlur 저장 억제

  // 아이콘 호버 → 1.5초 뒤 툴팁(피그마 스펙). 떠나면 즉시 숨김.
  const showTip = useCallback((which: 'comment' | 'qa') => {
    clearTimeout(tipTimer.current)
    tipTimer.current = window.setTimeout(() => setTip(which), 1000)
  }, [])
  const hideTip = useCallback(() => { clearTimeout(tipTimer.current); setTip(null) }, [])
  useEffect(() => () => clearTimeout(tipTimer.current), [])

  const roots = comments.filter((c) => c.parent_id === null)
  const repliesOf = (id: number) => comments.filter((c) => c.parent_id === id)
  // 화면 핀 = *현재(가장 최근) 개선 요청*만. 이전 배치는 숨김(그 배치에 귀속·QA 히스토리 유지).
  const screenRoots = roots.filter((c) => currentBatchId == null || c.batch_id == null || c.batch_id === currentBatchId)

  const load = useCallback(() => {
    api.comments(pathname)
      .then((d) => { if (mountedRef.current) setComments(d) })
      .catch(() => { if (mountedRef.current) setComments([]) })
  }, [api, pathname])

  useEffect(() => { load() }, [load])

  // FAB 코멘트 배지 — 페이지 무관 '프로젝트 전체' 미검증(요청 전) 코멘트 토탈. 코멘트 변동 시 갱신.
  const refreshTotal = useCallback(() => {
    api.comments().then((all) => setTotalOpen(all.filter((c) => c.parent_id === null && c.status !== 'verified').length)).catch(() => {})
  }, [api])
  useEffect(() => { refreshTotal() }, [refreshTotal, comments])

  // 일시 안내 토스트(캡처 확인·에러 등) — 2.2초 후 사라짐
  const showToast = useCallback((msg: string) => {
    clearTimeout(toastTimer.current)
    setToast(msg)
    toastTimer.current = window.setTimeout(() => setToast(null), 2200)
  }, [])
  useEffect(() => () => clearTimeout(toastTimer.current), [])

  // 작성 중인 코멘트가 있으면 버리기 전에 확인(작업 손실 방지). 한 번만 등록되는 키 핸들러에서도
  // 최신값을 보도록 ref로 추적.
  const draftRef = useRef<{ has: boolean; text: string }>({ has: false, text: '' })
  useEffect(() => { draftRef.current = { has: !!draft, text: draftText } }, [draft, draftText])
  const okDiscardDraft = () => !draftRef.current.has || !draftRef.current.text.trim() || window.confirm('작성 중인 코멘트가 있어요. 버릴까요?')

  // 에이전트 자가검증용 — 수정·리렌더 후 같은 앵커의 after 스냅샷을 반환(self-check 입력).
  // 사용: window.__ailorRecapture(commentId) → {resolved, fp, rect, style, ...}
  useEffect(() => {
    ;(window as any).__ailorRecapture = (id: number) => {
      const c = comments.find((x) => x.id === id)
      if (!c) return { resolved: false, error: 'comment not on this route/loaded' }
      return recaptureFor(c)
    }
    // 렌더-검증: 수정한 효과가 실제로 화면에 보이는지(클리핑/무변화). address 게이트 입력.
    ;(window as any).__ailorRenderCheck = (id: number) => {
      const c = comments.find((x) => x.id === id)
      if (!c) return { ok: false, error: 'comment not on this route/loaded' }
      return renderCheck(c)
    }
    return () => { try { delete (window as any).__ailorRecapture; delete (window as any).__ailorRenderCheck } catch { /* */ } }
  }, [comments])
  useEffect(() => { setDraft(null); setOpenId(null) }, [pathname])

  // 배치 완료 알림 — 경량 summary 폴링(코멘트/스크린샷 제외).
  // in_review 수가 늘면(=개선 끝나 검수로 전달됨) 완료음 → 다른 작업 중에도 듣고 바로 검수.
  const prevReview = useRef<number | null>(null)
  useEffect(() => {
    const tick = () => api.qaSummary().then((s) => {
      setReviewInReview(s.in_review)
      const _live = (s.batches || []).filter((b) => (b.counts?.total || 0) > 0); setCurrentBatchId(_live.length ? Math.max(..._live.map((b) => b.id)) : null)
      if (prevReview.current !== null && s.in_review > prevReview.current) playDoneChime()
      prevReview.current = s.in_review
    }).catch(() => {})
    tick()
    const iv = window.setInterval(tick, 8000)
    return () => clearInterval(iv)
  }, [api])

  // 드로어→코멘트 점프: route 이동 후 해당 핀 열기
  useEffect(() => {
    if (pendingJump != null && roots.some((r) => r.id === pendingJump)) {
      setOpenId(pendingJump)
      setPendingJump(null)
    }
  }, [comments, pendingJump]) // eslint-disable-line react-hooks/exhaustive-deps

  const jumpTo = (c: DevComment) => {
    if (!active) setActive(true)
    // QA desk는 열어둔다 — 코멘트 하나하나 보면서 통과/반려를 바로 눌러 검수할 수 있어야 함.
    if (c.route !== pathname) {
      navigate(c.route)
      setPendingJump(c.id)
      showToast(`${c.route}로 이동 중…`)  // 크로스-라우트 점프 대기 피드백
    } else {
      setOpenId(c.id)
    }
  }

  // QA 창 드래그(헤더 잡고 이동) — 떠다니는 창이라 콘텐츠를 가리면 옮길 수 있음
  const startQaDrag = (e: React.MouseEvent) => {
    if ((e.target as Element).closest('button')) return // 닫기/최소화 버튼은 드래그 제외
    const win = (e.currentTarget as HTMLElement).closest('.cmt-qa') as HTMLElement
    const r = win.getBoundingClientRect()
    const offX = e.clientX - r.left
    const offY = e.clientY - r.top
    setTopWin('qa')
    const onMove = (ev: MouseEvent) => {
      // 실제 창 크기로 클램프 — 화면 밖으로 못 나가게(최소 헤더 한 줄은 항상 보이도록 살짝 여유)
      const maxX = Math.max(8, window.innerWidth - r.width - 8)
      const maxY = Math.max(8, window.innerHeight - 44)
      setQaPos({
        x: Math.max(8, Math.min(maxX, ev.clientX - offX)),
        y: Math.max(8, Math.min(maxY, ev.clientY - offY)),
      })
    }
    const onUp = () => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      dragCleanupRef.current = null
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
    dragCleanupRef.current = onUp  // unmount 중 드래그면 정리 효과가 리스너 제거
  }

  // 마운트 시 살아있음 표시(StrictMode 재마운트 시 다시 true), 언마운트 시 드래그 정리 + 비동기 setState 차단.
  useEffect(() => {
    mountedRef.current = true
    return () => { dragCleanupRef.current?.(); dragCleanupRef.current = null; mountedRef.current = false }
  }, [])

  // 코멘트 모드 켜짐 표시(커서 십자) — html.cmt-mode
  useEffect(() => {
    document.documentElement.classList.toggle('cmt-mode', active)
    return () => document.documentElement.classList.remove('cmt-mode')
  }, [active])

  // ESC — 드래프트가 열려 있으면 그것부터 닫고, 아니면 코멘트 모드 종료
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (reanchorId) setReanchorId(null)
      else if (draft) { if (okDiscardDraft()) { setDraft(null); setDraftText('') } }
      else { setActive(false); setQaOpen(false); setOpenId(null) }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [active, draft, reanchorId])

  // 서비스 단축키 — C: 코멘트 달기 · Q: QA desk 열기 (Esc 종료는 위 핸들러). 입력 중/조합키일 땐 무시.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const el = document.activeElement as HTMLElement | null
      if (!!el && (el.isContentEditable || /^(input|textarea|select)$/i.test(el.tagName))) return
      if (e.key === 'q' || e.key === 'Q') {
        e.preventDefault()
        setQaOpen((v) => { if (!v) api.qaBatches().then(setBatches).catch(() => setBatches([])); return !v })
      } else if (e.key === 'c' || e.key === 'C') {
        e.preventDefault()
        if (!okDiscardDraft()) return  // 작성 중이면 확인(없으면 통과)
        setActive((v) => { if (v) { setDraft(null); setDraftText(''); setOpenId(null); setQaOpen(false) } return !v })
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [api])

  // ••• 메뉴가 열린 상태에서 메뉴/점버튼 밖을 클릭하면 닫기
  useEffect(() => {
    if (menuId === null) return
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (t.closest('.cmt-pop__menu') || t.closest('.cmt-pop__dots'))) return
      setMenuId(null)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [menuId])

  // 코멘트 모드: 콘텐츠 클릭을 가로채 코멘트 작성. 사이드바/코멘트UI는 통과(네비·핀클릭 유지).
  useEffect(() => {
    if (!active) return
    const onClick = (e: MouseEvent) => {
      const target = e.target as Element | null
      if (!target || target.closest(PASSTHROUGH)) return  // 사이드바/핀/팝오버/드로어 → 평소대로
      if (suppressClick.current) { suppressClick.current = false; return } // 드래그(영역) 직후 클릭 무시
      e.preventDefault()
      e.stopPropagation()
      const el = (document.elementsFromPoint(e.clientX, e.clientY)
        .find((x) => !x.closest(PASSTHROUGH)) as Element) || target
      const anchor = captureAnchor(el, e.clientX, e.clientY, pathname)
      // 재앵커 대기 중이면 새 코멘트 대신 그 코멘트 위치를 갱신
      if (reanchorId != null) {
        api.patchComment(reanchorId, {
          route: pathname, anchor_selector: anchor.anchor_selector, anchor_id: anchor.anchor_id,
          component_hint: anchor.component_hint, ancestor_hints: anchor.ancestor_hints,
          anchor_label: anchor.anchor_label, anchor_tag: anchor.anchor_tag,
          rel_x: anchor.rel_x, rel_y: anchor.rel_y,
          source: anchor.source, before: anchor.before, // 새 요소 기준으로 갱신(stale baseline 방지)
        }).then(() => { setReanchorId(null); load() }).catch(() => setReanchorId(null))
        return
      }
      setDraft({ x: e.clientX, y: e.clientY, anchor })
      setDraftText('')
      setOpenId(null)
    }
    document.addEventListener('click', onClick, true) // capture phase: 앱 버튼 동작 전에 가로챔
    return () => document.removeEventListener('click', onClick, true)
  }, [active, pathname, reanchorId, api, load]) // api/load 포함(stale 방지) — cleanup 있어 재실행 안전

  // 영역(드래그) 코멘트 — active 시 드래그하면 사각 선택 → area_rect 코멘트
  useEffect(() => {
    if (!active) return
    let start: { x: number; y: number } | null = null
    let moved = false
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element | null
      if (!t || t.closest(PASSTHROUGH)) return
      start = { x: e.clientX, y: e.clientY }; moved = false
    }
    const onMove = (e: MouseEvent) => {
      if (!start) return
      if (Math.abs(e.clientX - start.x) + Math.abs(e.clientY - start.y) > 6) moved = true
      if (moved) setDragRect({ x: Math.min(start.x, e.clientX), y: Math.min(start.y, e.clientY), w: Math.abs(e.clientX - start.x), h: Math.abs(e.clientY - start.y) })
    }
    const onUp = (e: MouseEvent) => {
      if (start && moved && (Math.abs(e.clientX - start.x) > 14 || Math.abs(e.clientY - start.y) > 14)) {
        const docW = Math.max(document.documentElement.scrollWidth, window.innerWidth)
        const docH = Math.max(document.documentElement.scrollHeight, window.innerHeight)
        const x0 = Math.min(start.x, e.clientX) + window.scrollX
        const y0 = Math.min(start.y, e.clientY) + window.scrollY
        const area_rect = { x: x0 / docW, y: y0 / docH, w: Math.abs(e.clientX - start.x) / docW, h: Math.abs(e.clientY - start.y) / docH }
        const el = (document.elementsFromPoint(start.x, start.y).find((x) => !x.closest(PASSTHROUGH)) as Element) || document.body
        setDraft({ x: e.clientX, y: e.clientY, anchor: { ...captureAnchor(el, start.x, start.y, pathname), area_rect } })
        setDraftText('')
        suppressClick.current = true
      }
      start = null; moved = false; setDragRect(null)
    }
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('mousemove', onMove, true)
    document.addEventListener('mouseup', onUp, true)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('mousemove', onMove, true)
      document.removeEventListener('mouseup', onUp, true)
    }
  }, [active, pathname])

  // 핀 위치 재계산 (scroll/resize/DOM 변화: 모달 열고닫기 등).
  // rAF 스로틀(프레임당 1회, 리딩) — 트레일링 디바운스는 연속 스크롤 중 핀이 뷰포트에
  // 얼어붙어 '콘텐츠에 안 붙는' 것처럼 보였다(transform 으로 콘텐츠를 움직이는 사이트에서 특히).
  // 백그라운드 탭에선 rAF 가 멈추지만 어차피 안 보이므로 안전 — 복귀 시 visibilitychange 로 1회 재계산.
  useEffect(() => {
    let raf = 0
    const compute = () => {
      const next: Record<number, Pos> = {}
      for (const c of roots) {
        const p = resolvePosition(c)
        next[c.id] = p ?? { x: 0, y: 0, found: false }
      }
      setPos(next)
    }
    compute()
    const recompute = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; compute() }) }
    const onVisible = () => { if (!document.hidden) compute() }
    window.addEventListener('scroll', recompute, true)
    window.addEventListener('resize', recompute)
    document.addEventListener('visibilitychange', onVisible)
    const mo = new MutationObserver(recompute)
    mo.observe(document.body, { childList: true, subtree: true, attributes: true })
    return () => {
      if (raf) cancelAnimationFrame(raf)
      window.removeEventListener('scroll', recompute, true)
      window.removeEventListener('resize', recompute)
      document.removeEventListener('visibilitychange', onVisible)
      mo.disconnect()
    }
  }, [comments]) // eslint-disable-line react-hooks/exhaustive-deps

  const submitDraft = async () => {
    const text = draftText.trim()
    if (!draft || !text) return
    try {
      await api.createComment({ ...draft.anchor, author: authorName(), body: text, intent: classifyIntent(text) })
      setDraft(null)
      setDraftText('')
      load()
      loadBatches()  // 자동 배치 합류분 즉시 반영
      showToast('✓ 개선 요청에 추가됨')  // 캡처 확인(자동 배치라 보이는 트리거가 없으므로)
    } catch {
      showToast('⚠ 저장 실패 — 다시 시도해 주세요')  // draft는 유지(작업 보존)
    }
  }

  const submitReply = async (parentId: number) => {
    const text = replyText.trim()
    if (!text) return
    const parent = comments.find((c) => c.id === parentId)
    try {
      await api.createComment({
        ...(parent as object), route: pathname,
        author: authorName(), body: text, parent_id: parentId,
      } as DevComment)
      setReplyText('')
      load()
    } catch { /* ignore */ }
  }

  // ── 핀 드래그 이동 — pointerdown 후 5px 이상 움직이면 드래그로 판정(그 전엔 평소 클릭=열기).
  // 놓은 지점의 콘텐츠 요소(위젯 UI 제외)로 captureAnchor 재실행 → PATCH(새 selector/rel/source/before).
  // 검증(self-check) 베이스라인도 새 요소 기준으로 갱신되므로 stale 판정이 안 남는다.
  const onPinPointerDown = (c: DevComment) => (e: React.PointerEvent) => {
    if (e.button !== 0 || drawMode) return
    pinDrag.current = { id: c.id, startX: e.clientX, startY: e.clientY, moved: false }
    const onMove = (ev: PointerEvent) => {
      const d = pinDrag.current
      if (!d) return
      if (!d.moved && Math.hypot(ev.clientX - d.startX, ev.clientY - d.startY) < 5) return
      d.moved = true
      ev.preventDefault()
      setPinDragPos({ id: d.id, x: ev.clientX, y: ev.clientY })
    }
    const onUp = (ev: PointerEvent) => {
      document.removeEventListener('pointermove', onMove, true)
      document.removeEventListener('pointerup', onUp, true)
      const d = pinDrag.current
      pinDrag.current = null
      if (!d || !d.moved) return // 이동 없음 → click 핸들러가 평소처럼 열기 처리
      suppressClick.current = true // 드롭 직후 발생하는 click이 새 코멘트/열기로 새지 않게
      setPinDragPos(null)
      const el = (document.elementsFromPoint(ev.clientX, ev.clientY)
        .find((x) => !x.closest(WIDGET_SEL) && x !== document.documentElement && x !== document.body)) as Element | undefined
      if (!el) return
      const anchor = captureAnchor(el, ev.clientX, ev.clientY, pathname)
      api.patchComment(d.id, {
        route: pathname, anchor_selector: anchor.anchor_selector, anchor_id: anchor.anchor_id,
        component_hint: anchor.component_hint, ancestor_hints: anchor.ancestor_hints,
        anchor_label: anchor.anchor_label, anchor_tag: anchor.anchor_tag,
        rel_x: anchor.rel_x, rel_y: anchor.rel_y, vp_x: anchor.vp_x, vp_y: anchor.vp_y,
        element_rect: anchor.element_rect,
        source: anchor.source, before: anchor.before, // 새 요소 기준 baseline(검증 stale 방지)
      }).then((u) => {
        if (!mountedRef.current) return
        setComments((prev) => prev.map((x) => (x.id === u.id ? u : x)))
        showToast('✓ 코멘트를 옮겼습니다')
      }).catch(() => showToast('⚠ 이동 실패 — 다시 시도해 주세요'))
    }
    document.addEventListener('pointermove', onMove, true)
    document.addEventListener('pointerup', onUp, true)
  }

  const remove = async (id: number) => {
    await api.deleteComment(id).catch(() => {})
    if (openId === id) setOpenId(null)
    setMenuId(null)
    setConfirmDel(null)
    load(); loadBatches()  // QA desk도 갱신(스테일 방지)
  }

  // 통과시키기(✓) — 사람의 수동 검증(전용 resolve 엔드포인트; raw PATCH verified는 게이트 우회라 차단됨)
  const passComment = async (c: DevComment) => {
    await api.resolveComment(c.id).catch(() => {})
    setOpenId(null)
    load(); loadBatches()  // 상세창 ✓ 후 QA 항목 즉시 갱신
  }

  // ••• → 수정하기
  const startEdit = (c: DevComment) => { setEditId(c.id); setEditText(c.body); setMenuId(null) }
  const saveEdit = async (id: number) => {
    const t = editText.trim()
    if (t) await api.patchComment(id, { body: t }).catch(() => {})
    setEditId(null); setEditText('')
    load()
  }

  // 상세창 열릴 때 — 위치·메뉴·수정·답글 리셋 + 그리기 모드 종료 + 그 코멘트의 저장된 그림 로드.
  // useLayoutEffect = 페인트 전 → A→B 전환 시 A 그림이 한 프레임 비치는 깜빡임 방지.
  useLayoutEffect(() => {
    setPopPos(null); setMenuId(null); setEditId(null); setReplyText('')
    setDrawMode(false); curStroke.current = null
    if (openId == null) { setStrokes([]); return }
    const c = comments.find((x) => x.id === openId)
    setStrokes((c?.drawing?.strokes as DrawStroke[] | undefined) || [])
  }, [openId]) // eslint-disable-line react-hooks/exhaustive-deps

  // 상세창 헤더 드래그 — 그리기 중 화면 가리면 옮길 수 있어야 함
  const startPopDrag = (e: React.MouseEvent) => {
    if ((e.target as Element).closest('button')) return
    const win = (e.currentTarget as HTMLElement).closest('.cmt-pop') as HTMLElement
    const r = win.getBoundingClientRect()
    const offX = e.clientX - r.left
    const offY = e.clientY - r.top
    setTopWin('pop')
    const onMove = (ev: MouseEvent) => {
      const maxX = Math.max(8, window.innerWidth - r.width - 8)
      const maxY = Math.max(8, window.innerHeight - 44)
      setPopPos({
        x: Math.max(8, Math.min(maxX, ev.clientX - offX)),
        y: Math.max(8, Math.min(maxY, ev.clientY - offY)),
      })
    }
    const onUp = () => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      dragCleanupRef.current = null
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
    dragCleanupRef.current = onUp  // unmount 중 드래그면 정리 효과가 리스너 제거
  }

  // ── 그리기 캔버스 ──────────────────────────────────────────
  // 캔버스 크기(DPR) 맞추고 확정 획 전체 다시 그림
  const redrawCanvas = useCallback(() => {
    const cv = canvasRef.current
    if (!cv) return
    const dpr = window.devicePixelRatio || 1
    const w = window.innerWidth, h = window.innerHeight
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr)
      cv.style.width = w + 'px'; cv.style.height = h + 'px'
    }
    const ctx = cv.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)
    for (const s of strokes) renderStroke(ctx, s)
    if (curStroke.current && curStroke.current.length) renderStroke(ctx, { style: PENCIL, pts: curStroke.current })
  }, [strokes])

  useLayoutEffect(() => { redrawCanvas() }, [redrawCanvas, drawMode])
  useEffect(() => {
    const onResize = () => redrawCanvas()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [redrawCanvas])

  const drawDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawMode) return
    e.preventDefault()
    ;(e.target as HTMLCanvasElement).setPointerCapture?.(e.pointerId)
    curStroke.current = [{ x: e.clientX, y: e.clientY }]
    redrawCanvas()
  }
  const drawMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawMode || !curStroke.current) return
    const pts = curStroke.current
    const last = pts[pts.length - 1]
    if (last && _d(last, { x: e.clientX, y: e.clientY }) < 1.1) return  // 미세 이동 무시(노이즈 감소)
    pts.push({ x: e.clientX, y: e.clientY })
    redrawCanvas()
  }
  const drawUp = (e?: React.PointerEvent<HTMLCanvasElement>) => {
    try { if (e) (e.target as HTMLCanvasElement).releasePointerCapture?.(e.pointerId) } catch { /* */ }
    if (!curStroke.current) return
    const pts = curStroke.current
    curStroke.current = null
    if (pts.length) { setStrokes((prev) => [...prev, { style: PENCIL, pts, targets: strokeTargets(pts), gesture: classifyStroke(pts) }]); drawDirty.current = true }
  }

  // 그림+화면 합성 PNG — html2canvas로 페이지(위젯 UI 제외) 캡처 후 빨간펜을 올리고 그린 영역만 크롭.
  // 에이전트(멀티모달)가 화살표·X·O·드래그 제스처를 화면 맥락과 함께 시각 해석하는 입력.
  const captureComposite = useCallback(async (list: DrawStroke[]): Promise<string | null> => {
    if (!list.length) return null
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const s of list) for (const p of s.pts) { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y) }
    if (!isFinite(minX)) return null
    try {
      const html2canvas = (await import('html2canvas')).default
      const vw = window.innerWidth, vh = window.innerHeight
      const page = await html2canvas(document.body, {
        x: window.scrollX, y: window.scrollY, width: vw, height: vh,
        backgroundColor: '#ffffff', scale: 1, logging: false, useCORS: true,
        ignoreElements: (el: Element) => !!el.closest(WIDGET_SEL),
      })
      const ctx = page.getContext('2d')
      if (!ctx) return null
      for (const s of list) renderStroke(ctx, s)            // 빨간펜 오버레이(뷰포트 좌표 = 캔버스 좌표)
      const pad = 50
      const cx = Math.max(0, Math.floor(minX - pad)), cy = Math.max(0, Math.floor(minY - pad))
      const cw = Math.min(vw - cx, Math.ceil(maxX - minX + pad * 2)), ch = Math.min(vh - cy, Math.ceil(maxY - minY + pad * 2))
      if (cw <= 0 || ch <= 0) return null
      const out = document.createElement('canvas'); out.width = cw; out.height = ch
      out.getContext('2d')?.drawImage(page, cx, cy, cw, ch, 0, 0, cw, ch)
      return out.toDataURL('image/png')
    } catch { return null }
  }, [])

  const enterDraw = () => { setDrawMode(true); setMenuId(null); drawDirty.current = false }
  const undoStroke = () => { setStrokes((prev) => prev.slice(0, -1)); drawDirty.current = true }
  const clearDraw = () => { curStroke.current = null; setStrokes([]); drawDirty.current = true }
  // 확정 — 이 코멘트에 그림(벡터 획) 저장. 창은 열린 채 유지.
  // PATCH 반환값으로 comments를 즉시 갱신 → 빠른 close/reopen 시에도 저장본 복원(stale 방지).
  const completeDraw = async () => {
    curStroke.current = null
    const id = openId
    const list = strokes
    if (id != null) {
      // DOM이 살아있는 지금 자연어 해석(주체→도착)을 생성·저장 → 에이전트가 화살표 주체를 오해 안 하게.
      const interpretation = interpretDrawing(list)
      const updated = await api.patchComment(id, { drawing: { strokes: list, vw: window.innerWidth, vh: window.innerHeight, route: pathname, interpretation } }).catch(() => null)
      if (updated) setComments((prev) => prev.map((c) => (c.id === updated.id ? updated : c)))
    }
    drawDirty.current = false  // 저장됨
    setDrawMode(false)
    // 합성 이미지는 위젯 UI를 가린 뒤(다음 페인트) 캡처 — 백그라운드로 첨부.
    // 코멘트별 토큰으로 같은 코멘트의 더 새 캡처가 시작되면 늦게 끝난 옛 PATCH는 버림(레이스 방지).
    if (id != null && list.length) {
      const token = (captureTokens.current[id] = (captureTokens.current[id] || 0) + 1)
      setTimeout(() => {
        captureComposite(list).then((png) => {
          if (png && captureTokens.current[id] === token) {
            api.patchComment(id, { screenshot: png }).then((u) => { if (mountedRef.current) setComments((prev) => prev.map((c) => (c.id === u.id ? u : c))) }).catch(() => {})
          }
        })
      }, 60)
    }
  }
  // 취소 — 저장본으로 되돌리고 그리기 종료(창 유지)
  const closeDraw = () => {
    if (drawDirty.current && !window.confirm('저장 안 한 그림이 있어요. 닫으면 사라집니다. 계속할까요?')) return
    curStroke.current = null
    const c = comments.find((x) => x.id === openId)
    setStrokes((c?.drawing?.strokes as DrawStroke[] | undefined) || [])
    setDrawMode(false)
    drawDirty.current = false
  }

  // 툴바 아이콘 1초 호버 → 툴팁(피그마 2:391)
  const showDrawTip = (which: 'undo' | 'clear' | 'close' | 'draw' | 'pass' | 'closeWin') => {
    clearTimeout(drawTipTimer.current)
    drawTipTimer.current = window.setTimeout(() => setDrawTip(which), 1000)
  }
  const hideDrawTip = () => { clearTimeout(drawTipTimer.current); setDrawTip(null) }
  useEffect(() => () => clearTimeout(drawTipTimer.current), [])

  // QA 날짜 페이징 — 배치를 요청일(YYYY-MM-DD)별로 묶어 하루씩 넘김
  const qaDates = [...new Set(batches.map((b) => (b.requested_at || '').slice(0, 10)).filter(Boolean))].sort().reverse()
  const qaDateClamped = Math.min(qaDateIdx, Math.max(0, qaDates.length - 1))
  const qaDate = qaDates[qaDateClamped] || ''
  const visibleBatches = qaDate ? batches.filter((b) => (b.requested_at || '').slice(0, 10) === qaDate) : batches

  const pending = screenRoots.filter((c) => pos[c.id] && !pos[c.id].found)

  const loadBatches = useCallback(() => {
    api.qaBatches().then(setBatches).catch(() => setBatches([]))
  }, [api])
  useEffect(() => { if (qaOpen) loadBatches() }, [qaOpen, loadBatches])

  const verify = async (batchId: number, commentId: number, passed: boolean, failReason?: string, note?: string) => {
    try {
      await api.verifyComment(batchId, commentId, passed, note, failReason)
      setRejectId(null); setRejectText(''); setRejectReason(null)
      loadBatches()
      load()
      showToast(passed ? '✓ 통과 처리됨' : '↺ 반려 — 재오픈됨')
    } catch {
      showToast('⚠ 처리 실패 — 다시 시도해 주세요')
    }
  }

  // 되묻기(needs_info)에 답하기 — 답을 보내면 코멘트가 다시 open이 되어 에이전트가 그 답으로 구현 재개.
  const sendAnswer = async (commentId: number) => {
    const a = answerText.trim()
    if (!a) return
    try {
      await api.answerComment(commentId, a)
      setAnswerId(null); setAnswerText('')
      loadBatches()
      load()
      showToast('✓ 답변 전달됨 — 다시 처리 대기로')
    } catch {
      showToast('⚠ 전송 실패 — 다시 시도해 주세요')
    }
  }

  // (자동 배치) 코멘트는 생성 즉시 서버에서 열린 '개선 요청'에 합류 — 별도 트리거/버튼 없음.

  return (
    <>
      {/* 빨간펜 캔버스 — 코멘트 창이 열렸을 때만(그 코멘트에 귀속). drawMode일 때만 입력. */}
      {openId !== null && (drawMode || strokes.length > 0) && (
        <canvas
          ref={canvasRef}
          className={'cmt-draw-canvas' + (drawMode ? ' is-drawing' : '')}
          onPointerDown={drawDown}
          onPointerMove={drawMove}
          onPointerUp={drawUp}
          onPointerCancel={drawUp}
        />
      )}

      {/* 일시 안내 토스트(캡처 확인·에러) */}
      {toast && <div className="cmt-toast">{toast}</div>}

      {/* FAB — 세로 pill(50×98): 위=코멘트 토글, 아래=QA desk. 피그마 1:2 디자인 */}
      <div className="cmt-fab">
        <button
          type="button"
          className={'cmt-fab__btn cmt-fab__btn--comment' + (active ? ' is-active' : '')}
          onClick={() => { if (!okDiscardDraft()) return; setActive((v) => !v); setDraft(null); setDraftText(''); setOpenId(null); if (active) setQaOpen(false); hideTip() }}
          onMouseEnter={() => showTip('comment')}
          onMouseLeave={hideTip}
          aria-label="코멘트 모드 (C)"
        >
          <svg className="cmt-fab__ico" width="20" height="20" viewBox="25 30 20 20" fill="none" aria-hidden="true">
            <path d="M43.4211 40C43.4211 35.3492 39.6508 31.5789 35 31.5789C30.3492 31.5789 26.5789 35.3492 26.5789 40C26.5789 44.6508 30.3492 48.4211 35 48.4211H40.7895C42.2429 48.4211 43.4211 47.2429 43.4211 45.7895V40ZM45 45.7895C45 48.1149 43.1149 50 40.7895 50H35C29.4772 50 25 45.5228 25 40C25 34.4772 29.4772 30 35 30C40.5228 30 45 34.4772 45 40V45.7895Z" fill="currentColor" />
          </svg>
          {totalOpen > 0 && <span className="cmt-fab__count">{totalOpen}</span>}
          {tip === 'comment' && (
            <span className="cmt-tip"><span className="cmt-tip__label">Comment</span><span className="cmt-tip__key">C</span></span>
          )}
        </button>
        <button
          type="button"
          className={'cmt-fab__btn cmt-fab__btn--qa' + (qaOpen ? ' is-active' : '')}
          onClick={() => { setQaOpen((v) => !v); if (!qaOpen) loadBatches(); hideTip() }}
          onMouseEnter={() => showTip('qa')}
          onMouseLeave={hideTip}
          aria-label="QA desk (Q)"
        >
          <svg className="cmt-fab__ico" width="18" height="16" viewBox="27 72 18 17" fill="none" aria-hidden="true">
            <path d="M45 73V74.5H27V73H45Z" fill="currentColor" />
            <path d="M45 80V81.5H27V80H45Z" fill="currentColor" />
            <path d="M37 87V88.5H27V87H37Z" fill="currentColor" />
          </svg>
          {reviewInReview > 0 && <span className="cmt-fab__count cmt-fab__count--review">{reviewInReview}</span>}
          {tip === 'qa' && (
            <span className="cmt-tip"><span className="cmt-tip__label">QA desk</span><span className="cmt-tip__key">Q</span></span>
          )}
        </button>
      </div>

      {/* 재앵커 안내(기능성) — 일반 코멘트 모드 안내 배너는 제거 */}
      {reanchorId && <div className="cmt-hint cmt-hint--reanchor">재앵커 — #{reanchorId} 코멘트를 붙일 위치를 클릭하세요 (ESC 취소)</div>}

      {/* 드래그 선택 사각형 */}
      {dragRect && (
        <div className="cmt-dragrect" style={{ left: dragRect.x, top: dragRect.y, width: dragRect.w, height: dragRect.h }} />
      )}

      {/* 핀 레이어 */}
      {active && (
        <div className="cmt-layer">
          {/* 영역(area) 코멘트 사각형 */}
          {screenRoots.filter((c) => c.area_rect).map((c) => {
            const ar = c.area_rect!
            const docW = Math.max(document.documentElement.scrollWidth, window.innerWidth)
            const docH = Math.max(document.documentElement.scrollHeight, window.innerHeight)
            return (
              <button
                key={'area' + c.id}
                type="button"
                className={'cmt-area' + (hoverId === c.id ? ' is-emphasized' : '')}
                style={{ left: ar.x * docW - window.scrollX, top: ar.y * docH - window.scrollY, width: ar.w * docW, height: ar.h * docH }}
                onClick={() => setOpenId(openId === c.id ? null : c.id)}
                title={c.body}
              />
            )
          })}
          {screenRoots.map((c) => {
            const dragging = pinDragPos?.id === c.id
            const p = dragging ? { x: pinDragPos!.x, y: pinDragPos!.y, found: true } : pos[c.id]
            if (!p || !p.found) return null
            const showCard = hoverPin === c.id && openId !== c.id && !dragging
            return (
              <div
                key={c.id}
                className={'cmt-pin-wrap' + (showCard ? ' is-hovering' : '') + (dragging ? ' is-dragging' : '')}
                style={{ left: p.x, top: p.y }}
                onMouseEnter={() => setHoverPin(c.id)}
                onMouseLeave={() => setHoverPin((h) => (h === c.id ? null : h))}
              >
                {/* 말풍선 자체가 커지며 대화 카드로 모핑. 프로필은 카드 상단으로 상승(가감속). */}
                <button
                  type="button"
                  className={'cmt-pin'
                    + (openId === c.id ? ' is-open' : '')
                    + (hoverId === c.id ? ' is-emphasized' : '')}
                  onPointerDown={onPinPointerDown(c)}
                  onClick={() => {
                    if (suppressClick.current) { suppressClick.current = false; return } // 드래그 직후 열림 방지
                    setOpenId(openId === c.id ? null : c.id)
                  }}
                  aria-label={c.body}
                >
                  <span className="cmt-pin__avatar">
                    <Avatar src={profileSrc} name={c.author} size={27} variant="circle" />
                  </span>
                  <span className="cmt-pin__reveal">
                    <span className="cmt-pin__inner">
                      <span className="cmt-pin__head">
                        <span className="cmt-pin__name">{c.author}</span>
                        <span className="cmt-pin__time">{relativeTime(c.created_at)}</span>
                      </span>
                      <span className="cmt-pin__body">{c.body}</span>
                    </span>
                  </span>
                </button>
              </div>
            )
          })}

          {openId !== null && (() => {
            const c = roots.find((r) => r.id === openId)
            if (!c) return null
            const found = pos[openId]?.found
            // QA desk가 열려 있으면 상세창이 그 뒤로 숨지 않게 우측 영역을 비워둔다(검수 중 둘 다 보이게).
            const qaZone = qaOpen ? 384 : 0
            const anchor = found ? pos[openId] : { x: qaOpen ? 40 : window.innerWidth - 200, y: 120 }
            const W = 361
            const maxX = Math.max(8, window.innerWidth - W - 8 - qaZone)
            const px = popPos ? popPos.x : Math.max(8, Math.min(anchor.x + 14, maxX))
            const py = popPos ? popPos.y : Math.max(8, Math.min(anchor.y + 14, window.innerHeight - 240))
            const replies = repliesOf(c.id)
            const canReply = !!replyText.trim()
            const renderMsg = (m: DevComment) => (
              <div className="cmt-pop__msg" key={m.id}>
                <div className="cmt-pop__msg-row">
                  <Avatar src={profileSrc} name={m.author} size={27} variant="circle" />
                  <span className="cmt-pop__namegroup">
                    <span className="cmt-pop__author">{m.author}</span>
                    <span className="cmt-pop__time">{relativeTime(m.created_at)}</span>
                  </span>
                  <button type="button" className="cmt-pop__dots" onClick={() => { setConfirmDel(null); setMenuId(menuId === m.id ? null : m.id) }} aria-label="메뉴">
                    <span /><span /><span />
                  </button>
                  {menuId === m.id && (
                    <div className="cmt-pop__menu">
                      <button type="button" onClick={() => startEdit(m)}>Edit</button>
                      <button type="button" className="is-delete" onClick={() => { if (confirmDel === m.id) remove(m.id); else setConfirmDel(m.id) }}>
                        {confirmDel === m.id ? '정말 삭제?' : 'Delete'}
                      </button>
                    </div>
                  )}
                </div>
                {editId === m.id ? (
                  <input
                    className="cmt-pop__edit"
                    autoFocus
                    value={editText}
                    onChange={(e) => setEditText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) saveEdit(m.id)
                      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); editCancelRef.current = true; setEditId(null); setEditText('') }
                    }}
                    onBlur={() => { if (editCancelRef.current) { editCancelRef.current = false; return } saveEdit(m.id) }}
                  />
                ) : (
                  <p className="cmt-pop__text">{m.body}</p>
                )}
              </div>
            )
            return (
              <div className={'cmt-pop' + (topWin === 'pop' ? ' is-top' : '')} style={{ left: px, top: py }} onMouseDown={() => setTopWin('pop')}>
                <div className="cmt-pop__head" onMouseDown={startPopDrag}>
                  <span className="cmt-pop__title">Comment</span>
                  <div className="cmt-pop__tools">
                    {drawMode ? (
                      <>
                        <button type="button" className="cmt-pop__icon cmt-pop__tt-host" onClick={undoStroke} onMouseEnter={() => showDrawTip('undo')} onMouseLeave={hideDrawTip} aria-label="되돌리기">
                          <UndoIcon />
                          {drawTip === 'undo' && <span className="cmt-tt">Undo</span>}
                        </button>
                        <button type="button" className="cmt-pop__complete" onClick={completeDraw}>Complete</button>
                        <button type="button" className="cmt-pop__icon cmt-pop__tt-host" onClick={clearDraw} onMouseEnter={() => showDrawTip('clear')} onMouseLeave={hideDrawTip} aria-label="전체 지우기">
                          <PassIcon />
                          {drawTip === 'clear' && <span className="cmt-tt">Clear</span>}
                        </button>
                        <button type="button" className="cmt-pop__icon cmt-pop__tt-host" onClick={closeDraw} onMouseEnter={() => showDrawTip('close')} onMouseLeave={hideDrawTip} aria-label="닫기">
                          <CloseIcon />
                          {drawTip === 'close' && <span className="cmt-tt">Close</span>}
                        </button>
                      </>
                    ) : (
                      <>
                        <button type="button" className="cmt-pop__icon cmt-pop__tt-host" onClick={enterDraw} onMouseEnter={() => showDrawTip('draw')} onMouseLeave={hideDrawTip} aria-label="그리기">
                          <DrawIcon />
                          {drawTip === 'draw' && <span className="cmt-tt">그리기</span>}
                        </button>
                        <button type="button" className="cmt-pop__icon cmt-pop__tt-host" onClick={() => passComment(c)} onMouseEnter={() => showDrawTip('pass')} onMouseLeave={hideDrawTip} aria-label="통과시키기">
                          <PassIcon />
                          {drawTip === 'pass' && <span className="cmt-tt">통과</span>}
                        </button>
                        <button type="button" className="cmt-pop__icon cmt-pop__tt-host" onClick={() => setOpenId(null)} onMouseEnter={() => showDrawTip('closeWin')} onMouseLeave={hideDrawTip} aria-label="닫기">
                          <CloseIcon />
                          {drawTip === 'closeWin' && <span className="cmt-tt">닫기</span>}
                        </button>
                      </>
                    )}
                  </div>
                </div>
                <div className="cmt-pop__divider" />
                <div className="cmt-pop__body">
                  {renderMsg(c)}
                  {replies.map(renderMsg)}
                </div>
                <div className="cmt-pop__reply">
                  <Avatar src={profileSrc} size={27} variant="circle" />
                  <div className="cmt-pop__reply-pill">
                    <input
                      className="cmt-pop__reply-field"
                      value={replyText}
                      onChange={(e) => setReplyText(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && canReply) submitReply(c.id) }}
                      placeholder="Reply"
                    />
                    <button
                      type="button"
                      className={'cmt-pop__send' + (canReply ? ' is-active' : '')}
                      onClick={() => submitReply(c.id)}
                      disabled={!canReply}
                      aria-label="답글 등록"
                    >
                      <SendArrow />
                    </button>
                  </div>
                </div>
              </div>
            )
          })()}
        </div>
      )}

      {/* 새 코멘트 입력창 — 아바타 + pill(입력 + 전송). node 11:36/11:37 */}
      {draft && (() => {
        const IW = 321, IH = 40
        const ix = Math.max(8, Math.min(draft.x - 18, window.innerWidth - IW - 8))
        const iy = Math.max(8, Math.min(draft.y - 18, window.innerHeight - IH - 8))
        const canSend = !!draftText.trim()
        return (
          <div className="cmt-layer">
            <div className="cmt-input" style={{ left: ix, top: iy }}>
              <Avatar size={37} variant="bubble" plain />
              <div className="cmt-input__pill">
                <input
                  className="cmt-input__field"
                  autoFocus
                  value={draftText}
                  onChange={(e) => setDraftText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) submitDraft()
                    if (e.key === 'Escape') setDraft(null)
                  }}
                  placeholder="Add a comment"
                />
                <button
                  type="button"
                  className={'cmt-input__send' + (canSend ? ' is-active' : '')}
                  onClick={submitDraft}
                  disabled={!canSend}
                  aria-label="코멘트 등록"
                >
                  <SendArrow />
                </button>
              </div>
              {draftText.trim() && (() => {
                const it = classifyIntent(draftText)
                if (it.type === 'other') return null
                const L: Record<string, string> = { resize: '크기', move: '이동', delete: '삭제', restyle: '스타일', align: '정렬', spacing: '간격', text: '문구', interaction: '동작' }
                const mag = it.magnitude === 'up' ? ' ↑' : it.magnitude === 'down' ? ' ↓' : ''
                return (
                  <div className="cmt-input__intent">
                    의도 인식: {L[it.type] || it.type}{mag}{it.direction ? ` · ${it.direction}` : ''}{it.value ? ` · ${it.value}` : ''}{it.reference ? ' · 기준비교' : ''}
                  </div>
                )
              })()}
            </div>
          </div>
        )
      })()}

      {/* QA 세션 — 드래그로 옮길 수 있는 떠다니는 창 */}
      {qaOpen && (
        <div
          className={'cmt-qa' + (qaMin ? ' is-min' : '') + (topWin === 'qa' ? ' is-top' : '')}
          style={qaPos ? { left: qaPos.x, top: qaPos.y, right: 'auto' } : undefined}
          onMouseDown={() => setTopWin('qa')}
        >
          <div className="cmt-qa-head" onMouseDown={startQaDrag} title="드래그해서 이동">
            <span className="cmt-qa-title">QA desk</span>
            <div className="cmt-qa-head-actions">
              <button type="button" onClick={() => setQaMin((v) => !v)} aria-label={qaMin ? '펼치기' : '접기'}>
                <span className={qaMin ? 'cmt-qa-ico-restore' : 'cmt-qa-ico-min'} />
              </button>
              <button type="button" onClick={() => setQaOpen(false)} aria-label="닫기"><CloseIcon /></button>
            </div>
          </div>
          {/* 날짜 페이징 — 하루씩 넘김(많이 쌓여도 스크롤 안 함) */}
          {qaDates.length > 0 && (
            <div className="cmt-qa-dates">
              <button type="button" onClick={() => setQaDateIdx(Math.min(qaDates.length - 1, qaDateClamped + 1))} disabled={qaDateClamped >= qaDates.length - 1} title="이전 날짜">‹</button>
              <span className="cmt-qa-date-label">{fmtQaDate(qaDate)} <span className="cmt-qa-date-count">/ {visibleBatches.length}개</span></span>
              <button type="button" onClick={() => setQaDateIdx(Math.max(0, qaDateClamped - 1))} disabled={qaDateClamped <= 0} title="다음 날짜">›</button>
            </div>
          )}
          <div className="cmt-qa-list">
            {batches.length === 0 && (
              <p className="cmt-qa-empty">아직 QA desk 항목이 없습니다. 코멘트를 남기면 자동으로 개선 요청에 모입니다.</p>
            )}
            {visibleBatches.map((b) => (
              <div className={'cmt-qa-batch' + (openBatch === b.id ? ' is-open' : '')} key={b.id}>
                <button type="button" className="cmt-qa-batch-head" onClick={() => setOpenBatch(openBatch === b.id ? null : b.id)}>
                  <span className={'cmt-qa-status cmt-qa-status--' + b.status}>{b.status.replace('_', ' ').toUpperCase()}</span>
                  <span className="cmt-qa-batch-title">{b.title}</span>
                  <span className="cmt-qa-batch-count">{b.counts.verified}/{b.counts.total}</span>
                  <svg className={'cmt-qa-chev' + (openBatch === b.id ? ' is-open' : '')} width="10" height="10" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
                {openBatch === b.id && (
                  <div className="cmt-qa-batch-body">
                    {b.status === 'requested' && (
                      <p className="cmt-qa-pending-note">Claude 처리 대기 중 — 채팅에 “QA 처리해줘”라고 하면 자동 수정 시작</p>
                    )}
                    {b.status === 'processing' && <p className="cmt-qa-pending-note">Claude 작업 중…</p>}
                    {b.summary && <p className="cmt-qa-summary">{b.summary}</p>}
                    {(b.comments ?? []).map((c) => {
                      const files = c.fix_evidence?.changed_files ?? []
                      const rationale = c.fix_evidence?.rationale ?? ''
                      return (
                        <div
                          className={'cmt-qa-item is-clickable' + (hoverId === c.id ? ' is-hover' : '')}
                          key={c.id}
                          role="button"
                          tabIndex={0}
                          onClick={() => jumpTo(c)}
                          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); jumpTo(c) } }}
                          title="이 코멘트 위치로 이동"
                          onMouseEnter={() => setHoverId(c.id)}
                          onMouseLeave={() => setHoverId(null)}
                        >
                          <div className="cmt-qa-item-head">
                            <span className={'cmt-qa-dot cmt-qa-dot--' + c.status} />
                            <span className="cmt-qa-item-route">
                              <span className="cmt-qa-item-path">{c.route}</span> · {c.component_hint || c.anchor_tag}
                            </span>
                          </div>
                          <p className="cmt-qa-item-body">{c.body}</p>
                          {(files.length > 0 || rationale) && (
                            <div className="cmt-qa-evidence">
                              {files.length > 0 && <span className="cmt-qa-files">{files.join('+')}</span>}
                              {files.length > 0 && rationale ? ' - ' : null}
                              {rationale && <span>{rationale}</span>}
                            </div>
                          )}
                          {c.dev_note && <p className="cmt-qa-item-note">{c.dev_note}</p>}
                          {(c.status === 'addressed' || c.status === 'failed') && (
                            rejectId === c.id ? (
                              <div className="cmt-qa-reject" onClick={(e) => e.stopPropagation()}>
                                <textarea
                                  className="cmt-qa-reject-text"
                                  autoFocus
                                  rows={2}
                                  placeholder="반려 이유 — 어떻게 다시 해주길 원하는지 적어주세요"
                                  value={rejectText}
                                  onChange={(e) => setRejectText(e.target.value)}
                                  onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) verify(b.id, c.id, false, rejectReason ?? undefined, rejectText.trim() || undefined) }}
                                />
                                <div className="cmt-qa-reasons">
                                  {([['wrong_target', '잘못된 타깃'], ['wrong_size', '크기'], ['broke_layout', '레이아웃 깨짐'], ['not_enough', '부족'], ['too_much', '과함'], ['no_change', '그대로']] as const).map(([k, label]) => (
                                    <button key={k} type="button" className={'cmt-qa-reason' + (rejectReason === k ? ' is-sel' : '')} onClick={() => setRejectReason(rejectReason === k ? null : k)}>{label}</button>
                                  ))}
                                </div>
                                <div className="cmt-qa-reject-actions">
                                  <button type="button" className="cmt-qa-reject-cancel" onClick={() => { setRejectId(null); setRejectText(''); setRejectReason(null) }}>취소</button>
                                  <button type="button" className="cmt-qa-reject-confirm" onClick={() => verify(b.id, c.id, false, rejectReason ?? undefined, rejectText.trim() || undefined)}>반려</button>
                                </div>
                              </div>
                            ) : (
                              <div className="cmt-qa-verify">
                                <button type="button" className="cmt-qa-fail" onClick={(e) => { e.stopPropagation(); setRejectId(c.id); setRejectText(''); setRejectReason(null) }}>반려</button>
                                <button type="button" className="cmt-qa-pass" onClick={(e) => { e.stopPropagation(); verify(b.id, c.id, true) }}>통과</button>
                              </div>
                            )
                          )}
                          {c.status === 'needs_info' && (
                            <div className="cmt-qa-clarify" onClick={(e) => e.stopPropagation()}>
                              <p className="cmt-qa-clarify-q"><span className="cmt-qa-clarify-badge">❓ 답변 필요</span>{c.clarification}</p>
                              {answerId === c.id ? (
                                <div className="cmt-qa-answer">
                                  <textarea
                                    className="cmt-qa-answer-text"
                                    autoFocus
                                    rows={2}
                                    placeholder="답을 적어주세요 — 답하면 그 내용으로 구현이 재개됩니다"
                                    value={answerText}
                                    onChange={(e) => setAnswerText(e.target.value)}
                                    onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sendAnswer(c.id) }}
                                  />
                                  <div className="cmt-qa-answer-actions">
                                    <button type="button" className="cmt-qa-answer-cancel" onClick={() => { setAnswerId(null); setAnswerText('') }}>취소</button>
                                    <button type="button" className="cmt-qa-answer-send" onClick={() => sendAnswer(c.id)}>답변 보내기</button>
                                  </div>
                                </div>
                              ) : (
                                <button type="button" className="cmt-qa-answer-open" onClick={(e) => { e.stopPropagation(); setAnswerId(c.id); setAnswerText('') }}>답변하기</button>
                              )}
                            </div>
                          )}
                          {c.status === 'verified' && <span className="cmt-qa-verified">✓ 검증됨</span>}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 위치 못 찾은 코멘트(pending) — 모달/창 안이면 열라고 안내 */}
      {active && pending.length > 0 && (
        <div className="cmt-pending">
          <span className="cmt-pending-title">위치 못 찾음 {pending.length}</span>
          {pending.map((c) => {
            const inModal = /modal|dialog/i.test(
              (c.component_hint || '') + ' ' + (c.ancestor_hints || []).join(' '),
            )
            return (
              <div key={c.id} className="cmt-pending-row">
                <button type="button" className="cmt-pending-item" onClick={() => setOpenId(openId === c.id ? null : c.id)} title={c.body}>
                  {inModal && <span className="cmt-pending-modal">창/모달 안 — 열면 표시</span>}
                  <span className="cmt-pending-where">{c.component_hint || c.anchor_tag}</span>: {c.body.slice(0, 22)}
                </button>
                <button type="button" className="cmt-pending-reanchor" title="여기 다시 앵커" onClick={() => { setReanchorId(c.id); setOpenId(null) }}>📍재앵커</button>
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}
