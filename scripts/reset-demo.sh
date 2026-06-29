#!/usr/bin/env bash
# 데모 3페이지를 개선 전(baseline)으로 되돌리고 lane CSS 를 비운다.
# 코멘트/배치 DB 는 건드리지 않는다(상태 보존). 코멘트까지 비우려면 --comments 옵션.
#   ./scripts/reset-demo.sh            # 코드만 baseline 으로
#   ./scripts/reset-demo.sh --comments # + 코멘트/배치 전부 삭제(빈 큐로 시작)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PAGES="$ROOT/app/src/pages"
BASE="$ROOT/.demo-baseline/pages"

for f in Dashboard Gallery Forms; do
  cp "$BASE/$f.tsx" "$PAGES/$f.tsx"
  printf "/* %s lane styles — Ailor 코멘트 개선분. styles.css 건드리지 말 것. */\n" "$f" > "$PAGES/$f.lane.css"
  # baseline 에는 lane.css import 가 없으니 다시 끼워준다(있으면 그대로).
  grep -q "./$f.lane.css" "$PAGES/$f.tsx" || \
    sed -i '' "1a\\
import './$f.lane.css'
" "$PAGES/$f.tsx"
done
echo "▶ 데모 페이지 baseline 복원 + lane CSS 비움."

if [ "${1:-}" = "--comments" ]; then
  DB="$ROOT/server/ailor.db"
  if [ -f "$DB" ]; then
    "$ROOT/server/.venv/bin/python" - "$DB" <<'PY'
import sqlite3, sys
db = sys.argv[1]
c = sqlite3.connect(db)
for t in ("dev_comments", "qa_batches"):
    try: c.execute(f"DELETE FROM {t}")
    except Exception as e: print(f"  ({t}: {e})")
c.commit()
print("▶ 코멘트/배치 DB 비움.")
PY
  fi
fi
