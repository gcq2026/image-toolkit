/**
 * iOS 保存面板。
 *
 * 为什么需要：iOS Safari 里点 <a download> 不会下载，而是打开图片预览，
 * 用户还得再长按 → 存储到照片。很多人到这一步就放弃了，以为没成功。
 *
 * 所以 iOS 上干脆不走下载，直接把成品大图摊开，明确告诉用户「长按保存」。
 * 多张时提供上一张/下一张，逐张长按即可。
 */

const SHEET_CLASS = 'save-sheet';

let active = null;

/**
 * 打开保存面板。
 * @param {Array<{blob: Blob, name: string}>} files
 */
export function openSaveSheet(files) {
  if (!files || !files.length) return;

  closeSaveSheet(); // 避免叠加

  const urls = files.map((f) => URL.createObjectURL(f.blob));
  let index = 0;

  const el = document.createElement('div');
  el.className = SHEET_CLASS;
  el.innerHTML = `
    <div class="save-sheet-head">
      <b>长按图片，选择「存储到照片」</b>
      <button class="save-sheet-close" aria-label="关闭">×</button>
    </div>
    <div class="save-sheet-body">
      <img alt="" draggable="false">
    </div>
    <div class="save-sheet-foot">
      <button class="save-sheet-nav" data-prev>上一张</button>
      <span class="save-sheet-count"></span>
      <button class="save-sheet-nav" data-next>下一张</button>
    </div>
  `;

  const img = el.querySelector('img');
  const count = el.querySelector('.save-sheet-count');
  const prev = el.querySelector('[data-prev]');
  const next = el.querySelector('[data-next]');
  const foot = el.querySelector('.save-sheet-foot');

  function render() {
    img.src = urls[index];
    count.textContent = `${index + 1} / ${urls.length}`;
    prev.disabled = index === 0;
    next.disabled = index === urls.length - 1;
    foot.style.display = urls.length > 1 ? '' : 'none';
  }

  prev.addEventListener('click', () => {
    if (index > 0) {
      index -= 1;
      render();
    }
  });
  next.addEventListener('click', () => {
    if (index < urls.length - 1) {
      index += 1;
      render();
    }
  });

  el.querySelector('.save-sheet-close').addEventListener('click', closeSaveSheet);
  el.addEventListener('click', (e) => {
    // 点背景也能关，但点图片本身不能关——否则长按会误触
    if (e.target === el || e.target.classList.contains('save-sheet-body')) {
      closeSaveSheet();
    }
  });

  document.body.appendChild(el);
  document.body.style.overflow = 'hidden';
  render();

  active = {
    el,
    urls,
    dispose() {
      urls.forEach((u) => URL.revokeObjectURL(u));
      el.remove();
      document.body.style.overflow = '';
    },
  };
}

export function closeSaveSheet() {
  if (active) {
    active.dispose();
    active = null;
  }
}
