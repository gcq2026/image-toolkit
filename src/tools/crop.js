/**
 * 智能裁剪模块。
 *
 * 设计要点：不让用户去理解「3:4」「1080×1440」这些数字。
 * 用户只需要回答一个问题——这张图要发到哪里，剩下的比例和分辨率由预设决定。
 */

import {
  ZOOM_MIN,
  ZOOM_MAX,
  clampState,
  computeCropRect,
  coverScale,
  createState,
  rotatedSize,
  zoomAt,
} from '../core/geometry.js';
import { attachImageInput, openFilePicker, readFile } from '../core/image-source.js';
import { drawImageInFrame, renderCrop, renderResized } from '../core/renderer.js';
import {
  canvasToBlob,
  clamp,
  downloadBlob,
  imageSize,
  isTouchDevice,
  timestampName,
} from '../core/utils.js';
import { toast } from '../ui/toast.js';

const RATIOS = [
  { id: 'xhs', label: '小红书', sub: '3 : 4', ratio: 3 / 4, sw: 12, sh: 16 },
  { id: 'moments', label: '朋友圈', sub: '1 : 1', ratio: 1, sw: 14, sh: 14 },
  { id: 'story', label: '竖屏视频', sub: '9 : 16', ratio: 9 / 16, sw: 9, sh: 18 },
  { id: 'landscape', label: '横图', sub: '4 : 3', ratio: 4 / 3, sw: 17, sh: 13 },
  { id: 'wide', label: '宽屏', sub: '16 : 9', ratio: 16 / 9, sw: 19, sh: 11 },
  { id: 'wechat', label: '公众号首图', sub: '2.35 : 1', ratio: 2.35, sw: 20, sh: 9 },
];

const SIZE_MODES = [
  { id: '1080', label: '1080' },
  { id: '1440', label: '1440' },
  { id: '2160', label: '2160' },
  { id: 'original', label: '原图' },
];

const ICONS = {
  rotate:
    '<svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 11-3.2-6.9"/><path d="M21 3v6h-6"/></svg>',
  flip: '<svg viewBox="0 0 24 24"><path d="M12 3v18"/><path d="M8 7L3 12l5 5V7z"/><path d="M16 7l5 5-5 5V7z"/></svg>',
  center:
    '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>',
  swap: '<svg viewBox="0 0 24 24"><path d="M4 8h13l-3-3"/><path d="M20 16H7l3 3"/></svg>',
  upload:
    '<svg viewBox="0 0 24 24"><path d="M4 16l4.6-4.6a2 2 0 012.8 0L16 16"/><path d="M14 14l1.6-1.6a2 2 0 012.8 0L20 14"/><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9" r="1.3"/></svg>',
};

