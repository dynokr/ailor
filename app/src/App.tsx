import { NavLink, Route, Routes } from 'react-router-dom'
import Dashboard from './pages/Dashboard'
import Forms from './pages/Forms'
import Gallery from './pages/Gallery'
import AilorMount from './AilorMount'

const NAV = [
  { to: '/', label: '대시보드', icon: '▦', end: true },
  { to: '/forms', label: '폼·입력', icon: '✎', end: false },
  { to: '/gallery', label: '갤러리·장바구니', icon: '◫', end: false },
]

export default function App() {
  return (
    <div className="shell">
      {/* class="sidebar" — 위젯의 PASSTHROUGH라 코멘트 모드에서도 네비게이션 그대로 작동 */}
      <aside className="sidebar">
        <div className="sidebar__brand">
          <span className="sidebar__logo">◆</span>
          <span className="sidebar__name">Acme Console</span>
        </div>
        <nav className="sidebar__nav">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.end}
              className={({ isActive }) => 'sidebar__link' + (isActive ? ' is-active' : '')}
            >
              <span className="sidebar__link-icon">{n.icon}</span>
              {n.label}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar__foot">
          <div className="sidebar__user">
            <span className="sidebar__avatar">JU</span>
            <div>
              <div className="sidebar__user-name">정우</div>
              <div className="sidebar__user-role">Admin</div>
            </div>
          </div>
          <p className="sidebar__hint">우하단 💬 버튼 → 코멘트 모드</p>
        </div>
      </aside>

      <main className="content">
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/forms" element={<Forms />} />
          <Route path="/gallery" element={<Gallery />} />
        </Routes>
      </main>

      {/* Ailor QA 위젯 — 어디서든 상주 */}
      <AilorMount />
    </div>
  )
}
