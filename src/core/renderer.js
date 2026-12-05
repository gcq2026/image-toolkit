/**
 * 渲染层：把「原图 + 变换状态」画成 canvas。
 * 预览和导出共用同一套绘制逻辑，保证所见即所得。
 */

import { imageSize } from './utils.js';

/**
 * 在给定的框内绘制图片（以框的中心为基准应用偏移、旋转、镜像）。
 * 调用前 ctx 的原点应在框的左上角。
 */
export function drawImageInFrame(ctx, img, state, frameW, frameH) {
  const { w: imgW, h: imgH } = imageSize(img);
  const rot90 = state.rot % 180 !== 0;
  const rotW = rot90 ? imgH : imgW;
  const rotH = rot90 ? imgW : imgH;
  const k = Math.max(frameW / rotW, frameH / rotH);

  const dw = imgW * k * state.zoom;
  const dh = imgH * k * state.zoom;

  ctx.save();
  ctx.translate(frameW / 2 + state.nx * frameW, frameH / 2 + state.ny * frameH);
  ctx.rotate((state.rot * Math.PI) / 180);
  ctx.scale(state.flip ? -1 : 1, 1);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();
}

/**
 * 按当前构图输出一张指定尺寸的 canvas。
 * @param {string|null} background 底色，JPG 传白色，PNG 传 null 以保留透明
 */
export function renderCrop(img, state, outW, outH, background = null) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(outW));
  canvas.height = Math.max(1, Math.round(outH));
  const ctx = canvas.getContext('2d');

  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  drawImageInFrame(ctx, img, state, canvas.width, canvas.height);
  return canvas;
}

/**
 * 按最长边限制等比缩放，用于压缩前先降分辨率。
 * 返回 canvas 与缩放后的实际尺寸。
 */
export function renderResized(img, maxEdge, background = null) {
  const { w: imgW, h: imgH } = imageSize(img);
  let w = imgW;
  let h = imgH;

  if (maxEdge && Math.max(w, h) > maxEdge) {
    const scale = maxEdge / Math.max(w, h);
    w = Math.max(1, Math.round(w * scale));
    h = Math.max(1, Math.round(h * scale));
  }

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');

  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, w, h);
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, w, h);
  return { canvas, width: w, height: h };
}

/**
 * 把 canvas 生成用于预览的缩略图 dataURL。
 * 预览不需要高分辨率，限制尺寸能显著降低内存压力。
 */
export function makePreviewUrl(canvas, maxEdge = 420) {
  const scale = Math.min(1, maxEdge / Math.max(canvas.width, canvas.height));
  if (scale >= 1) return canvas.toDataURL('image/jpeg', 0.85);

  const tmp = document.createElement('canvas');
  tmp.width = Math.max(1, Math.round(canvas.width * scale));
  tmp.height = Math.max(1, Math.round(canvas.height * scale));
  const ctx = tmp.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, tmp.width, tmp.height);
  return tmp.toDataURL('image/jpeg', 0.85);
}
