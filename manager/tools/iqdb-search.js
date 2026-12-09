#!/usr/bin/env node
'use strict';
/**
 * 以图搜图批量补全作者 / 出处（IQDB + 本地 Danbooru 标签词典）
 *
 * 流程：
 *  1. 把图片缩到 IQDB 允许的尺寸后上传检索；
 *  2. 解析 IQDB 返回的 Danbooru / Gelbooru / Konachan 等匹配；
 *  3. 用本地缓存的 Danbooru 标签词典把匹配里的标签分成 作者 / 角色 / 版权 / 普通；
 *  4. 相似度 >= 阈值时，把作者、角色描述、来源页写回 manager/.local/metadata.json。
 *
 * 说明：
 *  - 会把图片上传到 IQDB；这是用户明确同意的外部请求。
 *  - 不上传 GitHub，不修改图片。
 *  - 标签词典缺失时会从 jsDelivr 下载到 manager/.cache/revsearch/。
 *
 * 用法：
 *   node manager/tools/iqdb-search.js --limit 10 --dry-run
 *   node manager/tools/iqdb-search.js --apply --min 88 --delay 2500
 *   node manager/tools/iqdb-search.js --apply --only-untagged
 *   node manager/tools/iqdb-search.js --apply --force --offset 0 --limit 200
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const sharp = require('sharp');
const { loadConfig } = require('../core/config');
const metadata = require('../core/metadata');

const cfg = loadConfig();
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp']);
const IQDB_URL = 'https://iqdb.org/';
const WORK_DIR = path.join(cfg._paths.cacheDir, 'revsearch');
const STATE_FILE = path.join(cfg._paths.localDir, 'iqdb-search.json');
const LOG_FILE = path.join(cfg._paths.localDir, 'iqdb-search.log');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const MAX_UPLOAD_BYTES = 7.5 * 1024 * 1024;
const MAX_UPLOAD_DIM = 7000;

/* 词典来源（只取公开标签列表，不含图片） */
const ARTIST_SOURCES = [
  { file: 'artist_full.txt', url: 'https://cdn.jsdelivr.net/gh/spawner1145/danbooru-crawler@main/artist_full.txt' },
  { file: 'artist_raffle.txt', url: 'https://cdn.jsdelivr.net/gh/rainlizard/ComfyUI-Raffle@main/dev/tag-scraper/tag_lists/artist.txt' },
  { file: 'danbooru-tags.csv', url: 'https://cdn.jsdelivr.net/gh/DominikDoom/a1111-sd-webui-tagcomplete@main/tags/danbooru.csv' },
];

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
const delay = Math.max(1000, Number(args.delay) || 2500);
const minSim = Math.max(0, Math.min(100, Number(args.min) || 88));
const apply = !!args.apply && !args['dry-run'];
const force = !!args.force;
const onlyUntagged = !!args['only-untagged'];
const apiBase = String(args.api || process.env.LTY_API || 'http://127.0.0.1:3210').replace(/\/+$/, '');
const apiToken = String(args.token || process.env.LTY_TOKEN || '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(line) {
  const text = `[${new Date().toISOString()}] ${line}`;
  console.log(text);
  try { fs.appendFileSync(LOG_FILE, text + '\n', 'utf8'); } catch (e) { /* 忽略 */ }
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch (e) { return { version: 1, updatedAt: '', items: {} }; }
}

async function saveState(state) {
  state.updatedAt = new Date().toISOString();
  await fsp.mkdir(path.dirname(STATE_FILE), { recursive: true });
  const tmp = `${STATE_FILE}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
  await fsp.rename(tmp, STATE_FILE);
}

/* ---------------- 标签词典 ---------------- */

function normTag(tag) {
  return String(tag || '')
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, ' ')
    .replace(/\s*\(\s*/g, ' (')
    .replace(/\s*\)/g, ')');
}

const lexicon = {
  category: new Map(), // normalized tag -> '0'|'1'|'3'|'4'|'5'
  artists: new Set(),
  vocab: new Map(), // 普通标签里出现的英文词片段，用于判断未收录标签是否像画师名
  loaded: false,
};

async function ensureFile(entry) {
  const full = path.join(WORK_DIR, entry.file);
  if (fs.existsSync(full) && fs.statSync(full).size > 0) return full;
  await fsp.mkdir(WORK_DIR, { recursive: true });
  const res = await fetch(entry.url, { signal: AbortSignal.timeout(120000), headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`下载 ${entry.file} 失败：HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fsp.writeFile(full, buf);
  return full;
}

