/**
 * 图片来源：文件选择、拖拽、粘贴，三种入口统一成一个接口。
 * 全部走浏览器本地解码，不会产生任何网络请求。
 */

import { isHeic } from './utils.js';

/** 把 Blob 解码成可直接绘制的 HTMLImageElement。 */
export function loadImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.decoding = 'sync';
    img.onload = () => {
      URL.revokeObjectURL(url);
      if (!img.naturalWidth || !img.naturalHeight) {
        reject(new Error('图片尺寸异常'));
        return;
      }
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('无法解码这张图片'));
    };
    img.src = url;
  });
}

/**
 * 从 File 读取图片。HEIC 会给出明确提示，而不是让用户面对一句"加载失败"。
 */
export async function readFile(file) {
  if (!file) throw new Error('没有选择文件');

  const looksImage = (file.type || '').startsWith('image/');
  if (!looksImage && !isHeic(file)) {
    throw new Error('这不是图片文件');
  }
  if (isHeic(file)) {
    throw new Error('iPhone 的 HEIC 格式浏览器无法直接读取，请先在相册里「导出为 JPG」');
  }

  const img = await loadImage(file);
  return {
    img,
    name: file.name || 'image',
    size: file.size,
    type: file.type || 'image/jpeg',
    width: img.naturalWidth,
    height: img.naturalHeight,
  };
}

/** 打开系统文件选择框。multiple 为 true 时允许多选。 */
export function openFilePicker({ accept = 'image/*', multiple = false } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.style.display = 'none';
    input.addEventListener('change', () => {
      const files = Array.from(input.files || []);
      input.remove();
      resolve(multiple ? files : files[0] || null);
    });
    // 用户取消时不会触发 change，靠 focus 兜底回收
    window.addEventListener(
      'focus',
      () => setTimeout(() => input.remove(), 1000),
      { once: true }
    );
    document.body.appendChild(input);
    input.click();
  });
}

/** 从 FileList / DataTransfer 里挑出能处理的图片。 */
function pickImages(list) {
  return Array.from(list || []).filter(
    (f) => (f.type || '').startsWith('image/') || isHeic(f)
  );
}

/**
 * 给一个区域绑定「点击 / 拖拽 / 粘贴」三种上传方式，支持一次多张。
 * 返回解绑函数，工具切换时必须调用，否则粘贴事件会叠加。
 */
export function attachImageInput({ zone, onFiles, onError }) {
  const handle = (files) => {
    if (!files || !files.length) return;
    Promise.resolve(onFiles(files)).catch((err) => onError?.(err));
  };

  const onClick = () => {
    openFilePicker({ multiple: true }).then((files) => handle(files));
  };

  const onDragOver = (e) => {
    e.preventDefault();
    zone.classList.add('over');
  };
  const onDragLeave = (e) => {
    if (!zone.contains(e.relatedTarget)) zone.classList.remove('over');
  };
  const onDrop = (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    handle(pickImages(e.dataTransfer?.files));
  };

  const onPaste = (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length) {
      e.preventDefault();
      handle(files);
    }
  };

  zone.addEventListener('click', onClick);
  zone.addEventListener('dragover', onDragOver);
  zone.addEventListener('dragleave', onDragLeave);
  zone.addEventListener('drop', onDrop);
  window.addEventListener('paste', onPaste);

  return () => {
    zone.removeEventListener('click', onClick);
    zone.removeEventListener('dragover', onDragOver);
    zone.removeEventListener('dragleave', onDragLeave);
    zone.removeEventListener('drop', onDrop);
    window.removeEventListener('paste', onPaste);
  };
}
