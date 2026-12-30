#!/usr/bin/env bash
# Runs H2G2 inside Cmux (npm run cmux): the server in this terminal, the notebooks in a Cmux browser beside it. Cmux only
# answers programs started from its own terminals, so lessons from a book open in Cmux need H2G2 to be started here.
#   scripts/cmux.sh              open the notebooks
#   scripts/cmux.sh https://…    open that book next to them too
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CMUX="${H2G2_CMUX:-${CMUX_BUNDLED_CLI_PATH:-cmux}}"
export PORT="${PORT:-4242}"
BOOK="${1:-}"

case "$BOOK" in ''|https://*) ;; *) echo "usage: scripts/cmux.sh [https://address-of-a-free-book]" >&2; exit 2 ;; esac
command -v "$CMUX" >/dev/null 2>&1 || { echo "Cmux was not found. Install it from https://cmux.com and run this in one of its terminals." >&2; exit 1; }
"$CMUX" ping >/dev/null 2>&1 || { echo "Cmux did not answer. Run this in a terminal inside Cmux." >&2; exit 1; }

open_pane() {
  "$CMUX" new-pane --type browser --direction right --focus false --url "$1" >/dev/null || echo "Cmux could not open $1: open it in a Cmux browser yourself." >&2
}
open_panes() {
  for _ in $(seq 60); do
    if curl -fs -o /dev/null "http://127.0.0.1:$PORT/"; then
      open_pane "http://127.0.0.1:$PORT/"
      [ -z "$BOOK" ] || open_pane "$BOOK"
      return
    fi
    sleep 0.5
  done
}
open_panes &
exec node "$ROOT/framework/server/index.mjs"
