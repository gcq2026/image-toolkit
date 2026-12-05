/**
 * 端到端验证：用真实 Chrome 跑一遍上传 → 裁剪 → 导出、上传 → 压缩 → 导出。
 * 只在开发时使用，依赖 puppeteer-core（不打包进产物）。
 *
 *   node tests/e2e.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, '.tmp-e2e');
const DOWNLOADS = path.join(TMP, 'downloads');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:5173';

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];

/* ---------------- 造一张测试图（手写 PNG 编码，避免引入图像库） ---------------- */

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePng(width, height, filePath) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor

  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);

  for (let y = 0; y < height; y += 1) {
    const off = y * rowSize;
    raw[off] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      const p = off + 1 + x * 3;
      raw[p] = (x * 255) / width;
      raw[p + 1] = (y * 255) / height;
      raw[p + 2] = ((x + y) * 255) / (width + height);
    }
  }

  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);

  fs.writeFileSync(filePath, png);
  return png.length;
}

/* ---------------- 断言 ---------------- */

let failed = 0;
function check(name, condition, detail = '') {
  if (condition) {
    console.log(`  ok  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/* ---------------- 主流程 ---------------- */

async function main() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(DOWNLOADS, { recursive: true });

  const srcImage = path.join(TMP, 'source.png');
  const bytes = makePng(3000, 2000, srcImage);
  console.log(`\n测试图：3000×2000 PNG，${(bytes / 1024).toFixed(0)} KB\n`);

  const executablePath = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
  if (!executablePath) throw new Error('找不到可用的 Chrome / Edge');

  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      // 直连公网，避免本地代理拦截非 localhost 的地址
      '--proxy-server=direct://',
      '--proxy-bypass-list=*',
    ],
    defaultViewport: { width: 1280, height: 820, deviceScaleFactor: 1 },
  });

  const page = await browser.newPage();
  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e)));

  const client = await page.createCDPSession();
  await client.send('Page.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: DOWNLOADS,
  });

  /* ---------- 裁剪 ---------- */

  console.log('裁剪模块');
  await page.goto(`${BASE}/#/crop`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-drop]');

  const chooser1 = page.waitForFileChooser();
  await page.click('[data-drop]');
  (await chooser1).accept([srcImage]);

  await page.waitForFunction(() => document.querySelector('[data-drop]').hidden === true, {
    timeout: 10000,
  });

  const initialSize = await page.$eval('[data-out-size]', (el) => el.textContent.trim());
  check('默认 3:4 竖图输出 1080×1440', initialSize === '1080 × 1440', `实际 ${initialSize}`);

  // 画布确实画上了东西
  const painted = await page.evaluate(() => {
    const cv = document.querySelector('[data-canvas]');
    const ctx = cv.getContext('2d');
    const { data } = ctx.getImageData(0, 0, cv.width, cv.height);
    let nonEmpty = 0;
    for (let i = 3; i < data.length; i += 4000) if (data[i] > 0) nonEmpty += 1;
    return nonEmpty;
  });
  check('预览画布已绘制内容', painted > 100, `非空采样点 ${painted}`);

  // 切到 1:1
  await page.click('[data-ratios] .ratio:nth-child(2)');
  await page.waitForFunction(
    () => document.querySelector('[data-out-size]').textContent.trim() === '1440 × 1440',
    { timeout: 3000 }
  ).catch(() => {});
  const squareSize = await page.$eval('[data-out-size]', (el) => el.textContent.trim());
  check('切换到 1:1 后输出 1440×1440', squareSize === '1440 × 1440', `实际 ${squareSize}`);

  // 旋转不应报错，且保持比例
  await page.click('[data-act="rotate"]');
  const afterRotate = await page.$eval('[data-out-size]', (el) => el.textContent.trim());
  check('旋转后仍按比例输出', afterRotate === '1440 × 1440', `实际 ${afterRotate}`);

  // 导出
  await page.click('[data-download]');
  const cropFile = await waitForDownload(DOWNLOADS, 8000);
  check('裁剪导出产生了文件', Boolean(cropFile), '未检测到下载文件');
  if (cropFile) {
    const st = fs.statSync(path.join(DOWNLOADS, cropFile));
    check('导出文件非空', st.size > 5000, `${st.size} 字节`);
  }

  await page.screenshot({ path: path.join(TMP, 'crop-desktop.png') });

  /* ---------- 压缩 ---------- */

  console.log('\n压缩模块');
  await page.goto(`${BASE}/#/compress`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-drop]');

  const chooser2 = page.waitForFileChooser();
  await page.click('[data-drop]');
  (await chooser2).accept([srcImage]);

  await page.waitForFunction(
    () => {
      const t = document.querySelector('[data-out]').textContent;
      return t.includes('·') && !t.includes('—');
    },
    { timeout: 20000 }
  );

  const outText = await page.$eval('[data-out]', (el) => el.textContent.trim());
  const outKB = parseKBFromText(outText);
  check('压缩后体积不超过 500KB 目标', outKB > 0 && outKB <= 520, `实际 ${outText}`);

  const qualityText = await page.$eval('[data-q]', (el) => el.textContent.trim());
  check('给出了实际画质值', /%$|无损/.test(qualityText), `实际 ${qualityText}`);

  const deltaText = await page.$eval('[data-delta]', (el) => el.textContent.trim());
  check('显示了体积变化', deltaText.includes('%'), `实际 ${deltaText}`);

  // 改成 200KB 应重新压到目标以内
  await page.click('[data-presets] .chip[data-kb="200"]');
  await page.waitForFunction(
    (prev) => document.querySelector('[data-out]').textContent !== prev,
    { timeout: 15000 },
    outText
  );
  await new Promise((r) => setTimeout(r, 400));
  const out200 = await page.$eval('[data-out]', (el) => el.textContent.trim());
  const kb200 = parseKBFromText(out200);
  check('切到 200KB 目标后达标', kb200 > 0 && kb200 <= 215, `实际 ${out200}`);

  await page.click('[data-download]');
  const zipFile = await waitForDownload(DOWNLOADS, 8000, cropFile);
  check('压缩导出产生了文件', Boolean(zipFile), '未检测到下载文件');

  await page.screenshot({ path: path.join(TMP, 'compress-desktop.png') });

  /* ---------- 移动端布局 ---------- */

  console.log('\n移动端布局');
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.goto(`${BASE}/#/crop`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-drop]');
  await page.screenshot({ path: path.join(TMP, 'crop-mobile.png') });

  const overflow = await page.evaluate(() => {
    return {
      docWidth: document.documentElement.scrollWidth,
      winWidth: window.innerWidth,
    };
  });
  check(
    '移动端无横向溢出',
    overflow.docWidth <= overflow.winWidth + 1,
    `${overflow.docWidth} > ${overflow.winWidth}`
  );

  /* ---------- 汇总 ---------- */

  check('运行期间无 JS 报错', errors.length === 0, errors.slice(0, 3).join(' | '));

  await browser.close();

  console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}\n`);
  process.exit(failed === 0 ? 0 : 1);
}

function parseKBFromText(text) {
  const m = text.match(/([\d.]+)\s*(KB|MB|B)\b/);
  if (!m) return -1;
  const v = Number(m[1]);
  if (m[2] === 'MB') return v * 1024;
  if (m[2] === 'KB') return v;
  return v / 1024;
}

async function waitForDownload(dir, timeout, ignore = null) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const files = fs
      .readdirSync(dir)
      .filter((f) => !f.endsWith('.crdownload') && f !== ignore);
    if (files.length) {
      const target = files[files.length - 1];
      const p = path.join(dir, target);
      // 等文件大小稳定
      let prev = -1;
      for (let i = 0; i < 20; i += 1) {
        const size = fs.statSync(p).size;
        if (size > 0 && size === prev) return target;
        prev = size;
        await new Promise((r) => setTimeout(r, 100));
      }
      return target;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

main().catch((err) => {
  console.error('\n运行失败：', err.message);
  process.exit(1);
});
