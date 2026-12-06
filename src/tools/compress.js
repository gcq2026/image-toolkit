/**
 * 压缩模块（支持批量）。
 *
 * 核心不是「降低画质」，而是「在满足硬性体积限制的前提下尽量保住画质」。
 * 所以策略是：先二分逼近画质，画质压到底还不够，再降分辨率。
 * 顺序反了就会得到一张糊得没法看的图。
 *
 * 批量时逐张顺序处理——并发压 9 张会让主线程彻底卡死，进度也没法反馈。
 */

import { baseName, createItem, prepareItem, tick } from '../core/batch.js';
import { attachImageInput, loadImage, openFilePicker } from '../core/image-source.js';
import { makePreviewUrl, renderResized } from '../core/renderer.js';
import {
  canvasToBlob,
  clamp,
  debounce,
  formatBytes,
  isHeic,
  isTouchDevice,
  parseKB,
  timestampName,
} from '../core/utils.js';
import { createZip } from '../core/zip.js';
import { isIOS, saveImages } from '../ui/save.js';
import { toast } from '../ui/toast.js';

const MIME = { jpeg: 'image/jpeg', webp: 'image/webp', png: 'image/png' };

const EDGES = [
  { id: 'none', label: '原尺寸' },
  { id: '2048', label: '2048' },
  { id: '1600', label: '1600' },
  { id: '1280', label: '1280' },
];

const PRESETS = [100, 200, 500, 1024, 2048];

/** 对比预览的长边。太小看不清压缩痕迹，太大浪费内存。 */
const PREVIEW_EDGE = 820;

const ICON_UPLOAD =
  '<svg viewBox="0 0 24 24"><path d="M4 16l4.6-4.6a2 2 0 012.8 0L16 16"/><path d="M14 14l1.6-1.6a2 2 0 012.8 0L20 14"/><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9" r="1.3"/></svg>';

/** 检测浏览器是否支持 WebP 编码。 */
function supportsWebp() {
  try {
    return document
      .createElement('canvas')
      .toDataURL('image/webp')
      .startsWith('data:image/webp');
  } catch {
    return false;
  }
}

/**
 * 在给定 canvas 上找到能满足目标体积的最高画质。
 * 返回的 ok 表示是否真的压到了目标以内。
 */
async function fitQuality(canvas, mime, targetBytes) {
  // PNG 是无损格式，quality 参数无效，只能靠缩尺寸
  if (mime === 'image/png') {
    const blob = await canvasToBlob(canvas, mime);
    return { blob, quality: 1, ok: !targetBytes || blob.size <= targetBytes };
  }

  const HIGH = 0.95;
  const LOW = 0.35;

  const top = await canvasToBlob(canvas, mime, HIGH);
  if (!targetBytes || top.size <= targetBytes) {
    return { blob: top, quality: HIGH, ok: true };
  }

  let lo = LOW;
  let hi = HIGH;
  let best = null;

  // 6 次二分，精度足够（体积对画质不是严格单调，留点余量）
  for (let i = 0; i < 6; i += 1) {
    const mid = (lo + hi) / 2;
    const blob = await canvasToBlob(canvas, mime, mid);
    if (blob.size <= targetBytes) {
      best = { blob, quality: mid };
      lo = mid;
    } else {
      hi = mid;
    }
  }

  if (best) return { ...best, ok: true };

  const floor = await canvasToBlob(canvas, mime, LOW);
  return { blob: floor, quality: LOW, ok: floor.size <= targetBytes };
}

