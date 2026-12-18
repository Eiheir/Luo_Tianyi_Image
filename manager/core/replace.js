'use strict';
/**
 * 模块：图片原位替换（保持路径、编号与链接不变）
 * ---------------------------------------------------------------
 * 使用场景：壁纸更新高清版、表情包修订、同编号换图。
 * 核心约束：
 *  1. 路径、文件名、扩展名完全不变，因此已发出的 CDN / Raw 链接继续有效；
 *  2. 覆盖前必须先把旧文件备份到 manager/.cache/replace-history/，并记录在
 *     replace-history.json 中，支持一键回滚（回滚同样会把当前内容备份，可再切回）；
 *  3. 新图片按原扩展名重新编码（jpg/png/webp/avif 走 converter，gif 保留原始字节
 *     或编码为静态 gif；bmp/heic/heif 不做原位替换，避免扩展名与内容不符）；
 *  4. 写入采用「临时文件 + rename」原子替换；所有校验通过（输入不是图片、动图限制、
 *     路径非法等）后才动原文件，失败不会留下半成品。
 *
 * 索引同步：替换会改变字节、尺寸与指纹，成功后重算 md5/dHash/裁切指纹并更新内存索引；
 * 标注按内容 md5 关联，会通过 metadata.copy 从旧 md5 迁移到新 md5。调用方负责 saveIndex
 * 与 metadata.save()。
 */

const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');

const converter = require('./converter');
const dedup = require('./dedup');
const storage = require('./storage');
const metadata = require('./metadata');

/** 壁纸三分类需要额外计算局部裁切指纹，与上传/转换保持一致 */
const WALLPAPER_CATS = new Set(['heng', 'shu', 'avatar']);

/** 可直接原位替换的扩展名 → converter 目标格式（jpeg 与 jpg 视为同一格式） */
const TARGET_OF_EXT = { jpg: 'jpg', jpeg: 'jpg', png: 'png', webp: 'webp', avif: 'avif' };

/** 无法在保持扩展名不变的前提下重新编码的格式：直接拒绝，并提示先转换 */
const REJECT_EXT = new Set(['bmp', 'heic', 'heif']);

/** 每张图最多保留的历史版本数、全部图片合计最多保留的备份数 */
const MAX_PER_REL = 10;
const MAX_TOTAL = 300;

/** 取得替换历史相关的私有路径（兼容测试环境未注入派生路径的情况） */
function historyPaths(cfg) {
  const cacheDir = cfg._paths.cacheDir;
  return {
    dir: cfg._paths.replaceDir || path.join(cacheDir, 'replace-history'),
    file: cfg._paths.replaceFile || path.join(cacheDir, 'replace-history.json')
  };
}

/** 读取替换历史；文件不存在或损坏时返回空历史，不中断业务 */
async function loadHistory(cfg) {
  const { file } = historyPaths(cfg);
  try {
    const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (raw && Array.isArray(raw.entries)) return { version: 1, entries: raw.entries };
  } catch (e) { /* ENOENT 或损坏按空历史处理 */ }
  return { version: 1, entries: [] };
}

/** 原子写回替换历史（先写临时文件再改名） */
async function saveHistory(cfg, data) {
  const { dir, file } = historyPaths(cfg);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify({ version: 1, entries: data.entries }, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

/**
 * 把一份内容备份为历史版本并追加一条记录。
 * @returns {object} 新建的历史条目（含 id 与 backup 文件名）
 */
async function archiveBuffer(cfg, data, rel, buffer, meta) {
  const { dir } = historyPaths(cfg);
  const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const backup = `${id}.bin`;
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, backup), buffer);
  const entry = { id, rel, at: Date.now(), backup, ...meta };
  data.entries.unshift(entry);
  return entry;
}

/** 裁剪超量历史：每张图最多 MAX_PER_REL 条、全局最多 MAX_TOTAL 条，被裁掉的备份文件同步删除 */
async function pruneHistory(cfg, data) {
  const { dir } = historyPaths(cfg);
  const sorted = [...data.entries].sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
  const perRel = new Map();
  const kept = [];
  for (const entry of sorted) {
    const n = (perRel.get(entry.rel) || 0) + 1;
    perRel.set(entry.rel, n);
    if (n <= MAX_PER_REL && kept.length < MAX_TOTAL) {
      kept.push(entry);
    } else if (entry.backup) {
      // 只删除备份目录内的文件，basename 兜底防止记录被篡改造成越界删除
      await fsp.unlink(path.join(dir, path.basename(entry.backup))).catch(() => {});
    }
  }
  data.entries = kept;
  await saveHistory(cfg, data);
}

