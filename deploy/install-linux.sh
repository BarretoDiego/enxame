#!/bin/sh
# Instala/atualiza controlador + agente + aria2 do Enxame num host Linux com systemd.
# Idempotente: reexecutar só troca binários e reinicia os serviços; segredos e
# configuração existentes em /etc/enxame são preservados.
#
# Uso (como root, a partir de uma pasta com enxame-server, enxame-node e deploy/):
#   ENXAME_RUN_USER=enxame SUITE_DATA_ROOT=/srv/suite-data ./deploy/install-linux.sh
#
# Variáveis:
#   ENXAME_RUN_USER     usuário dos serviços (padrão: enxame; criado se não existir)
#   SUITE_DATA_ROOT     raiz de dados da suite (padrão: /srv/suite-data)
#   ENXAME_NODE_NAME    nome do nó local (padrão: hostname)
#   ENXAME_NODE_TAGS    tags de placement (padrão: homelab,storage)
#   ENXAME_SERVE=1      publica 8640 via `tailscale serve` (padrão: 1)
set -eu

BIN_DIR="${BIN_DIR:-.}"
DEPLOY_DIR="${DEPLOY_DIR:-./deploy}"
RUN_USER="${ENXAME_RUN_USER:-enxame}"
SUITE_DATA_ROOT="${SUITE_DATA_ROOT:-/srv/suite-data}"
NODE_NAME="${ENXAME_NODE_NAME:-$(hostname -s)}"
NODE_TAGS="${ENXAME_NODE_TAGS:-homelab,storage}"
SERVE="${ENXAME_SERVE:-1}"
ETC=/etc/enxame
ENXAME_DIR="$SUITE_DATA_ROOT/enxame"

[ "$(id -u)" -eq 0 ] || { echo "execute como root" >&2; exit 1; }
command -v aria2c >/dev/null || { echo "aria2c não encontrado (apt install aria2)" >&2; exit 1; }

if ! id "$RUN_USER" >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/enxame --shell /usr/sbin/nologin "$RUN_USER"
fi
RUN_GROUP="$(id -gn "$RUN_USER")"

install -d -m 0750 -o "$RUN_USER" -g "$RUN_GROUP" "$ENXAME_DIR" "$ENXAME_DIR/downloads" "$ENXAME_DIR/tmp"
install -d -m 0750 -o root -g "$RUN_GROUP" "$ETC"

install -m 0755 "$BIN_DIR/enxame-server" /usr/local/bin/enxame-server
install -m 0755 "$BIN_DIR/enxame-node" /usr/local/bin/enxame-node

rand_hex() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }

if [ ! -f "$ETC/aria2.conf" ]; then
  umask 077
  cat >"$ETC/aria2.conf" <<EOF
enable-rpc=true
rpc-listen-all=false
rpc-listen-port=6800
rpc-secret=$(rand_hex)
dir=$ENXAME_DIR/tmp
continue=true
file-allocation=none
max-concurrent-downloads=5
enable-dht=true
enable-dht6=false
dht-listen-port=6881-6889
listen-port=6881-6889
dht-file-path=/var/lib/enxame-aria2/dht.dat
bt-enable-lpd=false
enable-peer-exchange=true
seed-time=0
bt-detach-seed-only=true
quiet=true
EOF
  chown "root:$RUN_GROUP" "$ETC/aria2.conf"; chmod 0640 "$ETC/aria2.conf"
fi
ARIA2_SECRET="$(sed -n 's/^rpc-secret=//p' "$ETC/aria2.conf")"

if [ ! -f "$ETC/server.env" ]; then
  umask 077
  cat >"$ETC/server.env" <<EOF
ENXAME_SERVER_NAME=$NODE_NAME
ENXAME_SUITE_DATA_ROOT=$SUITE_DATA_ROOT
ENXAME_TAILSCALE_PORT=8640
EOF
  chown "root:$RUN_GROUP" "$ETC/server.env"; chmod 0640 "$ETC/server.env"
fi

