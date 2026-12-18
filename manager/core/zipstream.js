'use strict';
/**
 * 模块：零依赖 ZIP 打包（stored 存储式，不压缩）
 * ---------------------------------------------------------------
 * 为什么不用压缩：图库内容（jpg/png/webp/avif/gif）本身已是压缩格式，
 * deflate 压缩率接近 0 却白耗 CPU；stored 方式只做"容器封装"。
 *
 * 为什么不引第三方库：本模块依赖固定且封装极小（本地文件头 + 中央目录 + EOCD），
 * 自行实现可避免新增供应链依赖。
 *
 * 兼容性策略：CRC32 与尺寸采用"两遍读"（先流式算 CRC，再流式写出），
 * 不使用数据描述符——Windows 资源管理器/macOS 归档工具对描述符的 stored
 * 条目兼容性参差不齐，两遍读换来的是最广泛的解压兼容性（磁盘缓存使第二遍几乎免费）。
 *
 * 限制：单个条目仍受 ZIP32 4GB 限制（实际图片不会达到）；当中央目录偏移超过
 * 4GB 或条目数达到 65535 时，自动写出 ZIP64 extra / ZIP64 EOCD + 定位器，
 * 因此整包可超过 4GB（“导出完整备份”依赖该能力）。
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { once } = require('events');

const U32_MAX = 0xFFFFFFFF;
const U16_MAX = 0xFFFF;

/* ---------- CRC32（ISO 3309，多项式 0xEDB88320） ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

/** 增量 CRC32：跨 chunk 调用时把上一段返回值作为 crc 传入 */
function crc32(buf, crc = 0) {
  let c = ~crc;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (~c) >>> 0;
}

/** DOS 时间/日期（ZIP 头格式；年份范围 1980-2107） */
function dosDateTime(d) {
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | (Math.floor(d.getSeconds() / 2) & 31);
  const date = (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, date };
}

/**
 * 构造一条中央目录记录（46B 固定头 + 文件名 + 可选 ZIP64 extra）。
 * 仅在本地偏移超过 4GB 时写 ZIP64 extra（尺寸与条目大小本身均 <4GB）。
 */
function centralRecord({ nameBuf, time, date, crc, size, localOffset }) {
  const zip64Offset = localOffset >= U32_MAX;
  let extra = null;
  let version = 20;
  if (zip64Offset) {
    extra = Buffer.alloc(4 + 8);
    extra.writeUInt16LE(0x0001, 0); // ZIP64 extended information extra field
    extra.writeUInt16LE(8, 2);
    extra.writeBigUInt64LE(BigInt(localOffset), 4);
    version = 45;
  }
  const ch = Buffer.alloc(46);
  ch.writeUInt32LE(0x02014b50, 0);  // 中央目录签名
  ch.writeUInt16LE(version, 4);     // 创建版本
  ch.writeUInt16LE(version, 6);     // 解压所需版本
  ch.writeUInt16LE(0x0800, 8);      // 同样的 UTF-8 标志
  ch.writeUInt16LE(0, 10);          // 压缩方式 stored
  ch.writeUInt16LE(time, 12); ch.writeUInt16LE(date, 14);
  ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(size, 20); ch.writeUInt32LE(size, 24);
  ch.writeUInt16LE(nameBuf.length, 28); // 文件名长度
  ch.writeUInt16LE(extra ? extra.length : 0, 30); // extra 长度
  // comment 长度 / 磁盘号 / 内部属性 / 外部属性均为 0
  ch.writeUInt32LE(zip64Offset ? U32_MAX : localOffset, 42);
  return Buffer.concat(extra ? [ch, nameBuf, extra] : [ch, nameBuf]);
}

/**
 * 构造 ZIP 收尾记录：中央目录偏移/大小超 4GB 或条目数达到 65535 时自动写 ZIP64 EOCD。
 * @param {{count:number, cdSize:number, cdStart:number, zip64Offset:number}} p
 *   zip64Offset 为 ZIP64 EOCD 记录（紧随中央目录之后）在包内的起始偏移
 */
