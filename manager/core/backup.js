'use strict';
/**
 * 模块：备份导出（把本地数据与可选图片整理为流式 ZIP 下载）
 * ---------------------------------------------------------------
 * 产物目录结构与现有「整库快照」保持一致，因此解压出来的目录名以
 * LTY-snapshot- 开头时，可以直接填到维护中心的备份目录里做校验/恢复：
 *   LTY-snapshot-export-YYYYMMDD-HHMMSS/
 *     snapshot.json          快照清单（字段与整库快照兼容）
 *     manifest.json          导出清单（格式、数量、包含内容）
 *     README.txt             说明与恢复提示
 *     metadata.json          本地作者/出处/标签标注
 *     attribution.json       公开标注（图库根，同步进 Git 的那份）
 *     checksums.json         rel → md5 校验清单
 *     index.json             图片索引（仅含图片的完整备份带上；可重建）
 *     images/**              原始图片（仅含图片的完整备份）
 *     extras/…               设置、档案、规则、自动化、标注历史、操作历史等
 *
 * 只打包白名单内的本地文件；不读取回收站、缩略图缓存、替换历史等可重建/大体积缓存。
 * 备份包内容（除图片外）本身很小；含图片的完整备份走 zipstream 的 ZIP64 支持，
 * 可超过 4GB（调用方在创建下载任务前检查体量与条目数）。
 */

const fsp = require('fs/promises');
const path = require('path');

