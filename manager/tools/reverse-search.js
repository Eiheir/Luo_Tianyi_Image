#!/usr/bin/env node
'use strict';
/**
 * 以图搜图批量补全作者 / 出处（SauceNAO HTML 接口）
 *
 * 说明：
 *  - 会把图片上传到 SauceNAO 做检索；这是用户明确同意的外部请求。
 *  - 匿名 HTML 接口有频率限制，脚本串行 + 固定间隔，失败自动退避。
 *  - 结果先写入 manager/.local/reverse-search.json；高相似度结果可直接写回
 *    manager/.local/metadata.json（--apply，默认相似度 >= 85%）。
 *  - 支持断点续跑：已检索过的 md5 会跳过（--force 可重查）。
 *
 * 用法：
 *   node manager/tools/reverse-search.js --limit 10 --dry-run
 *   node manager/tools/reverse-search.js --apply --min 85 --delay 7500
 *   node manager/tools/reverse-search.js --apply --only-untagged
 *   node manager/tools/reverse-search.js --force --offset 100 --limit 50
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { loadConfig } = require('../core/config');
const metadata = require('../core/metadata');

const cfg = loadConfig();
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp']);
const SAUCE_URL = 'https://saucenao.com/search.php';
const STATE_FILE = path.join(cfg._paths.localDir, 'reverse-search.json');
const LOG_FILE = path.join(cfg._paths.localDir, 'reverse-search.log');

function walkImages(dir, acc = []) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) walkImages(full, acc);
    else if (IMAGE_EXTS.has(path.extname(name).toLowerCase())) acc.push(full);
  }
  return acc;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) { out[key] = next; i++; }
    else out[key] = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const limit = Number(args.limit) || 0;
const offset = Number(args.offset) || 0;
const delay = Math.max(2000, Number(args.delay) || 7500);
const minSim = Math.max(0, Math.min(100, Number(args.min) || 85));
const apply = !!args.apply && !args['dry-run'];
const force = !!args.force;
const onlyUntagged = !!args['only-untagged'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(line) {
  const text = `[${new Date().toISOString()}] ${line}`;
  console.log(text);
  try { fs.appendFileSync(LOG_FILE, text + '\n', 'utf8'); } catch (e) { /* 忽略 */ }
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (e) {
    return { version: 1, updatedAt: '', items: {} };
  }
}

async function saveState(state) {
  state.updatedAt = new Date().toISOString();
  await fsp.mkdir(path.dirname(STATE_FILE), { recursive: true });
  const tmp = `${STATE_FILE}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
  await fsp.rename(tmp, STATE_FILE);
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

function safeHost(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
}

/* ---------------- 检索 ---------------- */

async function searchOne(file) {
  const buf = await fsp.readFile(file);
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'application/octet-stream' }), path.basename(file));
  form.append('numres', '5');
  form.append('db', '999');
  const res = await fetch(SAUCE_URL, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(90000),
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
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

/** 把一条高置信结果写回 metadata（只填空字段，备注追加证据） */
function applyCandidate(md5, rel, best) {
  const entry = metadata.get(md5) || {};
  const patch = {};
  if (!entry.author && best.creator) patch.author = best.creator;
  if (!entry.source && best.sourceUrl) patch.source = best.sourceUrl;
  if (!entry.sourceUrl && best.sourceUrl) patch.sourceUrl = best.sourceUrl;
  if (!entry.platform && best.sourceUrl) patch.platform = platformOf(best.sourceUrl);
  if (!entry.title && best.title) patch.title = best.title;
  if (!entry.description && best.characters) {
    const chars = best.characters.replace(/\s+/g, ' ').trim();
    if (chars) patch.description = chars.replace(/\bluo tianyi\b/gi, '洛天依');
  }
  const evidence = `以图搜图 SauceNAO ${best.similarity.toFixed(2)}%${best.creator ? `；Creator=${best.creator}` : ''}${best.sourceUrl ? `；来源=${best.sourceUrl}` : ''}`;
  const note = entry.note ? `${entry.note}\n${evidence}` : evidence;
  patch.note = note.slice(0, 1000);
  const changed = Object.keys(patch).some((k) => !entry[k] || entry[k] !== patch[k]);
  if (!changed) return false;
  metadata.set(md5, patch, { lastPath: rel });
  return true;
}

/* ---------------- 主流程 ---------------- */

async function main() {
  await metadata.load(cfg);
  const index = JSON.parse(fs.readFileSync(cfg._paths.indexFile, 'utf8'));
  const all = walkImages(cfg._paths.imageRoot).sort();
  const state = loadState();
  let candidates = all;
  if (onlyUntagged) {
    candidates = candidates.filter((file) => {
      const rel = path.relative(cfg._paths.imageRoot, file).split(path.sep).join('/');
      const md5 = (index.items[rel] || {}).md5;
      return md5 && !metadata.isTagged(metadata.get(md5));
    });
  }
  if (offset) candidates = candidates.slice(offset);
  if (limit) candidates = candidates.slice(0, limit);
  log(`待检索 ${candidates.length} 张（延迟 ${delay}ms，相似度阈值 ${minSim}%，apply=${apply}）`);

  let searched = 0;
  let applied = 0;
  let noResult = 0;
  let failed = 0;
  let consecutiveErrors = 0;

  for (let i = 0; i < candidates.length; i++) {
    const file = candidates[i];
    const rel = path.relative(cfg._paths.imageRoot, file).split(path.sep).join('/');
    const md5 = (index.items[rel] || {}).md5;
    if (!md5) { log(`跳过（不在索引）：${rel}`); continue; }
    if (!force && state.items[md5] && state.items[md5].searchedAt) {
      continue; // 断点续跑：已检索过
    }
    try {
      const results = await searchOne(file);
      const best = results[0];
      state.items[md5] = {
        rel,
        searchedAt: new Date().toISOString(),
        results: results.slice(0, 5),
      };
      searched += 1;
      if (!best) {
        noResult += 1;
        log(`${i + 1}/${candidates.length} 无结果 ${rel}`);
      } else {
        log(`${i + 1}/${candidates.length} ${best.similarity.toFixed(2)}% ${best.creator || '-'} → ${best.sourceUrl || '-'}  ${rel}`);
        if (apply && best.similarity >= minSim) {
          if (applyCandidate(md5, rel, best)) applied += 1;
        }
      }
      consecutiveErrors = 0;
      if (searched % 10 === 0) {
        await saveState(state);
        await metadata.save();
      }
    } catch (e) {
      failed += 1;
      consecutiveErrors += 1;
      state.items[md5] = {
        rel,
        searchedAt: new Date().toISOString(),
        error: e.message,
        results: [],
      };
      log(`失败 ${rel}：${e.message}`);
      if (e.status === 429 || consecutiveErrors >= 3) {
        log('连续失败/限流，暂停 90 秒后继续');
        await sleep(90000);
        consecutiveErrors = 0;
      } else {
        await sleep(15000);
      }
    }
    if (searched % 5 === 0) await saveState(state);
    await sleep(delay);
  }

  await saveState(state);
  if (apply) await metadata.save();
  const cov = metadata.coverage(index);
  log(`完成：检索 ${searched}，无结果 ${noResult}，失败 ${failed}，写回 ${applied}；覆盖 tagged=${cov.tagged} partial=${cov.partial} untagged=${cov.untagged}`);
  log(`结果文件：${STATE_FILE}`);
}

main().catch((e) => {
  log(`脚本异常退出：${e.stack || e.message}`);
  process.exit(1);
});