if [ ! -f "$ETC/node.env" ]; then
  umask 077
  cat >"$ETC/node.env" <<EOF
ENXAME_NODE_NAME=$NODE_NAME
ENXAME_NODE_DOWNLOAD_DIR=$ENXAME_DIR/downloads
ENXAME_NODE_TEMP_DIR=$ENXAME_DIR/tmp
ENXAME_SUITE_DATA_ROOT=$SUITE_DATA_ROOT
ENXAME_NODE_ENGINE=aria2
ENXAME_NODE_ARIA2_RPC=http://127.0.0.1:6800/jsonrpc
ENXAME_NODE_ARIA2_SECRET=$ARIA2_SECRET
ENXAME_NODE_MAX_CONCURRENT=5
ENXAME_NODE_TAGS=$NODE_TAGS
ENXAME_CONTROLLER_TOKEN=$(rand_hex)
EOF
  chown "root:$RUN_GROUP" "$ETC/node.env"; chmod 0640 "$ETC/node.env"
fi

for unit in enxame-server enxame-node enxame-aria2; do
  install -m 0644 "$DEPLOY_DIR/$unit.service" "/etc/systemd/system/$unit.service"
  install -d "/etc/systemd/system/$unit.service.d"
  cat >"/etc/systemd/system/$unit.service.d/10-local.conf" <<EOF
[Service]
User=$RUN_USER
Group=$RUN_GROUP
ReadWritePaths=
ReadWritePaths=$SUITE_DATA_ROOT
EOF
done
cat >>/etc/systemd/system/enxame-node.service.d/10-local.conf <<EOF
[Unit]
Requires=enxame-aria2.service
After=enxame-aria2.service enxame-server.service
EOF

systemctl daemon-reload
systemctl enable enxame-aria2 enxame-server enxame-node >/dev/null
systemctl restart enxame-aria2 enxame-server
sleep 1
systemctl restart enxame-node

# Registra o nó local no controlador uma única vez (API só aceita loopback sem token).
if ! grep -q '^ENXAME_NODE_ID=' "$ETC/node.env"; then
  AGENT_TOKEN="$(sed -n 's/^ENXAME_CONTROLLER_TOKEN=//p' "$ETC/node.env")"
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    curl -fsS http://127.0.0.1:4641/healthz >/dev/null 2>&1 && break
    sleep 1
  done
  RESP="$(curl -fsS -X POST http://127.0.0.1:4640/v1/nodes \
    -H 'Content-Type: application/json' \
    --data "{\"name\":\"$NODE_NAME\",\"baseUrl\":\"http://127.0.0.1:4641\",\"agentToken\":\"$AGENT_TOKEN\",\"maxConcurrent\":5,\"tags\":[\"$(echo "$NODE_TAGS" | sed 's/,/","/g')\"],\"suiteDataRoot\":\"$SUITE_DATA_ROOT\"}")"
  NODE_ID="$(printf '%s' "$RESP" | sed -n 's/.*"node":{"id":"\([^"]*\)".*/\1/p')"
  HB_TOKEN="$(printf '%s' "$RESP" | sed -n 's/.*"heartbeatToken":"\([^"]*\)".*/\1/p')"
  if [ -n "$NODE_ID" ] && [ -n "$HB_TOKEN" ]; then
    {
      echo "ENXAME_NODE_ID=$NODE_ID"
      echo "ENXAME_CONTROLLER_URL=http://127.0.0.1:4640"
      echo "ENXAME_NODE_HEARTBEAT_TOKEN=$HB_TOKEN"
    } >>"$ETC/node.env"
    systemctl restart enxame-node
    echo "nó local registrado: $NODE_ID"
  else
    echo "aviso: registro do nó falhou: $RESP" >&2
  fi
fi

if [ "$SERVE" = "1" ] && command -v tailscale >/dev/null; then
  tailscale serve --bg --https=8640 http://127.0.0.1:4640 >/dev/null
fi

systemctl --no-pager --lines=0 status enxame-aria2 enxame-server enxame-node | grep -E '●|Active:'
