#!/usr/bin/env bash
#
# 更新线上站点：拉取 main 最新代码并重载 nginx。
# 用法：./deploy.sh
# 依赖：本地有 ~/.ssh/dev_server_ed25519 私钥，服务器已配好 nginx 站点。

set -euo pipefail

SSH_HOST="${SSH_HOST:-ubuntu@101.43.93.64}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/dev_server_ed25519}"
SITE_DIR="${SITE_DIR:-/var/www/image-toolkit}"

echo "→ 更新 ${SSH_HOST}:${SITE_DIR}"

ssh -i "$SSH_KEY" -o BatchMode=yes "$SSH_HOST" "
  set -e
  cd ${SITE_DIR}
  sudo git fetch --depth 1 origin main --quiet
  sudo git reset --hard origin/main --quiet
  # 仓库属主保持 root，靠权限位让 nginx 可读。
  # 若 chown 成 www-data，git 会因 dubious ownership 拒绝操作。
  sudo chmod -R a+rX ${SITE_DIR}
  sudo systemctl reload nginx
  echo \"→ 已更新到 \$(sudo git rev-parse --short HEAD) \$(sudo git log -1 --pretty=%s)\"
"

echo "→ 完成，访问 http://101.43.93.64/"
