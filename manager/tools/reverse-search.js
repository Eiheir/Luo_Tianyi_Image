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
 *  - 解析与状态读写逻辑在 core/reverseSearch.js，Web 端「批量以图搜源」复用同一份。
 *
 * 用法：
 *   node manager/tools/reverse-search.js --limit 10 --dry-run
 *   node manager/tools/reverse-search.js --apply --min 85 --delay 7500
 *   node manager/tools/reverse-search.js --apply --only-untagged
 *   node manager/tools/reverse-search.js --force --offset 100 --limit 50
 */

const fs = require('fs');
const path = require('path');
const { loadConfig } = require('../core/config');
const metadata = require('../core/metadata');
const reverseSearch = require('../core/reverseSearch');

const cfg = loadConfig();
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp']);
const LOG_FILE = reverseSearch.logFile(cfg);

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

/* ---------------- 主流程 ---------------- */

async function main() {
  await metadata.load(cfg);
  const index = JSON.parse(fs.readFileSync(cfg._paths.indexFile, 'utf8'));
  const all = walkImages(cfg._paths.imageRoot).sort();
  const state = reverseSearch.loadState(cfg);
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
    if (!force && state.items[md5] && state.items[md5].searchedAt && !state.items[md5].error) {
      continue; // 断点续跑：已检索过
    }
    try {
      const results = await reverseSearch.searchSauceFile(file);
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
          if (reverseSearch.applyCandidate(md5, rel, best).changed) applied += 1;
        }
      }
      consecutiveErrors = 0;
      if (searched % 10 === 0) {
        await reverseSearch.saveState(cfg, state);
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
    if (searched % 5 === 0) await reverseSearch.saveState(cfg, state);
    await sleep(delay);
  }

  await reverseSearch.saveState(cfg, state);
  if (apply) await metadata.save();
  const cov = metadata.coverage(index);
  log(`完成：检索 ${searched}，无结果 ${noResult}，失败 ${failed}，写回 ${applied}；覆盖 tagged=${cov.tagged} partial=${cov.partial} untagged=${cov.untagged}`);
  log(`结果文件：${reverseSearch.stateFile(cfg)}`);
}

main().catch((e) => {
  log(`脚本异常退出：${e.stack || e.message}`);
  process.exit(1);
});
