#!/usr/bin/env node
'use strict';
/**
 * 只读扫描：从图库图片里抽取作者 / 版权 / 来源相关的元数据。
 *
 * 用途：给“作者/来源标注”做一次本地盘点，搞清楚历史图片里到底残留了多少
 * 可用信息。脚本不修改任何图片，只输出 JSON 报告。
 *
 * 覆盖：
 *  - EXIF IFD0：ImageDescription / Artist / Copyright / Software / XPTitle…XPSource
 *  - EXIF ExifIFD：UserComment / DateTimeOriginal / CameraOwnerName
 *  - IPTC IIM：ObjectName / By-line / By-lineTitle / Credit / Source / CopyrightNotice / Caption
 *  - XMP：dc:creator / dc:rights / dc:source / dc:title / dc:description / photoshop:Credit
 *
 * 用法：
 *   node manager/tools/scan-provenance.js [--root LTYpicture] [--out manager/.cache/provenance-scan.json]
 */

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp']);

function walkImages(dir, acc = []) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) walkImages(full, acc);
    else if (IMAGE_EXTS.has(path.extname(name).toLowerCase())) acc.push(full);
  }
  return acc;
}

/* ---------------- EXIF (TIFF) ---------------- */

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

function readExifString(buf, entry, tiffStart, little) {
  const { type, count, valueOffset } = entry;
  const size = (TYPE_SIZE[type] || 1) * count;
  let off;
  if (size <= 4) off = entry.valueOffsetAt;
  else off = tiffStart + valueOffset;
  if (off < 0 || off + size > buf.length) return '';
  const slice = buf.subarray(off, off + size);
  if (type === 2) return slice.toString('latin1').replace(/\0+$/, '').trim();
  if (type === 7) {
    // XPTitle 等 Windows 标签是 UTF-16LE
    try {
      return slice.toString('utf16le').replace(/\0+$/, '').trim();
    } catch (e) { return ''; }
  }
  return '';
}

function parseIfd(buf, tiffStart, ifdOffset, little, tags, depth = 0) {
  if (depth > 3) return;
  const base = tiffStart + ifdOffset;
  if (base + 2 > buf.length) return;
  const count = little ? buf.readUInt16LE(base) : buf.readUInt16BE(base);
  for (let i = 0; i < count; i++) {
    const at = base + 2 + i * 12;
    if (at + 12 > buf.length) return;
    const tag = little ? buf.readUInt16LE(at) : buf.readUInt16BE(at);
    const type = little ? buf.readUInt16LE(at + 2) : buf.readUInt16BE(at + 2);
    const n = little ? buf.readUInt32LE(at + 4) : buf.readUInt32BE(at + 4);
    const valueOffset = little ? buf.readUInt32LE(at + 8) : buf.readUInt32BE(at + 8);
    if (tag === 0x8769 || tag === 0x8825) {
      parseIfd(buf, tiffStart, valueOffset, little, tags, depth + 1);
      continue;
    }
    if (!tags.has(tag)) continue;
    const text = readExifString(buf, { type, count: n, valueOffset, valueOffsetAt: at + 8 }, tiffStart, little);
    if (text) tags.set(tag, text);
  }
}

function parseExif(raw) {
  const out = {};
  if (!raw || raw.length < 8) return out;
  let start = 0;
  if (raw.toString('latin1', 0, 6) === 'Exif\0\0') start = 6;
  if (raw.length < start + 8) return out;
  const order = raw.toString('latin1', start, start + 2);
  const little = order === 'II';
  if (!little && order !== 'MM') return out;
  const magic = little ? raw.readUInt16LE(start + 2) : raw.readUInt16BE(start + 2);
  if (magic !== 42) return out;
  const ifd0 = little ? raw.readUInt32LE(start + 4) : raw.readUInt32BE(start + 4);
  const TAG = {
    0x010e: 'description',
    0x0131: 'software',
    0x013b: 'artist',
    0x8298: 'copyright',
    0x9003: 'dateOriginal',
    0x9286: 'userComment',
    0x9c9b: 'xpTitle',
    0x9c9c: 'xpComment',
    0x9c9d: 'xpAuthor',
    0x9c9e: 'xpKeywords',
    0x9c9f: 'xpSubject',
    0xa430: 'cameraOwner',
    0xa431: 'serial',
  };
  const tags = new Map(Object.keys(TAG).map((k) => [Number(k), '']));
  parseIfd(raw, start, ifd0, little, tags);
  for (const [tag, key] of Object.entries(TAG)) {
    const v = tags.get(Number(tag));
    if (v) out[key] = v;
  }
  // UserComment 前 8 字节是字符集标识（ASCII/UNICODE/JIS），剥掉
  if (out.userComment) {
    const uc = out.userComment.replace(/^(ASCII|UNICODE|JIS|0{8})\0*/i, '').trim();
    out.userComment = uc;
  }
  return out;
}

