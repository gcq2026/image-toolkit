/**
 * 极简 ZIP 打包器（store 模式，不压缩）。
 *
 * 为什么需要它：批量导出时，如果连续触发多个 <a download>，
 * Chrome 会弹「是否允许下载多个文件」，Safari 干脆只给第一个。
 * 打成一个 zip 下载一次，所有浏览器行为一致。
 *
 * 为什么不压缩：里面装的是 JPG/PNG，本身已经是压缩格式，
 * 再 deflate 一遍基本没收益，反而要背一个压缩库。
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** DOS 时间格式，ZIP 规范要求。 */
function dosDateTime(date = new Date()) {
  const time =
    (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day =
    ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, date: day };
}

/**
 * 创建一个 zip 收集器。
 * add 会自动处理重名（追加 -2、-3），调用方不用关心。
 * @returns {{ add: (name: string, blob: Blob) => string, build: () => Promise<Blob>, size: number }}
 */
export function createZip() {
  const entries = [];
  const used = new Set();
  const encoder = new TextEncoder();

  /** 把 a.jpg 变成 a-2.jpg，直到不冲突。 */
  function ensureUnique(name) {
    if (!used.has(name)) {
      used.add(name);
      return name;
    }
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot + 1) : '';
    let i = 2;
    let next = '';
    do {
      next = ext ? `${base}-${i}.${ext}` : `${base}-${i}`;
      i += 1;
    } while (used.has(next));
    used.add(next);
    return next;
  }

  return {
    add(name, blob) {
      const finalName = ensureUnique(name);
      entries.push({ name: finalName, blob });
      return finalName;
    },

    get size() {
      return entries.length;
    },

    async build() {
      const { time, date } = dosDateTime();
      const localParts = [];
      const centralParts = [];
      let offset = 0;

      for (const entry of entries) {
        const data = new Uint8Array(await entry.blob.arrayBuffer());
        const nameBytes = encoder.encode(entry.name);
        const crc = crc32(data);

        // ---- 本地文件头 + 数据 ----
        const local = new Uint8Array(30 + nameBytes.length);
        const lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034b50, true); // 签名
        lv.setUint16(4, 20, true); // 解压所需版本
        lv.setUint16(6, 0x0800, true); // bit 11：文件名使用 UTF-8
        lv.setUint16(8, 0, true); // 压缩方式：0 = store
        lv.setUint16(10, time, true);
        lv.setUint16(12, date, true);
        lv.setUint32(14, crc, true);
        lv.setUint32(18, data.length, true); // 压缩后大小
        lv.setUint32(22, data.length, true); // 原始大小
        lv.setUint16(26, nameBytes.length, true);
        lv.setUint16(28, 0, true); // extra 长度
        local.set(nameBytes, 30);

        localParts.push(local, data);

        // ---- 中央目录项 ----
        const central = new Uint8Array(46 + nameBytes.length);
        const cv = new DataView(central.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true); // 创建版本
        cv.setUint16(6, 20, true); // 解压所需版本
        cv.setUint16(8, 0x0800, true);
        cv.setUint16(10, 0, true);
        cv.setUint16(12, time, true);
        cv.setUint16(14, date, true);
        cv.setUint32(16, crc, true);
        cv.setUint32(20, data.length, true);
        cv.setUint32(24, data.length, true);
        cv.setUint16(28, nameBytes.length, true);
        cv.setUint16(30, 0, true); // extra
        cv.setUint16(32, 0, true); // comment
        cv.setUint16(34, 0, true); // 起始磁盘号
        cv.setUint16(36, 0, true); // 内部属性
        cv.setUint32(38, 0, true); // 外部属性
        cv.setUint32(42, offset, true); // 本地头偏移
        central.set(nameBytes, 46);

        centralParts.push(central);
        offset += local.length + data.length;
      }

      const centralSize = centralParts.reduce((sum, p) => sum + p.length, 0);

      // ---- 中央目录结束记录 ----
      const end = new Uint8Array(22);
      const ev = new DataView(end.buffer);
      ev.setUint32(0, 0x06054b50, true);
      ev.setUint16(4, 0, true);
      ev.setUint16(6, 0, true);
      ev.setUint16(8, entries.length, true);
      ev.setUint16(10, entries.length, true);
      ev.setUint32(12, centralSize, true);
      ev.setUint32(16, offset, true);
      ev.setUint16(20, 0, true);

      return new Blob([...localParts, ...centralParts, end], { type: 'application/zip' });
    },
  };
}
