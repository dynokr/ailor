import { useRef, useState } from 'react'
import './Dashboard.lane.css'

const STATS = [
  { key: 'rev', label: '월 매출', value: '₩42.8M', delta: '+12.4%', up: true },
  { key: 'users', label: '활성 사용자', value: '8,932', delta: '+3.1%', up: true },
  { key: 'churn', label: '이탈률', value: '2.4%', delta: '-0.6%', up: false },
  { key: 'nps', label: 'NPS', value: '61', delta: '+5', up: true },
]

const BARS = [40, 65, 52, 78, 90, 61, 73, 84, 55, 96, 70, 88]
const TABS = ['개요', '트래픽', '전환', '코호트'] as const
const RANGES = ['7일', '30일', '90일'] as const

type Notice = { id: number; text: string; tone: 'info' | 'warn' | 'ok' }

export default function Dashboard() {
  const [tab, setTab] = useState<(typeof TABS)[number]>('개요')
  const [range, setRange] = useState<(typeof RANGES)[number]>('30일')
  const [live, setLive] = useState(true)
  const [compact, setCompact] = useState(false)
  const [reportModalOpen, setReportModalOpen] = useState(false)
  const reportBtnRef = useRef<HTMLButtonElement>(null)
  const [notices, setNotices] = useState<Notice[]>([
    { id: 1, text: '결제 게이트웨이 응답 지연 감지', tone: 'warn' },
    { id: 2, text: '신규 가입 +218 (어제 대비)', tone: 'ok' },
    { id: 3, text: '주간 리포트가 준비되었습니다', tone: 'info' },
  ])

  return (
    <div className="page dashboard">
      <header className="page__head">
        <div>
          <h1 className="page__title">대시보드</h1>
          <p className="page__subtitle">실시간 지표 한눈에 보기</p>
        </div>
        <div className="page__head-actions">
          <div className="segmented">
            <span
              className="segmented__slider"
              style={{
                width: `calc((100% - 6px) / ${RANGES.length})`,
                transform: `translateX(${RANGES.indexOf(range) * 100}%)`,
              }}
            />
            {RANGES.map((r) => (
              <button
                key={r}
                type="button"
                className={'segmented__btn' + (range === r ? ' is-active' : '')}
                onClick={() => setRange(r)}
              >
                {r}
              </button>
            ))}
          </div>
          <button type="button" className="btn btn--ghost" onClick={() => setCompact((v) => !v)}>
            {compact ? '넓게' : '컴팩트'}
          </button>
          <button
            ref={reportBtnRef}
            type="button"
            className="btn btn--primary"
            onClick={() => setReportModalOpen(true)}
          >＋ 리포트 생성</button>
        </div>
      </header>

      {reportModalOpen && (
        <dialog
          open
          className="report-modal"
          aria-modal="true"
          onClick={(e) => { if (e.target === e.currentTarget) { setReportModalOpen(false); reportBtnRef.current?.focus() } }}
        >
          <div className="report-modal__box">
            <div className="report-modal__head">
              <h2 className="report-modal__title">리포트 생성</h2>
              <button
                type="button"
                className="report-modal__close"
                aria-label="닫기"
                onClick={() => { setReportModalOpen(false); reportBtnRef.current?.focus() }}
              >✕</button>
            </div>
            <p className="report-modal__body">리포트 범위: 최근 {range} · {tab} 데이터를 포함합니다.</p>
            <div className="report-modal__foot">
              <button type="button" className="btn btn--primary" onClick={() => { setReportModalOpen(false); reportBtnRef.current?.focus() }}>생성</button>
              <button type="button" className="btn btn--ghost" onClick={() => { setReportModalOpen(false); reportBtnRef.current?.focus() }}>취소</button>
            </div>
          </div>
        </dialog>
      )}

      <section className={'stat-grid' + (compact ? ' is-compact' : '')}>
        {STATS.map((s) => (
          <article key={s.key} className="stat-card">
            <span className="stat-card__label">{s.label}</span>
            <strong className="stat-card__value">{s.value}</strong>
            <span className={'stat-card__delta' + (s.up ? ' is-up' : ' is-down')}>
              {s.up ? '▲' : '▼'} {s.delta}
            </span>
          </article>
        ))}
      </section>

      <div className="dashboard__cols">
        <section className="panel chart-panel">
          <div className="panel__head">
            <div className="tabs">
              {TABS.map((t) => (
                <button
                  key={t}
                  type="button"
                  className={'tabs__tab' + (tab === t ? ' is-active' : '')}
                  onClick={() => setTab(t)}
                >
                  {t}
                </button>
              ))}
            </div>
            <label className="switch">
              <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
              <span className="switch__track"><span className="switch__thumb" /></span>
              <span className="switch__label">{live ? '실시간' : '일시정지'}</span>
            </label>
          </div>
          <div className="chart">
            {BARS.map((h, i) => (
              <div key={i} className="chart__bar" style={{ height: `${h}%` }} title={`${h}%`}>
                <span className="chart__bar-tip">{h}</span>
              </div>
            ))}
          </div>
          <p className="chart__caption">{tab} · 최근 {range} {live ? '(실시간 갱신 중)' : ''}</p>
        </section>

        <section className="panel notice-panel">
          <div className="panel__head">
            <h2 className="panel__title">알림</h2>
            <button type="button" className="btn btn--text" onClick={() => setNotices([])}>모두 지우기</button>
          </div>
          <ul className="notice-list">
            {notices.length === 0 && <li className="notice-list__empty">새 알림이 없습니다 🎉</li>}
            {notices.map((n) => (
              <li key={n.id} className={'notice notice--' + n.tone}>
                <span className="notice__dot" />
                <span className="notice__text">{n.text}</span>
                <button
                  type="button"
                  className="notice__close"
                  aria-label="알림 닫기"
                  onClick={() => setNotices((prev) => prev.filter((x) => x.id !== n.id))}
                >
                  ✕
                </button>
              </li>
            ))}
          </ul>
          <div className="notice-panel__foot">
            <button type="button" className="btn btn--secondary btn--block">설정에서 알림 관리</button>
          </div>
        </section>
      </div>
    </div>
  )
}
