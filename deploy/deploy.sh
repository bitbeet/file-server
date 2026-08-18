#!/usr/bin/env bash
# Deploy file-server to remote host via scp, then install as systemd service.
# Usage: ./deploy.sh  (host/port/user read from ../build-config/upload-config.json)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJ_DIR="$(dirname "$SCRIPT_DIR")"

# Remote config
CONFIG="$PROJ_DIR/../ikun-music-desktop/build-config/upload-config.json"
if [[ ! -f "$CONFIG" ]]; then
  echo "config not found: $CONFIG"
  exit 1
fi
HOST="$(node -e "console.log(require('$CONFIG').host)")"
PORT="$(node -e "console.log(require('$CONFIG').port)")"
USER="$(node -e "console.log(require('$CONFIG').username)")"

REMOTE_DIR="/opt/file-server"
REMOTE_BAK="/opt/file-server.bak"

echo ">> packaging..."
tar czf "$SCRIPT_DIR/file-server.tar.gz" -C "$PROJ_DIR" server.js config.json public package.json
trap 'rm -f "$SCRIPT_DIR/file-server.tar.gz"' EXIT

echo ">> uploading to ${USER}@${HOST}:${PORT}..."
scp -P "$PORT" "$SCRIPT_DIR/file-server.tar.gz" "${USER}@${HOST}:/tmp/file-server.tar.gz"

echo ">> installing on remote..."
ssh -p "$PORT" "$USER@$HOST" bash -s << 'EOF'
set -euo pipefail
rm -rf /opt/file-server.new
mkdir -p /opt/file-server.new
tar xzf /tmp/file-server.tar.gz -C /opt/file-server.new
rm -f /tmp/file-server.tar.gz

systemctl stop file-server.service 2>/dev/null || true

# backup old data dir so uploaded files are kept across redeploys
if [[ -d /opt/file-server/data && ! -d /opt/file-server.new/data ]]; then
  cp -a /opt/file-server/data /opt/file-server.new/data
fi

rm -rf /opt/file-server.bak
[[ -d /opt/file-server ]] && mv /opt/file-server /opt/file-server.bak
mv /opt/file-server.new /opt/file-server

install -m 644 /opt/file-server/deploy/file-server.service /etc/systemd/system/file-server.service
systemctl daemon-reload
systemctl enable file-server.service
systemctl restart file-server.service
sleep 2
systemctl status file-server.service --no-pager || true
EOF

echo ">> done"