async function loadLexicon() {
  if (lexicon.loaded) return lexicon;
  const files = {};
  for (const entry of ARTIST_SOURCES) files[entry.file] = await ensureFile(entry);

  // 1) 标签分类词典
  const csv = fs.readFileSync(files['danbooru-tags.csv'], 'utf8');
  for (const line of csv.split(/\r?\n/)) {
    const parts = line.split(',');
    if (parts.length < 2) continue;
    lexicon.category.set(normTag(parts[0]), parts[1]);
    if (parts[1] === '1') lexicon.artists.add(normTag(parts[0]));
    if (parts[1] === '0' || parts[1] === '5') {
      for (const word of parts[0].split('_')) {
        if (word) lexicon.vocab.set(word, (lexicon.vocab.get(word) || 0) + 1);
      }
    }
  }

  // 2) artist_full.txt：一行一个作者
  for (const line of fs.readFileSync(files['artist_full.txt'], 'utf8').split(/\r?\n/)) {
    const v = line.trim();
    if (!v || /^banned artist$/i.test(v)) continue;
    lexicon.artists.add(normTag(v));
  }

  // 3) Raffle artist.txt：`name, usage` 或 `name, banned`
  for (const line of fs.readFileSync(files['artist_raffle.txt'], 'utf8').split(/\r?\n/)) {
    const name = line.split(',')[0].trim();
    if (!name || /^banned_artist$/i.test(name)) continue;
    lexicon.artists.add(normTag(name));
  }

  lexicon.loaded = true;
  log(`标签词典：${lexicon.category.size} 个标签，${lexicon.artists.size} 个作者名`);
  return lexicon;
}

/** 把一个标签分成 author / character / copyright / general / unknown */
function classifyTag(tag) {
  const key = normTag(tag);
  const cat = lexicon.category.get(key);
  if (cat === '1') return 'artist';
  if (cat === '4') return 'character';
  if (cat === '3') return 'copyright';
  if (cat === '0' || cat === '5') return 'general';
  // 分类词典没收录：作者名单命中 → artist；否则 unknown
  if (lexicon.artists.has(key)) return 'artist';
  return 'unknown';
}

function humanTag(tag) {
  return String(tag || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

const CHARACTER_ZH = {
  luo_tianyi: '洛天依',
  yan_he: '言和',
  yuezheng_ling: '乐正绫',
  yuezheng_longya: '乐正龙牙',
  zhiyu_moke: '徵羽摩柯',
  moyu: '墨清弦',
  xingchen: '星尘',
  stardust: '星尘',
};

/* ---------------- IQDB ---------------- */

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
    results.push({
      similarity,
      pageUrl: href,
      site: siteOf(href),
      tags,
      rawTitle: titleAttr,
    });
  }
  return results.sort((a, b) => b.similarity - a.similarity);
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

/** IQDB 限制 8MB / 7500px；过大时缩到 3500px 再上传，避免 413 */
async function prepareUpload(file) {
  const stat = fs.statSync(file);
  let meta;
  try { meta = await sharp(file, { limitInputPixels: false }).metadata(); }
  catch (e) { return fs.readFileSync(file); }
  const tooBig = stat.size > MAX_UPLOAD_BYTES || (meta.width || 0) > MAX_UPLOAD_DIM || (meta.height || 0) > MAX_UPLOAD_DIM;
  if (!tooBig) return fs.readFileSync(file);
  return sharp(file, { limitInputPixels: false, animated: false })
    .rotate()
    .resize({ width: 3500, height: 3500, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
}

async function searchIqdb(file) {
  const buf = await prepareUpload(file);
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'image/jpeg' }), `${path.basename(file, path.extname(file))}.jpg`);
  const res = await fetch(IQDB_URL, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(120000),
    headers: { 'User-Agent': UA, 'Accept': 'text/html' },
  });
  const html = await res.text();
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  if (/Just a moment|cloudflare|challenge/i.test(html) && !/Search results/i.test(html)) {
    const err = new Error('IQDB 返回 Cloudflare 挑战');
    err.status = 429;
    throw err;
  }
  return parseIqdbHtml(html);
}

