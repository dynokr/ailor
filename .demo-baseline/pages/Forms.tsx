import { useState } from 'react'

type Plan = 'free' | 'pro' | 'team'

export default function Forms() {
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [plan, setPlan] = useState<Plan>('pro')
  const [seats, setSeats] = useState(3)
  const [budget, setBudget] = useState(50)
  const [tags, setTags] = useState<string[]>(['디자인'])
  const [agree, setAgree] = useState(false)
  const [billing, setBilling] = useState('monthly')
  const [modal, setModal] = useState(false)
  const [toast, setToast] = useState<string | null>(null)

  const emailValid = email === '' || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)
  const canSubmit = name.trim() !== '' && emailValid && email !== '' && agree

  const toggleTag = (t: string) =>
    setTags((prev) => (prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t]))

  const submit = () => {
    if (!canSubmit) return
    setModal(true)
  }

  const confirm = () => {
    setModal(false)
    setToast('워크스페이스가 생성되었습니다 ✓')
    setTimeout(() => setToast(null), 2600)
  }

  return (
    <div className="page forms">
      <header className="page__head">
        <div>
          <h1 className="page__title">워크스페이스 만들기</h1>
          <p className="page__subtitle">팀 정보를 입력하고 플랜을 선택하세요</p>
        </div>
      </header>

      <div className="forms__cols">
        <form className="panel form-card" onSubmit={(e) => { e.preventDefault(); submit() }}>
          <div className="field">
            <label className="field__label" htmlFor="ws-name">워크스페이스 이름</label>
            <input
              id="ws-name"
              className="field__input"
              placeholder="예: Acme 디자인팀"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="field">
            <label className="field__label" htmlFor="ws-email">관리자 이메일</label>
            <input
              id="ws-email"
              className={'field__input' + (!emailValid ? ' is-error' : '')}
              placeholder="you@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            {!emailValid && <span className="field__error">이메일 형식이 올바르지 않습니다</span>}
          </div>

          <div className="field">
            <span className="field__label">플랜</span>
            <div className="radio-cards">
              {(['free', 'pro', 'team'] as Plan[]).map((p) => (
                <button
                  key={p}
                  type="button"
                  className={'radio-card radio-card--' + p + (plan === p ? ' is-selected' : '')}
                  onClick={() => setPlan(p)}
                >
                  <span className="radio-card__name">{p.toUpperCase()}</span>
                  <span className="radio-card__price">
                    {p === 'free' ? '₩0' : p === 'pro' ? '₩12,000' : '₩29,000'}
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="field">
            <label className="field__label" htmlFor="ws-seats">시트 수 — {seats}명</label>
            <div className="stepper">
              <button type="button" className="stepper__btn" onClick={() => setSeats((s) => Math.max(1, s - 1))}>−</button>
              <input
                id="ws-seats"
                className="stepper__value"
                type="number"
                min={1}
                value={seats}
                onChange={(e) => setSeats(Math.max(1, Number(e.target.value) || 1))}
              />
              <button type="button" className="stepper__btn" onClick={() => setSeats((s) => s + 1)}>＋</button>
            </div>
          </div>

          <div className="field">
            <label className="field__label" htmlFor="ws-budget">월 예산 한도 — ₩{budget}만</label>
            <div className="range-wrap">
              <div className="range-wrap__track">
                <div className="range-wrap__fill" style={{ width: `${(budget / 200) * 100}%` }} />
              </div>
              <input
                id="ws-budget"
                className="field__range"
                type="range"
                min={0}
                max={200}
                step={10}
                value={budget}
                onChange={(e) => setBudget(Number(e.target.value))}
              />
            </div>
          </div>

          <div className="field">
            <span className="field__label">관심 분야</span>
            <div className="chips">
              {['디자인', '엔지니어링', '마케팅', '데이터', '운영'].map((t) => (
                <button
                  key={t}
                  type="button"
                  className={'chip' + (tags.includes(t) ? ' is-on' : '')}
                  onClick={() => toggleTag(t)}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>

          <div className="field">
            <span className="field__label">결제 주기</span>
            <div className="radio-row">
              {[['monthly', '월간'], ['yearly', '연간 (2개월 무료)']].map(([v, l]) => (
                <label key={v} className="radio">
                  <input type="radio" name="billing" checked={billing === v} onChange={() => setBilling(v)} />
                  <span className="radio__mark" /> {l}
                </label>
              ))}
            </div>
          </div>

          <label className="checkbox">
            <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
            <span className="checkbox__mark" />
            <span>이용약관 및 개인정보 처리방침에 동의합니다</span>
          </label>

          <div className="form-card__actions">
            <button type="button" className="btn btn--ghost">초기화</button>
            <button type="submit" className="btn btn--primary" disabled={!canSubmit}>워크스페이스 생성</button>
          </div>
        </form>

        <aside className="panel summary-card">
          <h2 className="summary-card__title">요약</h2>
          <dl className="summary-card__list">
            <div className="summary-card__row"><dt>이름</dt><dd>{name || '—'}</dd></div>
            <div className="summary-card__row"><dt>플랜</dt><dd>{plan.toUpperCase()}</dd></div>
            <div className="summary-card__row"><dt>시트</dt><dd>{seats}명</dd></div>
            <div className="summary-card__row"><dt>예산</dt><dd>₩{budget}만 / 월</dd></div>
            <div className="summary-card__row"><dt>주기</dt><dd>{billing === 'monthly' ? '월간' : '연간'}</dd></div>
            <div className="summary-card__row"><dt>분야</dt><dd>{tags.join(', ') || '—'}</dd></div>
          </dl>
          <div className="summary-card__total">
            <span>예상 월 청구액</span>
            <strong>₩{(plan === 'free' ? 0 : plan === 'pro' ? 12000 : 29000) * seats / 10000}만</strong>
          </div>
        </aside>
      </div>

      {modal && (
        <div className="modal-overlay" onClick={() => setModal(false)}>
          <div className="modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <h3 className="modal__title">생성 확인</h3>
            <p className="modal__body">
              <strong>{name}</strong> 워크스페이스를 {plan.toUpperCase()} 플랜 · {seats}시트로 생성할까요?
            </p>
            <div className="modal__actions">
              <button type="button" className="btn btn--ghost" onClick={() => setModal(false)}>취소</button>
              <button type="button" className="btn btn--primary" onClick={confirm}>확인하고 생성</button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}
