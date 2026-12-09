'use strict';
/**
 * 以图搜源：单张图片查询 IQDB（上传到 iqdb.org，仅在用户主动点击时调用）
 * 解析逻辑与 tools/iqdb-search.js 保持一致，供 Web 服务单张查询复用。
 */

const fsp = require('fs/promises');
const path = require('path');
const sharp = require('sharp');

const IQDB_URL = 'https://iqdb.org/';
const MAX_UPLOAD_BYTES = 7.5 * 1024 * 1024;
const MAX_UPLOAD_DIM = 7000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

function stripTags(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .trim();
}

function firstMatch(text, re) {
  const m = String(text || '').match(re);
  return m ? m[1].trim() : '';
}

function normalizeUrl(url) {
  const u = String(url || '').trim();
  if (u.startsWith('//')) return `https:${u}`;
  return u;
}

function siteOf(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    if (host.includes('danbooru')) return 'Danbooru';
    if (host.includes('gelbooru')) return 'Gelbooru';
    if (host.includes('konachan')) return 'Konachan';
    if (host.includes('yande.re')) return 'yande.re';
    if (host.includes('sankaku')) return 'Sankaku';
    if (host.includes('e-shuushuu')) return 'e-shuushuu';
    if (host.includes('zerochan')) return 'Zerochan';
    return host;
  } catch (e) { return ''; }
}

function parseIqdbHtml(html) {
  const results = [];
  const blocks = String(html || '').match(/<div><table>[\s\S]*?<\/table><\/div>/g) || [];
  for (const block of blocks) {
    if (!/similarity/i.test(block)) continue;
    const text = stripTags(block);
    const similarity = Number(firstMatch(text, /(\d+(?:\.\d+)?)%\s*similarity/i)) || 0;
    if (!similarity) continue;
    const href = normalizeUrl(firstMatch(block, /href="([^"]+)"/i));
    if (!href) continue;
    const titleAttr = firstMatch(block, /title="([^"]*)"/i).replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    const tagsText = firstMatch(titleAttr, /Tags:\s*([\s\S]*)/i);
    const tags = tagsText ? tagsText.split(/\s+/).filter(Boolean) : [];
    results.push({ similarity, pageUrl: href, site: siteOf(href), tags, rawTitle: titleAttr });
  }
  return results.sort((a, b) => b.similarity - a.similarity);
}

/** IQDB 限制 8MB / 7500px；过大时缩到 3500px 再上传 */
async function prepareUpload(file) {
  const st = await fsp.stat(file);
  let meta;
  try { meta = await sharp(file, { limitInputPixels: false }).metadata(); }
  catch (e) { return fsp.readFile(file); }
  const tooBig = st.size > MAX_UPLOAD_BYTES ||
    (meta.width || 0) > MAX_UPLOAD_DIM || (meta.height || 0) > MAX_UPLOAD_DIM;
  if (!tooBig) return fsp.readFile(file);
  return sharp(file, { limitInputPixels: false, animated: false })
    .rotate()
    .resize({ width: 3500, height: 3500, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
}

async function searchIqdb(file) {
  const buf = await prepareUpload(file);
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'image/jpeg' }),
    `${path.basename(file, path.extname(file))}.jpg`);
  const res = await fetch(IQDB_URL, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(60000),
    headers: { 'User-Agent': UA, 'Accept': 'text/html' }
  });
  const html = await res.text();
  if (!res.ok) {
    const err = new Error(`IQDB HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  if (/Just a moment|cloudflare|challenge/i.test(html) && !/Search results/i.test(html)) {
    const err = new Error('IQDB 返回了 Cloudflare 验证，请稍后重试');
    err.status = 429;
    throw err;
  }
  return parseIqdbHtml(html);
}

module.exports = { searchIqdb, parseIqdbHtml };