/* ---------------- 结果归类与写回 ---------------- */

/** 会对标签做语义分析的站点：这些站点的 tag 是 Danbooru 风格 */
const TAG_SITES = new Set(['Danbooru', 'Gelbooru', 'Konachan', 'yande.re', 'Sankaku']);

/** 判断一个未收录标签是否像画师名（保守：只收一个最可信候选） */
function artistCandidateLevel(tag) {
  const v = String(tag || '').trim().toLowerCase();
  if (!v || /[,\s]/.test(v) || /^[A-Z]/.test(tag || '')) return 'no';
  // 角色/版权变体：luo_tianyi_(vocaloid3)、vocaloid、vsinger 等不是画师
  const base = v.replace(/\(.*\)$/, '');
  const baseCat = lexicon.category.get(normTag(base));
  if (baseCat === '3' || baseCat === '4') return 'no';
  if (/\(vocaloid|^vocaloid|^vsinger|^vocaloid\d*$/.test(v)) return 'no';
  if (/[0-9().]/.test(v)) return 'strong';
  const parts = v.split(/_+/).filter(Boolean);
  if (parts.length >= 2) {
    let rare = 0;
    for (const p of parts) if (!lexicon.vocab.has(p)) rare += 1;
    return rare > 0 ? 'medium' : 'no';
  }
  if (v.length >= 8) return 'medium';
  return 'no';
}

function analyzeTags(tags, site) {
  const out = { artists: [], characters: [], copyrights: [], general: [], unknown: [], candidates: [] };
  if (!TAG_SITES.has(site)) return out;
  for (const tag of tags || []) {
    const kind = classifyTag(tag);
    if (kind === 'artist') out.artists.push(tag);
    else if (kind === 'character') out.characters.push(tag);
    else if (kind === 'copyright') out.copyrights.push(tag);
    else if (kind === 'general') out.general.push(tag);
    else out.unknown.push(tag);
  }
  // 词典没收录的标签里，挑最多一个“像画师名”的候选；多个时宁可不填
  const strong = [];
  const medium = [];
  for (const tag of out.unknown) {
    const level = artistCandidateLevel(tag);
    if (level === 'strong') strong.push(tag);
    else if (level === 'medium') medium.push(tag);
  }
  out.candidates = [...strong, ...medium];
  if (out.artists.length === 0) {
    if (strong.length === 1) out.artists.push(strong[0]);
    else if (strong.length === 0 && medium.length === 1) out.artists.push(medium[0]);
  }
  return out;
}

function descriptionOf(analysis) {
  const names = analysis.characters.map((c) => CHARACTER_ZH[c] || humanTag(c)).filter(Boolean);
  const parts = [];
  if (names.length) parts.push(names.join('、'));
  const general = new Set(analysis.general);
  if (general.has('official_art')) parts.push('官方插画');
  else if (general.has('promotional_art')) parts.push('宣传图');
  else if (general.has('key_visual')) parts.push('主视觉');
  if (!parts.length && analysis.copyrights.length) {
    parts.push(`${humanTag(analysis.copyrights[0])} 同人插画`);
  }
  return parts.join(' · ').slice(0, 500);
}

const PLATFORM_BY_SITE = {
  Danbooru: 'Danbooru',
  Gelbooru: 'Gelbooru',
  Konachan: 'Konachan',
  'yande.re': 'yande.re',
  Sankaku: 'Sankaku',
  'e-shuushuu': 'e-shuushuu',
  Zerochan: 'Zerochan',
};

function buildCandidate(rel, best, analysis) {
  const author = analysis.artists.map(humanTag).join(', ');
  const description = descriptionOf(analysis);
  const sourceUrl = best.pageUrl;
  const patch = {};
  if (author) patch.author = author;
  if (sourceUrl) {
    patch.source = sourceUrl;
    patch.sourceUrl = sourceUrl;
    if (PLATFORM_BY_SITE[best.site]) patch.platform = PLATFORM_BY_SITE[best.site];
  }
  if (description) patch.description = description;
  const evidence = [
    `以图搜图 IQDB ${best.similarity.toFixed(2)}%`,
    best.site ? `站点=${best.site}` : '',
    author ? `Artist=${author}` : '',
    analysis.characters.length ? `角色=${analysis.characters.map(humanTag).join(',')}` : '',
    analysis.unknown.length ? `未分类标签=${analysis.unknown.slice(0, 8).join(',')}` : '',
    analysis.candidates.length ? `画师候选=${analysis.candidates.slice(0, 4).join(',')}` : '',
    `来源=${sourceUrl}`,
  ].filter(Boolean).join('；');
  return { rel, patch, onlyEmpty: true, appendNote: evidence.slice(0, 1000) };
}

/* ---------------- 通过本地 API 写回（保证单一写入者） ---------------- */

const pending = [];
let applied = 0;

async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (apiToken) headers.set('Authorization', `Bearer ${apiToken}`);
  const res = await fetch(url, { ...options, headers, signal: AbortSignal.timeout(60000) });
  let body = null;
  try { body = await res.json(); } catch (e) { /* 非 JSON */ }
  if (!res.ok || (body && body.ok === false)) {
    throw new Error((body && body.error) || `HTTP ${res.status}`);
  }
  return body ? body.data : null;
}

