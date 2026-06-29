// Ailor 모션 헬퍼 — QA 수정 시 에이전트가 '창작' 대신 그대로 호출한다.
// 효과 요소는 data-ailor-ticket="N" 마커를 달아 렌더-프로브가 결정적으로 찾게 한다.
type Pt = { x: number; y: number }
function centerOf(el: Element): Pt {
  const r = el.getBoundingClientRect()
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
}

/**
 * 빨간펜이 그린 '곡선 경로'를 그대로 따라 이동(직선/generic pop 금지).
 * samples = [[along, perp], …] (chord 정규화: along=현 진행 0~1, perp=현 수직 편차 비율).
 * 엔진 export가 주는 samples를 그대로 넘기면 그림 곡선이 재현된다.
 */
export function followPath(
  emoji: string,
  fromEl: Element | null,
  toEl: Element | null,
  samples: Array<[number, number]>,
  ticket?: number,
): void {
  if (!fromEl || !toEl || !samples?.length) return
  const from = centerOf(fromEl), to = centerOf(toEl)
  const dx = to.x - from.x, dy = to.y - from.y, L = Math.hypot(dx, dy) || 1
  const nx = -dy / L, ny = dx / L // 현의 법선(perp 방향)
  const pts = samples.map(([al, pe]) => ({ x: from.x + dx * al + nx * pe * L, y: from.y + dy * al + ny * pe * L }))
  const N = pts.length
  const frames = pts.map((p, idx) => {
    const t = idx / (N - 1)
    return {
      transform: `translate(${p.x}px, ${p.y}px) translate(-50%, -50%) scale(${1 - 0.7 * t})`,
      opacity: String(t < 0.85 ? 1 : Math.max(0, 1 - (t - 0.85) / 0.15)),
    }
  })
  const fl = document.createElement('span')
  fl.textContent = emoji
  if (ticket != null) fl.setAttribute('data-ailor-ticket', String(ticket))
  fl.style.cssText = 'position:fixed;left:0;top:0;z-index:200;font-size:32px;pointer-events:none;will-change:transform,opacity'
  document.body.appendChild(fl)
  const a = fl.animate(frames, { duration: 800, easing: 'ease-in-out' })
  const done = () => fl.remove()
  a.onfinish = done
  a.oncancel = done
}

/** 작은 사본 이모지가 위로 떠올라 사라짐(장바구니로 가지 않음 — 그냥 상승+페이드). */
export function floatUp(emoji: string, fromEl: Element | null, ticket?: number): void {
  if (!fromEl) return
  const c = centerOf(fromEl)
  const fl = document.createElement('span')
  fl.textContent = emoji
  if (ticket != null) fl.setAttribute('data-ailor-ticket', String(ticket))
  fl.style.cssText = `position:fixed;left:${c.x}px;top:${c.y}px;z-index:200;font-size:24px;pointer-events:none;will-change:transform,opacity`
  document.body.appendChild(fl)
  const a = fl.animate(
    [
      { transform: 'translate(-50%, -50%) scale(0.5)', opacity: 0 },
      { transform: 'translate(-50%, -120%) scale(0.8)', opacity: 1, offset: 0.25 },
      { transform: 'translate(-50%, -360%) scale(1)', opacity: 0 },
    ],
    { duration: 720, easing: 'cubic-bezier(0.3, 0, 0.4, 1)' },
  )
  const done = () => fl.remove()
  a.onfinish = done
  a.oncancel = done
}
