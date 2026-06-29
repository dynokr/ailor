import { useMemo, useRef, useState } from 'react'
import './Gallery.lane.css'

// path_samples in [along, perp] chord-normalized coordinates
const FLY_SAMPLES: [number, number][] = [
  [0.0,   0.0  ],
  [0.167, -0.197],
  [0.426, -0.248],
  [0.533, -0.054],
  [0.392, -0.068],
  [0.576, -0.222],
  [0.794, -0.191],
  [0.973, -0.139],
  [1.002, -0.003],
]

const FLY_DURATION = 680 // ms

function flyCardToCart(
  cardEl: HTMLElement,
  cartEl: HTMLElement,
) {
  const srcRect = cardEl.getBoundingClientRect()
  const dstRect = cartEl.getBoundingClientRect()

  // source center
  const sx = srcRect.left + srcRect.width / 2
  const sy = srcRect.top + srcRect.height / 2
  // destination center
  const dx = dstRect.left + dstRect.width / 2
  const dy = dstRect.top + dstRect.height / 2

  // chord vector V = destination - source
  const Vx = dx - sx
  const Vy = dy - sy
  // rot90(vx, vy) = (-vy, vx)
  const R90x = -Vy
  const R90y = Vx

  // Build keyframes from samples
  // P(t) = source + along·V + perp·rot90(V)
  const keyframes: Keyframe[] = FLY_SAMPLES.map(([along, perp], i) => {
    const offsetX = along * Vx + perp * R90x
    const offsetY = along * Vy + perp * R90y
    const progress = i / (FLY_SAMPLES.length - 1)
    const scale = 1 - progress * 1  // 1 → 0
    const opacity = 1 - progress * 1 // 1 → 0
    return {
      offset: progress,
      transform: `translate(${offsetX}px, ${offsetY}px) scale(${scale})`,
      opacity: String(opacity),
    }
  })

  // Force last keyframe to exactly destination with scale=0, opacity=0
  keyframes[keyframes.length - 1] = {
    offset: 1,
    transform: `translate(${Vx}px, ${Vy}px) scale(0)`,
    opacity: '0',
  }

  // Clone the card
  const clone = cardEl.cloneNode(true) as HTMLElement
  clone.style.cssText = `
    position: fixed;
    left: ${sx - srcRect.width / 2}px;
    top: ${sy - srcRect.height / 2}px;
    width: ${srcRect.width}px;
    height: ${srcRect.height}px;
    margin: 0;
    pointer-events: none;
    z-index: 9999;
    transform-origin: center center;
  `
  clone.classList.add('fly-clone')
  document.body.appendChild(clone)

  const anim = clone.animate(keyframes, {
    duration: FLY_DURATION,
    easing: 'ease-in-out',
    fill: 'forwards',
  })

  // Guaranteed cleanup
  const cleanup = () => {
    clone.remove()
  }
  anim.onfinish = cleanup
  setTimeout(cleanup, FLY_DURATION + 400)
}

type Product = { id: number; name: string; cat: string; price: number; emoji: string; tag?: string }

const PRODUCTS: Product[] = [
  { id: 1, name: '에어로 헤드폰', cat: '오디오', price: 189000, emoji: '🎧', tag: 'NEW' },
  { id: 2, name: '미니 스피커', cat: '오디오', price: 79000, emoji: '🔊' },
  { id: 3, name: '메카 키보드', cat: '주변기기', price: 149000, emoji: '⌨️', tag: 'HOT' },
  { id: 4, name: '버티컬 마우스', cat: '주변기기', price: 59000, emoji: '🖱️' },
  { id: 5, name: '4K 웹캠', cat: '영상', price: 129000, emoji: '📷' },
  { id: 6, name: '링 라이트', cat: '영상', price: 45000, emoji: '💡' },
  { id: 7, name: '스마트 워치', cat: '웨어러블', price: 269000, emoji: '⌚', tag: 'NEW' },
  { id: 8, name: '피트니스 밴드', cat: '웨어러블', price: 69000, emoji: '📿' },
]

const CATS = ['전체', '오디오', '주변기기', '영상', '웨어러블']
const SORTS = [['pop', '인기순'], ['low', '가격 낮은순'], ['high', '가격 높은순']] as const

const won = (n: number) => '₩' + n.toLocaleString('ko-KR')

