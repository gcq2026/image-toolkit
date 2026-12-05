/**
 * 几何核心的单元测试。零依赖，直接 `node tests/geometry.test.mjs`。
 * 这些公式决定了「拖动会不会露白」「缩放锚点准不准」，
 * 出错的后果是用户看到画面撕裂，所以值得单独锁住。
 */

import assert from 'node:assert/strict';
import {
  ZOOM_MAX,
  ZOOM_MIN,
  clampState,
  computeCropRect,
  coverScale,
  createState,
  rotatedSize,
  zoomAt,
} from '../src/core/geometry.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

test('rotatedSize：90/270 度时长宽互换', () => {
  assert.deepEqual(rotatedSize(100, 50, 0), { w: 100, h: 50 });
  assert.deepEqual(rotatedSize(100, 50, 90), { w: 50, h: 100 });
  assert.deepEqual(rotatedSize(100, 50, 180), { w: 100, h: 50 });
  assert.deepEqual(rotatedSize(100, 50, 270), { w: 50, h: 100 });
});

test('coverScale：取较大的那个比例，保证铺满', () => {
  // 2000×1000 的横图放进 100×100 的方框，需要按高度撑满
  assert.equal(coverScale(2000, 1000, 100, 100), 0.1);
  // 竖图放进横框
  assert.equal(coverScale(1000, 2000, 200, 100), 0.2);
});

test('computeCropRect：按比例取最大内接矩形', () => {
  const wide = computeCropRect(1000, 1000, 16 / 9);
  assert.equal(wide.w, 1000);
  assert.ok(Math.abs(wide.h - 562.5) < 1e-9);

  const tall = computeCropRect(1000, 1000, 3 / 4);
  assert.equal(tall.h, 1000);
  assert.ok(Math.abs(tall.w - 750) < 1e-9);
});

test('clampState：偏移被限制在不露白范围内', () => {
  const state = createState();
  state.nx = 3;
  state.ny = 3;
  clampState(state, 2000, 1000, 100, 100);
  // 横向可移动 (200-100)/2 = 50px，即 0.5 个框宽
  assert.equal(state.nx, 0.5);
  // 纵向刚好等高，不允许移动
  assert.equal(state.ny, 0);
});

test('clampState：缩放值被夹在合法区间', () => {
  const state = createState();
  state.zoom = 999;
  clampState(state, 100, 100, 100, 100);
  assert.equal(state.zoom, ZOOM_MAX);

  state.zoom = 0.01;
  clampState(state, 100, 100, 100, 100);
  assert.equal(state.zoom, ZOOM_MIN);
});

test('clampState：旋转后仍不露白', () => {
  const state = createState();
  state.rot = 90;
  state.nx = 5;
  clampState(state, 2000, 1000, 100, 100);
  // 旋转 90 度后宽高互换，此时横向刚好铺满，不允许移动
  assert.equal(state.nx, 0);
});

test('zoomAt：锚点处的画面在缩放前后保持不动', () => {
  const state = createState();
  const frame = 100;

  // 锚点取框中心右侧 50px
  const anchorX = 50;
  const anchorY = 0;

  // 锚点对应的图片归一化坐标
  const px = (anchorX / frame - state.nx) / state.zoom;

  zoomAt(state, anchorX, anchorY, frame, frame, 2);

  // 缩放后，同一图片坐标点应当仍然落在 anchorX 处
  const screenX = px * state.zoom + state.nx;
  assert.ok(Math.abs(screenX - anchorX / frame) < 1e-9, `锚点漂移了：${screenX}`);
  assert.equal(state.zoom, 2);
});

test('zoomAt：超过上限时被截断且不产生 NaN', () => {
  const state = createState();
  zoomAt(state, 10, 10, 100, 100, 1000);
  assert.equal(state.zoom, ZOOM_MAX);
  assert.ok(Number.isFinite(state.nx) && Number.isFinite(state.ny));
});

console.log(`\n${passed} 项通过\n`);
