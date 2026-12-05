/**
 * 保存成品图的统一出口。
 *
 * 桌面 / Android：直接触发下载，文件落到「下载」目录。
 * iOS：<a download> 对图片不生效，Safari 只会打开预览页，用户以为没保存成功。
 *      所以改走长按保存面板，让用户存进相册。
 */

import { downloadBlob } from '../core/utils.js';
import { openSaveSheet } from './save-sheet.js';

export function isIOS() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  // iPadOS 13+ 的 UA 伪装成 macOS，靠触点数区分
  return /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

/**
 * @param {Array<{blob: Blob, name: string}>} files
 * @returns {'sheet'|'download'} 实际走的路径，调用方可据此决定提示文案
 */
export function saveImages(files) {
  const list = (files || []).filter((f) => f && f.blob);
  if (!list.length) return 'download';

  if (isIOS()) {
    openSaveSheet(list);
    return 'sheet';
  }

  list.forEach((f) => downloadBlob(f.blob, f.name));
  return 'download';
}
