'use strict';
/**
 * 模块：上传管道（批量上传的单文件处理流水线）
 * ---------------------------------------------------------------
 * 单文件流水线（两阶段上传）：
 *  阶段一 prepare：读取 → 转换/EXIF → 分类 → 指纹 → 查重比对。
 *    完全重复直接返回已有链接；疑似相似时把"处理后的字节"暂存到 .cache/upload-pending/，
 *    返回候选列表交给用户裁决，暂不写入图库；无可疑项则直接落盘入库。
 *  阶段二 commit：用户裁决后，保留新图则落盘入库；保留库内图则丢弃暂存字节；
 *    只留新图则由调用方把库内候选移入回收站。三部分均在服务端进程锁内完成。
 *
 * 异常隔离原则：任何一步失败，仅该文件标记为 failed（附中文原因），
 * 同批其余文件继续处理；整批接口永不因单文件异常而整体失败。
 *
 * 落盘安全性：先写 .tmp 暂存，再 rename 到目标位置（同盘 rename 为原子操作），
 * 不会出现"半个文件"污染图库目录。
 */

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');

const classify = require('./classify');
const converter = require('./converter');
const dedup = require('./dedup');
const replace = require('./replace');
const { buildLink } = require('./links');

/** 单文件处理结果 */
function makeResult(originalName) {
  return { originalName, status: 'pending', rel: '', assignedName: '', category: '', ext: '', w: 0, h: 0, size: 0, url: '', similar: [], similarCandidates: [], pendingToken: '', notice: '', error: '' };
}

/** 暂存字节大小兜底（仅用于裁决结果展示） */
function stOrZero(buf) { return buf && buf.length ? buf.length : 0; }

function pendingDir(cfg) {
  return path.join(cfg._paths.cacheDir, 'upload-pending');
}

/** 清理超期的待裁决暂存：正常流程在裁决后立即删除，这里兜底进程崩溃遗留 */
async function cleanExpiredPending(cfg, maxAgeMs = 24 * 60 * 60 * 1000) {
  const dir = pendingDir(cfg);
  let names;
  try { names = await fsp.readdir(dir); }
  catch (e) { return 0; }
  const now = Date.now();
  let removed = 0;
  for (const name of names) {
    const abs = path.join(dir, name);
    try {
      const st = await fsp.stat(abs);
      if (st.isFile() && now - st.mtimeMs > maxAgeMs) {
        await fsp.unlink(abs);
        removed += 1;
      }
    } catch (e) { /* 文件已不存在等忽略 */ }
  }
  return removed;
}

/**
 * 处理一个上传的临时文件
 * @param {object} cfg      运行配置
 * @param {object} index    当前索引（内存态，处理后由调用方决定持久化时机）
 * @param {string} tmpPath  multer 落盘的暂存文件绝对路径
 * @param {string} originalName 原始文件名（仅用于展示）
 * @param {object} opts     批级选项 { category, theme, convert, quality, onDuplicate, stripMeta, allowAnimatedLoss }
 */