export default function Gallery() {
  const [cat, setCat] = useState('전체')
  const [sort, setSort] = useState<(typeof SORTS)[number][0]>('pop')
  const [liked, setLiked] = useState<Set<number>>(new Set([1]))
  const [cart, setCart] = useState<Record<number, number>>({})
  const [drawer, setDrawer] = useState(false)
  const cartBtnRef = useRef<HTMLButtonElement>(null)

  const list = useMemo(() => {
    let l = PRODUCTS.filter((p) => cat === '전체' || p.cat === cat)
    if (sort === 'low') l = [...l].sort((a, b) => a.price - b.price)
    if (sort === 'high') l = [...l].sort((a, b) => b.price - a.price)
    return l
  }, [cat, sort])

  const cartCount = Object.values(cart).reduce((a, b) => a + b, 0)
  const cartTotal = Object.entries(cart).reduce(
    (sum, [id, qty]) => sum + (PRODUCTS.find((p) => p.id === Number(id))?.price ?? 0) * qty,
    0,
  )

  const add = (id: number) => setCart((c) => ({ ...c, [id]: (c[id] ?? 0) + 1 }))
  const dec = (id: number) =>
    setCart((c) => {
      const next = (c[id] ?? 0) - 1
      const { [id]: _drop, ...rest } = c
      return next <= 0 ? rest : { ...c, [id]: next }
    })
  const toggleLike = (id: number) =>
    setLiked((s) => {
      const n = new Set(s)
      n.has(id) ? n.delete(id) : n.add(id)
      return n
    })

  return (
    <div className="page gallery">
      <header className="page__head">
        <div>
          <h1 className="page__title">스토어</h1>
          <p className="page__subtitle">{list.length}개 상품</p>
        </div>
        <div className="page__head-actions">
          <select className="select" value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
            {SORTS.map(([v, l]) => (
              <option key={v} value={v}>{l}</option>
            ))}
          </select>
          <button ref={cartBtnRef} type="button" className="btn btn--primary cart-btn" onClick={() => setDrawer(true)}>
            🛒 장바구니
            {cartCount > 0 && <span className="cart-btn__badge">{cartCount}</span>}
          </button>
        </div>
      </header>

      <div className="filter-bar">
        {CATS.map((c) => (
          <button
            key={c}
            type="button"
            className={'filter-chip' + (cat === c ? ' is-active' : '')}
            onClick={() => setCat(c)}
          >
            {c}
          </button>
        ))}
      </div>

      <section className="product-grid" key={cat + sort}>
        {list.map((p) => (
          <article key={p.id} className="product-card">
            <button
              type="button"
              className={'product-card__like' + (liked.has(p.id) ? ' is-liked' : '')}
              aria-label="찜하기"
              onClick={() => toggleLike(p.id)}
            >
              {liked.has(p.id) ? '♥' : '♡'}
            </button>
            <div className="product-card__media">
              <span className="product-card__emoji">{p.emoji}</span>
              {p.tag && <span className={'product-card__tag product-card__tag--' + p.tag.toLowerCase()}>{p.tag}</span>}
            </div>
            <div className="product-card__body">
              <span className="product-card__cat">{p.cat}</span>
              <h3 className="product-card__name">{p.name}</h3>
              <strong className="product-card__price">{won(p.price)}</strong>
            </div>
            {cart[p.id] ? (
              <div className="product-card__stepper stepper">
                <button type="button" className="stepper__btn" onClick={() => dec(p.id)}>−</button>
                <span className="stepper__value">{cart[p.id]}</span>
                <button type="button" className="stepper__btn" onClick={() => add(p.id)}>＋</button>
              </div>
            ) : (
              <button
                type="button"
                className="product-card__buy btn btn--secondary btn--block"
                onClick={(e) => {
                  add(p.id)
                  const card = (e.currentTarget as HTMLElement).closest('article.product-card') as HTMLElement | null
                  if (card && cartBtnRef.current) {
                    flyCardToCart(card, cartBtnRef.current)
                  }
                }}
              >
                담기
              </button>
            )}
          </article>
        ))}
      </section>

      {drawer && (
        <div className="drawer-overlay" onClick={() => setDrawer(false)}>
          <aside className="drawer" onClick={(e) => e.stopPropagation()}>
            <div className="drawer__head">
              <h2 className="drawer__title">장바구니 ({cartCount})</h2>
              <button type="button" className="drawer__close" aria-label="닫기" onClick={() => setDrawer(false)}>✕</button>
            </div>
            <div className="drawer__body">
              {cartCount === 0 && <p className="drawer__empty">장바구니가 비어 있습니다</p>}
              {Object.entries(cart).map(([id, qty]) => {
                const p = PRODUCTS.find((x) => x.id === Number(id))!
                return (
                  <div key={id} className="cart-row">
                    <span className="cart-row__emoji">{p.emoji}</span>
                    <div className="cart-row__info">
                      <span className="cart-row__name">{p.name}</span>
                      <span className="cart-row__price">{won(p.price)}</span>
                    </div>
                    <div className="cart-row__stepper stepper">
                      <button type="button" className="stepper__btn" onClick={() => dec(p.id)}>−</button>
                      <span className="stepper__value">{qty}</span>
                      <button type="button" className="stepper__btn" onClick={() => add(p.id)}>＋</button>
                    </div>
                  </div>
                )
              })}
            </div>
            <div className="drawer__foot">
              <div className="drawer__total">
                <span>합계</span>
                <strong>{won(cartTotal)}</strong>
              </div>
              <button type="button" className="btn btn--primary btn--block" disabled={cartCount === 0}>
                결제하기
              </button>
            </div>
          </aside>
        </div>
      )}
    </div>
  )
}