function buildEndRecords({ count, cdSize, cdStart, zip64Offset }) {
  const needZip64 = count >= U16_MAX || cdSize >= U32_MAX || cdStart >= U32_MAX;
  const parts = [];
  if (needZip64) {
    const z = Buffer.alloc(56);
    z.writeUInt32LE(0x06064b50, 0);   // ZIP64 end of central directory record
    z.writeBigUInt64LE(44n, 4);       // 本记录剩余长度
    z.writeUInt16LE(45, 12);          // 创建版本
    z.writeUInt16LE(45, 14);          // 解压所需版本
    z.writeUInt32LE(0, 16);           // 本磁盘号
    z.writeUInt32LE(0, 20);           // 中央目录起始磁盘号
    z.writeBigUInt64LE(BigInt(count), 24); // 本磁盘条目数
    z.writeBigUInt64LE(BigInt(count), 32); // 总条目数
    z.writeBigUInt64LE(BigInt(cdSize), 40);
    z.writeBigUInt64LE(BigInt(cdStart), 48);
    parts.push(z);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0); // ZIP64 end of central directory locator
    loc.writeUInt32LE(0, 4);          // ZIP64 EOCD 所在磁盘
    loc.writeBigUInt64LE(BigInt(zip64Offset), 8);
    loc.writeUInt32LE(1, 16);         // 总磁盘数
    parts.push(loc);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const count16 = count >= U16_MAX ? U16_MAX : count;
  eocd.writeUInt16LE(count16, 8);
  eocd.writeUInt16LE(count16, 10);
  eocd.writeUInt32LE(cdSize >= U32_MAX ? U32_MAX : cdSize, 12);
  eocd.writeUInt32LE(cdStart >= U32_MAX ? U32_MAX : cdStart, 16);
  parts.push(eocd);
  return Buffer.concat(parts);
}

/**
 * 把若干文件打包成 ZIP 流式写入 HTTP 响应。
 * @param {import('http').ServerResponse} res
 * @param {Array<{abs?:string, data?:Buffer|string, name:string, mtime?:Date}>} entries
 *   name 为包内路径（用 / 分隔目录，不允许 ..）；提供 abs 时流式读盘，提供 data 时写入内存内容
 * @param {string} zipName 下载文件名（Content-Disposition 使用）
 */
async function streamZip(res, entries, zipName) {
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition',
    `attachment; filename="lti-images.zip"; filename*=UTF-8''${encodeURIComponent(zipName)}`);

  let aborted = false;
  res.on('close', () => { aborted = true; }); // 客户端中断下载时停止读盘

  let offset = 0;
  const writeBuf = async (buf) => {
    if (aborted) throw new Error('client-aborted');
    if (!res.write(buf)) await once(res, 'drain');
    offset += buf.length;
  };

  const centrals = [];
  for (const e of entries) {
    const name = String(e.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!name || name.split('/').includes('..')) throw new Error('非法 ZIP 条目名');
    const nameBuf = Buffer.from(name, 'utf8');
    const inline = e.data !== undefined && e.data !== null;
    const dataBuf = inline ? (Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8')) : null;

    let time, date, crc = 0, size = 0;
    if (inline) {
      crc = crc32(dataBuf);
      size = dataBuf.length;
      ({ time, date } = dosDateTime(e.mtime ? new Date(e.mtime) : new Date()));
    } else {
      const st = await fsp.stat(e.abs);
      ({ time, date } = dosDateTime(new Date(st.mtimeMs)));
      // 第一遍：流式累计 CRC32 与大小（不落内存）
      for await (const chunk of fs.createReadStream(e.abs)) {
        if (aborted) return;
        crc = crc32(chunk, crc); size += chunk.length;
      }
    }
    if (size >= U32_MAX) throw new Error(`单个文件超过 4GB，暂不支持 ZIP 打包：${name}`);

    // 本地文件头（30B）+ 文件名 + 数据
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);  // 本地文件头签名
    lh.writeUInt16LE(20, 4);          // 解压所需版本
    lh.writeUInt16LE(0x0800, 6);      // 标志位：bit11 UTF-8 文件名
    lh.writeUInt16LE(0, 8);           // 方式 0 = stored
    lh.writeUInt16LE(time, 10); lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(size, 18); lh.writeUInt32LE(size, 22);
    lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    const localOffset = offset;
    await writeBuf(lh);
    await writeBuf(nameBuf);
    if (inline) {
      if (dataBuf.length) await writeBuf(dataBuf);
    } else {
      // 第二遍：流式写出数据
      for await (const chunk of fs.createReadStream(e.abs)) await writeBuf(chunk);
    }

    // 中央目录记录（46B + 文件名 [+ ZIP64 extra]），全部后置写入
    centrals.push(centralRecord({ nameBuf, time, date, crc, size, localOffset }));
  }

  // 中央目录 + EOCD 收尾（必要时 ZIP64）
  const cdStart = offset;
  for (const c of centrals) await writeBuf(c);
  const cdSize = offset - cdStart;
  res.end(buildEndRecords({
    count: entries.length,
    cdSize,
    cdStart,
    zip64Offset: offset
  }));
}

module.exports = {
  streamZip,
  crc32,
  // 导出纯函数便于单测 ZIP64 记录
  _centralRecord: centralRecord,
  _buildEndRecords: buildEndRecords
};
