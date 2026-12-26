'use strict';
/**
 * 模块：SauceNAO 以图搜源（HTML 接口）
 * ---------------------------------------------------------------
 * 供 CLI（tools/reverse-search.js）与 Web 服务的批量搜源共用：
 *  - 解析搜索结果页（相似度 / 作者 / 来源 / 标题 / 角色）
 *  - 结果状态文件读写（manager/.local/reverse-search.json，按内容 md5 断点续跑）
 *  - 高置信结果写回 metadata（只填空字段，备注追加检索证据）。
 *
 * 说明：会把图片上传到 SauceNAO 做检索；匿名接口有频率限制，调用方必须串行
 * 并保持间隔（CLI 默认 7.5s，服务端默认 7.5s，见各自调用处）。
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const metadata = require('./metadata');

const SAUCE_URL = 'https://saucenao.com/search.php';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

function stateFile(cfg) {
  return path.join(cfg._paths.localDir, 'reverse-search.json');
}

function logFile(cfg) {
  return path.join(cfg._paths.localDir, 'reverse-search.log');
}

function loadState(cfg) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(cfg), 'utf8'));
  } catch (e) {
    return { version: 1, updatedAt: '', items: {} };
  }
}

async function saveState(cfg, state) {
  state.updatedAt = new Date().toISOString();
  const file = stateFile(cfg);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

/* ---------------- HTML 解析 ---------------- */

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

function safeHost(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
}

/** 解析 SauceNAO 搜索结果页，返回按相似度降序的结果数组 */
function parseSauceHtml(html) {
  const results = [];
  // 每个结果以 <div class="result">（后面可能跟 hidden / id）开始；
  // 用 resulttable 分块更稳。
  const chunks = String(html || '').split('<table class="resulttable"').slice(1);
  for (const chunk of chunks) {
    const block = chunk.split('</table>')[0];
    const similarity = Number(firstMatch(block, /resultsimilarityinfo">([\d.]+)%/)) || 0;
    if (!similarity) continue;
    const titleHtml = firstMatch(block, /<div class="resulttitle">([\s\S]*?)<\/div>/);
    const colHtml = (block.match(/<div class="resultcontentcolumn">[\s\S]*?<\/div>/g) || [])
      .map(stripTags)
      .join('\n');
    const text = [stripTags(titleHtml), colHtml].join('\n');

    const creator = firstMatch(text, /Creator:\s*([^\n]+)/i);
    const member = firstMatch(text, /Member:\s*([^\n]+)/i);
    const author = firstMatch(text, /Author:\s*([^\n]+)/i);
    const pixivId = firstMatch(text, /pixiv ID:\s*(\d+)/i);
    const seigaId = firstMatch(text, /Seiga ID:\s*(\d+)/i);
    const characters = firstMatch(text, /Characters:\s*([^\n]+)/i);
    const material = firstMatch(text, /Material:\s*([^\n]+)/i);
    const title = firstMatch(text, /(?:Title|JP Title):\s*([^\n]+)/i);

    // Source 的链接地址（SauceNAO 的 Source 列是超链接）
    let sourceUrl = firstMatch(block, /<strong>Source:<\/strong>\s*<a[^>]+href="([^"]+)"/i);
    sourceUrl = sourceUrl.replace(/&amp;/g, '&');

    // 外部站点链接（Danbooru / Gelbooru / Pixiv 等）
    const extUrls = [...block.matchAll(/href="(https?:\/\/(?:www\.)?(?:danbooru|gelbooru|pixiv|twitter|x\.com|weibo|xiaohongshu|bilibili|seiga|nico)[^"]*)"/gi)]
      .map((m) => m[1].replace(/&amp;/g, '&'));

    // 如果没有 Source 链接，退回 pixiv / seiga 作品页
    if (!sourceUrl && pixivId) sourceUrl = `https://www.pixiv.net/artworks/${pixivId}`;
    if (!sourceUrl && seigaId) sourceUrl = `https://seiga.nicovideo.jp/seiga/im${seigaId}`;
    if (!sourceUrl && extUrls.length) sourceUrl = extUrls[0];

    results.push({
      similarity,
      creator: creator || member || author,
      member,
      author,
      title,
      characters,
      material,
      pixivId,
      seigaId,
      sourceUrl,
      sourceLabel: sourceUrl ? safeHost(sourceUrl) : '',
      extUrls,
    });
  }
  return results.sort((a, b) => b.similarity - a.similarity);
}

/* ---------------- 检索 ---------------- */

/** 上传图片字节到 SauceNAO 并解析结果（失败时抛错，err.status=429 表示限流/拦截） */
async function searchSauceBuffer(buf, filename) {
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'application/octet-stream' }), filename || 'image.jpg');
  form.append('numres', '5');
  form.append('db', '999');
  const res = await fetch(SAUCE_URL, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(90000),
    headers: {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml',
      'Referer': 'https://saucenao.com/',
    },
  });
  const html = await res.text();
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    err.html = html.slice(0, 500);
    throw err;
  }
  if (/too many requests|rate limit|temporarily blocked|cloudflare/i.test(html) && !/resulttable/.test(html)) {
    const err = new Error('SauceNAO 限流或拦截');
    err.status = 429;
    throw err;
  }
  return parseSauceHtml(html);
}

