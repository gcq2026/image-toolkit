#!/usr/bin/env bash
#
# 部署：把本地源码直接打包上传到服务器，不依赖服务器访问 GitHub。
#
# 为什么不用服务器 git pull：
# 这台服务器在国内，拉 GitHub 经常卡在 GnuTLS recv error，
# 一等就是几分钟还不一定成功。文件总共才 2MB 左右，直传快且稳。
#
# 用法：./deploy.sh
# 依赖：本地有 ~/.ssh/dev_server_ed25519 私钥，服务器已配好 nginx 站点。
#
# 站点挂在子路径 /image-toolkit/ 下，根路径留给以后的其他项目。

set -euo pipefail

SSH_HOST="${SSH_HOST:-ubuntu@101.43.93.64}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/dev_server_ed25519}"
SITE_DIR="${SITE_DIR:-/var/www/image-toolkit}"
URL_PATH="${URL_PATH:-/it/}"
LOCAL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "→ 上传 ${LOCAL_DIR} → ${SSH_HOST}:${SITE_DIR}"

tar czf - -C "$LOCAL_DIR" \
  --exclude=node_modules \
  --exclude=.git \
  --exclude=.tmp-e2e \
  --exclude=.tmp-shot.mjs \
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

  # /it/ 是短路径，和 /image-toolkit/ 指向同一份文件。
  # 客户端一旦缓存过静态资源，换 URL 前缀是唯一不用用户手动清缓存的绕过方式。
  sudo ln -sfn ${SITE_DIR} /var/www/it

  # nginx 配置也进仓库，避免线上手改之后和仓库漂移。
  # 先备份：万一新配置校验不过，还能原样退回去，站点不至于挂掉。
  sudo cp -f /etc/nginx/sites-available/image-toolkit \
             /etc/nginx/sites-available/image-toolkit.bak 2>/dev/null || true
  sudo cp -f ${SITE_DIR}/deploy/nginx.conf /etc/nginx/sites-available/image-toolkit
  sudo ln -sf /etc/nginx/sites-available/image-toolkit /etc/nginx/sites-enabled/image-toolkit

  if sudo nginx -t >/dev/null 2>&1; then
    sudo systemctl reload nginx
  else
    sudo cp -f /etc/nginx/sites-available/image-toolkit.bak \
               /etc/nginx/sites-available/image-toolkit
    echo '! nginx 配置校验失败，已回滚，站点保持原状'
    sudo nginx -t || true
    exit 1
  fi

  echo \"→ 已部署 \$(find ${SITE_DIR} -type f | wc -l) 个文件\"
"

echo "→ 完成：http://101.43.93.64${URL_PATH}"
