import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath, URL } from 'node:url'

// 데모 호스트 — 위젯(../widget)을 별도 빌드 없이 직접 import.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@widget': fileURLToPath(new URL('../widget', import.meta.url)),
      // 위젯이 app/ 밖이라 위젯의 bare import를 app/node_modules로 해결
      html2canvas: fileURLToPath(new URL('./node_modules/html2canvas', import.meta.url)),
    },
  },
  optimizeDeps: { include: ['html2canvas'] },
  server: {
    port: 5173,
    // 프로젝트 루트(app/) 밖의 ../widget 소스를 dev 서버가 읽도록 허용
    fs: { allow: ['..'] },
  },
})
