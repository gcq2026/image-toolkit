#!/usr/bin/env bash
#
# 部署：把本地源码直接打包上传到服务器，不依赖服务器访问 GitHub。
#
# 为什么不用服务器 git pull：
# 这台服务器在国内，拉 GitHub 经常卡在 GnuTLS recv error，
# 一等就是几分钟还不一定成功。文件总共才 100KB 左右，直传快且稳。
#
# 用法：./deploy.sh
# 依赖：本地有 ~/.ssh/dev_server_ed25519 私钥，服务器已配好 nginx 站点。

set -euo pipefail

SSH_HOST="${SSH_HOST:-ubuntu@101.43.93.64}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/dev_server_ed25519}"
SITE_DIR="${SITE_DIR:-/var/www/image-toolkit}"
LOCAL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "→ 上传 ${LOCAL_DIR} → ${SSH_HOST}:${SITE_DIR}"

tar czf - -C "$LOCAL_DIR" \
  --exclude=node_modules \
  --exclude=.git \
  --exclude=.tmp-e2e \
  --exclude=.DS_Store \
  . | ssh -i "$SSH_KEY" -o BatchMode=yes "$SSH_HOST" "
  set -e
  # 先解到临时目录，成功后再原子替换。
  # 直接往正式目录里解，万一传输中断就会留下半套文件，站点直接挂掉。
  sudo rm -rf ${SITE_DIR}.new
  sudo mkdir -p ${SITE_DIR}.new
  sudo tar xzf - -C ${SITE_DIR}.new
  sudo rm -rf ${SITE_DIR}.old
  sudo mv ${SITE_DIR} ${SITE_DIR}.old
  sudo mv ${SITE_DIR}.new ${SITE_DIR}
  sudo rm -rf ${SITE_DIR}.old
  # 属主保持 root，靠权限位让 nginx 可读
  sudo chown -R root:root ${SITE_DIR}
  sudo chmod -R a+rX ${SITE_DIR}
  sudo systemctl reload nginx
  echo \"→ 已部署 \$(find ${SITE_DIR} -type f | wc -l) 个文件\"
"

echo "→ 完成：http://101.43.93.64/"