async function searchSauceFile(file) {
  const buf = await fsp.readFile(file);
  return searchSauceBuffer(buf, path.basename(file));
}

/* ---------------- 应用结果 ---------------- */

const PLATFORM_ALIASES = [
  [/pixiv\.net/i, 'Pixiv'],
  [/xiaohongshu\.com/i, '小红书'],
  [/weibo\.com/i, '微博'],
  [/twitter\.com|x\.com/i, 'X / Twitter'],
  [/bilibili\.com/i, 'Bilibili'],
  [/danbooru\.donmai\.us/i, 'Danbooru'],
  [/gelbooru\.com/i, 'Gelbooru'],
  [/yande\.re/i, 'yande.re'],
  [/seiga\.nicovideo\.jp/i, 'Niconico 静画'],
  [/deviantart\.com/i, 'DeviantArt'],
  [/artstation\.com/i, 'ArtStation'],
  [/lofter\.com/i, 'LOFTER'],
];

function platformOf(url) {
  for (const [re, name] of PLATFORM_ALIASES) if (re.test(url)) return name;
  return '';
}

const PLATFORM_NAMES = new Set(PLATFORM_ALIASES.map(([, name]) => name));

/** 把前端提交的候选结果规整为可安全写回的字段（拒绝非字符串/异常长度） */
function normalizeCandidate(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const str = (v, max) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, max));
  const similarity = Number(r.similarity);
  let sourceUrl = str(r.sourceUrl, 1000);
  if (sourceUrl && !/^https?:\/\//i.test(sourceUrl)) sourceUrl = '';
  return {
    similarity: Number.isFinite(similarity) ? Math.max(0, Math.min(100, similarity)) : 0,
    creator: str(r.creator, 120),
    title: str(r.title, 200),
    characters: str(r.characters, 500),
    sourceUrl,
    creatorUrl: str(r.creatorUrl, 500),
  };
}

/**
 * 把一条检索结果写回 metadata（只填空字段，备注追加证据；重复应用不重复追加备注）。
 * @returns {{changed:boolean, patch:object}}
 */
function applyCandidate(md5, rel, best) {
  const entry = metadata.get(md5) || {};
  const cand = normalizeCandidate(best);
  const patch = {};
  if (!entry.author && cand.creator) patch.author = cand.creator;
  const sourceLink = cand.sourceUrl;
  if (!entry.source && sourceLink) patch.source = sourceLink;
  if (!entry.sourceUrl && sourceLink) patch.sourceUrl = sourceLink;
  if (!entry.platform && sourceLink) {
    const platform = platformOf(sourceLink);
    if (platform) patch.platform = platform;
  }
  if (!entry.title && cand.title) patch.title = cand.title;
  if (!entry.description && cand.characters) {
    const chars = cand.characters.replace(/\s+/g, ' ').trim();
    if (chars) patch.description = chars.replace(/\bluo tianyi\b/gi, '洛天依');
  }
  const evidence = `以图搜图 SauceNAO ${cand.similarity.toFixed(2)}%${cand.creator ? `；Creator=${cand.creator}` : ''}${sourceLink ? `；来源=${sourceLink}` : ''}`;
  const existingNote = String(entry.note || '');
  if (!existingNote.includes(evidence)) {
    patch.note = (existingNote ? `${existingNote}\n${evidence}` : evidence).slice(0, 1000);
  }
  if (!Object.keys(patch).length) return { changed: false, patch: {} };
  metadata.set(md5, patch, { lastPath: rel });
  return { changed: true, patch };
}

module.exports = {
  SAUCE_URL, stateFile, logFile, loadState, saveState,
  parseSauceHtml, searchSauceBuffer, searchSauceFile,
  platformOf, normalizeCandidate, applyCandidate,
  PLATFORM_NAMES
};
