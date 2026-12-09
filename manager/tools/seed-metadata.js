#!/usr/bin/env node
'use strict';
/**
 * 从本机扫描报告初始化作者/出处标注（只写 manager/.local，不碰图库、不提交 Git）。
 *
 * 原则：只写“有证据”的字段，绝不猜测作者。
 *  - 内嵌 IPTC/XMP 的 byline/creator：若为美图/星图等工具名，写入备注而不是作者
 *  - XMP/IPTC 标题：写入 title（跳过“未命名作品”这类空标题）
 *  - 明确由用户指认的图片（如 heng/0001）：写入 description
 *
 * 用法：
 *   node manager/tools/seed-metadata.js
 */

const fs = require('fs');
const path = require('path');
const { loadConfig } = require('../core/config');
const metadata = require('../core/metadata');

const cfg = loadConfig();

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

async function main() {
  const index = readJson(cfg._paths.indexFile, { items: {} });
  const scan = readJson(path.join(cfg._paths.cacheDir, 'provenance-scan.json'), { items: [] });
  if (!index.items || !Object.keys(index.items).length) {
    throw new Error(`索引为空，请先启动一次管理器：${cfg._paths.indexFile}`);
  }

  await metadata.load(cfg);

  // 当前路径 → md5；扫描报告按 rel 记录
  const md5OfRel = (rel) => (index.items[rel] || {}).md5 || '';
  const relOfMd5 = new Map();
  for (const [rel, it] of Object.entries(index.items)) {
    if (it.md5) relOfMd5.set(it.md5, rel);
  }

  let changed = 0;
  const apply = (rel, patch, why) => {
    const md5 = md5OfRel(rel);
    if (!md5) return;
    const before = JSON.stringify(metadata.get(md5) || {});
    metadata.set(md5, patch, { lastPath: rel });
    if (JSON.stringify(metadata.get(md5) || {}) !== before) {
      changed += 1;
      console.log(`  + ${rel}  ${why}`);
    }
  };

  // 1) 扫描报告里能确定的标题 / 工具 / 版权
  for (const item of Array.isArray(scan.items) ? scan.items : []) {
    const rel = item.rel;
    if (!rel) continue;
    const exif = item.exif || {};
    const iptc = item.iptc || {};
    const xmp = item.xmp || {};

    const title = xmp.title || iptc.objectName || '';
    const creator = xmp.creator || iptc.byline || '';
    const rights = xmp.rights || iptc.copyright || '';
    const patch = {};
    if (title && title !== '未命名作品') patch.title = title;

    if (creator) {
      // Meitu / Xingtu / 手机型号等通常来自拍摄或修图工具，不能当作画师。
      const isTool = /^(meitu|xingtu|oplus|vivo|oppo|xiaomi|huawei|honor|samsung|iphone|snapseed|picsart)/i.test(creator);
      if (isTool) {
        patch.note = `内嵌元数据：byline/creator=${creator}（工具或设备标记，非画师）`;
      } else {
        patch.author = creator;
        patch.note = '内嵌元数据：byline/creator';
      }
    }
    if (rights) patch.license = rights;
    if (Object.keys(patch).length) apply(rel, patch, JSON.stringify(patch));
  }

  // 2) 用户明确指认：横图 0001 = 2025 北京场演唱会月光石
  apply('wallpapers&illustration/heng/0001.jpg', {
    description: '2025北京场演唱会月光石',
  }, '用户指认描述');

  await metadata.save();
  const cov = metadata.coverage(index);
  console.log(`\n完成：本次写入/更新 ${changed} 张`);
  console.log(`覆盖：已标注作者/出处 ${cov.tagged} / ${cov.total}，部分信息 ${cov.partial}，未标注 ${cov.untagged}`);
  console.log(`本地文件：${cfg._paths.metaFile}（已 gitignore，不会提交/推送）`);
}

main().catch((e) => {
  console.error('初始化失败：', e.message);
  process.exit(1);
});
