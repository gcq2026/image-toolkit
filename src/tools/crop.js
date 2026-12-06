/**
 * 智能裁剪模块（支持批量）。
 *
 * 设计要点：不让用户去理解「3:4」「1080×1440」这些数字。
 * 用户只需要回答一个问题——这张图要发到哪里，剩下的比例和分辨率由预设决定。
 *
 * 批量处理时，比例/格式/尺寸是全局设置（一次发一组图，规格当然一致），
 * 但每张图的构图状态（缩放、位移、旋转）各自独立保存。
 */

import {
  ZOOM_MAX,
  ZOOM_MIN,
  clampState,
  computeCropRect,
  coverScale,
  createState,
  rotatedSize,
  zoomAt,
} from '../core/geometry.js';
import {
  baseName,
  createItem,
  loadEditingCanvas,
  prepareItem,
  renderItem,
  tick,
} from '../core/batch.js';
import { attachImageInput, openFilePicker } from '../core/image-source.js';
import { drawImageInFrame } from '../core/renderer.js';
import {
  canvasToBlob,
  clamp,
  isHeic,
  isTouchDevice,
  timestampName,
} from '../core/utils.js';
import { createZip } from '../core/zip.js';
import { isIOS, saveImages } from '../ui/save.js';
import { toast } from '../ui/toast.js';

/**
 * 平台预设。
 *
 * 关键决策：每个预设直接绑定平台的官方推荐像素，而不是只给一个比例。
 * 用户脑子里想的是「我要发小红书」，不是「我要 3:4」——只给比例等于让他自己算长边。
 *
 * ratio 由 w / h 推导，不单独写死。两处各写一个数字迟早会对不上。
 */
const PRESETS = [
  {
    id: 'xhs', label: '小红书', w: 1080, h: 1440, sw: 12, sh: 16,
    tip: '封面 3:4，在双列信息流里占屏最大',
  },
  {
    id: 'douyin', label: '抖音竖屏', w: 1080, h: 1920, sw: 9, sh: 16,
    tip: '抖音 / 快手竖屏标准，上下不留黑边',
  },
  {
    id: 'moments', label: '朋友圈', w: 1080, h: 1080, sw: 14, sh: 14,
    tip: '只有发 2 张以上才是方格；单张朋友圈会按原比例完整显示，不用裁',
  },
  {
    id: 'channels', label: '视频号', w: 1080, h: 1260, sw: 12, sh: 14,
    tip: '6:7 是视频号全屏上限，按 9:16 传上去上下会被裁',
  },
  {
    id: 'wechat', label: '公众号首图', w: 900, h: 383, sw: 20, sh: 9,
    tip: '头条封面官方尺寸；次条封面用 1:1',
  },
  {
    id: 'landscape', label: '横图', w: 1440, h: 1080, sw: 17, sh: 13,
    tip: '通用 4:3 横版',
  },
  {
    id: 'wide', label: '宽屏', w: 1920, h: 1080, sw: 19, sh: 11,
    tip: '通用 16:9 横版，视频封面也用它',
  },
].map((p) => ({ ...p, ratio: p.w / p.h }));

/**
 * 尺寸档位。
 * 之前是 1080 / 1440 / 2160 三个「长边像素」，用户得自己算出来是多少。
 * 现在改成倍数：标准就是平台官方值，高清是它的两倍，零计算。
 */
const SIZE_MODES = [
  { id: 'std', label: '标准', mult: 1 },
  { id: '2x', label: '高清', mult: 2 },
  { id: 'original', label: '原图', mult: 0 },
];

/** 导出底色。PNG 可以透明，JPG 不行，所以透明只在 PNG 下出现。 */
const BG_MODES = [
  { id: 'white', label: '白' },
  { id: 'black', label: '黑' },
  { id: 'none', label: '透明' },
];

