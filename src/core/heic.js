/**
 * HEIC / HEIF 解码。
 *
 * 为什么必须做：iPhone 默认拍 HEIC，Chrome、Edge、Firefox 全都解不了。
 * 不做这一步，目标用户里占大头的那部分人，会在上传第一张图时就卡死。
 *
 * 代价是 2MB 的解码库（libheif 编译成 wasm）。所以它必须按需加载——
 * 只有真的遇到 HEIC 文件时才去拉，普通用户完全感知不到。
 */

let loaderPromise = null;

/**
 * 按需加载解码库，失败后允许重试。
 *
 * 注意 bundle 导出的 default 是个**工厂函数**，调用之后才拿到 Module 对象，
 * 里面才有 HeifDecoder。直接拿 default 当模块用会得到一堆 undefined。
 */
function loadLibheif() {
  if (!loaderPromise) {
    loaderPromise = import('../vendor/libheif.js')
      .then(async (mod) => {
        const instance = mod.default();
        // 等 wasm 运行时就绪，否则 HeifDecoder 还不可用
        if (instance.ready && typeof instance.ready.then === 'function') {
          await instance.ready;
        } else if (!instance.calledRun) {
          await new Promise((resolve) => {
            instance.onRuntimeInitialized = resolve;
          });
        }
        return instance;
      })
      .catch((err) => {
        loaderPromise = null; // 下次还能再试
        throw new Error(`HEIC 解码组件加载失败：${err.message}`);
      });
  }
  return loaderPromise;
}

/** 提前预热，用户点「选择图片」时就开始下载，省掉等待。 */
export function preloadHeicDecoder() {
  loadLibheif().catch(() => {
    /* 预热失败不打扰用户，真正用到时还会再报 */
  });
}

/**
 * 把 HEIC 文件转成 JPEG Blob。
 * 转完之后下游所有流程（预览、裁剪、压缩、导出）都不需要感知 HEIC 的存在。
 *
 * @param {Blob} file
 * @param {number} quality JPEG 质量，0.95 基本无损
 * @returns {Promise<File>}
 */
export async function convertHeic(file, quality = 0.95) {
  const libheif = await loadLibheif();

  const buffer = await file.arrayBuffer();
  const decoder = new libheif.HeifDecoder();

  let images;
  try {
    images = decoder.decode(new Uint8Array(buffer));
  } catch (err) {
    throw new Error(`这个 HEIC 文件无法解析：${err.message}`);
  }

  if (!images || !images.length) {
    throw new Error('HEIC 文件里没有可用的图像');
  }

  // 连拍或 Live Photo 会是多帧，取第一帧
  const image = images[0];
  const width = image.get_width();
  const height = image.get_height();

  if (!width || !height) {
    throw new Error('HEIC 图像尺寸异常');
  }

  const imageData = await new Promise((resolve, reject) => {
    const data = new Uint8ClampedArray(width * height * 4);
    image.display({ data, width, height }, (result) => {
      if (!result) reject(new Error('HEIC 像素解码失败'));
      else resolve(result);
    });
  });

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.putImageData(imageData, 0, 0);

  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('HEIC 转码失败'))),
      'image/jpeg',
      quality
    );
  });

  const name = (file.name || 'image.heic').replace(/\.(heic|heif)$/i, '.jpg');
  return new File([blob], name, { type: 'image/jpeg' });
}
