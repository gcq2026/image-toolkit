/**
 * 端到端验证：真实 Chrome 跑完整链路。
 * 覆盖单张与批量两条路径，批量导出要校验 zip 能被标准解压工具正常读取。
 *
 *   node tests/e2e.mjs
 *   BASE_URL=http://101.43.93.64/image-toolkit node tests/e2e.mjs   # 测线上
 *
 * 注意 BASE 带 /image-toolkit 前缀：站点挂在子路径下，
 * 用根路径测等于没测到真实部署形态。本地起服务也要用父目录做根：
 *   cd .. && python -m http.server 5173
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, '.tmp-e2e');
const DOWNLOADS = path.join(TMP, 'downloads');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:5173/image-toolkit';

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];

/* ---------------- 造测试图（手写 PNG 编码，避免引入图像库） ---------------- */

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

function makePng(width, height, filePath, tint = 0) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;

  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);

  for (let y = 0; y < height; y += 1) {
    const off = y * rowSize;
    raw[off] = 0;
    for (let x = 0; x < width; x += 1) {
      const p = off + 1 + x * 3;
      raw[p] = ((x * 255) / width + tint) % 256;
      raw[p + 1] = (y * 255) / height;
      raw[p + 2] = (((x + y) * 255) / (width + height) + tint * 2) % 256;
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

/* ---------------- 校验 zip（用 python 的 zipfile，比自解析可信） ---------------- */

const PY_VERIFY = `
import zipfile, sys, json
z = zipfile.ZipFile(sys.argv[1])
bad = z.testzip()
def jpeg_size(data):
    i = 2
    while i < len(data) - 9:
        if data[i] != 0xFF:
            i += 1
            continue
        m = data[i+1]
        if m in (0xC0, 0xC1, 0xC2, 0xC3):
            h = int.from_bytes(data[i+5:i+7], 'big')
            w = int.from_bytes(data[i+7:i+9], 'big')
            return [w, h]
        if m in (0xD8, 0xD9) or 0xD0 <= m <= 0xD7:
            i += 2
            continue
        i += 2 + int.from_bytes(data[i+2:i+4], 'big')
    return None
out = {"corrupt": bad, "entries": []}
for i in z.infolist():
    entry = {"name": i.filename, "size": i.file_size}
    if i.filename.lower().endswith((".jpg", ".jpeg")):
        entry["dims"] = jpeg_size(z.read(i.filename))
    out["entries"].append(entry)
print(json.dumps(out))
`;

function inspectZip(filePath) {
  const raw = execFileSync('python', ['-c', PY_VERIFY, filePath], { encoding: 'utf8' });
  return JSON.parse(raw.trim());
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

function parseKB(text) {
  const m = String(text).match(/([\d.]+)\s*(KB|MB|B)\b/);
  if (!m) return -1;
  const v = Number(m[1]);
  if (m[2] === 'MB') return v * 1024;
  if (m[2] === 'KB') return v;
  return v / 1024;
}

async function waitForDownload(dir, timeout, ignore = []) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const files = fs
      .readdirSync(dir)
      .filter((f) => !f.endsWith('.crdownload') && !ignore.includes(f));
    if (files.length) {
      const target = files[files.length - 1];
      const p = path.join(dir, target);
      let prev = -1;
      for (let i = 0; i < 25; i += 1) {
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

/* ---------------- 主流程 ---------------- */

async function main() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(DOWNLOADS, { recursive: true });

  const imgA = path.join(TMP, 'a.png');
  const imgB = path.join(TMP, 'b.png');
  const imgC = path.join(TMP, 'c.png');
  const totalBytes = makePng(3000, 2000, imgA, 0) + makePng(2000, 3000, imgB, 60) + makePng(1600, 1600, imgC, 120);
  console.log(`\n测试图：3000×2000 / 2000×3000 / 1600×1600，共 ${(totalBytes / 1024).toFixed(0)} KB\n`);

  const executablePath = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
  if (!executablePath) throw new Error('找不到可用的 Chrome / Edge');

  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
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
  await client.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWNLOADS });

  /* ---------- 批量裁剪 ---------- */

  console.log('批量裁剪');
  await page.goto(`${BASE}/#/crop`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-drop]');

  const chooser1 = page.waitForFileChooser();
  await page.click('[data-drop]');
  (await chooser1).accept([imgA, imgB, imgC]);

  await page.waitForFunction(
    () => document.querySelectorAll('[data-thumbs] .thumb').length === 3,
    { timeout: 20000 }
  );
  check('三张图都进了缩略图条', true);

  await page.waitForFunction(
    () => !document.querySelector('[data-out-size]').textContent.includes('—'),
    { timeout: 10000 }
  );

  const size1 = await page.$eval('[data-out-size]', (el) => el.textContent.trim());
  check('默认 3:4 输出 1080×1440', size1 === '1080 × 1440', `实际 ${size1}`);

  const progress1 = await page.$eval('[data-progress]', (el) => el.textContent.trim());
  check('显示当前是第 1 张', progress1.includes('第 1 / 3'), `实际 ${progress1}`);

  // 切到第 2 张
  await page.click('[data-thumbs] .thumb:nth-child(2)');
  await page.waitForFunction(
    () => document.querySelector('[data-progress]').textContent.includes('第 2 / 3'),
    { timeout: 8000 }
  );
  check('切换到第 2 张生效', true);

  // 在画布上拖动，验证拖动交互在批量模式下仍可用
  const box = await page.$eval('[data-canvas]', (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.mouse.move(box.x, box.y);
  await page.mouse.down();
  await page.mouse.move(box.x - 60, box.y - 40, { steps: 8 });
  await page.mouse.up();
  check('画布可拖动且未报错', true);

  // 切回第 1 张
  await page.click('[data-thumbs] .thumb:nth-child(1)');
  await page.waitForFunction(
    () => document.querySelector('[data-progress]').textContent.includes('第 1 / 3'),
    { timeout: 8000 }
  );

  const btnLabel = await page.$eval('[data-download]', (el) => el.textContent.trim());
  check('按钮显示下载 3 张', btnLabel.includes('3 张'), `实际 ${btnLabel}`);

  // 导出批量 zip
  await page.click('[data-download]');
  const zipName = await waitForDownload(DOWNLOADS, 30000);
  check('批量导出产生了文件', Boolean(zipName), '未检测到下载');
  check('导出的是 zip', Boolean(zipName && zipName.endsWith('.zip')), `实际 ${zipName}`);

  if (zipName && zipName.endsWith('.zip')) {
    const info = inspectZip(path.join(DOWNLOADS, zipName));
    check('zip 结构完整', info.corrupt === null, String(info.corrupt));
    check('zip 内包含 3 张图', info.entries.length === 3, `实际 ${info.entries.length}`);
    const dims = info.entries.map((e) => e.dims);
    const allRight = dims.every((d) => d && d[0] === 1080 && d[1] === 1440);
    check('每张尺寸都是 1080×1440', allRight, JSON.stringify(dims));
    const hasContent = info.entries.every((e) => e.size > 1000);
    check('每张都有实际内容', hasContent, JSON.stringify(info.entries.map((e) => e.size)));
  }

  await page.screenshot({ path: path.join(TMP, 'crop-batch.png') });

  /* ---------- 单张裁剪仍直接下载图片 ---------- */

  console.log('\n单张裁剪');
  await page.goto(`${BASE}/#/crop`, { waitUntil: 'networkidle0' });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-drop]');

  const chooser2 = page.waitForFileChooser();
  await page.click('[data-drop]');
  (await chooser2).accept([imgA]);

  await page.waitForFunction(
    () => document.querySelectorAll('[data-thumbs] .thumb').length === 1,
    { timeout: 20000 }
  );

  const singleLabel = await page.$eval('[data-download]', (el) => el.textContent.trim());
  check('单张时按钮是「下载图片」', singleLabel === '下载图片', `实际 ${singleLabel}`);

  await page.click('[data-download]');
  const singleFile = await waitForDownload(DOWNLOADS, 20000, [zipName]);
  check(
    '单张导出为图片而非 zip',
    Boolean(singleFile && /\.jpe?g$/i.test(singleFile)),
    `实际 ${singleFile}`
  );

  /* ---------- 批量压缩 ---------- */

  console.log('\n批量压缩');
  await page.goto(`${BASE}/#/compress`, { waitUntil: 'networkidle0' });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-drop]');

  const chooser3 = page.waitForFileChooser();
  await page.click('[data-drop]');
  (await chooser3).accept([imgA, imgB]);

  await page.waitForFunction(
    () => document.querySelectorAll('[data-thumbs] .thumb').length === 2,
    { timeout: 20000 }
  );
  check('两张图都进了缩略图条', true);

  // 等两张都压完（缩略图上会出现体积标签）
  await page.waitForFunction(
    () => document.querySelectorAll('[data-thumbs] .thumb s').length === 2,
    { timeout: 60000 }
  );
  check('两张都完成了压缩', true);

  const outText = await page.$eval('[data-out]', (el) => el.textContent.trim());
  const kb = parseKB(outText);
  check('当前张压到 500KB 以内', kb > 0 && kb <= 520, `实际 ${outText}`);

  const totalText = await page.$eval('[data-total]', (el) => el.textContent.trim());
  check('显示了合计体积', totalText.includes('→'), `实际 ${totalText}`);

  // 切到第二张，验证各自结果独立
  await page.click('[data-thumbs] .thumb:nth-child(2)');
  await new Promise((r) => setTimeout(r, 800));
  const out2 = await page.$eval('[data-out]', (el) => el.textContent.trim());
  check('第 2 张也有自己的压缩结果', parseKB(out2) > 0, `实际 ${out2}`);

  await page.click('[data-download]');
  const zip2 = await waitForDownload(DOWNLOADS, 30000, [zipName, singleFile]);
  check('压缩批量导出产生了 zip', Boolean(zip2 && zip2.endsWith('.zip')), `实际 ${zip2}`);

  if (zip2 && zip2.endsWith('.zip')) {
    const info = inspectZip(path.join(DOWNLOADS, zip2));
    check('压缩 zip 结构完整', info.corrupt === null, String(info.corrupt));
    check('压缩 zip 含 2 张', info.entries.length === 2, `实际 ${info.entries.length}`);
  }

  await page.screenshot({ path: path.join(TMP, 'compress-batch.png') });

  /* ---------- 移动端 ---------- */

  console.log('\n移动端布局');
  await page.setViewport({
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  await page.goto(`${BASE}/#/crop`, { waitUntil: 'networkidle0' });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-drop]');

  const chooser4 = page.waitForFileChooser();
  await page.click('[data-drop]');
  (await chooser4).accept([imgA, imgB, imgC]);
  await page.waitForFunction(
    () => document.querySelectorAll('[data-thumbs] .thumb').length === 3,
    { timeout: 20000 }
  );

  // 等三张都解码完（缩略图里不再有占位符），否则画布可能还没绘制
  await page.waitForFunction(
    () => document.querySelectorAll('[data-thumbs] .thumb .ph').length === 0,
    { timeout: 30000 }
  );
  await new Promise((r) => setTimeout(r, 600));
  await page.screenshot({ path: path.join(TMP, 'crop-mobile-batch.png') });

  const paintedMobile = await page.evaluate(() => {
    const cv = document.querySelector('[data-canvas]');
    const ctx = cv.getContext('2d');
    const { data } = ctx.getImageData(0, 0, cv.width, cv.height);
    let nonEmpty = 0;
    for (let i = 3; i < data.length; i += 4000) if (data[i] > 0) nonEmpty += 1;
    return nonEmpty;
  });
  check('移动端画布已绘制图片', paintedMobile > 100, `非空采样点 ${paintedMobile}`);

  const overflow = await page.evaluate(() => ({
    docWidth: document.documentElement.scrollWidth,
    winWidth: window.innerWidth,
  }));
  check(
    '移动端无横向溢出',
    overflow.docWidth <= overflow.winWidth + 1,
    `${overflow.docWidth} > ${overflow.winWidth}`
  );

  const thumbsVisible = await page.evaluate(() => {
    const t = document.querySelector('[data-thumbs]');
    return !t.hidden && t.getBoundingClientRect().height > 30;
  });
  check('移动端缩略图条可见', thumbsVisible);

  /* ---------- 子路径 + 预设模型 ---------- */

  console.log('\n子路径与预设');
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  );
  await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  await page.goto(`${BASE}/#/crop`, { waitUntil: 'networkidle0' });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-drop]');

  const pathInfo = await page.evaluate(() => ({
    pathname: location.pathname,
    // 样式真的生效了才说明相对路径在子路径下没断
    cardRadius: getComputedStyle(document.querySelector('.card')).borderRadius,
  }));
  // 两个路径指向同一份文件：/image-toolkit/ 是原始路径，/it/ 是绕开旧缓存的短路径
  check(
    '页面挂在预期的子路径下',
    ['/image-toolkit/', '/it/'].includes(pathInfo.pathname),
    pathInfo.pathname
  );
  check('子路径下样式表正常加载', pathInfo.cardRadius !== '0px', pathInfo.cardRadius);

  const presetCount = await page.$$eval('.ratio', (els) => els.length);
  check('预设共 7 个', presetCount === 7, `实际 ${presetCount}`);

  const chooser7 = page.waitForFileChooser();
  await page.click('[data-drop]');
  (await chooser7).accept([imgA]);
  await page.waitForFunction(
    () => document.querySelectorAll('[data-thumbs] .thumb .ph').length === 0,
    { timeout: 30000 }
  );

  const readOut = () => page.$eval('[data-out-size]', (el) => el.textContent.trim());
  const readTip = () => page.$eval('[data-preset-tip]', (el) => el.textContent.trim());

  check('默认小红书标准档 = 1080×1440', (await readOut()) === '1080 × 1440', await readOut());

  await page.click('[data-id="moments"]');
  await new Promise((r) => setTimeout(r, 200));
  check('朋友圈 = 1080×1080', (await readOut()) === '1080 × 1080', await readOut());
  check(
    '朋友圈提示说明单张不用裁',
    (await readTip()).includes('2 张以上'),
    await readTip()
  );

  await page.click('[data-id="channels"]');
  await new Promise((r) => setTimeout(r, 200));
  check('视频号 = 1080×1260（6:7 全屏上限）', (await readOut()) === '1080 × 1260', await readOut());
  check('视频号提示写明 6:7', (await readTip()).includes('6:7'), await readTip());

  await page.click('[data-size-id="2x"]');
  await new Promise((r) => setTimeout(r, 200));
  check('高清档是标准的两倍', (await readOut()) === '2160 × 2520', await readOut());

  await page.click('[data-size-id="std"]');
  await new Promise((r) => setTimeout(r, 200));

  /* 重置：旋转 + 缩放之后必须能一键回到初始 */

  await page.click('[data-act="rotate"]');
  await page.evaluate(() => {
    const z = document.querySelector('[data-zoom]');
    z.value = '200';
    z.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const zoomBefore = await page.$eval('[data-zoom]', (el) => el.value);
  check('旋转缩放后滑杆是 200', zoomBefore === '200', zoomBefore);

  await page.click('[data-act="reset"]');
  await new Promise((r) => setTimeout(r, 200));
  const zoomAfter = await page.$eval('[data-zoom]', (el) => el.value);
  check('重置把缩放拉回 100', zoomAfter === '100', zoomAfter);

  /* 底色：透明只对 PNG 有意义 */

  const noneVisibleJpg = await page.$eval(
    '[data-bg-id="none"]',
    (el) => getComputedStyle(el).display !== 'none'
  );
  check('JPG 下不显示透明选项', !noneVisibleJpg);

  await page.click('[data-fmt="png"]');
  await new Promise((r) => setTimeout(r, 200));
  const noneVisiblePng = await page.$eval(
    '[data-bg-id="none"]',
    (el) => getComputedStyle(el).display !== 'none'
  );
  check('PNG 下出现透明选项', noneVisiblePng);

  await page.click('[data-bg-id="none"]');
  await new Promise((r) => setTimeout(r, 150));
  await page.click('[data-fmt="jpeg"]');
  await new Promise((r) => setTimeout(r, 200));
  const bgBackToWhite = await page.$eval(
    '[data-bg-id="white"]',
    (el) => el.classList.contains('on')
  );
  check('切回 JPG 时透明被强制改回白底', bgBackToWhite);

  /* 记住上次设置：刷新后仍停在视频号 + 标准档 */

  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-drop]');
  const restored = await page.evaluate(() => ({
    preset: document.querySelector('.ratio.on')?.dataset.id,
    size: document.querySelector('[data-size-id].on')?.dataset.sizeId,
  }));
  check('刷新后记住上次选的预设', restored.preset === 'channels', String(restored.preset));
  check('刷新后记住尺寸档位', restored.size === 'std', String(restored.size));

  await page.screenshot({ path: path.join(TMP, 'presets.png') });

  /* ---------- 单张删除 + 文件选择器 ---------- */

  console.log('\n删除与文件选择器');
  await page.goto(`${BASE}/#/crop`, { waitUntil: 'networkidle0' });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-drop]');

  const chooserDel = page.waitForFileChooser();
  await page.click('[data-drop]');
  (await chooserDel).accept([imgA]);
  await page.waitForFunction(
    () => document.querySelectorAll('[data-thumbs] .thumb .ph').length === 0,
    { timeout: 30000 }
  );

  const picker = await page.evaluate(() => {
    const el = document.querySelector('#global-file-picker');
    if (!el) return null;
    return {
      multiple: el.multiple,
      display: getComputedStyle(el).display,
      connected: el.isConnected,
    };
  });
  check('文件选择器预置在 DOM 里', Boolean(picker?.connected), JSON.stringify(picker));
  check('文件选择器允许多选', picker?.multiple === true, JSON.stringify(picker));
  // display:none 的 file input 在 iOS Safari 上多选会退化成单选
  check('文件选择器不是 display:none', picker?.display !== 'none', picker?.display);

  const thumbCount1 = await page.$$eval('[data-thumbs] .thumb', (els) => els.length);
  check('单张时有一个缩略图', thumbCount1 === 1, `实际 ${thumbCount1}`);

  const delVisible = await page.$eval('[data-thumbs] .thumb b', (el) => {
    const r = el.getBoundingClientRect();
    return { w: r.width, h: r.height, visible: getComputedStyle(el).display !== 'none' };
  });
  check('单张时也显示删除按钮', delVisible.visible, JSON.stringify(delVisible));
  check('删除按钮热区够手指点', delVisible.w >= 20 && delVisible.h >= 20, JSON.stringify(delVisible));

  await page.click('[data-thumbs] .thumb b');
  await new Promise((r) => setTimeout(r, 300));
  const afterDelete = await page.evaluate(() => ({
    thumbs: document.querySelectorAll('[data-thumbs] .thumb').length,
    dropVisible: !document.querySelector('[data-drop]').hidden,
    downloadDisabled: document.querySelector('[data-download]').disabled,
  }));
  check('删掉唯一一张后缩略图清空', afterDelete.thumbs === 0, JSON.stringify(afterDelete));
  check('删空后回到上传态', afterDelete.dropVisible, JSON.stringify(afterDelete));
  check('删空后下载按钮禁用', afterDelete.downloadDisabled, JSON.stringify(afterDelete));

  /* 压缩模块也必须能删掉唯一一张 */

  await page.goto(`${BASE}/#/compress`, { waitUntil: 'networkidle0' });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-drop]');
  const chooserDel2 = page.waitForFileChooser();
  await page.click('[data-drop]');
  (await chooserDel2).accept([imgA]);
  await page.waitForFunction(
    () => document.querySelectorAll('[data-thumbs] .thumb .ph').length === 0,
    { timeout: 30000 }
  );
  // 压缩模块会在压缩完成后反复重建缩略图 DOM，puppeteer 的 click 会撞上
  // 「Node is detached from document」。用 DOM 直接触发，测的是逻辑不是命中判定。
  await page.evaluate(() => document.querySelector('[data-thumbs] .thumb b').click());
  await new Promise((r) => setTimeout(r, 300));
  const compressDeleted = await page.evaluate(() => ({
    thumbs: document.querySelectorAll('[data-thumbs] .thumb').length,
    dropVisible: !document.querySelector('[data-drop]').hidden,
  }));
  check('压缩模块也能删掉唯一一张', compressDeleted.thumbs === 0, JSON.stringify(compressDeleted));
  check('压缩模块删空后回到上传态', compressDeleted.dropVisible, JSON.stringify(compressDeleted));

  /* ---------- iOS 保存路径 ---------- */

  console.log('\niOS 保存面板');
  await page.setUserAgent(
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
  );
  await page.goto(`${BASE}/#/crop`, { waitUntil: 'networkidle0' });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-drop]');

  const beforeSingle = fs.readdirSync(DOWNLOADS).length;

  const chooser5 = page.waitForFileChooser();
  await page.click('[data-drop]');
  (await chooser5).accept([imgA]);
  await page.waitForFunction(
    () => document.querySelectorAll('[data-thumbs] .thumb .ph').length === 0,
    { timeout: 30000 }
  );

  await page.click('[data-download]');
  await page.waitForSelector('.save-sheet', { timeout: 30000 });
  check('iOS 单张弹出保存面板', true);

  const sheetSingle = await page.evaluate(() => {
    const el = document.querySelector('.save-sheet');
    const img = el.querySelector('.save-sheet-body img');
    const cs = getComputedStyle(el);
    return {
      fixed: cs.position,
      bg: cs.backgroundColor,
      src: img.getAttribute('src') || '',
      naturalW: img.naturalWidth,
      count: el.querySelector('.save-sheet-count').textContent.trim(),
      footHidden: el.querySelector('.save-sheet-foot').style.display === 'none',
      tip: el.querySelector('.save-sheet-head b').textContent.trim(),
    };
  });

  check('保存面板是全屏浮层', sheetSingle.fixed === 'fixed', sheetSingle.fixed);
  check('保存面板是深色底', /rgb\(17,\s*19,\s*24\)/.test(sheetSingle.bg), sheetSingle.bg);
  check('面板里是刚生成的图', sheetSingle.src.startsWith('blob:'), sheetSingle.src.slice(0, 20));
  check('图片已成功解码', sheetSingle.naturalW > 0, `naturalWidth ${sheetSingle.naturalW}`);
  check('提示文案是长按保存', sheetSingle.tip.includes('长按'), sheetSingle.tip);
  check('单张时不显示翻页条', sheetSingle.footHidden);

  // iOS 上不应该产生下载文件，否则说明还走了 <a download>
  await new Promise((r) => setTimeout(r, 1200));
  check(
    'iOS 上不再触发下载',
    fs.readdirSync(DOWNLOADS).length === beforeSingle,
    `多了 ${fs.readdirSync(DOWNLOADS).length - beforeSingle} 个文件`
  );

  await page.screenshot({ path: path.join(TMP, 'ios-save-single.png') });

  await page.click('.save-sheet-close');
  await new Promise((r) => setTimeout(r, 300));
  const sheetGone = await page.evaluate(() => !document.querySelector('.save-sheet'));
  check('关闭后浮层被移除', sheetGone);

  const scrollRestored = await page.evaluate(() => document.body.style.overflow === '');
  check('关闭后恢复页面滚动', scrollRestored);

  /* 多张：iOS 应该逐张给图，而不是打 zip */

  await page.goto(`${BASE}/#/crop`, { waitUntil: 'networkidle0' });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-drop]');

  const chooser6 = page.waitForFileChooser();
  await page.click('[data-drop]');
  (await chooser6).accept([imgA, imgB, imgC]);
  await page.waitForFunction(
    () => document.querySelectorAll('[data-thumbs] .thumb .ph').length === 0,
    { timeout: 30000 }
  );

  await page.click('[data-download]');
  await page.waitForSelector('.save-sheet', { timeout: 40000 });

  const multi = await page.evaluate(() => {
    const el = document.querySelector('.save-sheet');
    return {
      count: el.querySelector('.save-sheet-count').textContent.trim(),
      footVisible: el.querySelector('.save-sheet-foot').style.display !== 'none',
      prevDisabled: el.querySelector('[data-prev]').disabled,
      nextDisabled: el.querySelector('[data-next]').disabled,
    };
  });
  check('多张时显示「1 / 3」', multi.count === '1 / 3', multi.count);
  check('多张时出现翻页条', multi.footVisible);
  check('第一张时「上一张」禁用', multi.prevDisabled);
  check('第一张时「下一张」可用', !multi.nextDisabled);

  await page.click('[data-next]');
  await new Promise((r) => setTimeout(r, 250));
  const afterNext = await page.evaluate(() => ({
    count: document.querySelector('.save-sheet-count').textContent.trim(),
    src: document.querySelector('.save-sheet-body img').getAttribute('src'),
  }));
  check('翻到第二张', afterNext.count === '2 / 3', afterNext.count);

  // 每张的 blob URL 必须不同，否则翻页是假的
  const distinct = await page.evaluate(() => {
    const el = document.querySelector('.save-sheet');
    const img = el.querySelector('.save-sheet-body img');
    const prev = el.querySelector('[data-prev]');
    const next = el.querySelector('[data-next]');
    while (!prev.disabled) prev.click(); // 先退回第一张
    const urls = new Set([img.getAttribute('src')]);
    while (!next.disabled) {
      next.click();
      urls.add(img.getAttribute('src'));
    }
    return urls.size;
  });
  check('三张各是不同的图', distinct === 3, `去重后 ${distinct} 个`);

  check(
    'iOS 批量也不产生 zip 下载',
    fs.readdirSync(DOWNLOADS).length === beforeSingle,
    `多了 ${fs.readdirSync(DOWNLOADS).length - beforeSingle} 个文件`
  );

  await page.screenshot({ path: path.join(TMP, 'ios-save-multi.png') });
  await page.click('.save-sheet-close');

  /* ---------- HEIC 解码 ---------- */

  console.log('\nHEIC 解码');
  const heic = await page.evaluate(async () => {
    // 用页面 URL 解析相对路径，这样挂在 /image-toolkit/ 下也能找到模块
    const at = (p) => new URL(p, location.href).href;
    const mod = await import(at('src/core/heic.js'));
    const utils = await import(at('src/core/utils.js'));

    let apiReady = false;
    let apiError = '';
    try {
      const lib = await import(at('src/vendor/libheif.js'));
      const inst = lib.default();
      if (inst.ready && typeof inst.ready.then === 'function') await inst.ready;
      else if (!inst.calledRun) {
        await new Promise((r) => {
          inst.onRuntimeInitialized = r;
        });
      }
      apiReady = typeof inst.HeifDecoder === 'function';
    } catch (e) {
      apiError = e.message;
    }

    // 坏文件必须给出人话，而不是把 libheif 的原始报错抛给用户
    let badMsg = '';
    try {
      const bad = new File([new Uint8Array([0, 1, 2, 3, 4, 5])], 'broken.heic', {
        type: 'image/heic',
      });
      await mod.convertHeic(bad);
    } catch (e) {
      badMsg = e.message || String(e);
    }

    return {
      apiReady,
      apiError,
      badMsg,
      detect: [
        utils.isHeic({ name: 'IMG_0001.HEIC', type: '' }),
        utils.isHeic({ name: 'photo.heif', type: '' }),
        utils.isHeic({ name: 'a.jpg', type: 'image/jpeg' }),
      ],
    };
  });

  check('libheif 加载并暴露 HeifDecoder', heic.apiReady, heic.apiError);
  check(
    '扩展名识别 HEIC / HEIF 且不误判 JPEG',
    heic.detect[0] === true && heic.detect[1] === true && heic.detect[2] === false,
    JSON.stringify(heic.detect)
  );
  check(
    '坏 HEIC 给出中文提示',
    heic.badMsg.includes('HEIC') && !/memory access|abort/i.test(heic.badMsg),
    heic.badMsg
  );

  /* ---------- 汇总 ---------- */

  check('运行期间无 JS 报错', errors.length === 0, errors.slice(0, 3).join(' | '));

  await browser.close();
  console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('\n运行失败：', err.message);
  process.exit(1);
});
