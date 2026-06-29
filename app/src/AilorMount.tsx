import { useLocation, useNavigate } from 'react-router-dom'
import CommentLayer from '@widget/CommentLayer'

// 위젯을 호스트 라우터에 연결 — route/onNavigate 주입으로 완전 통합.
// (apiBase/project 만 바꾸면 어느 백엔드/프로젝트로든 붙음)
export default function AilorMount() {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  return (
    <CommentLayer
      apiBase="http://127.0.0.1:8400"
      project="demo"
      route={pathname}
      onNavigate={(to) => navigate(to)}
      profileSrc="/profile.png"
    />
  )
}
