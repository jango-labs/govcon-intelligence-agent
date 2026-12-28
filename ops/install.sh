#!/bin/bash
# Installs/updates the Federal Intelligence Hub launchd services (server + worker). Postgres has its own plist (com.fih.postgres).
# Never touches other launchd jobs. Usage: ops/install.sh [install|uninstall|status]
set -euo pipefail
PROJECT="$(cd "$(dirname "$0")/.." && pwd)"; STATE="${FIH_STATE_DIR:-$HOME/FedIntelState}"; NODE="$(command -v node)"
AGENTS="$HOME/Library/LaunchAgents"; UID_="$(id -u)"
render() { sed -e "s#@NAME@#$1#g" -e "s#@ENTRY@#$2#g" -e "s#@NODE@#$NODE#g" -e "s#@PROJECT@#$PROJECT#g" -e "s#@STATE@#$STATE#g" "$PROJECT/ops/launchd/server.plist.template" > "$AGENTS/com.fih.$1.plist"; }
case "${1:-install}" in
  install)
    mkdir -p "$STATE/logs" "$STATE/backups" "$STATE/raw" "$STATE/briefings"; chmod 700 "$STATE" "$STATE/raw"
    render server "$PROJECT/src/server/main.ts"; render worker "$PROJECT/src/jobs/worker.ts"
    for n in server worker; do launchctl bootout "gui/$UID_/com.fih.$n" 2>/dev/null || true; launchctl bootstrap "gui/$UID_" "$AGENTS/com.fih.$n.plist"; done
    echo "installed: com.fih.server, com.fih.worker";;
  uninstall) for n in server worker; do launchctl bootout "gui/$UID_/com.fih.$n" 2>/dev/null || true; rm -f "$AGENTS/com.fih.$n.plist"; done;;
  status) launchctl list | grep com.fih || true;;
esac