export function createCropTool() {
  const touch = isTouchDevice();

  const root = document.createElement('div');
  root.className = 'workspace';
  root.innerHTML = `
    <div class="stage" data-stage>
      <canvas data-canvas></canvas>
      <div class="drop" data-drop>
        <div class="icon">${ICONS.upload}</div>
        <b>${touch ? '点击选择图片' : '把图片拖到这里'}</b>
        <span>${
          touch
            ? '从相册或文件中选一张，图片全程只在你的设备上处理'
            : '或者点击选择 · 也支持直接粘贴（Ctrl / ⌘ + V）'
        }</span>
        <div class="cta">选择图片</div>
      </div>
    </div>

    <div class="panel">
      <div class="card">
        <h2>发到哪里</h2>
        <div class="ratios" data-ratios>
          ${RATIOS.map(
            (r, i) => `
            <button class="ratio${i === 0 ? ' on' : ''}" data-id="${r.id}" data-ratio="${r.ratio}">
              <span class="shape" style="width:${r.sw}px;height:${r.sh}px"></span>
              <span class="txt"><b>${r.label}</b><i>${r.sub}</i></span>
            </button>`
          ).join('')}
        </div>
      </div>

      <div class="card">
        <h2>调整</h2>
        <div class="tools">
          <button class="tool" data-act="rotate">${ICONS.rotate}<span>旋转</span></button>
          <button class="tool" data-act="flip">${ICONS.flip}<span>镜像</span></button>
          <button class="tool" data-act="center">${ICONS.center}<span>居中</span></button>
          <button class="tool" data-act="swap">${ICONS.swap}<span>换图</span></button>
        </div>
        <div class="row" style="margin-top:12px">
          <label>缩放</label>
          <input type="range" data-zoom min="100" max="500" step="1" value="100">
        </div>
      </div>

      <div class="card">
        <h2>输出</h2>
        <div class="row">
          <label>格式</label>
          <div class="chips" data-format style="flex:1">
            <button class="chip on" data-fmt="jpeg">JPG</button>
            <button class="chip" data-fmt="png">PNG</button>
          </div>
        </div>
        <div class="row" data-quality-row>
          <label>画质</label>
          <input type="range" data-quality min="50" max="100" step="1" value="92">
          <span class="val" data-quality-val>92%</span>
        </div>
        <div class="row">
          <label>尺寸</label>
          <div class="chips size-chips" data-size>
            ${SIZE_MODES.map(
              (s) =>
                `<button class="chip${s.id === '1440' ? ' on' : ''}" data-size-id="${s.id}">${s.label}</button>`
            ).join('')}
          </div>
        </div>
        <div class="stats" style="margin-top:12px">
          <div class="stat"><span class="k">导出尺寸</span><span class="v" data-out-size>—</span></div>
        </div>
      </div>

      <button class="btn-primary" data-download disabled>下载图片</button>
      <p class="hint">${
        touch ? '单指拖动调整构图，双指捏合缩放。<br>双击画面可复位。' : '拖动画面调整构图，滚轮缩放，双击复位。'
      }</p>
    </div>
  `;

  const view = {
    stage: root.querySelector('[data-stage]'),
    canvas: root.querySelector('[data-canvas]'),
    drop: root.querySelector('[data-drop]'),
    ratios: root.querySelector('[data-ratios]'),
    zoom: root.querySelector('[data-zoom]'),
    quality: root.querySelector('[data-quality]'),
    qualityVal: root.querySelector('[data-quality-val]'),
    qualityRow: root.querySelector('[data-quality-row]'),
    format: root.querySelector('[data-format]'),
    size: root.querySelector('[data-size]'),
    outSize: root.querySelector('[data-out-size]'),
    download: root.querySelector('[data-download]'),
  };

  const ctx = view.canvas.getContext('2d');

  /** @type {{img: HTMLImageElement, name: string, size: number, width: number, height: number}|null} */
  let image = null;
  /** 预览用的降采样图，保证拖动时依然跟手 */
  let preview = null;

  const state = createState();
  const frame = { x: 0, y: 0, w: 1, h: 1 };
  let viewW = 0;
  let viewH = 0;
  let dpr = 1;

  let ratio = RATIOS[0].ratio;
  let format = 'jpeg';
  let quality = 0.92;
  let sizeMode = '1440';

  /* ---------------- 布局与绘制 ---------------- */

  function layout() {
    const w = view.stage.clientWidth;
    const h = view.stage.clientHeight;
    if (!w || !h) return;

    viewW = w;
    viewH = h;
    dpr = Math.min(window.devicePixelRatio || 1, 2);

    view.canvas.width = Math.round(w * dpr);
    view.canvas.height = Math.round(h * dpr);
    view.canvas.style.width = `${w}px`;
    view.canvas.style.height = `${h}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const pad = Math.max(14, Math.min(w, h) * 0.06);
    const box = computeCropRect(w - pad * 2, h - pad * 2, ratio);
    frame.w = box.w;
    frame.h = box.h;
    frame.x = (w - box.w) / 2;
    frame.y = (h - box.h) / 2;

    if (image) {
      clampState(state, image.width, image.height, frame.w, frame.h);
    }
    draw();
    updateOutputInfo();
  }

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, viewW, viewH);
    if (!preview) return;

    // 框外：压暗，让用户看清哪里会被裁掉
    ctx.save();
    ctx.translate(frame.x, frame.y);
    ctx.globalAlpha = 0.3;
    drawImageInFrame(ctx, preview, state, frame.w, frame.h);
    ctx.restore();

    // 框内：正常亮度
    ctx.save();
    ctx.translate(frame.x, frame.y);
    ctx.beginPath();
    ctx.rect(0, 0, frame.w, frame.h);
    ctx.clip();
    drawImageInFrame(ctx, preview, state, frame.w, frame.h);
    ctx.restore();

    // 边框：深色垫底 + 白色内描边，保证在浅色画面上也能看清边界
    ctx.save();
    ctx.strokeStyle = 'rgba(16,20,32,.34)';
    ctx.lineWidth = 3;
    ctx.strokeRect(frame.x + 1.5, frame.y + 1.5, frame.w - 3, frame.h - 3);

    ctx.strokeStyle = 'rgba(255,255,255,.96)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(frame.x + 1.5, frame.y + 1.5, frame.w - 3, frame.h - 3);

    // 三分线
    ctx.strokeStyle = 'rgba(255,255,255,.24)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 3; i += 1) {
      const x = frame.x + (frame.w * i) / 3;
      const y = frame.y + (frame.h * i) / 3;
      ctx.beginPath();
      ctx.moveTo(x, frame.y);
      ctx.lineTo(x, frame.y + frame.h);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(frame.x, y);
      ctx.lineTo(frame.x + frame.w, y);
      ctx.stroke();
    }
    ctx.restore();
  }

  /* ---------------- 输出尺寸 ---------------- */

  function resolveOutput() {
    if (!image) return { w: 0, h: 0 };

    if (sizeMode === 'original') {
      const { w: iw, h: ih } = imageSize(image.img);
      const { w: rw, h: rh } = rotatedSize(iw, ih, state.rot);
      const total = coverScale(rw, rh, frame.w, frame.h) * state.zoom;
      return {
        w: clamp(Math.round(frame.w / total), 1, 5000),
        h: clamp(Math.round(frame.h / total), 1, 5000),
      };
    }

    const long = Number(sizeMode);
    return ratio <= 1
      ? { w: Math.round(long * ratio), h: long }
      : { w: long, h: Math.round(long / ratio) };
  }

  function updateOutputInfo() {
    if (!image) {
      view.outSize.textContent = '—';
      return;
    }
    const out = resolveOutput();
    view.outSize.textContent = `${out.w} × ${out.h}`;
  }

  /* ---------------- UI 同步 ---------------- */

  function syncZoomUI() {
    const v = clamp(Math.round(state.zoom * 100), 100, 500);
    view.zoom.value = String(v);
    view.zoom.style.setProperty('--p', `${((v - 100) / 400) * 100}%`);
  }

  function syncQualityUI() {
    view.quality.value = String(Math.round(quality * 100));
    view.qualityVal.textContent = `${Math.round(quality * 100)}%`;
    view.quality.style.setProperty('--p', `${((quality * 100 - 50) / 50) * 100}%`);
    view.qualityRow.style.display = format === 'png' ? 'none' : '';
  }

  /* ---------------- 图片载入 ---------------- */

  async function buildPreview(img) {
    const { w, h } = imageSize(img);
    if (Math.max(w, h) <= 1600) return img;
    return renderResized(img, 1600).canvas;
  }

  async function loadFile(file) {
    try {
      const data = await readFile(file);
      image = data;
      Object.assign(state, createState());
      preview = await buildPreview(data.img);

      view.drop.hidden = true;
      view.download.disabled = false;
      syncZoomUI();
      layout();
      updateOutputInfo();
    } catch (err) {
      toast(err.message || '图片读取失败');
    }
  }

  /* ---------------- 交互：比例与工具 ---------------- */

  view.ratios.addEventListener('click', (e) => {
    const btn = e.target.closest('.ratio');
    if (!btn) return;
    ratio = Number(btn.dataset.ratio);
    view.ratios.querySelectorAll('.ratio').forEach((n) => n.classList.toggle('on', n === btn));
    layout();
  });

  root.querySelector('.tools').addEventListener('click', async (e) => {
    const btn = e.target.closest('.tool');
    if (!btn) return;

    if (!image) {
      toast('请先选一张图片');
      return;
    }

    switch (btn.dataset.act) {
      case 'rotate':
        state.rot = (state.rot + 90) % 360;
        break;
      case 'flip':
        state.flip = !state.flip;
        break;
      case 'center':
        state.nx = 0;
        state.ny = 0;
        break;
      case 'swap': {
        const file = await openFilePicker();
        if (file) await loadFile(file);
        return;
      }
      default:
        return;
    }

    clampState(state, image.width, image.height, frame.w, frame.h);
    draw();
    updateOutputInfo();
  });

  /* ---------------- 交互：缩放与拖拽 ---------------- */

  view.zoom.addEventListener('input', () => {
    if (!image) return;
    const z = Number(view.zoom.value) / 100;
    zoomAt(state, 0, 0, frame.w, frame.h, z);
    clampState(state, image.width, image.height, frame.w, frame.h);
    draw();
    syncZoomUI();
  });

  const pointers = new Map();
  let dragStart = null;
  let pinchStart = null;

  function localPoint(e) {
    const r = view.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function pinchInfo() {
    const [a, b] = [...pointers.values()];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    return {
      d: Math.hypot(dx, dy) || 1,
      mx: (a.x + b.x) / 2,
      my: (a.y + b.y) / 2,
    };
  }

  function onPointerDown(e) {
    if (!image) return;
    view.canvas.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, localPoint(e));
    view.canvas.classList.add('dragging');

    if (pointers.size === 1) {
      const p = localPoint(e);
      dragStart = { x: p.x, y: p.y, nx: state.nx, ny: state.ny };
      pinchStart = null;
    } else if (pointers.size === 2) {
      const info = pinchInfo();
      pinchStart = {
        ...info,
        zoom: state.zoom,
        nx: state.nx,
        ny: state.ny,
      };
      dragStart = null;
    }
  }

  function onPointerMove(e) {
    if (!pointers.has(e.pointerId)) return;
    const p = localPoint(e);
    pointers.set(e.pointerId, p);

    if (pointers.size === 1 && dragStart) {
      state.nx = dragStart.nx + (p.x - dragStart.x) / frame.w;
      state.ny = dragStart.ny + (p.y - dragStart.y) / frame.h;
    } else if (pointers.size === 2 && pinchStart) {
      const info = pinchInfo();
      const nextZoom = clamp(
        (pinchStart.zoom * info.d) / pinchStart.d,
        ZOOM_MIN,
        ZOOM_MAX
      );

      state.zoom = pinchStart.zoom;
      state.nx = pinchStart.nx;
      state.ny = pinchStart.ny;

      // 以双指中点为锚点缩放，再用中点位移做平移，两者叠加
      zoomAt(
        state,
        pinchStart.mx - frame.w / 2,
        pinchStart.my - frame.h / 2,
        frame.w,
        frame.h,
        nextZoom
      );
      state.nx += (info.mx - pinchStart.mx) / frame.w;
      state.ny += (info.my - pinchStart.my) / frame.h;
    } else {
      return;
    }

    clampState(state, image.width, image.height, frame.w, frame.h);
    draw();
    syncZoomUI();
  }

  function onPointerUp(e) {
    pointers.delete(e.pointerId);

    if (pointers.size === 0) {
      dragStart = null;
      pinchStart = null;
      view.canvas.classList.remove('dragging');
    } else if (pointers.size === 1) {
      const p = [...pointers.values()][0];
      dragStart = { x: p.x, y: p.y, nx: state.nx, ny: state.ny };
      pinchStart = null;
    }
  }

  view.canvas.addEventListener('pointerdown', onPointerDown);
  view.canvas.addEventListener('pointermove', onPointerMove);
  view.canvas.addEventListener('pointerup', onPointerUp);
  view.canvas.addEventListener('pointercancel', onPointerUp);

  view.canvas.addEventListener(
    'wheel',
    (e) => {
      if (!image) return;
      e.preventDefault();
      const p = localPoint(e);
      const nextZoom = clamp(
        state.zoom * Math.exp(-e.deltaY * 0.0016),
        ZOOM_MIN,
        ZOOM_MAX
      );
      zoomAt(
        state,
        p.x - (frame.x + frame.w / 2),
        p.y - (frame.y + frame.h / 2),
        frame.w,
        frame.h,
        nextZoom
      );
      clampState(state, image.width, image.height, frame.w, frame.h);
      draw();
      syncZoomUI();
    },
    { passive: false }
  );

  view.canvas.addEventListener('dblclick', () => {
    if (!image) return;
    Object.assign(state, { zoom: 1, nx: 0, ny: 0 });
    clampState(state, image.width, image.height, frame.w, frame.h);
    draw();
    syncZoomUI();
  });

  /* ---------------- 输出设置 ---------------- */

  view.format.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    format = btn.dataset.fmt;
    view.format.querySelectorAll('.chip').forEach((n) => n.classList.toggle('on', n === btn));
    syncQualityUI();
  });

  view.quality.addEventListener('input', () => {
    quality = Number(view.quality.value) / 100;
    syncQualityUI();
  });

  view.size.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    sizeMode = btn.dataset.sizeId;
    view.size.querySelectorAll('.chip').forEach((n) => n.classList.toggle('on', n === btn));
    updateOutputInfo();
  });

  /* ---------------- 导出 ---------------- */

  view.download.addEventListener('click', async () => {
    if (!image) return;

    view.download.disabled = true;
    const label = view.download.textContent;
    view.download.textContent = '正在生成…';

    try {
      const out = resolveOutput();
      const canvas = renderCrop(
        image.img,
        state,
        out.w,
        out.h,
        format === 'png' ? null : '#ffffff'
      );
      const mime = format === 'png' ? 'image/png' : 'image/jpeg';
      const blob = await canvasToBlob(canvas, mime, quality);
      downloadBlob(blob, timestampName('crop', format === 'png' ? 'png' : 'jpg'));
      toast(`已导出 ${out.w} × ${out.h}`);
    } catch (err) {
      toast(err.message || '导出失败');
    } finally {
      view.download.disabled = false;
      view.download.textContent = label;
    }
  });

  /* ---------------- 生命周期 ---------------- */

  const detachInput = attachImageInput({
    zone: view.drop,
    onFile: loadFile,
    onError: (err) => toast(err.message || '读取失败'),
  });

  const observer = new ResizeObserver(() => layout());
  observer.observe(view.stage);

  syncQualityUI();
  syncZoomUI();

  return {
    root,
    destroy() {
      detachInput();
      observer.disconnect();
    },
  };
}
