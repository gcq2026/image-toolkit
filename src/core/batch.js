/**
 * 批量项目模型。
 *
 * 核心约束是内存。9 张 12MP 的手机照片，如果全部解码常驻，
 * 光像素数据就要 9 × 48MB ≈ 430MB，手机浏览器会直接崩掉。
 *
 * 所以这里的策略是：
 *   - 每张图只永久保留「原始 File 引用」+「420px 缩略图 dataURL」（约 30KB）
 *   - 编辑当前这张时，才临时解码出 1600px 的画布
 *   - 导出时逐张解码 → 渲染 → 生成 Blob → 释放，峰值永远只有一张原图
 */

import { convertHeic } from './heic.js';
import { loadImage } from './image-source.js';
import { renderCrop, renderResized } from './renderer.js';
import { imageSize, isHeic } from './utils.js';

/** 缩略图长边，够显示在 60px 的方块里就行。 */
const THUMB_EDGE = 420;

/** 编辑用画布的长边。再大对预览没有意义，只会吃内存。 */
export const EDIT_EDGE = 1600;

let seq = 0;

/** 创建一个空的批量项。此时还没解码。 */
export function createItem(file) {
  seq += 1;
  return {
    id: `item-${seq}`,
    file,
    name: file.name || `image-${seq}`,
    size: file.size || 0,
    width: 0,
    height: 0,
    thumbUrl: '',
    ready: false,
    error: '',
    /** 各模块自己往这里放编辑状态 */
    state: null,
    /** 压缩模块放结果 */
    result: null,
  };
}

/**
 * 解码并填充尺寸与缩略图。解码产生的 Image 在此函数返回后即可被回收。
 *
 * HEIC 会先转成 JPEG 再走正常流程，这样下游完全不用感知格式差异。
 * 注意 item.size 始终保留原始文件大小——用户看到的「原图 4.2MB」应该是
 * 他上传的那个文件，不是我们转码后的中间产物。
 */
export async function prepareItem(item) {
  if (isHeic(item.file)) {
    item.file = await convertHeic(item.file);
    item.name = item.file.name;
    item.convertedFromHeic = true;
  }

  const img = await loadImage(item.file);
  const { w, h } = imageSize(img);

  item.width = w;
  item.height = h;

  // 缩略图铺白底：PNG 的透明区域转 JPEG 会变黑，很难看
  const { canvas } = renderResized(img, THUMB_EDGE, '#ffffff');
  item.thumbUrl = canvas.toDataURL('image/jpeg', 0.82);
  item.ready = true;

  return item;
}

/**
 * 取当前编辑项的画布。调用方用完应当丢弃引用，不要长期持有。
 */
export async function loadEditingCanvas(item) {
  const img = await loadImage(item.file);
  return renderResized(img, EDIT_EDGE).canvas;
}

/**
 * 渲染单张的最终成品。每次都重新解码原图，保证用的是全分辨率。
 */
export async function renderItem(item, state, outW, outH, background) {
  const img = await loadImage(item.file);
  return renderCrop(img, state, outW, outH, background);
}

/**
 * 把文件名压成安全的导出名：去掉扩展名，剔除路径分隔符和非常规字符。
 */
export function baseName(name, fallback = 'image') {
  const noExt = String(name || '').replace(/\.[^.]+$/, '');
  const clean = noExt.replace(/[\\/:*?"<>|\r\n]+/g, '_').trim();
  return clean || fallback;
}

/** 让出一帧，避免批量导出时界面卡死。 */
export function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
