#!/usr/bin/env bash
# Ailor 개발 환경 — 백엔드(:8400) + 데모 호스트(:5173)를 한 번에 띄운다.
#   ./scripts/dev.sh
# 최초 1회는 의존성 자동 설치(파이썬 venv + npm). Ctrl-C 로 둘 다 종료.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# ── 백엔드 준비 ──
# .venv/.deps-ready = 의존성+playwright 브라우저까지 끝났다는 표식.
# 없으면(최초이거나 requirements 갱신 후) 한 번 설치하고 표식을 남긴다.
cd "$ROOT/server"
if [ ! -d .venv ]; then
  echo "▶ 파이썬 venv 생성…"
  python3 -m venv .venv
fi
if [ ! -f .venv/.deps-ready ]; then
  echo "▶ 파이썬 의존성 설치(+playwright chromium)…"
  ./.venv/bin/pip install -q -r requirements.txt
  ./.venv/bin/playwright install chromium     # 배치 Verifier/self-check 재캡처용 헤드리스 브라우저
  touch .venv/.deps-ready
fi

# ── 프론트 준비 ──
cd "$ROOT/app"
if [ ! -d node_modules ]; then
  echo "▶ npm 의존성 설치…"
  npm install
fi

# ── 동시 실행 ──
cd "$ROOT"
echo "▶ 백엔드 http://127.0.0.1:8400  ·  데모 http://localhost:5173"
trap 'kill 0' EXIT INT TERM
( cd "$ROOT/server" && ./.venv/bin/uvicorn app:app --reload --port 8400 ) &
( cd "$ROOT/app" && npm run dev ) &
wait
