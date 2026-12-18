'use strict';
/**
 * 模块：全库健康体检（只读汇总）
 * ---------------------------------------------------------------
 * 把原先分散在维护中心、链接体检、查重、标注与 Git 状态里的检查项收拢成一份报告：
 *  1. 索引与磁盘一致性：磁盘上存在但索引未收录的文件、索引里有但磁盘缺失的文件；
 *  2. 标注缺口：缺作者 / 缺出处 / 缺标签 / 缺描述 / 完全未标注；
 *  3. 大文件与可优化格式：超过阈值的图片、仍使用有损/低效格式的图片（按体积排序）；
 *  4. 回收站：批次数、文件数、占用空间、已过期但尚未清理的文件；
 *  5. 缩略图缓存：文件数与占用空间。
 *
 * 本模块只做本地读取，不发起网络请求、不修改图库；重复/相似扫描较耗时，由前端
 * 另行点击触发（复用现有 /api/duplicates/scan 接口），Git 状态由服务端路由补充。
 */

const fsp = require('fs/promises');
const path = require('path');

const storage = require('./storage');
const metadata = require('./metadata');
const dedup = require('./dedup');

/** 大文件阈值（MB）：超过即列入大文件清单 */
const BIG_SIZE_MB = 3;

/** 各类清单最多返回的样例条目数（避免超大图库响应体过大） */
const SAMPLE_LIMIT = 30;

/** 仍可优化为 webp/avif 的格式集合（gif 因动画不列入，避免误导） */
const OPTIMIZABLE_EXT = new Set(['jpg', 'jpeg', 'png', 'bmp', 'tif', 'tiff', 'heic', 'heif']);

/** 统计一个目录里的普通文件数与总字节数（目录不存在按空处理） */
async function dirStats(dir) {
  let names;
  try { names = await fsp.readdir(dir); }
  catch (e) { return { files: 0, size: 0 }; }
  let files = 0;
  let size = 0;
  for (const name of names) {
    const st = await fsp.stat(path.join(dir, name)).catch(() => null);
    if (st && st.isFile()) {
      files += 1;
      size += st.size;
    }
  }
  return { files, size };
}

/**
 * 生成健康体检报告
 * @param {object} cfg 运行配置
 * @param {object} index 内存索引
 * @param {object} [opts] { now } 便于测试固定时间
 */
async function buildReport(cfg, index, opts = {}) {
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const items = Object.entries((index && index.items) || {});
  const bigLimit = BIG_SIZE_MB * 1024 * 1024;

  let totalSize = 0;
  let noAuthor = 0;
  let noSource = 0;
  let noAuthorSource = 0;
  let noTags = 0;
  let noAlt = 0;
  let emptyMeta = 0;
  const formats = {};
  const bigItems = [];
  const optimizableItems = [];
  const emptySamples = [];

  for (const [rel, it] of items) {
    const size = Number(it && it.size) || 0;
    totalSize += size;

    const ext = path.posix.extname(rel).slice(1).toLowerCase();
    const fmt = storage.normalizeFormat(ext);
    formats[fmt] = (formats[fmt] || 0) + 1;

    // 标注缺口：基于内容 md5 的本地标注（metadata.brief 只读内存表）
    const brief = metadata.brief(it && it.md5);
    const hasAuthor = !!brief.author;
    const hasSource = !!(brief.source || brief.sourceUrl);
    if (!hasAuthor) noAuthor += 1;
    if (!hasSource) noSource += 1;
    if (!hasAuthor && !hasSource) noAuthorSource += 1;
    if (!Array.isArray(brief.tags) || !brief.tags.length) noTags += 1;
    if (!brief.alt) noAlt += 1;
    if (metadata.isEmpty(metadata.get(it && it.md5))) {
      emptyMeta += 1;
      if (emptySamples.length < SAMPLE_LIMIT) emptySamples.push(rel);
    }

    // 大文件 & 可优化格式候选（体积降序在循环后排序）
    if (size >= bigLimit) {
      bigItems.push({ rel, size, w: Number(it.w) || 0, h: Number(it.h) || 0, format: fmt });
    }
    if (OPTIMIZABLE_EXT.has(ext)) {
      optimizableItems.push({ rel, size, format: fmt });
    }
  }

  bigItems.sort((a, b) => b.size - a.size);
  optimizableItems.sort((a, b) => b.size - a.size);

  // 磁盘与索引对账：walkImages 只收集允许的图片扩展名，隐藏文件与 .tmp 自动跳过
  const diskRels = await dedup.walkImages(cfg);
  const diskSet = new Set(diskRels);
  const indexedRels = Object.keys((index && index.items) || {});
  const indexedSet = new Set(indexedRels);
  const unindexedRels = diskRels.filter((rel) => !indexedSet.has(rel));
  const missingRels = indexedRels.filter((rel) => !diskSet.has(rel));

  // 未收录文件的样例（带体积），用于判断是该重建索引还是文件格式异常
  const unindexedItems = [];
  for (const rel of unindexedRels.slice(0, SAMPLE_LIMIT)) {
    const st = await fsp.stat(path.join(cfg._paths.imageRoot, rel.replace(/\//g, path.sep))).catch(() => null);
    unindexedItems.push({ rel, size: st ? st.size : 0 });
  }

  // 回收站
  const trashRows = await storage.listTrash(cfg);
  const retentionMs = storage.TRASH_RETENTION_MS;
  const trashBatches = new Set(trashRows.map((t) => t.batchId)).size;
  const trashSize = trashRows.reduce((n, t) => n + (Number(t.size) || 0), 0);
  const expiredTrash = trashRows.filter((t) => {
    const ts = Number(t.trashedAt) || 0;
    return ts > 0 && now - ts > retentionMs;
  }).length;

  // 缩略图缓存
  const thumbs = await dirStats(cfg._paths.thumbDir);

  return {
    generatedAt: now,
    summary: {
      images: items.length,
      totalSize,
      unindexed: unindexedRels.length,
      missing: missingRels.length,
      emptyMeta,
      bigCount: bigItems.length,
      bigSize: bigItems.reduce((n, x) => n + x.size, 0),
      trashFiles: trashRows.length,
      trashSize,
      expiredTrash
    },
    index: {
      disk: diskRels.length,
      indexed: indexedRels.length,
      unindexed: { count: unindexedRels.length, items: unindexedItems },
      missing: { count: missingRels.length, items: missingRels.slice(0, SAMPLE_LIMIT) }
    },
    meta: {
      total: items.length,
      noAuthor,
      noSource,
      noAuthorSource,
      noTags,
      noAlt,
      empty: emptyMeta,
      samples: emptySamples
    },
    formats,
    big: {
      thresholdMB: BIG_SIZE_MB,
      count: bigItems.length,
      size: bigItems.reduce((n, x) => n + x.size, 0),
      items: bigItems.slice(0, SAMPLE_LIMIT)
    },
    optimizable: {
      count: optimizableItems.length,
      size: optimizableItems.reduce((n, x) => n + x.size, 0),
      items: optimizableItems.slice(0, SAMPLE_LIMIT)
    },
    trash: {
      batches: trashBatches,
      files: trashRows.length,
      size: trashSize,
      expiredFiles: expiredTrash,
      retentionDays: Math.round(retentionMs / 86400000)
    },
    thumbs
  };
}

module.exports = { buildReport, BIG_SIZE_MB };
