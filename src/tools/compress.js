/**
 * 压缩模块。
 *
 * 核心不是「降低画质」，而是「在满足硬性体积限制的前提下尽量保住画质」。
 * 所以策略是：先二分逼近画质，画质压到底还不够，再降分辨率。
 * 顺序反了就会得到一张糊得没法看的图。
 */

import { attachImageInput, openFilePicker, readFile } from '../core/image-source.js';
import { makePreviewUrl, renderResized } from '../core/renderer.js';
import {
  canvasToBlob,
  clamp,
  debounce,
  downloadBlob,
  formatBytes,
  isTouchDevice,
  parseKB,
  timestampName,
} from '../core/utils.js';
import { toast } from '../ui/toast.js';

const MIME = { jpeg: 'image/jpeg', webp: 'image/webp', png: 'image/png' };

const EDGES = [
  { id: 'none', label: '原尺寸' },
  { id: '2048', label: '2048' },
  { id: '1600', label: '1600' },
  { id: '1280', label: '1280' },
];

const PRESETS = [100, 200, 500, 1024, 2048];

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
            ? '从相册或文件中选一张，图片全程只在你的设备上处理'
            : '或者点击选择 · 也支持直接粘贴（Ctrl / ⌘ + V）'
        }</span>
        <div class="cta">选择图片</div>
      </div>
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
        </div>
      </div>

      <button class="btn-primary" data-download disabled>下载图片</button>
      <p class="hint">先在画质上找平衡，画质压到底仍超标才会缩尺寸。<br>PNG 为无损格式，只能靠缩小尺寸来减体积。</p>
    </div>
  `;

  const view = {
    drop: root.querySelector('[data-drop]'),
    compare: root.querySelector('[data-compare]'),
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
    download: root.querySelector('[data-download]'),
  };

  let image = null;
  let origPreviewUrl = '';
  let outPreviewUrl = '';
  let result = null;

  let targetKB = 500;
  let fmt = 'jpeg';
  let maxEdge = null;
  let runId = 0;
  let warnedGrow = false;

  if (!supportsWebp()) {
    const btn = view.format.querySelector('[data-fmt="webp"]');
    if (btn) btn.remove();
  }

  /* ---------------- 压缩主流程 ---------------- */

  async function runCompress() {
    if (!image) return;

    const id = (runId += 1);
    view.download.disabled = true;

    try {
      const target = targetKB ? Math.round(targetKB * 1024) : null;
      const mime = MIME[fmt];
      const bg = fmt === 'png' ? null : '#ffffff';

      let edge = maxEdge;
      let final = null;

      for (let attempt = 0; attempt < 6; attempt += 1) {
        const { canvas, width, height } = renderResized(image.img, edge, bg);
        const fitted = await fitQuality(canvas, mime, target);
        final = { ...fitted, canvas, width, height };

        if (id !== runId) return;
        if (!target || fitted.blob.size <= target) break;

        // 画质已经压到底还超标，缩小尺寸再来一轮
        const baseEdge = edge || Math.max(image.width, image.height);
        const next = Math.round(baseEdge * 0.78);
        if (next < 320) break;
        edge = next;
      }

      if (id !== runId) return;
      result = final;
      renderResult(final, target);
    } catch (err) {
      if (id === runId) toast(err.message || '压缩失败');
    } finally {
      if (id === runId) view.download.disabled = !result;
    }
  }

  const scheduleCompress = debounce(runCompress, 260);

  function renderResult(res, target) {
    const { blob, quality, width, height } = res;
    const origSize = image.size;

    view.orig.textContent = `${image.width}×${image.height} · ${formatBytes(origSize)}`;
    view.out.textContent = `${width}×${height} · ${formatBytes(blob.size)}`;
    view.q.textContent = fmt === 'png' ? '无损' : `${Math.round(quality * 100)}%`;

    const saved = origSize > 0 ? 1 - blob.size / origSize : 0;
    view.delta.textContent = saved > 0 ? `-${Math.round(saved * 100)}%` : '变大';

    const over = target && blob.size > target;
    view.out.classList.toggle('good', !over);
    view.out.classList.toggle('warn', Boolean(over));
    view.delta.classList.toggle('good', saved > 0.02);
    view.delta.classList.toggle('warn', saved <= 0.02);

    // makePreviewUrl 返回的是 dataURL，直接覆盖即可，无需释放
    outPreviewUrl = makePreviewUrl(res.canvas);
    view.phOut.style.backgroundImage = `url("${outPreviewUrl}")`;
    view.capOut.textContent = `压缩后 ${formatBytes(blob.size)}`;

    view.compare.hidden = false;
    view.drop.hidden = true;
    view.download.disabled = false;

    if (over) {
      toast('已尽力压缩，仍超过目标体积，试试换 WebP 或降低最长边');
    } else if (blob.size > origSize * 1.02 && !warnedGrow) {
      // 原图本身已经压得很紧，重新编码反而变大——这是真实且常见的边界情况
      warnedGrow = true;
      toast('原图已经压得很紧，再压反而更大，建议直接用原图');
    }
  }

  /* ---------------- 载入 ---------------- */

  async function loadFile(file) {
    try {
      const data = await readFile(file);
      image = data;
      result = null;

      const small = renderResized(data.img, 900, '#ffffff').canvas;
      origPreviewUrl = makePreviewUrl(small);      view.phOrig.style.backgroundImage = `url("${origPreviewUrl}")`;
      view.capOrig.textContent = `原图 ${data.width}×${data.height} · ${formatBytes(data.size)}`;
      view.orig.textContent = `${data.width}×${data.height} · ${formatBytes(data.size)}`;

      view.compare.hidden = false;
      view.drop.hidden = true;

      await runCompress();
    } catch (err) {
      toast(err.message || '图片读取失败');
    }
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
    runCompress();
  });

  view.format.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    fmt = btn.dataset.fmt;
    view.format.querySelectorAll('.chip').forEach((n) => n.classList.toggle('on', n === btn));
    runCompress();
  });

  view.edge.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    const id = btn.dataset.edgeId;
    maxEdge = id === 'none' ? null : Number(id);
    view.edge.querySelectorAll('.chip').forEach((n) => n.classList.toggle('on', n === btn));
    runCompress();
  });

  view.download.addEventListener('click', () => {
    if (!result) return;
    const ext = fmt === 'png' ? 'png' : fmt === 'webp' ? 'webp' : 'jpg';
    downloadBlob(result.blob, timestampName('compress', ext));
    toast(`已导出 ${formatBytes(result.blob.size)}`);
  });

  // 双击对比区可以换一张图
  view.compare.addEventListener('dblclick', async () => {
    const file = await openFilePicker();
    if (file) await loadFile(file);
  });

  /* ---------------- 生命周期 ---------------- */

  const detachInput = attachImageInput({
    zone: view.drop,
    onFile: loadFile,
    onError: (err) => toast(err.message || '读取失败'),
  });

  return {
    root,
    destroy() {
      detachInput();
      runId += 1; // 让在途的压缩结果失效
    },
  };
}
