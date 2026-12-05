/**
 * 裁剪几何计算 —— 纯函数，不接触 DOM，方便单独验证。
 *
 * 坐标约定：
 *   state.nx / state.ny 是「图片中心相对裁剪框中心」的偏移量，
 *   以裁剪框尺寸为单位归一化（nx = 1 表示偏移了整整一个框宽）。
 *   归一化的好处是：切换预览尺寸、切换导出分辨率、甚至换比例时，
 *   构图都能保持视觉一致，不需要任何单位换算。
 */

import { clamp } from './utils.js';

export const ZOOM_MIN = 1;
export const ZOOM_MAX = 8;

/** 旋转后的图片外框尺寸（90/270 度时长宽互换）。 */
export function rotatedSize(width, height, rot) {
  const r = ((rot % 360) + 360) % 360;
  return r === 90 || r === 270 ? { w: height, h: width } : { w: width, h: height };
}

/** 铺满目标框所需的缩放比（cover，不是 contain）。 */
export function coverScale(srcW, srcH, dstW, dstH) {
  return Math.max(dstW / srcW, dstH / srcH);
}

/** 初始状态。zoom = 1 时图片刚好铺满裁剪框。 */
export function createState() {
  return { zoom: 1, nx: 0, ny: 0, rot: 0, flip: false };
}

/**
 * 把偏移量夹紧到「不露出背景」的合法范围。
 * 当图片在某方向本来就比框窄时（理论上不该发生，但换比例后可能出现），该方向锁定为 0。
 */
export function clampState(state, srcW, srcH, outW, outH) {
  const { w: rw, h: rh } = rotatedSize(srcW, srcH, state.rot);
  const k = coverScale(rw, rh, outW, outH);
  const boxW = rw * k * state.zoom;
  const boxH = rh * k * state.zoom;

  const maxNx = Math.max(0, (boxW - outW) / 2 / outW);
  const maxNy = Math.max(0, (boxH - outH) / 2 / outH);

  state.nx = clamp(state.nx, -maxNx, maxNx);
  state.ny = clamp(state.ny, -maxNy, maxNy);
  state.zoom = clamp(state.zoom, ZOOM_MIN, ZOOM_MAX);
  return state;
}

/**
 * 在可用区域内，按目标比例求最大的居中裁剪框。
 * ratio = 宽 / 高
 */
export function computeCropRect(availW, availH, ratio) {
  let w = availW;
  let h = w / ratio;
  if (h > availH) {
    h = availH;
    w = h * ratio;
  }
  return { w, h };
}

/**
 * 以某个锚点为中心缩放，锚点在屏幕上的位置保持不动。
 * 这是双指捏合和滚轮缩放的核心：手感是否自然全看这里。
 *
 * @param {object} state      当前状态（会被直接修改）
 * @param {number} anchorX    锚点相对裁剪框中心的 X 偏移（像素）
 * @param {number} anchorY    锚点相对裁剪框中心的 Y 偏移（像素）
 * @param {number} frameW     裁剪框宽度（像素）
 * @param {number} frameH     裁剪框高度（像素）
 * @param {number} nextZoom   目标缩放值
 */
export function zoomAt(state, anchorX, anchorY, frameW, frameH, nextZoom) {
  const nz = clamp(nextZoom, ZOOM_MIN, ZOOM_MAX);
  if (nz === state.zoom) return state;

  // 换算成归一化坐标
  const ax = anchorX / frameW;
  const ay = anchorY / frameH;
  const ratio = nz / state.zoom;

  state.nx = ax - (ax - state.nx) * ratio;
  state.ny = ay - (ay - state.ny) * ratio;
  state.zoom = nz;
  return state;
}