const ICONS = {
  rotate:
    '<svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 11-3.2-6.9"/><path d="M21 3v6h-6"/></svg>',
  flip: '<svg viewBox="0 0 24 24"><path d="M12 3v18"/><path d="M8 7L3 12l5 5V7z"/><path d="M16 7l5 5-5 5V7z"/></svg>',
  center:
    '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>',
  reset:
    '<svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 103-6.7"/><path d="M3 3v6h6"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  upload:
    '<svg viewBox="0 0 24 24"><path d="M4 16l4.6-4.6a2 2 0 012.8 0L16 16"/><path d="M14 14l1.6-1.6a2 2 0 012.8 0L20 14"/><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9" r="1.3"/></svg>',
};

export function createCropTool() {
  const touch = isTouchDevice();

  const root = document.createElement('div');
  root.className = 'workspace';
  root.innerHTML = `
    <div class="editor">
      <div class="stage" data-stage>
        <canvas data-canvas></canvas>
        <div class="drop" data-drop>
          <div class="icon">${ICONS.upload}</div>
          <b>${touch ? '点击选择图片' : '把图片拖到这里'}</b>
          <span>${
            touch
              ? '可以一次选多张，图片全程只在你的设备上处理'
              : '支持一次选多张 · 也可以直接粘贴（Ctrl / ⌘ + V）'
          }</span>
          <div class="cta">选择图片</div>
        </div>
      </div>
      <div class="thumbs" data-thumbs hidden></div>
    </div>

    <div class="panel">
      <div class="card">
        <h2>发到哪里</h2>
        <div class="ratios" data-ratios>
          ${PRESETS.map(
            (r, i) => `
            <button class="ratio${i === 0 ? ' on' : ''}" data-id="${r.id}">
              <span class="shape" style="width:${r.sw}px;height:${r.sh}px"></span>
              <span class="txt"><b>${r.label}</b></span>
            </button>`
          ).join('')}
        </div>
        <p class="preset-tip" data-preset-tip>${PRESETS[0].tip}</p>
      </div>

      <div class="card">
        <h2>调整</h2>
        <div class="tools">
          <button class="tool" data-act="rotate">${ICONS.rotate}<span>旋转</span></button>
          <button class="tool" data-act="flip">${ICONS.flip}<span>镜像</span></button>
          <button class="tool" data-act="center">${ICONS.center}<span>居中</span></button>
          <button class="tool" data-act="reset">${ICONS.reset}<span>重置</span></button>
          <button class="tool" data-act="add">${ICONS.plus}<span>加图</span></button>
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
        <div class="row" data-bg-row>
          <label>底色</label>
          <div class="chips-3" data-bg>
            ${BG_MODES.map(
              (b) =>
                `<button class="chip${b.id === 'white' ? ' on' : ''}" data-bg-id="${b.id}">${b.label}</button>`
            ).join('')}
          </div>
        </div>
        <div class="row">
          <label>尺寸</label>
          <div class="chips size-chips" data-size>
            ${SIZE_MODES.map(
              (s) =>
                `<button class="chip${s.id === 'std' ? ' on' : ''}" data-size-id="${s.id}">${s.label}</button>`
            ).join('')}
          </div>
        </div>
        <div class="stats" style="margin-top:12px">
          <div class="stat"><span class="k">导出尺寸</span><span class="v" data-out-size>—</span></div>
          <div class="stat"><span class="k">当前</span><span class="v" data-progress>—</span></div>
        </div>
      </div>

      <button class="btn-primary" data-download disabled>下载图片</button>
      <p class="hint">${
        touch
          ? '单指拖动调整构图，双指捏合缩放。<br>多张时逐张调整，最后一起下载。'
          : '拖动画面调整构图，滚轮缩放，双击复位。<br>多张时逐张调整，最后打包下载。'
      }</p>
    </div>
  `;

  const view = {
    stage: root.querySelector('[data-stage]'),
    canvas: root.querySelector('[data-canvas]'),
    drop: root.querySelector('[data-drop]'),
    thumbs: root.querySelector('[data-thumbs]'),
    ratios: root.querySelector('[data-ratios]'),
    presetTip: root.querySelector('[data-preset-tip]'),
    zoom: root.querySelector('[data-zoom]'),
    quality: root.querySelector('[data-quality]'),
    qualityVal: root.querySelector('[data-quality-val]'),
    qualityRow: root.querySelector('[data-quality-row]'),
    format: root.querySelector('[data-format]'),
    bg: root.querySelector('[data-bg]'),
    bgRow: root.querySelector('[data-bg-row]'),
    size: root.querySelector('[data-size]'),
    outSize: root.querySelector('[data-out-size]'),
    progress: root.querySelector('[data-progress]'),
    download: root.querySelector('[data-download]'),
  };

  const ctx = view.canvas.getContext('2d');

  /** @type {Array<ReturnType<typeof createItem>>} */
  let items = [];
  let current = -1;
  /** 当前编辑项的 1600px 画布，切换时替换，不长期持有 */
  let editing = null;
  let loadToken = 0;

  const frame = { x: 0, y: 0, w: 1, h: 1 };
  let viewW = 0;
  let viewH = 0;
  let dpr = 1;

  let ratio = PRESETS[0].ratio;
  let presetId = PRESETS[0].id;
  let format = 'jpeg';
  let quality = 0.92;
  let sizeMode = 'std';
  let bgMode = 'white';
  let busy = false;

  const preset = () => PRESETS.find((p) => p.id === presetId) || PRESETS[0];

  const active = () => (current >= 0 ? items[current] : null);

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

    const item = active();
    if (item?.state) {
      clampState(item.state, item.width, item.height, frame.w, frame.h);
    }
    draw();
    updateOutputInfo();
  }

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, viewW, viewH);

    const item = active();
    if (!editing || !item?.state) return;

    // 框外：压暗，让用户看清哪里会被裁掉
    ctx.save();
    ctx.translate(frame.x, frame.y);
    ctx.globalAlpha = 0.3;
    drawImageInFrame(ctx, editing, item.state, frame.w, frame.h);
    ctx.restore();

    // 框内：正常亮度
    ctx.save();
    ctx.translate(frame.x, frame.y);
    ctx.beginPath();
    ctx.rect(0, 0, frame.w, frame.h);
    ctx.clip();
    drawImageInFrame(ctx, editing, item.state, frame.w, frame.h);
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

  function resolveOutput(item) {
    if (!item) return { w: 0, h: 0 };

    if (sizeMode === 'original') {
      const { w: rw, h: rh } = rotatedSize(item.width, item.height, item.state.rot);
      const total = coverScale(rw, rh, frame.w, frame.h) * item.state.zoom;
      return {
        w: clamp(Math.round(frame.w / total), 1, 5000),
        h: clamp(Math.round(frame.h / total), 1, 5000),
      };
    }

    // 尺寸直接来自预设绑定的官方像素 × 倍数，不再让用户对着「长边多少」猜
    const mult = SIZE_MODES.find((s) => s.id === sizeMode)?.mult || 1;
    const p = preset();
    return { w: Math.round(p.w * mult), h: Math.round(p.h * mult) };
  }

  function updateOutputInfo() {
    const item = active();
    if (!item) {
      view.outSize.textContent = '—';
      view.progress.textContent = '—';
      return;
    }
    const out = resolveOutput(item);
    view.outSize.textContent = `${out.w} × ${out.h}`;
    view.progress.textContent =
      items.length > 1 ? `第 ${current + 1} / ${items.length} 张` : '单张';
  }

  /* ---------------- UI 同步 ---------------- */

  function syncZoomUI() {
    const item = active();
    const zoom = item?.state?.zoom ?? 1;
    const v = clamp(Math.round(zoom * 100), 100, 500);
    view.zoom.value = String(v);
    view.zoom.style.setProperty('--p', `${((v - 100) / 400) * 100}%`);
  }

  function syncQualityUI() {
    view.quality.value = String(Math.round(quality * 100));
    view.qualityVal.textContent = `${Math.round(quality * 100)}%`;
    view.quality.style.setProperty('--p', `${((quality * 100 - 50) / 50) * 100}%`);
    view.qualityRow.style.display = format === 'png' ? 'none' : '';

    // 透明只对 PNG 成立。JPG 没有 alpha 通道，选了也只会得到黑底
    const noneChip = view.bg.querySelector('[data-bg-id="none"]');
    noneChip.style.display = format === 'png' ? '' : 'none';
    if (format !== 'png' && bgMode === 'none') {
      bgMode = 'white';
      view.bg.querySelectorAll('.chip').forEach((n) => n.classList.toggle('on', n.dataset.bgId === 'white'));
    }
  }

  function syncBgUI() {
    view.bg.querySelectorAll('.chip').forEach((n) => n.classList.toggle('on', n.dataset.bgId === bgMode));
  }

  /* ---------------- 记住上次设置 ---------------- */

  const STORE_KEY = 'imagetoolkit.crop.prefs';

  function persist() {
    try {
      localStorage.setItem(
        STORE_KEY,
        JSON.stringify({ presetId, format, quality, sizeMode, bgMode })
      );
    } catch {
      /* 隐私模式下 localStorage 会抛错，记住设置不是必需功能，忽略即可 */
    }
  }

  function restore() {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    } catch {
      return;
    }
    if (!saved) return;

    if (PRESETS.some((p) => p.id === saved.presetId)) presetId = saved.presetId;
    if (['jpeg', 'png'].includes(saved.format)) format = saved.format;
    if (typeof saved.quality === 'number') quality = clamp(saved.quality, 0.5, 1);
    if (SIZE_MODES.some((s) => s.id === saved.sizeMode)) sizeMode = saved.sizeMode;
    if (BG_MODES.some((b) => b.id === saved.bgMode)) bgMode = saved.bgMode;

    ratio = preset().ratio;
    view.presetTip.textContent = preset().tip;
    view.ratios.querySelectorAll('.ratio').forEach((n) => n.classList.toggle('on', n.dataset.id === presetId));
    view.format.querySelectorAll('.chip').forEach((n) => n.classList.toggle('on', n.dataset.fmt === format));
    view.size.querySelectorAll('.chip').forEach((n) => n.classList.toggle('on', n.dataset.sizeId === sizeMode));
  }

  function syncDownloadLabel() {
    const n = items.filter((i) => i.ready).length;
    if (!n) {
      view.download.textContent = '下载图片';
      view.download.disabled = true;
      return;
    }
    view.download.disabled = busy;
    view.download.textContent = n > 1 ? `下载 ${n} 张` : '下载图片';
  }

  function renderThumbs() {
    if (!items.length) {
      view.thumbs.hidden = true;
      view.thumbs.replaceChildren();
      return;
    }
    view.thumbs.hidden = false;

    view.thumbs.innerHTML =
      items
        .map((it, i) => {
          const cls = ['thumb', i === current ? 'on' : '', it.error ? 'err' : '']
            .filter(Boolean)
            .join(' ');
          const inner = it.thumbUrl
            ? `<img src="${it.thumbUrl}" alt="" draggable="false">`
            : `<span class="ph">${it.error ? '!' : '…'}</span>`;
          return `<button class="${cls}" data-i="${i}" title="${it.error || it.name}">
            ${inner}<i>${i + 1}</i>
            ${i === current ? '<b data-del>×</b>' : ''}
          </button>`;
        })
        .join('') + '<button class="thumb-add" data-add aria-label="添加图片">+</button>';
  }

  /* ---------------- 载入 ---------------- */

  async function addFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;

    // HEIC 要先拉 2MB 解码组件，先说一声，别让用户以为卡住了
    if (list.some((f) => isHeic(f))) {
      toast('正在转换 HEIC 照片，首次需要加载解码组件，请稍等…', 6000);
    }

    const added = [];
    for (const file of list) {
      const item = createItem(file);
      item.state = createState();
      items.push(item);
      added.push(item);
    }
    renderThumbs();
    view.drop.hidden = true;
    updateOutputInfo();
    // 让用户看清系统到底交给了浏览器几张。
    // 手机上如果这里显示 1，说明是文件选择器只给了一张，不是界面漏显示。
    if (added.length > 1) toast(`已选择 ${added.length} 张，正在解码…`);

    // 逐张解码，避免同时占用多份原图内存
    for (const item of added) {
      try {
        await prepareItem(item);
      } catch (err) {
        item.error = err.message || '读取失败';
      }
      renderThumbs();
    }

    const failed = added.filter((i) => !i.ready);
    if (failed.length) {
      const reason = failed[0].error || '格式不支持';
      toast(`${failed.length} 张无法读取：${reason}`);
    }

    const firstReady = items.findIndex((i) => i.ready);
    if (current < 0 && firstReady >= 0) {
      await selectItem(firstReady);
    } else if (current >= 0) {
      await selectItem(current);
    }
    syncDownloadLabel();
  }

  async function selectItem(index) {
    if (index < 0 || index >= items.length) return;
    current = index;
    const token = (loadToken += 1);
    const item = items[index];

    editing = null;
    draw();
    renderThumbs();
    syncZoomUI();
    updateOutputInfo();

    if (!item.ready) return;

    try {
      const canvas = await loadEditingCanvas(item);
      if (token !== loadToken) return; // 期间用户已经切走
      editing = canvas;
      clampState(item.state, item.width, item.height, frame.w, frame.h);
      draw();
      syncZoomUI();
      updateOutputInfo();
    } catch {
      if (token === loadToken) toast('这张图加载失败');
    }
  }

  /* ---------------- 交互 ---------------- */

  view.ratios.addEventListener('click', (e) => {
    const btn = e.target.closest('.ratio');
    if (!btn) return;
    presetId = btn.dataset.id;
    ratio = preset().ratio;
    view.ratios.querySelectorAll('.ratio').forEach((n) => n.classList.toggle('on', n === btn));
    view.presetTip.textContent = preset().tip;
    // 换比例后每张都要重新夹紧偏移，否则会出现露白
    items.forEach((it) => {
      if (it.ready) clampState(it.state, it.width, it.height, frame.w, frame.h);
    });
    layout();
    persist();
  });

  root.querySelector('.tools').addEventListener('click', async (e) => {
    const btn = e.target.closest('.tool');
    if (!btn) return;
    const act = btn.dataset.act;

    if (act === 'add') {
      const files = await openFilePicker({ multiple: true });
      if (files?.length) await addFiles(files);
      return;
    }

    const item = active();
    if (!item?.ready) {
      toast('请先选一张图片');
      return;
    }

    if (act === 'rotate') item.state.rot = (item.state.rot + 90) % 360;
    else if (act === 'flip') item.state.flip = !item.state.flip;
    else if (act === 'center') {
      item.state.nx = 0;
      item.state.ny = 0;
    } else if (act === 'reset') {
      // 居中只挪位置；重置要把旋转、镜像、缩放一起还原，否则调乱了没法回头
      item.state.rot = 0;
      item.state.flip = false;
      item.state.zoom = 1;
      item.state.nx = 0;
      item.state.ny = 0;
      syncZoomUI();
    } else return;

    clampState(item.state, item.width, item.height, frame.w, frame.h);
    draw();
    updateOutputInfo();
  });

  view.thumbs.addEventListener('click', async (e) => {
    if (e.target.closest('[data-del]')) {
      e.stopPropagation();
      items.splice(current, 1);
      if (!items.length) {
        current = -1;
        editing = null;
        view.drop.hidden = false;
        draw();
        renderThumbs();
        syncDownloadLabel();
        updateOutputInfo();
        return;
      }
      await selectItem(Math.min(current, items.length - 1));
      syncDownloadLabel();
      return;
    }

    if (e.target.closest('[data-add]')) {
      const files = await openFilePicker({ multiple: true });
      if (files?.length) await addFiles(files);
      return;
    }

    const thumb = e.target.closest('.thumb');
    if (thumb) await selectItem(Number(thumb.dataset.i));
  });

  view.zoom.addEventListener('input', () => {
    const item = active();
    if (!item?.ready) return;
    const z = Number(view.zoom.value) / 100;
    zoomAt(item.state, 0, 0, frame.w, frame.h, z);
    clampState(item.state, item.width, item.height, frame.w, frame.h);
    draw();
    syncZoomUI();
  });

  /* ---------------- 指针交互 ---------------- */

  const pointers = new Map();
  let dragStart = null;
  let pinchStart = null;

  function localPoint(e) {
    const r = view.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function pinchInfo() {
    const [a, b] = [...pointers.values()];
    return {
      d: Math.hypot(b.x - a.x, b.y - a.y) || 1,
      mx: (a.x + b.x) / 2,
      my: (a.y + b.y) / 2,
    };
  }

  function onPointerDown(e) {
    const item = active();
    if (!item?.ready) return;
    view.canvas.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, localPoint(e));
    view.canvas.classList.add('dragging');

    if (pointers.size === 1) {
      const p = localPoint(e);
      dragStart = { x: p.x, y: p.y, nx: item.state.nx, ny: item.state.ny };
      pinchStart = null;
    } else if (pointers.size === 2) {
      const info = pinchInfo();
      pinchStart = { ...info, zoom: item.state.zoom, nx: item.state.nx, ny: item.state.ny };
      dragStart = null;
    }
  }

  function onPointerMove(e) {
    if (!pointers.has(e.pointerId)) return;
    const item = active();
    if (!item?.ready) return;

    const p = localPoint(e);
    pointers.set(e.pointerId, p);

    if (pointers.size === 1 && dragStart) {
      item.state.nx = dragStart.nx + (p.x - dragStart.x) / frame.w;
      item.state.ny = dragStart.ny + (p.y - dragStart.y) / frame.h;
    } else if (pointers.size === 2 && pinchStart) {
      const info = pinchInfo();
      const nextZoom = clamp(
        (pinchStart.zoom * info.d) / pinchStart.d,
        ZOOM_MIN,
        ZOOM_MAX
      );

      item.state.zoom = pinchStart.zoom;
      item.state.nx = pinchStart.nx;
      item.state.ny = pinchStart.ny;

      zoomAt(
        item.state,
        pinchStart.mx - frame.w / 2,
        pinchStart.my - frame.h / 2,
        frame.w,
        frame.h,
        nextZoom
      );
      item.state.nx += (info.mx - pinchStart.mx) / frame.w;
      item.state.ny += (info.my - pinchStart.my) / frame.h;
    } else {
      return;
    }

    clampState(item.state, item.width, item.height, frame.w, frame.h);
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
      const item = active();
      if (!item) return;
      const p = [...pointers.values()][0];
      dragStart = { x: p.x, y: p.y, nx: item.state.nx, ny: item.state.ny };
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
      const item = active();
      if (!item?.ready) return;
      e.preventDefault();
      const p = localPoint(e);
      const nextZoom = clamp(
        item.state.zoom * Math.exp(-e.deltaY * 0.0016),
        ZOOM_MIN,
        ZOOM_MAX
      );
      zoomAt(
        item.state,
        p.x - (frame.x + frame.w / 2),
        p.y - (frame.y + frame.h / 2),
        frame.w,
        frame.h,
        nextZoom
      );
      clampState(item.state, item.width, item.height, frame.w, frame.h);
      draw();
      syncZoomUI();
    },
    { passive: false }
  );

  view.canvas.addEventListener('dblclick', () => {
    const item = active();
    if (!item?.ready) return;
    Object.assign(item.state, { zoom: 1, nx: 0, ny: 0 });
    clampState(item.state, item.width, item.height, frame.w, frame.h);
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
    persist();
  });

  view.bg.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    bgMode = btn.dataset.bgId;
    syncBgUI();
    persist();
  });

  // 拖动过程中不写 localStorage，松手才记，否则一次拖动写几十遍
  view.quality.addEventListener('input', () => {
    quality = Number(view.quality.value) / 100;
    syncQualityUI();
  });
  view.quality.addEventListener('change', persist);

  view.size.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    sizeMode = btn.dataset.sizeId;
    view.size.querySelectorAll('.chip').forEach((n) => n.classList.toggle('on', n === btn));
    updateOutputInfo();
    persist();
  });

  /* ---------------- 导出 ---------------- */

  async function encodeItem(item) {
    const out = resolveOutput(item);
    // null 表示不铺底色，PNG 才有意义；JPG 上透明会被浏览器填黑，syncQualityUI 已挡住
    const fill = bgMode === 'none' ? null : bgMode === 'black' ? '#000000' : '#ffffff';
    const canvas = await renderItem(item, item.state, out.w, out.h, fill);
    const mime = format === 'png' ? 'image/png' : 'image/jpeg';
    const blob = await canvasToBlob(canvas, mime, quality);
    return { blob, out };
  }

  view.download.addEventListener('click', async () => {
    const targets = items.filter((i) => i.ready);
    if (!targets.length || busy) return;

    busy = true;
    syncDownloadLabel();
    const ext = format === 'png' ? 'png' : 'jpg';

    try {
      if (targets.length === 1) {
        view.download.textContent = '正在生成…';
        const { blob } = await encodeItem(targets[0]);
        const how = saveImages([{ blob, name: timestampName('crop', ext) }]);
        toast(how === 'sheet' ? '长按图片，选择「存储到照片」' : '已导出');
      } else if (isIOS()) {
        // iOS：逐张长按保存比 zip 实用得多，用户要的是相册里的图，不是压缩包
        const files = [];
        for (let i = 0; i < targets.length; i += 1) {
          view.download.textContent = `处理中 ${i + 1} / ${targets.length}`;
          const { blob } = await encodeItem(targets[i]);
          files.push({
            blob,
            name: `${baseName(targets[i].name, `image-${i + 1}`)}.${ext}`,
          });
          await tick();
        }
        saveImages(files);
        toast(`共 ${files.length} 张，逐张长按保存`);
      } else {
        // 多张打成一个 zip，避免浏览器拦截连续下载
        const zip = createZip();
        for (let i = 0; i < targets.length; i += 1) {
          view.download.textContent = `处理中 ${i + 1} / ${targets.length}`;
          const { blob } = await encodeItem(targets[i]);
          zip.add(`${baseName(targets[i].name, `image-${i + 1}`)}.${ext}`, blob);
          await tick(); // 让界面有机会刷新进度
        }
        view.download.textContent = '正在打包…';
        const zipBlob = await zip.build();
        saveImages([{ blob: zipBlob, name: timestampName(`crop-${targets.length}张`, 'zip') }]);
        toast(`已打包 ${targets.length} 张`);
      }
    } catch (err) {
      toast(err.message || '导出失败');
    } finally {
      busy = false;
      syncDownloadLabel();
    }
  });

  /* ---------------- 生命周期 ---------------- */

  // 先恢复上次的设置，后面所有同步都以它为准
  restore();

  const detachInput = attachImageInput({
    zone: view.drop,
    onFiles: addFiles,
    onError: (err) => toast(err.message || '读取失败'),
  });

  const observer = new ResizeObserver(() => layout());
  observer.observe(view.stage);

  syncQualityUI();
  syncBgUI();
  syncZoomUI();
  syncDownloadLabel();

  return {
    root,
    destroy() {
      detachInput();
      observer.disconnect();
      loadToken += 1;
      editing = null;
      items = [];
    },
  };
}