export function createCompressTool() {
  const touch = isTouchDevice();

  const root = document.createElement('div');
  root.className = 'workspace';
  root.innerHTML = `
    <div class="editor">
      <div class="stage">
        <div class="compare" data-compare hidden>
          <figure>
            <div class="ph" data-ph-orig></div>
            <figcaption data-cap-orig>原图</figcaption>
          </figure>
          <figure>
            <div class="ph" data-ph-out></div>
            <figcaption data-cap-out>压缩后</figcaption>
          </figure>
        </div>
        <div class="drop" data-drop>
          <div class="icon">${ICON_UPLOAD}</div>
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
        <h2>目标体积</h2>
        <div class="field">
          <input type="number" data-target min="10" max="20000" step="10" value="500" inputmode="numeric">
          <span class="unit">KB</span>
        </div>
        <div class="chips-grid" style="margin-top:9px;grid-template-columns:repeat(5,1fr)" data-presets>
          ${PRESETS.map(
            (kb) =>
              `<button class="chip${kb === 500 ? ' on' : ''}" data-kb="${kb}">${
                kb >= 1024 ? `${kb / 1024}MB` : `${kb}KB`
              }</button>`
          ).join('')}
        </div>
      </div>

      <div class="card">
        <h2>选项</h2>
        <div class="row">
          <label>格式</label>
          <div class="chips-grid" data-format style="grid-template-columns:repeat(3,1fr)">
            <button class="chip on" data-fmt="jpeg">JPG</button>
            <button class="chip" data-fmt="webp">WebP</button>
            <button class="chip" data-fmt="png">PNG</button>
          </div>
        </div>
        <div class="row">
          <label>最长边</label>
          <div class="chips-grid" data-edge style="grid-template-columns:repeat(4,1fr)">
            ${EDGES.map(
              (e) =>
                `<button class="chip${e.id === 'none' ? ' on' : ''}" data-edge-id="${e.id}">${e.label}</button>`
            ).join('')}
          </div>
        </div>
      </div>

      <div class="card">
        <h2>结果</h2>
        <div class="stats">
          <div class="stat"><span class="k">原图</span><span class="v" data-orig>—</span></div>
          <div class="stat"><span class="k">输出</span><span class="v" data-out>—</span></div>
          <div class="stat"><span class="k">画质</span><span class="v" data-q>—</span></div>
          <div class="stat"><span class="k">体积变化</span><span class="v" data-delta>—</span></div>
          <div class="stat"><span class="k">合计</span><span class="v" data-total>—</span></div>
        </div>
      </div>

      <button class="btn-primary" data-download disabled>下载图片</button>
      <p class="hint">先在画质上找平衡，画质压到底仍超标才会缩尺寸。<br>PNG 为无损格式，只能靠缩小尺寸来减体积。</p>
    </div>
  `;

  const view = {
    drop: root.querySelector('[data-drop]'),
    compare: root.querySelector('[data-compare]'),
    thumbs: root.querySelector('[data-thumbs]'),
    phOrig: root.querySelector('[data-ph-orig]'),
    phOut: root.querySelector('[data-ph-out]'),
    capOrig: root.querySelector('[data-cap-orig]'),
    capOut: root.querySelector('[data-cap-out]'),
    target: root.querySelector('[data-target]'),
    presets: root.querySelector('[data-presets]'),
    format: root.querySelector('[data-format]'),
    edge: root.querySelector('[data-edge]'),
    orig: root.querySelector('[data-orig]'),
    out: root.querySelector('[data-out]'),
    q: root.querySelector('[data-q]'),
    delta: root.querySelector('[data-delta]'),
    total: root.querySelector('[data-total]'),
    download: root.querySelector('[data-download]'),
  };

  /** @type {Array<ReturnType<typeof createItem>>} */
  let items = [];
  let current = -1;
  let runId = 0;
  let busy = false;
  let warnedGrow = false;

  /** 当前项的原图预览，只保留一份 */
  let origPreview = { id: '', url: '' };

  let targetKB = 500;
  let fmt = 'jpeg';
  let maxEdge = null;

  const active = () => (current >= 0 ? items[current] : null);

  if (!supportsWebp()) {
    const btn = view.format.querySelector('[data-fmt="webp"]');
    if (btn) btn.remove();
  }

  /* ---------------- 单张压缩 ---------------- */

  async function compressOne(item) {
    const target = targetKB ? Math.round(targetKB * 1024) : null;
    const mime = MIME[fmt];
    const bg = fmt === 'png' ? null : '#ffffff';

    let edge = maxEdge;
    let final = null;

    for (let attempt = 0; attempt < 6; attempt += 1) {
      const { canvas, width, height } = renderResized(item.img, edge, bg);
      const fitted = await fitQuality(canvas, mime, target);
      final = { ...fitted, canvas, width, height };

      if (!target || fitted.blob.size <= target) break;

      // 画质已经压到底还超标，缩小尺寸再来一轮
      const baseEdge = edge || Math.max(item.width, item.height);
      const next = Math.round(baseEdge * 0.78);
      if (next < 320) break;
      edge = next;
    }

    return {
      blob: final.blob,
      quality: final.quality,
      width: final.width,
      height: final.height,
      previewUrl: makePreviewUrl(final.canvas, PREVIEW_EDGE),
    };
  }

  /**
   * 批量压缩。当前这一张优先，让用户尽快看到结果。
   */
  async function compressAll() {
    const ready = items.filter((i) => i.ready);
    if (!ready.length) return;

    const id = (runId += 1);
    busy = true;
    syncDownloadLabel();

    const order = [active(), ...items].filter(Boolean);
    const seen = new Set();
    const queue = [];
    for (const it of order) {
      if (it.ready && !seen.has(it.id)) {
        seen.add(it.id);
        queue.push(it);
      }
    }

    try {
      for (let i = 0; i < queue.length; i += 1) {
        if (id !== runId) return;
        const item = queue[i];

        if (queue.length > 1) {
          view.download.textContent = `压缩中 ${i + 1} / ${queue.length}`;
        } else {
          view.download.textContent = '正在压缩…';
        }

        // 每次只解码一张原图，用完立刻丢弃，控制内存峰值
        const img = await loadImage(item.file);
        item.img = img;
        try {
          item.result = await compressOne(item);
        } finally {
          item.img = null;
        }

        if (id !== runId) return;
        renderThumbs();
        if (item === active()) renderResult();
        // 合计要跟着每张的完成刷新，不能只在当前项变化时才更新
        updateTotal();
        await tick();
      }

      if (id === runId && queue.length > 1) {
        const grow = queue.find(
          (it) => it.result && it.result.blob.size > it.size * 1.02
        );
        if (grow && !warnedGrow) {
          warnedGrow = true;
          toast('部分原图已经压得很紧，再压反而更大，建议直接用原图');
        }
      }
    } catch (err) {
      if (id === runId) toast(err.message || '压缩失败');
    } finally {
      if (id === runId) {
        busy = false;
        syncDownloadLabel();
      }
    }
  }

  const scheduleCompress = debounce(compressAll, 300);

  /* ---------------- 渲染 ---------------- */

  function syncDownloadLabel() {
    const n = items.filter((i) => i.ready).length;
    if (!n) {
      view.download.textContent = '下载图片';
      view.download.disabled = true;
      return;
    }
    if (busy) {
      view.download.disabled = true;
      return;
    }
    view.download.disabled = false;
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
          const tag = it.result ? formatBytes(it.result.blob.size) : '';
          return `<button class="${cls}" data-i="${i}" title="${it.error || it.name}">
            ${inner}<i>${i + 1}</i>
            ${tag ? `<s>${tag}</s>` : ''}
            ${i === current ? '<b data-del>×</b>' : ''}
          </button>`;
        })
        .join('') + '<button class="thumb-add" data-add aria-label="添加图片">+</button>';
  }

  async function ensureOrigPreview(item) {
    if (origPreview.id === item.id) return origPreview.url;
    const img = await loadImage(item.file);
    const { canvas } = renderResized(img, PREVIEW_EDGE, '#ffffff');
    const url = makePreviewUrl(canvas, PREVIEW_EDGE);
    origPreview = { id: item.id, url };
    return url;
  }

  function renderResult() {
    const item = active();
    if (!item) {
      view.compare.hidden = true;
      view.orig.textContent = '—';
      view.out.textContent = '—';
      view.q.textContent = '—';
      view.delta.textContent = '—';
      view.total.textContent = '—';
      return;
    }

    view.compare.hidden = false;
    view.drop.hidden = true;

    const res = item.result;
    view.orig.textContent = `${item.width}×${item.height} · ${formatBytes(item.size)}`;
    view.capOrig.textContent = `原图 ${formatBytes(item.size)}`;

    if (!res) {
      view.out.textContent = '处理中…';
      view.q.textContent = '—';
      view.delta.textContent = '—';
      view.capOut.textContent = '压缩后';
      view.phOut.style.backgroundImage = '';
      updateTotal();
      return;
    }

    view.out.textContent = `${res.width}×${res.height} · ${formatBytes(res.blob.size)}`;
    view.q.textContent = fmt === 'png' ? '无损' : `${Math.round(res.quality * 100)}%`;
    view.capOut.textContent = `压缩后 ${formatBytes(res.blob.size)}`;

    const saved = item.size > 0 ? 1 - res.blob.size / item.size : 0;
    const over = targetKB && res.blob.size > targetKB * 1024;
    view.delta.textContent = saved > 0 ? `-${Math.round(saved * 100)}%` : '变大';

    view.out.classList.toggle('good', !over);
    view.out.classList.toggle('warn', Boolean(over));
    view.delta.classList.toggle('good', saved > 0.02);
    view.delta.classList.toggle('warn', saved <= 0.02);

    view.phOut.style.backgroundImage = `url("${res.previewUrl}")`;
    updateTotal();
  }

  function updateTotal() {
    const done = items.filter((i) => i.result);

    if (items.length <= 1) {
      view.total.textContent = '单张';
      return;
    }
    if (done.length < items.length) {
      view.total.textContent = `已完成 ${done.length} / ${items.length}`;
      return;
    }

    const inSum = done.reduce((s, i) => s + i.size, 0);
    const outSum = done.reduce((s, i) => s + i.result.blob.size, 0);
    const pct = inSum > 0 ? Math.round((1 - outSum / inSum) * 100) : 0;
    view.total.textContent = `${done.length} 张 · ${formatBytes(inSum)} → ${formatBytes(outSum)}（-${pct}%）`;
  }

  async function selectItem(index) {
    if (index < 0 || index >= items.length) return;
    current = index;
    renderThumbs();
    renderResult();

    const item = active();
    if (!item?.ready) return;

    const url = await ensureOrigPreview(item);
    if (active() !== item) return;
    view.phOrig.style.backgroundImage = `url("${url}")`;
    if (item.result) {
      view.phOut.style.backgroundImage = `url("${item.result.previewUrl}")`;
    }
  }

  /* ---------------- 载入 ---------------- */

  async function addFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;

    if (list.some((f) => isHeic(f))) {
      toast('正在转换 HEIC 照片，首次需要加载解码组件，请稍等…', 6000);
    }

    const added = [];
    for (const file of list) {
      const item = createItem(file);
      items.push(item);
      added.push(item);
    }
    renderThumbs();
    view.drop.hidden = true;
    if (added.length > 1) toast(`已选择 ${added.length} 张，正在解码…`);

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
      toast(`${failed.length} 张无法读取：${failed[0].error || '格式不支持'}`);
    }

    const firstReady = items.findIndex((i) => i.ready);
    if (firstReady >= 0) await selectItem(current >= 0 ? current : firstReady);
    await compressAll();
  }

  /* ---------------- 交互 ---------------- */

  view.target.addEventListener('input', () => {
    const kb = parseKB(view.target.value);
    if (kb) {
      targetKB = clamp(kb, 10, 20000);
      syncPresets();
      scheduleCompress();
    }
  });

  function syncPresets() {
    view.presets.querySelectorAll('.chip').forEach((n) => {
      n.classList.toggle('on', Number(n.dataset.kb) === targetKB);
    });
  }

  view.presets.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    targetKB = Number(btn.dataset.kb);
    view.target.value = String(targetKB);
    syncPresets();
    compressAll();
  });

  view.format.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    fmt = btn.dataset.fmt;
    view.format.querySelectorAll('.chip').forEach((n) => n.classList.toggle('on', n === btn));
    compressAll();
  });

  view.edge.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    const id = btn.dataset.edgeId;
    maxEdge = id === 'none' ? null : Number(id);
    view.edge.querySelectorAll('.chip').forEach((n) => n.classList.toggle('on', n === btn));
    compressAll();
  });

  view.thumbs.addEventListener('click', async (e) => {
    if (e.target.closest('[data-del]')) {
      e.stopPropagation();
      items.splice(current, 1);
      if (!items.length) {
        current = -1;
        view.drop.hidden = false;
        renderThumbs();
        renderResult();
        syncDownloadLabel();
        return;
      }
      await selectItem(Math.min(current, items.length - 1));
      updateTotal();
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

  /* ---------------- 导出 ---------------- */

  view.download.addEventListener('click', async () => {
    const targets = items.filter((i) => i.result);
    if (!targets.length || busy) return;

    const ext = fmt === 'png' ? 'png' : fmt === 'webp' ? 'webp' : 'jpg';

    try {
      if (targets.length === 1) {
        const blob = targets[0].result.blob;
        const how = saveImages([{ blob, name: timestampName('compress', ext) }]);
        toast(
          how === 'sheet'
            ? `长按图片，选择「存储到照片」（${formatBytes(blob.size)}）`
            : `已导出 ${formatBytes(blob.size)}`
        );
        return;
      }

      if (isIOS()) {
        // iOS：zip 存进「文件」对普通用户没意义，直接给图让他长按进相册
        saveImages(
          targets.map((t, i) => ({
            blob: t.result.blob,
            name: `${baseName(t.name, `image-${i + 1}`)}.${ext}`,
          }))
        );
        toast(`共 ${targets.length} 张，逐张长按保存`);
        return;
      }

      const zip = createZip();
      for (let i = 0; i < targets.length; i += 1) {
        zip.add(`${baseName(targets[i].name, `image-${i + 1}`)}.${ext}`, targets[i].result.blob);
        await tick();
      }
      const blob = await zip.build();
      saveImages([{ blob, name: timestampName(`compress-${targets.length}张`, 'zip') }]);
      toast(`已打包 ${targets.length} 张`);
    } catch (err) {
      toast(err.message || '导出失败');
    }
  });

  /* ---------------- 生命周期 ---------------- */

  const detachInput = attachImageInput({
    zone: view.drop,
    onFiles: addFiles,
    onError: (err) => toast(err.message || '读取失败'),
  });

  return {
    root,
    destroy() {
      detachInput();
      runId += 1; // 让在途的压缩结果失效
      items = [];
    },
  };
}
