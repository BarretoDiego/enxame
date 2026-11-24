#!/bin/sh
set -eu

ROLE="${1:-server}"
ACTION="${2:-up}"

case "$ROLE" in
  server)
    HTTPS_PORT="${ENXAME_TAILSCALE_PORT:-8640}"
    LOCAL_PORT="${ENXAME_LOCAL_PORT:-4640}"
    ;;
  node)
    HTTPS_PORT="${ENXAME_NODE_TAILSCALE_PORT:-8641}"
    LOCAL_PORT="${ENXAME_NODE_LOCAL_PORT:-4641}"
    ;;
  *)
    printf 'Uso: %s {server|node} {up|status|down}\n' "$0" >&2
    exit 2
    ;;
esac

case "$ACTION" in
  up)
    tailscale serve --bg --https="$HTTPS_PORT" "http://127.0.0.1:$LOCAL_PORT"
    ;;
  status)
    tailscale serve status
    ;;
  down)
    tailscale serve --https="$HTTPS_PORT" off
    ;;
  *)
    printf 'Uso: %s {server|node} {up|status|down}\n' "$0" >&2
    exit 2
    ;;
esac