async function processOne(cfg, index, tmpPath, originalName, opts) {
  const result = makeResult(originalName);
  try {
    // ---------- 1. 读取 ----------
    const input = await fsp.readFile(tmpPath);
    if (!input || input.length === 0) throw new Error('文件内容为空');

    // 在剥离 EXIF 之前抓取作者 / 版权 / 描述，作为标注的自动初值。
    // 解析失败只返回空对象，不影响入库。
    result.embedded = await converter.readEmbeddedMeta(input);

    // ---------- 2. 格式转换 / EXIF 方向转正（先行） ----------
    // 设计说明：转换必须在查重之前——指纹应基于"最终归档字节"。
    // 这样同一张原图转成 WebP 后视为新文件可正常入库（用户意图优先），
    // 而保留原格式的重复上传仍会被准确识别为完全重复。
    const processed = await converter.processImage(input, {
      target: opts.convert || 'keep',
      quality: opts.quality ?? cfg.upload.quality,
      stripMeta: opts.stripMeta !== false,
      allowAnimatedLoss: !!opts.allowAnimatedLoss,
      sourceName: originalName // heif 容器歧义（avif vs heic）时的扩展名兜底
    });
    result.ext = processed.ext;
    result.w = processed.width;
    result.h = processed.height;
    result.converted = processed.converted;
    if (processed.notice) result.notice = processed.notice;

    // ---------- 3. 分类决策（提前，便于判断是否需要局部裁切指纹） ----------
    let category = opts.category;
    if (!category || category === 'auto') {
      // 自动分类：动图与静图统一按宽高比判定（长边/短边≤1.2 → avatar）
      category = classify.decideCategory(processed.width, processed.height, cfg);
    }
    if (!classify.CATEGORIES.includes(category)) throw new Error(`无效分类：${category}`);
    result.category = category;
    // 目标目录提前算出：查重需要用它限定表情包的同主题作用域
    const relDir = classify.categoryDir(category, opts.theme, cfg);

    // ---------- 4. 指纹计算（基于最终字节：MD5 精确 + dHash 感知 + 裁切指纹） ----------
    // dHash 与裁切指纹各自需要解码一次原图；两者互不依赖，并行执行可缩短单张
    // 上传的墙钟时间（服务端仍按批次串行，编号分配不受影响）。
    const md5 = dedup.md5Of(processed.buffer);
    result.md5 = md5;
    const isWallpaper = ['heng', 'shu', 'avatar'].includes(category);
    const [dhash, cropData] = await Promise.all([
      dedup.dhashOf(processed.buffer).catch(() => ''), // 指纹失败不阻断上传
      isWallpaper ? dedup.cropHashesOf(processed.buffer, cfg).catch(() => null) : Promise.resolve(null)
    ]);

    // ---------- 5. 查重比对 ----------
    // 说明：手动忽略对是"库内两图"之间的记录，新上传文件不可能已有忽略记录，
    // 故此处无需过滤——忽略只影响 /api/duplicates/scan 的全库聚类。
    const threshold = Number(cfg.dedup.hammingThreshold) || 5;
    const cropThreshold = Number(cfg.dedup.cropThreshold) || 5;
    const dup = dedup.compareAgainstLibrary(index, md5, dhash, threshold, {
      item: {
        // 预计落点：表情包据此只与本主题目录比对，不跨文件夹
        rel: `${relDir}/__incoming__`,
        w: processed.width, h: processed.height,
        chash: cropData && cropData.chash,
        crops: cropData && cropData.crops,
        thumb: cropData && cropData.thumb,
        rowProf: cropData && cropData.rowProf,
        colProf: cropData && cropData.colProf
      },
      cfg,
      cropThreshold
    });
    result.similar = dup.similar;
    if (dup.exact.length > 0) {
      const policy = opts.onDuplicate || cfg.dedup.onExactDuplicate;
      if (policy === 'skip') {
        // 完全重复且策略为跳过：不落盘，返回已有文件的链接
        result.status = 'duplicate';
        result.rel = dup.exact[0];
        result.assignedName = path.basename(result.rel);
        result.category = storage.categoryOf(result.rel, cfg);
        // 链接配置缺失（owner/name 未探测到）不应把"库内已有"误标成失败
        try { result.url = buildLink(cfg, result.rel, opts.linkType || cfg.linkFormat); } catch (e) { result.url = ''; }
        const existing = index.items[result.rel];
        result.mtime = existing ? existing.mtime : 0;
        result.error = `与库内 ${result.assignedName} 完全相同，已按策略跳过`;
        return result;
      }
      result.notice = result.notice ? `${result.notice}；` : '';
      result.notice += `注意：与库内 ${path.basename(dup.exact[0])} 字节级完全相同，仍按你的选择保留`;
    } else if (dup.similar.length > 0 && opts.preflight) {
      // 两阶段上传：疑似重复时把"最终字节"暂存，交给用户裁决，暂不写图库。
      // 同时按现有查重规则（裁切组保完整原图 / 其他横>方>竖、面积大优先）算出推荐保留项，
      // 让新图作为组内一员参与，前端据此默认选中并标注"规则推荐"。
      const cacheDir = cfg._paths.cacheDir;
      const pendingRoot = path.join(cacheDir, 'upload-pending');
      await fsp.mkdir(pendingRoot, { recursive: true });
      const token = crypto.randomBytes(16).toString('hex');
      const pendingPath = path.join(pendingRoot, `${token}.${result.ext}`);
      await fsp.writeFile(pendingPath, processed.buffer);
      result.pendingToken = token;
      result.similarCandidates = dup.similar.map((s) => ({
        rel: s.rel, name: path.basename(s.rel), via: s.via,
        distance: s.distance, score: s.score
      }));
      // 组成"新图 + 库内候选"参与统一规则决策。新图用真实指纹，候选从索引取。
      const incomingRel = '__incoming__';
      const groupItems = [
        {
          rel: incomingRel,
          w: processed.width, h: processed.height, size: processed.buffer.length,
          chash: cropData && cropData.chash, crops: cropData && cropData.crops,
          thumb: cropData && cropData.thumb, rowProf: cropData && cropData.rowProf,
          colProf: cropData && cropData.colProf
        },
        ...dup.similar.map((s) => ({ rel: s.rel, ...(index.items[s.rel] || {}) }))
      ];
      const cropInfo = dedup.pickCropKeeper(groupItems, cfg, cropThreshold);
      const keep = cropInfo ? { rel: cropInfo.keepRel } : dedup.pickKeep(groupItems, cfg);
      result.recommend = {
        rel: keep.rel,                       // __incoming__ 表示推荐保留新图
        isNew: keep.rel === incomingRel,
        reason: cropInfo ? 'crop' : 'rule',
        cropRels: cropInfo ? cropInfo.cropRels : []
      };
      result.status = 'pending-dup';
      result.notice = `发现 ${dup.similar.length} 张疑似重复，请在弹窗中选择保留哪一张`;
      return result;
    } else if (dup.similar.length > 0) {
      const simText = `疑似相似：${dup.similar.map((s) => {
        if (s.via === 'crop') return `${path.basename(s.rel)}(局部裁切 距离${s.distance})`;
        if (s.via === 'ncc') return `${path.basename(s.rel)}(裁切 NCC ${Number(s.score).toFixed(3)})`;
        if (s.via === 'text') return `${path.basename(s.rel)}(同图异字 ${Number(s.score).toFixed(3)})`;
        return `${path.basename(s.rel)}(距离${s.distance})`;
      }).join('、')}`;
      result.notice = result.notice ? `${result.notice}；${simText}` : simText;
    }

    // ---------- 6. 编号分配（目录扫描 + 占位探测双保险） ----------
    const dirAbs = path.join(cfg._paths.imageRoot, relDir.replace(/\//g, path.sep));
    const padding = category === 'emoticon' ? cfg.naming.emoticonPadding : cfg.naming.padding;
    const maxNo = await classify.scanMaxNumber(dirAbs, cfg.naming.allowedExt);
    const allocated = await classify.allocatePath(dirAbs, maxNo, padding, result.ext, cfg);

    // ---------- 7. 原子落盘（.tmp → rename） ----------
    const tmpTarget = allocated.absPath + '.tmp';
    await fsp.writeFile(tmpTarget, processed.buffer);
    try {
      await fsp.rename(tmpTarget, allocated.absPath);
    } catch (e) {
      // rename 失败时清理半成品，向上抛错交由外层标记 failed
      await fsp.unlink(tmpTarget).catch(() => {});
      throw new Error(`写入图库失败：${e.message}`);
    }

    // ---------- 8. 更新索引（仅内存，批末统一持久化） ----------
    const rel = `${relDir}/${allocated.fileName}`;
    const st = await fsp.stat(allocated.absPath);
    result.rel = rel;
    result.assignedName = allocated.fileName;
    result.size = st.size;
    result.mtime = st.mtimeMs;
    // 文件已落盘并写入索引，链接生成失败只留空 URL，不能把成功标成失败
    try { result.url = buildLink(cfg, rel, opts.linkType || cfg.linkFormat); } catch (e) { result.url = ''; }
    result.status = 'ok';
    dedup.setIndexItem(index, rel, {
      mtime: st.mtimeMs, size: st.size, w: processed.width, h: processed.height, md5, dhash,
      chash: cropData && cropData.chash,
      crops: cropData && cropData.crops,
      cropVersion: cropData && cropData.cropVersion,
      thumb: cropData && cropData.thumb,
      rowProf: cropData && cropData.rowProf,
      colProf: cropData && cropData.colProf
    });
    return result;
  } catch (err) {
    // 单文件异常隔离：记录原因，整批继续
    result.status = 'failed';
    result.error = err && err.message ? err.message : String(err);
    return result;
  }
}

/**
 * 批量处理入口：串行处理每个文件（串行保证编号分配无竞态）
 * @param {Array<{tmpPath, originalName}>} files
 */
async function processBatch(cfg, index, files, opts) {
  const results = [];
  for (const f of files) {
    const r = await processOne(cfg, index, f.tmpPath, f.originalName, opts);
    results.push(r);
    // 每个文件处理完立即清理 multer 暂存文件（无论成败）
    await fsp.unlink(f.tmpPath).catch(() => {});
  }
  const summary = {
    total: results.length,
    ok: results.filter((r) => r.status === 'ok').length,
    duplicate: results.filter((r) => r.status === 'duplicate').length,
    pendingDup: results.filter((r) => r.status === 'pending-dup').length,
    failed: results.filter((r) => r.status === 'failed').length
  };
  // 批末一次性持久化索引：避免每张图片各写一次磁盘（仅当确有新入库文件时才写）
  if (summary.ok > 0) await dedup.saveIndex(cfg, index);
  return { results, summary };
}

/**
 * 提交一个待裁决文件：把预检时暂存的字节写进图库。
 * 决策：
 *  - keepNew：新图占用所选库内图的序号/路径（replace，链接不变，旧图进替换历史可回滚）；
 *    keepRel 为空时退化为"另存为新图"（老逻辑）。库内其余候选保持不动。
 *  - keepNewOnly：同上，但把候选里除 keepRel 外的库内图移入回收站（由调用方执行）。
 *  - keepExisting：放弃新图，保留库内候选（文件内容与链接都不变）。
 * commitPending 只负责新图本身；回收站清理由调用方在锁内复用 /api/trash 能力完成。
 * @param {string} token 预检时返回的 pendingToken
 * @param {string} decision 'keepNew' | 'keepNewOnly' | 'keepExisting'
 * @param {string} keepRel 被保留/被占用的库内图相对路径（新图会写进这个路径）
 */
async function commitPending(cfg, index, token, decision, keepRel) {
  const pendingRoot = pendingDir(cfg);
  const entries = await fsp.readdir(pendingRoot).catch(() => []);
  const found = entries.find((name) => path.basename(name, path.extname(name)) === token);
  if (!found) throw new Error('待裁决文件不存在或已过期，请重新上传');
  const pendingPath = path.join(pendingRoot, found);
  const buf = await fsp.readFile(pendingPath);
  const ext = path.extname(found).slice(1).toLowerCase();
  const originalName = `uploaded.${ext}`; // 原始文件名未随暂存保留，展示用文件名在预检结果里已有

  if (decision === 'keepExisting') {
    // 用户选择库内那张：新图字节直接丢弃，不改库内文件、索引与链接
    await fsp.unlink(pendingPath).catch(() => {});
    return { status: 'skipped', rel: keepRel || '', assignedName: keepRel ? path.basename(keepRel) : '', w: 0, h: 0, size: stOrZero(buf) };
  }

  // keepNew / keepNewOnly：优先让新图占用所选库内图的序号/路径（replace 会先备份旧内容，
  // 支持回滚，且路径/文件名/扩展名不变 → 已发出的链接继续有效）。
  if (keepRel && index.items[keepRel]) {
    const r = await replace.replaceImage(cfg, index, keepRel, buf, { quality: cfg.upload && cfg.upload.quality });
    await fsp.unlink(pendingPath).catch(() => {});
    const st = await fsp.stat(path.join(cfg._paths.imageRoot, keepRel.replace(/\//g, path.sep))).catch(() => null);
    try { r.url = buildLink(cfg, keepRel, cfg.linkFormat); } catch (e) { r.url = ''; }
    return { ...r, status: 'replaced', assignedName: path.basename(keepRel), w: r.newW || 0, h: r.newH || 0, size: st ? st.size : r.newSize };
  }

  // keepRel 为空（例如无候选可占用）：退化为常规落盘，为新图分配新编号
  const inputTmp = path.join(cfg._paths.tmpDir, `commit-${token}`);
  await fsp.writeFile(inputTmp, buf);
  const result = await processOne(cfg, index, inputTmp, originalName, { onDuplicate: 'keep' });
  await fsp.unlink(inputTmp).catch(() => {});
  if (result.status === 'ok') {
    await fsp.unlink(pendingPath).catch(() => {});
    if (index.items[result.rel]) await dedup.saveIndex(cfg, index);
  }
  return result;
}

module.exports = { processOne, processBatch, commitPending, pendingDir, cleanExpiredPending, makeResult };