const FORMAT = 'lti-backup';
const FORMAT_VERSION = 1;
/** ZIP 条目数上限（16 位字段最多 65535，留余量） */
const MAX_ENTRIES = 60000;
/** 单包总字节上限（zipstream 支持 ZIP64，但浏览器下载过大仍需给本地快照留后路） */
const MAX_BYTES = 16 * 1024 * 1024 * 1024;
/** 与整库快照相同的系统垃圾文件跳过表 */
const SKIP_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 文件名时间戳：YYYYMMDD-HHMMSS */
function compactStamp(d = new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

/** 根目录名：必须保持 LTY-snapshot- 前缀，解压后可直接被现有快照恢复识别 */
function backupRootName(d = new Date()) {
  return `LTY-snapshot-export-${compactStamp(d)}`;
}

/** 下载文件名（中文可读，浏览器按 RFC 5987 编码） */
function backupFileName(d = new Date()) {
  return `洛佬の美图-备份-${compactStamp(d)}.zip`;
}

/** 索引中的 rel → md5 清单（按路径排序，跳过缺 md5 的条目） */
function buildChecksums(index) {
  const out = {};
  const items = (index && index.items) || {};
  for (const rel of Object.keys(items).sort()) {
    const it = items[rel];
    if (it && it.md5) out[rel.replace(/\\/g, '/')] = String(it.md5);
  }
  return out;
}

/** 递归列出图库内的普通文件（与快照一致跳过系统垃圾文件，根 attribution.json 另行导出） */
async function walkImageFiles(root) {
  const out = [];
  async function walk(dir, base) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch (e) { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (SKIP_NAMES.has(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(abs, base);
      } else if (ent.isFile()) {
        const rel = path.relative(base, abs).replace(/\\/g, '/');
        // 根目录 attribution.json 放在包根，不重复塞进 images/
        if (rel.toLowerCase() === 'attribution.json') continue;
        out.push({ abs, rel });
      }
    }
  }
  await walk(root, root);
  return out;
}

function readmeText({ created, images, rootName, contents }) {
  const lines = [
    '洛佬の美图 · 图床管理器备份',
    '================================',
    `导出时间：${created}`,
    `备份类型：${images ? '完整备份（含图片）' : '元数据备份（不含图片）'}`,
    `根目录名：${rootName}`,
    '',
    '包含内容：',
    ...contents.map((c) => `  - ${c}`),
    '',
    '恢复提示：',
    '1. 把 ZIP 解压到任意目录（保持 LTY-snapshot-export-… 作为顶层文件夹）。',
    '2. 仅元数据备份：在「维护中心 → 整库快照」的备份目录填入解压后的上级目录，',
    '   刷新列表找到该快照，点「恢复元数据」即可恢复作者/出处/标签等标注。',
    '   也可以把 metadata.json 手动复制回 manager/.local/metadata.json，',
    '   attribution.json 复制回图库根，extras/ 内文件按名称放回 manager 对应位置。',
    '3. 完整备份：同样把上级目录填入备份目录后，可点「校验」或「恢复整库」；',
    '   恢复整库前会先把当前图库移入回收站目录，请确认已有当前图库的备份。',
    '4. index.json 是可按图片重建的索引；checksums.json 是 rel → md5 清单，',
    '   可用于核对文件内容是否完整一致。',
    ''
  ];
  return lines.join('\n');
}

/**
 * 生成一份备份计划（条目 + 清单）。不写磁盘、不流式输出，方便调用方先做上限检查。
 * @param {object} cfg 运行配置
 * @param {object} index 内存索引
 * @param {{ images?: boolean, now?: Date|string|number }} [opts]
 */
async function prepareBackup(cfg, index, opts = {}) {
  const withImages = !!opts.images;
  const now = opts.now != null ? new Date(opts.now) : new Date();
  const rootName = backupRootName(now);
  const images = withImages ? await walkImageFiles(cfg._paths.imageRoot) : [];

  let imageBytes = 0;
  const imageEntries = [];
  for (const f of images) {
    const st = await fsp.stat(f.abs).catch(() => null);
    if (!st || !st.isFile()) continue;
    imageBytes += st.size;
    imageEntries.push({ name: `${rootName}/images/${f.rel}`, abs: f.abs, mtime: st.mtime, size: st.size });
  }

  const diskEntries = [];
  const addDisk = async (abs, name, { optional = true } = {}) => {
    const st = await fsp.stat(abs).catch(() => null);
    if (!st || !st.isFile()) {
      if (!optional) throw new Error(`备份源文件不存在：${name}`);
      return false;
    }
    diskEntries.push({ name: `${rootName}/${name}`, abs, mtime: st.mtime, size: st.size });
    return true;
  };

  const localDir = path.dirname(cfg._paths.metaFile);
  // 核心标注与公开标注
  const hasMeta = await addDisk(cfg._paths.metaFile, 'metadata.json');
  const hasAttr = await addDisk(path.join(cfg._paths.imageRoot, 'attribution.json'), 'attribution.json');
  // 完整备份带上索引，方便解压后直接用快照恢复而无需重建；元数据备份不带 10MB+ 索引
  const hasIndex = withImages ? await addDisk(cfg._paths.indexFile, 'index.json') : false;

  // 其他本地设置/记录：统一放 extras/，避免和快照根文件混淆
  const extras = [
    [path.join(cfg._paths.moduleRoot, 'config.json'), 'extras/config.json'],
    [path.join(cfg._paths.moduleRoot, 'profiles.json'), 'extras/profiles.json'],
    [path.join(localDir, 'rules.json'), 'extras/rules.json'],
    [path.join(localDir, 'automation.json'), 'extras/automation.json'],
    [cfg._paths.ignoreFile, 'extras/dedup-ignore.json'],
    [path.join(localDir, 'metadata-history.jsonl'), 'extras/metadata-history.jsonl'],
    [path.join(localDir, 'metadata-history.jsonl.1'), 'extras/metadata-history.1.jsonl'],
    [path.join(cfg._paths.logDir, 'history.jsonl'), 'extras/operation-history.jsonl'],
    [path.join(cfg._paths.logDir, 'history.jsonl.1'), 'extras/operation-history.1.jsonl']
  ];
  for (const [abs, name] of extras) await addDisk(abs, name);

  const checksums = buildChecksums(index);
  const checksumsBuf = Buffer.from(JSON.stringify(checksums, null, 2) + '\n', 'utf8');

  const imageCount = Object.keys((index && index.items) || {}).length;

  const snapshot = {
    version: 1,
    kind: 'export',
    created: now.toISOString(),
    source: cfg.imageRoot,
    images: withImages,
    files: imageEntries.length,
    bytes: imageBytes,
    metadata: true,
    index: hasIndex
  };

  const contents = [
    'snapshot.json（快照清单，与整库快照兼容）',
    'manifest.json（导出清单）',
    'README.txt（说明与恢复提示）',
    'metadata.json' + (hasMeta ? '' : '（未生成，已跳过）'),
    'attribution.json' + (hasAttr ? '' : '（未生成，已跳过）'),
    'checksums.json（rel → md5 校验清单）',
    'extras/（配置、档案、规则、自动化、历史记录等）'
  ];
  if (withImages) {
    contents.push(`index.json${hasIndex ? '' : '（未生成，已跳过）'}（图片索引，可重建）`);
    contents.push(`images/**（${imageEntries.length} 个文件，${imageBytes} 字节）`);
  }

  const manifest = {
    format: FORMAT,
    version: FORMAT_VERSION,
    createdAt: now.toISOString(),
    images: withImages,
    rootName,
    counts: {
      images: imageCount,
      imageFiles: imageEntries.length,
      imageBytes,
      checksumEntries: Object.keys(checksums).length,
      files: 0,
      bytes: 0
    },
    snapshot: {
      metadata: true,
      index: hasIndex,
      attribution: hasAttr
    },
    contents
  };

  const readmeEntry = {
    name: `${rootName}/README.txt`,
    data: Buffer.from(readmeText({ created: now.toISOString(), images: withImages, rootName, contents }), 'utf8'),
    mtime: now
  };
  const snapshotEntry = {
    name: `${rootName}/snapshot.json`,
    data: Buffer.from(JSON.stringify(snapshot, null, 2) + '\n', 'utf8'),
    mtime: now
  };
  const checksumsEntry = { name: `${rootName}/checksums.json`, data: checksumsBuf, mtime: now };

  // 组装顺序：说明/清单 → 核心标注 → 其他本地数据 → 图片
  const coreNames = new Set(['metadata.json', 'attribution.json', 'index.json']);
  const entries = [];
  const push = (arr) => {
    for (const e of arr) entries.push({
      name: e.name,
      ...(e.abs ? { abs: e.abs } : { data: e.data }),
      mtime: e.mtime
    });
  };
  push([readmeEntry, snapshotEntry, checksumsEntry]);
  const isCore = (e) => coreNames.has(e.name.slice(rootName.length + 1));
  push(diskEntries.filter(isCore));
  push(diskEntries.filter((e) => !isCore(e)));
  push(imageEntries);

  // 先算除 manifest 外的总字节数，再补上 manifest 自身（其长度随 counts.bytes 位数变化，迭代到稳定）
  let baseBytes = 0;
  for (const e of entries) {
    if (e.data) baseBytes += e.data.length;
    else {
      const st = await fsp.stat(e.abs).catch(() => null);
      baseBytes += st ? st.size : 0;
    }
  }
  manifest.counts.files = entries.length + 1;
  let manifestBuf = Buffer.alloc(0);
  for (let i = 0; i < 8; i += 1) {
    manifest.counts.bytes = baseBytes + manifestBuf.length;
    manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }
  manifest.counts.bytes = baseBytes + manifestBuf.length;
  // 插入到 README 之后（位置 1）
  entries.splice(1, 0, { name: `${rootName}/manifest.json`, data: manifestBuf, mtime: now });

  return {
    rootName,
    fileName: backupFileName(now),
    images: withImages,
    entries,
    totalBytes: baseBytes + manifestBuf.length,
    fileCount: entries.length,
    imageCount,
    imageFiles: imageEntries.length,
    imageBytes,
    manifest
  };
}

module.exports = {
  FORMAT,
  FORMAT_VERSION,
  MAX_ENTRIES,
  MAX_BYTES,
  backupRootName,
  backupFileName,
  buildChecksums,
  prepareBackup
};
