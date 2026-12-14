#!/usr/bin/env bash
# One command to ship: build the UI, publish a version token, restart the panel.
#
# No sudo and no manual browser refresh:
#   * llama-panel runs as this user with Restart=always, so POST /api/panel/restart
#     (which exits) is a full restart;
#   * dist/panel-version.json changes on every deploy, and the AutoReload
#     component in the UI reloads open tabs when it notices.
set -euo pipefail

ROOT=${ROOT:-$(cd "$(dirname "$0")/.." && pwd)}
PORT=${PANEL_PORT:-9010}
cd "$ROOT/ui/apps/chat"
NODE_OPTIONS=${NODE_OPTIONS:---max-old-space-size=4096} npm run build

STAMP=$(date +%s)
printf '{"version":"%s","built_at":"%s"}\n' "$STAMP" "$(date -Is)" > "$ROOT/ui/apps/chat/dist/panel-version.json"

# -- replace the generated service worker with a pass-through -----------------
#
# The generated worker precaches the app shell, so a tab that is open while we
# deploy keeps running the OLD bundle forever: AutoReload lives in the new bundle
# it cannot fetch, and even a plain reload can be answered from the precache.
# That deadlock cost an afternoon (deletions stayed local because the tab still
# had the pre-write-through code).
#
# A worker whose fetch handler does nothing lets every request go to the network,
# and skipWaiting + clients.claim makes it take over open tabs immediately. The
# byte-different comment at the top makes browsers notice the change on their
# next navigation. Offline support is gone on purpose: freshness matters more.
cat > "$ROOT/ui/apps/chat/dist/sw.js" <<EOF
// pass-through worker, deploy $STAMP
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
// no fetch handler on purpose: the network is the only source
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const hash = (event.notification.data && event.notification.data.hash) || '';
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
    if (!windows.length) return self.clients.openWindow('./' + hash);
    return windows[0].focus().then(() => windows[0].postMessage({ type: 'panel-open-chat', hash }));
  }));
});
EOF
echo "sw.js replaced with pass-through worker"

# Restart the panel. The HTTP endpoint is the polite path, but it only exists in
# builds that already have it - a deploy from an older panel silently did nothing
# and every later deploy inherited the stale process (found 2026-11-15: process
# 14:48, server.py 14:54). Fall back to signalling the unit's main process.
# The panel's catch-all answers unknown POSTs with 200 + index.html, so a status
# check is not enough - the body has to actually say "restarting".
BODY=$(curl -s -m 5 -X POST http://127.0.0.1:$PORT/api/panel/restart 2>/dev/null || true)
if ! printf '%s' "$BODY" | grep -q '"restarting": true'; then
	# the example unit is a user unit; fall back to a system unit of that name
	PID=$(systemctl --user show -p MainPID --value llama-panel 2>/dev/null || true)
	if [ -z "${PID:-}" ] || [ "$PID" = "0" ]; then
		PID=$(systemctl show -p MainPID --value llama-panel 2>/dev/null || true)
	fi

	if [ -n "${PID:-}" ] && [ "$PID" != "0" ]; then
		echo "restart endpoint unavailable - signalling pid $PID"
		kill -TERM "$PID" 2>/dev/null || true
	fi
fi

for _ in $(seq 1 30); do
	curl -sf -m 2 http://127.0.0.1:$PORT/api/health >/dev/null && break
	sleep 1
done

echo "deployed version=$STAMP"