async function flushPending() {
  if (!pending.length) return;
  const batch = pending.splice(0, pending.length);
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const data = await apiFetch(`${apiBase}/api/meta/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: batch }),
      });
      applied += Number(data.updated) || 0;
      if (data.skipped) log(`API 批量写回：更新 ${data.updated}，跳过 ${data.skipped}`);
      return;
    } catch (e) {
      lastError = e;
      await sleep(1000 * attempt);
    }
  }
  log(`API 写回失败（${batch.length} 条）：${lastError && lastError.message}`);
}

/* ---------------- 主流程 ---------------- */

async function main() {
  await loadLexicon();
  await metadata.load(cfg);
  const index = JSON.parse(fs.readFileSync(cfg._paths.indexFile, 'utf8'));
  let candidates = walkImages(cfg._paths.imageRoot).sort();
  if (onlyUntagged) {
    candidates = candidates.filter((file) => {
      const rel = path.relative(cfg._paths.imageRoot, file).split(path.sep).join('/');
      const md5 = (index.items[rel] || {}).md5;
      return md5 && !metadata.isTagged(metadata.get(md5));
    });
  }
  if (offset) candidates = candidates.slice(offset);
  if (limit) candidates = candidates.slice(0, limit);

  // 优先处理命中率更高的壁纸目录，表情包放最后（IQDB 对表情包几乎无命中）
  const dirPriority = (file) => {
    const rel = path.relative(cfg._paths.imageRoot, file).split(path.sep).join('/');
    if (rel.includes('/heng/')) return 0;
    if (rel.includes('/shu/')) return 1;
    if (rel.includes('/avatar/')) return 2;
    if (rel.includes('/temporary/')) return 3;
    return 4;
  };
  candidates.sort((a, b) => dirPriority(a) - dirPriority(b) || a.localeCompare(b, 'zh-Hans-CN', { numeric: true }));

  const state = loadState();
  log(`待检索 ${candidates.length} 张（延迟 ${delay}ms，阈值 ${minSim}%，apply=${apply}${apply ? `，API=${apiBase}` : ''}）`);
  if (apply) {
    try { await apiFetch(`${apiBase}/api/health`); }
    catch (e) { throw new Error(`无法连接本地管理器 API（${apiBase}）：${e.message}。请先启动 manager，或改用 --dry-run`); }
  }

  let searched = 0;
  let noResult = 0;
  let failed = 0;
  let consecutiveErrors = 0;

  // 只重放本地已保存的检索结果（不重新上传），用于调整解析规则后补写
  if (args['from-state']) {
    if (!apply) throw new Error('--from-state 必须与 --apply 一起使用');
    let replayed = 0;
    for (const item of Object.values(state.items)) {
      const best = (item.results || [])[0];
      if (!best || !item.rel) continue;
      if (Number(best.similarity) < minSim) continue;
      const analysis = analyzeTags(best.tags, best.site);
      if (!analysis.artists.length && !analysis.characters.length) continue;
      pending.push(buildCandidate(item.rel, best, analysis));
      replayed += 1;
      if (pending.length >= 25) await flushPending();
    }
    await flushPending();
    let cov = metadata.coverage(index);
    try {
      const api = await apiFetch(`${apiBase}/api/meta`);
      if (api && api.coverage) cov = api.coverage;
    } catch (e) { /* 忽略 */ }
    log(`状态重放完成：${replayed} 条候选，写回 ${applied}；覆盖 tagged=${cov.tagged} partial=${cov.partial} untagged=${cov.untagged}`);
    return;
  }

  for (let i = 0; i < candidates.length; i++) {
    const file = candidates[i];
    const rel = path.relative(cfg._paths.imageRoot, file).split(path.sep).join('/');
    const md5 = (index.items[rel] || {}).md5;
    if (!md5) continue;
    if (!force && state.items[md5] && state.items[md5].searchedAt) continue;

    try {
      const results = await searchIqdb(file);
      const best = results.find((r) => r.similarity >= 50) || results[0] || null;
      const analysis = best ? analyzeTags(best.tags, best.site) : null;
      state.items[md5] = {
        rel,
        searchedAt: new Date().toISOString(),
        results: results.slice(0, 5).map((r) => ({ ...r, analysis: r === best ? analysis : undefined })),
      };
      searched += 1;
      if (!best) {
        noResult += 1;
        log(`${i + 1}/${candidates.length} 无结果 ${rel}`);
      } else {
        const author = analysis.artists.map(humanTag).join(', ');
        log(`${i + 1}/${candidates.length} ${best.similarity.toFixed(2)}% ${best.site} ${author || '-'} ${analysis.characters.map(humanTag).join(',') || ''} → ${best.pageUrl}  ${rel}`);
        if (apply && best.similarity >= minSim && (analysis.artists.length || analysis.characters.length)) {
          pending.push(buildCandidate(rel, best, analysis));
        }
      }
      consecutiveErrors = 0;
    } catch (e) {
      failed += 1;
      consecutiveErrors += 1;
      state.items[md5] = { rel, error: e.message, lastErrorAt: new Date().toISOString(), results: [] };
      log(`失败 ${rel}：${e.message}`);
      if (e.status === 429 || consecutiveErrors >= 3) {
        log('限流/连续失败，暂停 60 秒');
        await sleep(60000);
        consecutiveErrors = 0;
      } else {
        await sleep(5000);
      }
    }

    if (searched % 10 === 0) {
      await saveState(state);
      if (apply) await flushPending();
    }
    await sleep(delay);
  }

  await saveState(state);
  if (apply) await flushPending();
  let cov = metadata.coverage(index);
  if (apply) {
    try {
      const api = await apiFetch(`${apiBase}/api/meta`);
      if (api && api.coverage) cov = api.coverage;
    } catch (e) { /* 读取覆盖率失败不影响结果 */ }
  }
  log(`完成：检索 ${searched}，无结果 ${noResult}，失败 ${failed}，写回 ${applied}；覆盖 tagged=${cov.tagged} partial=${cov.partial} untagged=${cov.untagged}`);
  log(`结果文件：${STATE_FILE}`);
}

main().catch((e) => {
  log(`脚本异常退出：${e.stack || e.message}`);
  process.exit(1);
});
