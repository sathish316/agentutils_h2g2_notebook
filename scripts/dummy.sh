#!/usr/bin/env bash
# Runs H2G2 on fake notebooks with the AgentApps framework's offline "dummy" agent.
#   scripts/dummy.sh          start the server (npm run dummy); PORT defaults to 14242
#   scripts/dummy.sh reset    delete the copy; the next run starts from dummy-data/ again
# dummy-data/notebooks is copied to .dummy/notebooks on first run (gitignored), and settings go to
# .dummy/h2g2/settings.json, so your real notebooks/ and .h2g2/ are not touched.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
D="$ROOT/.dummy"

if [ "${1:-}" = reset ]; then rm -rf "$D"; echo "dummy data removed"; exit 0; fi

[ -f "$ROOT/agentapps_framework/acp_framework/ts/package.json" ] || git -C "$ROOT" submodule update --init agentapps_framework
if [ ! -d "$D/notebooks" ]; then
  mkdir -p "$D/h2g2"
  cp -R "$ROOT/dummy-data/notebooks" "$D/notebooks"
fi
# Rewritten each run so the agent paths follow this checkout.
node -e '
const [file, node, script, rules] = process.argv.slice(1);
const fs = require("node:fs");
let s = {}; try { s = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
s.defaultAgent ??= "dummy";
s.permissionMode ??= "auto";
s.agents = { ...s.agents, dummy: { name: "Dummy (offline)", command: node, args: [script], env: { DUMMY_ACP_SCRIPT: rules } } };
fs.writeFileSync(file, JSON.stringify(s, null, 2) + "\n");
' "$D/h2g2/settings.json" "$(command -v node)" "$ROOT/agentapps_framework/acp_framework/ts/dummy/dummy-agent.ts" "$ROOT/dummy-data/dummy-agent.json"

# A fake `cmux` with a made-up free book open, so "Lesson from a free book" can be tried anywhere.
export H2G2_CMUX="$ROOT/dummy-data/cmux/fake-cmux.mjs" FAKE_CMUX_BASE="http://127.0.0.1:${PORT:-14242}" H2G2_LOCAL_BOOKS=1
export H2G2_NOTEBOOKS_DIR="$D/notebooks" H2G2_DIR="$D/h2g2" PORT="${PORT:-14242}"
# Its own Launchpad card, "H2G2 (dummy)", whose Start runs this script again.
export LAUNCHPAD_ID_SUFFIX=-dummy LAUNCHPAD_NAME_SUFFIX=" (dummy)" LAUNCHPAD_START=scripts/dummy.sh
# npm run app:dummy: the same data in the desktop app (its own window state, so it can run next to the real one).
if [ -n "${H2G2_DESKTOP:-}" ]; then H2G2_PROFILE=dummy exec "$ROOT/node_modules/.bin/electron" "$ROOT"; fi
exec node "$ROOT/framework/server/index.mjs"
