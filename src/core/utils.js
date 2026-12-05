/**
 * 通用工具函数。无 DOM 副作用的部分尽量保持纯粹，便于复用与测试。
 */

/** 把数值限制在 [min, max] 区间内。 */
export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * 取图片源的真实像素尺寸。
 * 兼容 HTMLImageElement（naturalWidth）与 canvas / ImageBitmap（width）。
 */
export function imageSize(img) {
  return {
    w: img.naturalWidth || img.width || 0,
    h: img.naturalHeight || img.height || 0,
  };
}

/** 人类可读的体积字符串。 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/** 生成带时间戳的导出文件名，例如 crop-20261205-2059.jpg */
export function timestampName(prefix, ext) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp =
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${prefix}-${stamp}.${ext}`;
}

/** 触发浏览器下载。 */
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 给浏览器足够时间接管下载再释放
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** canvas → Blob 的 Promise 封装。 */
export function canvasToBlob(canvas, mime, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('导出失败，可能是图片尺寸过大'))),
      mime,
      quality
    );
  });
}

/** 等待下一帧，让浏览器有机会刷新 UI（用于长任务前先显示 loading）。 */
export function nextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/** 简单的防抖。 */
export function debounce(fn, wait = 120) {
  let t = 0;
  return function debounced(...args) {
    clearTimeout(t);
    t = setTimeout(() => fn.apply(this, args), wait);
  };
}

/** 是否为 HEIC/HEIF 格式（浏览器原生无法解码）。 */
export function isHeic(file) {
  const name = (file?.name || '').toLowerCase();
  const type = (file?.type || '').toLowerCase();
  return type.includes('heic') || type.includes('heif') || /\.(heic|heif)$/.test(name);
}

/** 字节数格式化为紧凑写法，用于输入框提示。 */
export function parseKB(text) {
  const n = Number(String(text).replace(/[^\d.]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * 是否为触摸优先设备。
 * 手机上写「把图片拖到这里」是无效引导——那里根本没有拖拽这回事。
 *
 * 只用 pointer: coarse，不要用 maxTouchPoints。
 * 带触摸屏的笔记本 maxTouchPoints 通常 > 0，但主输入仍是鼠标，
 * 用它判断会把桌面用户误认成手机，给出错误的操作提示。
 */
export function isTouchDevice() {
  return window.matchMedia('(pointer: coarse)').matches;
}