/** 校验相对路径必须落在图库根目录内（与路由层 safeJoinImage 双重保险） */
function resolveAbs(cfg, rel) {
  const root = path.resolve(cfg._paths.imageRoot);
  const abs = path.resolve(root, String(rel || '').replace(/\//g, path.sep));
  if (!rel || abs === root || !abs.startsWith(root + path.sep)) {
    throw new Error(`非法路径：${rel}`);
  }
  return abs;
}

/**
 * 把上传的新图片编码成与原文件扩展名一致的格式。
 * @param {Buffer} inputBuffer 新图片原始字节
 * @param {string} rel 目标图片相对路径（用于取扩展名与提示）
 * @param {number} quality 压缩质量
 * @returns {Promise<{buffer:Buffer, width:number, height:number, notice:string}>}
 */
async function encodeForTarget(inputBuffer, rel, quality) {
  const ext = path.posix.extname(rel).slice(1).toLowerCase();

  if (REJECT_EXT.has(ext)) {
    throw new Error(`${ext.toUpperCase()} 无法在保持扩展名不变的前提下重新编码，请先转换为 jpg / png / webp 再替换`);
  }

  if (ext === 'gif') {
    const meta = await sharp(inputBuffer).metadata();
    const fmt = String(meta.format || '').toLowerCase();
    // 同为 GIF：逐字节原样保存，避免 sharp 重编码导致动画帧丢失
    if (fmt === 'gif') {
      return {
        buffer: inputBuffer,
        width: meta.width || 0,
        height: meta.height || 0,
        notice: '已保留 GIF 原始字节（含动画帧）'
      };
    }
    // 非 GIF 新图：转为静态 GIF（sharp 的 gif 编码只保留一帧）
    const { data, info } = await sharp(inputBuffer).rotate().gif().toBuffer({ resolveWithObject: true });
    return {
      buffer: data,
      width: info.width,
      height: info.height,
      notice: '新图非 GIF，已按原路径格式转为静态 GIF'
    };
  }

  const target = TARGET_OF_EXT[ext];
  if (!target) throw new Error(`不支持的图片扩展名：.${ext}`);

  const processed = await converter.processImage(inputBuffer, {
    target,
    quality,
    stripMeta: true, // 与上传一致：默认剥离 EXIF，避免隐私参数随替换泄露
    allowAnimatedLoss: false, // 动图替换为静态格式会丢帧，交给下方显式拒绝
    sourceName: rel
  });
  if (processed.skipped) {
    throw new Error(processed.notice || '该图片无法转换为原格式，未执行替换');
  }
  return {
    buffer: processed.buffer,
    width: processed.width,
    height: processed.height,
    notice: processed.notice || ''
  };
}

/** 根据新字节重算并写入索引条目（尺寸、md5、dHash、裁切指纹） */
async function updateIndexEntry(cfg, index, rel, abs, buffer, width, height) {
  const md5 = dedup.md5Of(buffer);
  const cat = storage.categoryOf(rel, cfg);
  const [dhash, cropData] = await Promise.all([
    dedup.dhashOf(buffer).catch(() => ''),
    WALLPAPER_CATS.has(cat) ? dedup.cropHashesOf(buffer, cfg).catch(() => null) : Promise.resolve(null)
  ]);
  const st = await fsp.stat(abs);
  dedup.setIndexItem(index, rel, {
    mtime: st.mtimeMs,
    size: st.size,
    w: width || 0,
    h: height || 0,
    md5,
    dhash,
    chash: cropData && cropData.chash,
    crops: cropData && cropData.crops,
    cropVersion: cropData && cropData.cropVersion,
    thumb: cropData && cropData.thumb,
    rowProf: cropData && cropData.rowProf,
    colProf: cropData && cropData.colProf
  });
  return { md5, size: st.size, mtime: st.mtimeMs };
}

/**
 * 原位替换一张图片：路径不变、旧版本自动备份、索引与标注自动迁移。
 * @param {object} cfg 运行配置
 * @param {object} index 内存索引（只改内存，调用方负责 saveIndex）
 * @param {string} rel 图库相对路径
 * @param {Buffer} inputBuffer 新图片字节
 * @param {object} [opts] { quality }
 */
async function replaceImage(cfg, index, rel, inputBuffer, opts = {}) {
  const abs = resolveAbs(cfg, rel);
  let oldSt;
  try { oldSt = await fsp.stat(abs); }
  catch (e) { throw new Error('原图片不存在（可能已被移动或删除）'); }
  if (!oldSt.isFile()) throw new Error('目标路径不是文件');

  const oldBuf = await fsp.readFile(abs);
  const oldMd5 = dedup.md5Of(oldBuf);
  const oldItem = index.items[rel] || {};
  const quality = Number.isFinite(Number(opts.quality)) ? Number(opts.quality) : (Number(cfg.upload && cfg.upload.quality) || 95);

  // 先完成格式处理与校验：输入不是图片/动图不被允许等情况在动原文件之前就失败
  const encoded = await encodeForTarget(inputBuffer, rel, quality);
  const newBuf = encoded.buffer;
  const newMd5 = dedup.md5Of(newBuf);

  // 备份旧图并写入历史记录（先写备份，再覆盖原文件，保证任何时刻都能恢复）
  const data = await loadHistory(cfg);
  const archived = await archiveBuffer(cfg, data, rel, oldBuf, {
    oldMd5,
    oldSize: oldBuf.length,
    oldW: Number(oldItem.w) || 0,
    oldH: Number(oldItem.h) || 0,
    newMd5,
    newSize: newBuf.length,
    newW: encoded.width || 0,
    newH: encoded.height || 0,
    action: 'replace'
  });

  // 原子替换原路径文件
  const tmp = `${abs}.replace.tmp`;
  await fsp.writeFile(tmp, newBuf);
  try {
    await fsp.rename(tmp, abs);
  } catch (e) {
    await fsp.unlink(tmp).catch(() => {});
    throw new Error(`写入新图片失败：${e.message}`);
  }

  // 更新索引与标注
  const info = await updateIndexEntry(cfg, index, rel, abs, newBuf, encoded.width, encoded.height);
  const metaEntry = metadata.copy(oldMd5, info.md5);
  await pruneHistory(cfg, data);

  return {
    rel,
    name: path.basename(rel),
    oldMd5,
    newMd5: info.md5,
    oldSize: oldBuf.length,
    newSize: info.size,
    oldW: Number(oldItem.w) || 0,
    oldH: Number(oldItem.h) || 0,
    newW: encoded.width || 0,
    newH: encoded.height || 0,
    backupId: archived.id,
    notice: encoded.notice || '',
    metaCopied: !!metaEntry
  };
}

/**
 * 回滚到某次替换前的版本。
 * 为支持"回滚后还能再切回来"，回滚会把当前内容也备份成一条新历史记录。
 * @param {object} cfg
 * @param {object} index
 * @param {string} rel 图库相对路径
 * @param {string} [id] 指定历史条目 id；省略时回滚最近一条
 */
async function rollbackReplace(cfg, index, rel, id = '') {
  const abs = resolveAbs(cfg, rel);
  const { dir } = historyPaths(cfg);
  const data = await loadHistory(cfg);
  const entry = data.entries
    .filter((e) => e && e.rel === rel && (!id || e.id === id))
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))[0];
  if (!entry) throw new Error('找不到该替换记录（可能已被回滚或历史已清理）');

  const backupAbs = path.join(dir, path.basename(entry.backup || ''));
  let oldBuf;
  try { oldBuf = await fsp.readFile(backupAbs); }
  catch (e) { throw new Error('旧版本备份文件已丢失，无法回滚'); }

  let curBuf;
  try { curBuf = await fsp.readFile(abs); }
  catch (e) { throw new Error('当前图片文件不存在，无法回滚'); }
  const curMd5 = dedup.md5Of(curBuf);
  const restoredMd5 = dedup.md5Of(oldBuf);

  // 当前内容先入历史，方便回滚后再切回去
  const archived = await archiveBuffer(cfg, data, rel, curBuf, {
    oldMd5: curMd5,
    oldSize: curBuf.length,
    oldW: Number(entry.newW) || 0,
    oldH: Number(entry.newH) || 0,
    newMd5: restoredMd5,
    newSize: oldBuf.length,
    newW: Number(entry.oldW) || 0,
    newH: Number(entry.oldH) || 0,
    action: 'rollback',
    restoredFrom: entry.id
  });

  // 已回滚的旧记录从历史中移除并删除其备份文件
  const usedIndex = data.entries.findIndex((e) => e && e.id === entry.id);
  if (usedIndex >= 0) data.entries.splice(usedIndex, 1);
  await fsp.unlink(backupAbs).catch(() => {});

  // 解析旧版本的显示尺寸（EXIF 方向 5-8 需交换宽高）
  let width = Number(entry.oldW) || 0;
  let height = Number(entry.oldH) || 0;
  try {
    const meta = await sharp(oldBuf).metadata();
    if (meta.width && meta.height) {
      width = meta.width; height = meta.height;
      if (meta.orientation >= 5 && meta.orientation <= 8) [width, height] = [height, width];
    }
  } catch (e) { /* 个别图片元数据读取失败时沿用历史里的尺寸 */ }

  // 原子写回
  const tmp = `${abs}.replace.tmp`;
  await fsp.writeFile(tmp, oldBuf);
  try {
    await fsp.rename(tmp, abs);
  } catch (e) {
    await fsp.unlink(tmp).catch(() => {});
    throw new Error(`写入回滚文件失败：${e.message}`);
  }

  const info = await updateIndexEntry(cfg, index, rel, abs, oldBuf, width, height);
  const metaEntry = metadata.copy(curMd5, info.md5);
  await pruneHistory(cfg, data);

  return {
    rel,
    name: path.basename(rel),
    oldMd5: curMd5,
    newMd5: info.md5,
    oldSize: curBuf.length,
    newSize: info.size,
    oldW: Number(entry.newW) || 0,
    oldH: Number(entry.newH) || 0,
    newW: width,
    newH: height,
    backupId: archived.id,
    restoredFrom: entry.id,
    notice: '已回滚到替换前的版本（当前内容已存入历史，可再次切回）',
    metaCopied: !!metaEntry
  };
}

/** 列出某张图片的替换历史（新→旧，不暴露内部备份文件名） */
async function listHistory(cfg, rel) {
  const data = await loadHistory(cfg);
  return data.entries
    .filter((e) => e && e.rel === rel)
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
    .map(({ backup, ...rest }) => rest);
}

module.exports = { replaceImage, rollbackReplace, listHistory };