/* ---------------- IPTC IIM ---------------- */

function parseIptc(raw) {
  const out = {};
  if (!raw || !raw.length) return out;
  const LABELS = {
    5: 'objectName', 80: 'byline', 85: 'bylineTitle', 90: 'city',
    101: 'country', 110: 'credit', 115: 'source', 116: 'copyright', 120: 'caption', 122: 'writer',
  };
  let i = 0;
  while (i + 5 <= raw.length) {
    if (raw[i] !== 0x1c) { i++; continue; }
    const record = raw[i + 1];
    const dataset = raw[i + 2];
    let len = raw.readUInt16BE(i + 3);
    let p = i + 5;
    if (len & 0x8000) {
      const nbytes = len & 0x7fff;
      len = 0;
      for (let k = 0; k < nbytes; k++) len = len * 256 + raw[p + k];
      p += nbytes;
    }
    const val = raw.subarray(p, p + len);
    if (record === 2 && LABELS[dataset]) {
      const text = val.toString('utf8').replace(/\0+$/, '').trim();
      if (text) out[LABELS[dataset]] = text;
    }
    i = p + len;
  }
  return out;
}

/* ---------------- XMP ---------------- */

function parseXmp(raw) {
  const out = {};
  if (!raw || !raw.length) return out;
  const xml = raw.toString('utf8');
  const pick = (tag) => {
    const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i');
    const m = xml.match(re);
    if (!m) return '';
    return m[1]
      .replace(/<rdf:li[^>]*>/gi, '')
      .replace(/<\/rdf:li>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .trim();
  };
  const attr = (name) => {
    const m = xml.match(new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}="([^"]*)"`, 'i'));
    return m ? m[1].trim() : '';
  };
  const map = {
    creator: 'dc:creator',
    rights: 'dc:rights',
    source: 'dc:source',
    title: 'dc:title',
    description: 'dc:description',
    credit: 'photoshop:Credit',
    authorsPosition: 'photoshop:AuthorsPosition',
    captionWriter: 'photoshop:CaptionWriter',
  };
  for (const [key, tag] of Object.entries(map)) {
    const v = pick(tag);
    if (v) out[key] = v;
  }
  const creatorTool = attr('xmp:CreatorTool');
  if (creatorTool) out.creatorTool = creatorTool;
  const createDate = attr('xmp:CreateDate');
  if (createDate) out.createDate = createDate;
  return out;
}

/* ---------------- 主流程 ---------------- */

function findAuthorLike(obj) {
  const keys = ['artist', 'xpAuthor', 'byline', 'credit', 'creator', 'cameraOwner', 'copyright', 'rights', 'source', 'description', 'caption', 'userComment'];
  const hit = {};
  for (const k of keys) if (obj[k]) hit[k] = obj[k];
  return hit;
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (name, def) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
  };
  const root = path.resolve(getArg('root', 'LTYpicture'));
  const outFile = path.resolve(getArg('out', 'manager/.cache/provenance-scan.json'));

  const files = walkImages(root);
  console.log(`扫描 ${files.length} 张图片…`);
  const items = [];
  const summary = {
    total: files.length,
    withExif: 0,
    withIptc: 0,
    withXmp: 0,
    withAnyAuthorField: 0,
    byField: {},
  };

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const rel = path.relative(root, file).split(path.sep).join('/');
    let meta;
    try {
      meta = await sharp(file, { limitInputPixels: false }).metadata();
    } catch (e) {
      items.push({ rel, error: e.message });
      continue;
    }
    const exif = parseExif(meta.exif);
    const iptc = parseIptc(meta.iptc);
    const xmp = parseXmp(meta.xmp);
    if (meta.exif && meta.exif.length) summary.withExif++;
    if (meta.iptc && meta.iptc.length) summary.withIptc++;
    if (meta.xmp && meta.xmp.length) summary.withXmp++;
    const authorLike = findAuthorLike({ ...exif, ...iptc, ...xmp });
    if (Object.keys(authorLike).length) {
      summary.withAnyAuthorField++;
      for (const k of Object.keys(authorLike)) summary.byField[k] = (summary.byField[k] || 0) + 1;
    }
    if (Object.keys(exif).length || Object.keys(iptc).length || Object.keys(xmp).length) {
      items.push({
        rel,
        exif,
        iptc,
        xmp,
        authorLike,
      });
    }
    if ((i + 1) % 300 === 0) console.log(`  进度 ${i + 1}/${files.length}`);
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify({ scannedAt: new Date().toISOString(), root, summary, items }, null, 2), 'utf8');
  console.log(`\n完成：${items.length} 张含元数据，${summary.withAnyAuthorField} 张含作者/来源相关字段`);
  console.log(`报告：${outFile}`);
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((e) => {
  console.error('扫描失败：', e);
  process.exit(1);
});
