#!/usr/bin/env bash
# A second Peril on the same Sprite for live checks: no iMessage, no wake-ups, its own state.
# It uses the real Kiro login and the real Composio connection, so it acts on the connected
# Google account. Drive it with `say`; it prints what Peril would have texted.
#   lab.sh start | say "<text>" | tick | audit [n] | log [n] | stop
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
MAIN="${PERIL_DATA_DIR:-$HOME/.peril}"
LAB="${PERIL_LAB_DIR:-$HOME/.peril-lab}"
PORT="${PERIL_LAB_PORT:-18080}"
export PATH="$HOME/.bun/bin:$HOME/.local/bin:$(npm prefix -g 2>/dev/null)/bin:$PATH"

start() {
  mkdir -p "$LAB/secrets" "$LAB/workspace/.kiro/steering" "$LAB/workspace/.kiro/skills"
  cp "$REPO"/steering/*.md "$LAB/workspace/.kiro/steering/"
  rm -rf "$LAB/workspace/.kiro/skills" && cp -R "$REPO/skills" "$LAB/workspace/.kiro/skills"
  grep -vE '^(PERIL_PHOTON_PROJECT_ID|PERIL_CRONJOB_GATEWAY|PERIL_PUBLIC_URL)=' "$MAIN/peril.env" >"$LAB/peril.env"
  stop >/dev/null 2>&1 || true
  cd "$REPO"
  PERIL_DATA_DIR="$LAB" PERIL_WORKSPACE="$LAB/workspace" PORT="$PORT" PERIL_SPRITE_SOCKET="" \
    nohup bun --env-file="$LAB/peril.env" packages/server/src/main.ts >"$LAB/lab.log" 2>&1 &
  echo $! >"$LAB/lab.pid"
  for _ in $(seq 1 30); do
    grep -q "peril: listening" "$LAB/lab.log" 2>/dev/null && { echo "lab listening on :$PORT, MCP and /dev/say on :$((PORT + 1))"; return; }
    sleep 1
  done
  echo "lab did not start; last log lines:" && tail -20 "$LAB/lab.log" && return 1
}

say() {
  curl -s -m 300 -XPOST "http://127.0.0.1:$((PORT + 1))/dev/say" -H 'content-type: application/json' \
    -d "$(TEXT="$1" python3 -c 'import json,os; print(json.dumps({"text": os.environ["TEXT"]}))')" |
    python3 -c 'import json,sys; [print("peril>", t) for t in json.load(sys.stdin).get("sent", [])]'
}

stop() {
  [ -f "$LAB/lab.pid" ] && kill "$(cat "$LAB/lab.pid")" 2>/dev/null || true
  rm -f "$LAB/lab.pid"
}

case "${1:-}" in
  start) start ;;
  say) say "${2:?text}" ;;
  tick) curl -s -m 300 -XPOST "http://127.0.0.1:$((PORT + 1))/dev/tick"; echo ;;
  audit) tail -n "${2:-20}" "$LAB/audit.jsonl" ;;
  log) tail -n "${2:-40}" "$LAB/lab.log" ;;
  stop) stop ;;
  *) echo "usage: lab.sh start | say \"<text>\" | tick | audit [n] | log [n] | stop" >&2; exit 2 ;;
esac
