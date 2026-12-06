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

/**
 * 打开系统文件选择框。multiple 为 true 时允许多选。
 *
 * 坑：iOS Safari 上「动态创建 + display:none」的 file input 不可靠，
 * 多选会被系统当成单选，用户明明选了几张，change 里只有一个文件。
 * 所以这里预置一个稳定的 input 在 DOM 里，用离屏定位代替 display:none，
 * 并且每次打开前清空 value —— 否则重复选同一个文件不会触发 change。
 */
let pickerInput = null;

function getPickerInput() {
  if (pickerInput?.isConnected) return pickerInput;
  pickerInput = document.createElement('input');
  pickerInput.type = 'file';
  pickerInput.id = 'global-file-picker';
  // 不能用 display:none：iOS Safari 不会打开选择器，或者打开但只给一张
  pickerInput.style.cssText =
    'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
  document.body.appendChild(pickerInput);
  return pickerInput;
}

export function openFilePicker({ accept = 'image/*', multiple = false } = {}) {
  const input = getPickerInput();
  input.accept = accept;
  input.multiple = multiple;
  input.value = '';

  return new Promise((resolve) => {
    const onChange = () => {
      input.removeEventListener('change', onChange);
      const files = Array.from(input.files || []);
      resolve(multiple ? files : files[0] || null);
    };
    input.addEventListener('change', onChange);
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
