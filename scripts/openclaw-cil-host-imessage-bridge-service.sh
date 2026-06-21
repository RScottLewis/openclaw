#!/bin/zsh
set -euo pipefail

LABEL="ai.openclaw.cil-host-imessage-bridge"
REPO_DIR="/Users/rogerlewis/src/agents/openclaw"
PLIST_PATH="$HOME/Library/LaunchAgents/${LABEL}.plist"
LOG_DIR="$HOME/.openclaw/logs"
OUT_LOG="$LOG_DIR/cil-host-imessage-bridge.log"
ERR_LOG="$LOG_DIR/cil-host-imessage-bridge.err.log"
DOMAIN="gui/$(id -u)"
NODE_BIN="${NODE_BIN:-/opt/homebrew/opt/node@22/bin/node}"

usage() {
  cat <<USAGE
Usage: scripts/openclaw-cil-host-imessage-bridge-service.sh <install|start|stop|restart|status|logs|uninstall>
USAGE
}

write_plist() {
  mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"
  cat > "$PLIST_PATH" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${LABEL}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>15</integer>
    <key>WorkingDirectory</key>
    <string>${REPO_DIR}</string>
    <key>EnvironmentVariables</key>
    <dict>
      <key>CIL_NATS_URL</key>
      <string>nats://127.0.0.1:4222</string>
      <key>CIL_NATS_CONNECT_RETRY_MS</key>
      <string>15000</string>
      <key>CIL_IMESSAGE_OUTBOUND_ENABLED</key>
      <string>${CIL_IMESSAGE_OUTBOUND_ENABLED:-false}</string>
      <key>PATH</key>
      <string>/opt/homebrew/bin:/opt/homebrew/opt/node@22/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
    <key>ProgramArguments</key>
    <array>
      <string>${NODE_BIN}</string>
      <string>--import</string>
      <string>tsx</string>
      <string>scripts/openclaw-cil-host-imessage-bridge.ts</string>
    </array>
    <key>StandardOutPath</key>
    <string>${OUT_LOG}</string>
    <key>StandardErrorPath</key>
    <string>${ERR_LOG}</string>
  </dict>
</plist>
PLIST
  chmod 600 "$PLIST_PATH"
}

install_agent() {
  write_plist
  launchctl bootout "$DOMAIN" "$LABEL" >/dev/null 2>&1 || true
  launchctl bootstrap "$DOMAIN" "$PLIST_PATH"
}

start_agent() {
  if [[ ! -f "$PLIST_PATH" ]]; then
    write_plist
  fi
  launchctl bootstrap "$DOMAIN" "$PLIST_PATH" 2>/dev/null || launchctl enable "$DOMAIN/$LABEL"
}

stop_agent() {
  launchctl bootout "$DOMAIN" "$LABEL" >/dev/null 2>&1 || true
}

status_agent() {
  launchctl print "$DOMAIN/$LABEL"
}

tail_logs() {
  mkdir -p "$LOG_DIR"
  touch "$OUT_LOG" "$ERR_LOG"
  tail -n 80 -f "$OUT_LOG" "$ERR_LOG"
}

uninstall_agent() {
  stop_agent
  rm -f "$PLIST_PATH"
}

case "${1:-}" in
  install)
    install_agent
    ;;
  start)
    start_agent
    ;;
  stop)
    stop_agent
    ;;
  restart)
    stop_agent
    install_agent
    ;;
  status)
    status_agent
    ;;
  logs)
    tail_logs
    ;;
  uninstall)
    uninstall_agent
    ;;
  *)
    usage
    exit 2
    ;;
esac
