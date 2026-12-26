'use strict';
/**
 * 智能图床管理器 - 服务入口
 * ---------------------------------------------------------------
 * 独立性保证（对应需求 1/5）：
 *  - 本服务是全新独立进程，只读写 LTYpicture 图库目录与 manager 模块私有目录，
 *    不修改原项目任何既有文件、目录层级与配置
 *  - 仅监听 127.0.0.1（本机访问），复用本地 Git 仓库的权限体系，无需登录
 *  - 全部路由统一异常捕获；进程级未捕获异常仅记录日志，绝不崩溃退出，
 *    保证"原有图床业务不受任何影响"
 */

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const crypto = require('crypto');
const sharp = require('sharp');

const { loadConfig, safeJoinImage, ASSET_ROOT } = require('./core/config');
const classify = require('./core/classify');
const dedup = require('./core/dedup');
const storage = require('./core/storage');
const metadata = require('./core/metadata');
const links = require('./core/links');
const provenance = require('./core/provenance');
const gitops = require('./core/gitops');
const uploader = require('./core/uploader');
const converter = require('./core/converter');
const rotate = require('./core/rotate');
const organize = require('./core/organize');
const settings = require('./core/settings');
const history = require('./core/history');
const zipstream = require('./core/zipstream');
const replace = require('./core/replace');
const health = require('./core/health');
const backup = require('./core/backup');
const reverseSearch = require('./core/reverseSearch');
const undoBackup = require('./core/undoBackup');

/* ---------------------------------------------------------------
 * 启动准备：配置、私有目录、索引
 * --------------------------------------------------------------- */
const cfg = loadConfig();

/** 确保模块私有目录存在（全部位于 manager/.cache 与 manager/.trash，不碰图库） */
async function ensureDirs() {
  for (const dir of [cfg._paths.tmpDir, cfg._paths.thumbDir, cfg._paths.logDir, cfg._paths.trashDir, cfg._paths.localDir, uploader.pendingDir(cfg)]) {
    await fsp.mkdir(dir, { recursive: true });
  }
}

/** 清理上传暂存目录的残留文件（进程异常退出可能遗留），避免暂存文件长期占用磁盘 */
async function cleanTmp() {
  let entries;
  try { entries = await fsp.readdir(cfg._paths.tmpDir); }
  catch (e) { return; } // 目录不存在等情况静默跳过
  for (const name of entries) {
    await fsp.unlink(path.join(cfg._paths.tmpDir, name)).catch(() => {});
  }
}

/** 错误日志单文件大小上限：超过则轮转，防止长期运行把日志写成超大文件 */
const MAX_LOG_BYTES = 2 * 1024 * 1024; // 2MB

/** 进程级错误日志（记录到模块私有目录，不影响服务运行） */
async function logError(scope, err) {
  const line = `[${new Date().toISOString()}] [${scope}] ${err && err.stack ? err.stack : err}\n`;
  const logFile = path.join(cfg._paths.logDir, 'error.log');
  try {
    // 轮转：超过上限就把当前日志改名为 error.log.1（覆盖旧备份，只保留一份历史）
    const st = await fsp.stat(logFile).catch(() => null);
    if (st && st.size > MAX_LOG_BYTES) await fsp.rename(logFile, `${logFile}.1`).catch(() => {});
    await fsp.appendFile(logFile, line, 'utf8');
  } catch (e) { /* 日志写失败时仅打印，避免二次异常 */ }
  console.error(`[${scope}]`, err);
}

// 进程级兜底：未捕获异常/拒绝 只记日志，不退出进程（需求 5：异常处理机制）
process.on('uncaughtException', (err) => logError('uncaughtException', err));
process.on('unhandledRejection', (err) => logError('unhandledRejection', err));

/* ---------------------------------------------------------------
 * Express 应用
 * --------------------------------------------------------------- */
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' })); // JSON 请求体上限 1MB（仅承载路径列表等小数据）

// 基础安全响应头：本服务虽默认仅监听本机回环，仍补齐基础防护，降低误暴露/被嵌入的风险
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff'); // 禁止浏览器对响应做 MIME 嗅探
  res.setHeader('Referrer-Policy', 'no-referrer');    // 不外泄引用来源
  res.setHeader('X-Frame-Options', 'DENY');           // 禁止被 iframe 嵌入
  next();
});

/* ---------- 访问控制说明 ----------
 * 本工具定位为「只在本机给自己用」的管理界面，已移除访问令牌（accessToken）鉴权：
 * 所有 /api 路由不再校验任何凭据，因此**只能监听本机回环地址**（默认 127.0.0.1）。
 * 若把 host 改成局域网地址，任何设备都能访问并操作图库，启动时会打印告警。 */

/** 内存态索引：启动时加载，上传/转换/删除时增量更新 */
let index = null;

/* 编号分配互斥锁：上传（含外部工具）/批量转换都先"扫描目录最大编号再落盘"，
 * 前端 3 路并发上传时，若不串行化这段，两个请求会读到同一 maxNo → 同号互相覆盖。
 * 锁只包住"处理+落盘"，不阻塞请求体接收：3 个文件的字节仍在并发上传，
 * 服务端按到达顺序逐个处理——网络并行、落盘串行，兼得速度与正确性。 */
let processLock = Promise.resolve();
function withProcessLock(fn) {
  const run = () => Promise.resolve().then(fn);
  const p = processLock.then(run, run);
  processLock = p.catch(() => {}); // 失败也要放行后续任务
  return p;
}

// —— 扫描缓存（消除 /api/images 与 /api/stats 并发时的重复扫库与索引竞态）——
// 前端刷新列表时这两个接口并行调用，旧实现各自 scanLibrary → 同一时刻把整个图库 stat 两遍，
// 且两次扫描各自赋值 index.items 存在相互覆盖风险。这里用"在途 Promise + TTL"合并：
//  - 已有在途扫描：后续请求直接复用同一个 Promise（并发合并）
//  - TTL 窗口内的结果：直接复用，不再触发新的全库 stat
// 注意：promise 解析出的正是 index 对象引用，因此上传/转换/删除对内存索引的增量修改
// 会即时反映，TTL 仅用于"省掉重复的磁盘扫描"。
const scanCache = { at: 0, promise: null, inFlight: null };
const SCAN_TTL_MS = 1500; // 扫描结果复用窗口（毫秒，从扫描完成时刻开始计）

/** 获取最新索引：带 TTL 复用与并发合并，确保同一时刻只扫描一次图库 */
function getIndex() {
  // 在途扫描永远复用：TTL 若从扫描开始计时，扫描超过 1.5 秒时后续请求会重复起扫，
  // 两个全库 stat 互相覆盖索引。这里用独立的 inFlight 标志，TTL 只在完成后生效。
  if (scanCache.inFlight) return scanCache.inFlight;
  const now = Date.now();
  if (scanCache.promise && now - scanCache.at < SCAN_TTL_MS) return scanCache.promise;
  scanCache.inFlight = dedup.scanLibrary(cfg, { deep: false }).then(async (scan) => {
    // 与内存索引对账：扫描期间完成的上传/删除不能被旧快照覆盖
    const merged = await dedup.reconcileScan(cfg, scan.items, index.items);
    index.items = merged.items;
    if (merged.changed) await dedup.saveIndex(cfg, index);
    scanCache.at = Date.now(); // TTL 从扫描完成时刻开始计
    scanCache.promise = Promise.resolve(index);
    return index;
  }).catch((e) => {
    // 扫描失败：清空缓存，避免把失败状态缓存住导致后续请求持续异常
    scanCache.promise = null;
    throw e;
  }).finally(() => {
    scanCache.inFlight = null;
  });
  return scanCache.inFlight;
}

/** 统一成功响应 */
function ok(res, data) { res.json({ ok: true, data }); }
/** 统一失败响应 */
function fail(res, status, error) { res.status(status).json({ ok: false, error }); }

/** 异步路由包装：捕获业务异常 → 统一 JSON 错误，防止进程崩溃 */
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(async (e) => {
  await logError(req.path, e);
  // 流式响应（如 ZIP 下载）可能已发送响应头/部分数据，此时不能再写 JSON 错误
  if (!res.headersSent) fail(res, 500, e.message || '服务器内部错误');
});

/** 生成链接；仓库归属信息缺失时返回空串，避免"文件已成功落盘却被标成失败" */
function safeLink(rel, type) {
  try { return links.buildLink(cfg, rel, type); } catch (e) { return ''; }
}

/** 路径参数安全解析：非法立即 400 */
function requireSafePath(req, res) {
  const abs = safeJoinImage(cfg, req.query.p || (req.body && req.body.p));
  if (!abs) {
    fail(res, 400, '非法路径参数');
    return null;
  }
  return abs;
}

/* ---------- 基础信息 ---------- */

app.get('/api/health', (req, res) => ok(res, { status: 'up', time: Date.now() }));

// 前端所需配置（脱敏：不暴露服务器内部路径）
app.get('/api/config', (req, res) => ok(res, {
  repo: cfg.repo,
  imageRoot: cfg.imageRoot,
  classify: cfg.classify,
  naming: cfg.naming,
  dedup: {
    hammingThreshold: cfg.dedup.hammingThreshold,
    cropThreshold: Number(cfg.dedup.cropThreshold) || 5,
    keepPriority: dedup.keepPriorityOf(cfg) // 默认 ['heng','avatar','shu']
  },
  upload: cfg.upload,
  git: { enabled: cfg.git.enabled !== false, purgeCdn: !!cfg.git.purgeCdn },
  linkFormat: cfg.linkFormat,
  linkHosts: links.JSDELIVR_HOSTS,
  categories: classify.CATEGORIES,
  trashRetentionDays: Math.round(storage.TRASH_RETENTION_MS / 86400000),
  externalUploadPath: '/api/external/upload' // 外部工具上传端点（PicGo 等）
}));

/* ---------- 上传（批量） ---------- */

// multer 磁盘暂存配置：文件先落到 manager/.cache/tmp/，处理后即删
const uploadDiskStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, cfg._paths.tmpDir),
  filename: (req, file, cb) => {
    // 随机暂存名，避免中文文件名编码问题
    cb(null, `up-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  }
});
const uploadLimits = {
  files: Number(cfg.upload.maxBatchFiles) || 200,
  fileSize: (Number(cfg.upload.maxFileMB) || 60) * 1024 * 1024
};
const uploadMiddleware = multer({ storage: uploadDiskStorage, limits: uploadLimits }).array('files');
// 外部工具端点：字段名不固定（PicGo 用 file，ShareX 用 sharex，快捷指令自定义），用 any 全收
const uploadAnyMiddleware = multer({ storage: uploadDiskStorage, limits: uploadLimits }).any();

// 包装 multer：解析失败（超数量/超大文件）返回友好中文错误。
// 关键修正：返回 Promise，使 handleUpload 内部的异步异常能通过 reject 冒泡到外层 wrap，
// 由 wrap 统一记录日志并返回 500；否则异步异常会逃逸成"未处理的 Promise 拒绝"，
// 前端会一直等不到响应直到超时（旧实现遗漏了 await/catch）。
function uploadHandler(req, res) {
  return new Promise((resolve, reject) => {
    uploadMiddleware(req, res, (err) => {
      if (err) {
        const msg = /LIMIT_FILE_COUNT/.test(err.code || '') ? `单批最多 ${cfg.upload.maxBatchFiles} 个文件`
          : /LIMIT_FILE_SIZE/.test(err.code || '') ? `单个文件不能超过 ${cfg.upload.maxFileMB} MB`
          : err.message;
        fail(res, 400, msg);
        return resolve();
      }
      // 异步执行的 handleUpload：成功/失败分别交回 resolve/reject，统一由 wrap 收口
      handleUpload(req, res).then(resolve, reject);
    });
  });
}

/** 上传结束后记录自动溯源信息（原始文件名 / EXIF 作者 / URL 来源），只填充空字段 */
async function recordUploadMeta(results, opts = {}) {
  const changed = metadata.recordUpload(index, results, opts);
  if (changed) await metadata.save();
  // 上传 / 导入完成后自动套用规则（按目录、原文件名、来源域名补标签/平台等）
  const targets = (Array.isArray(results) ? results : [])
    .filter((r) => r && (r.status === 'ok' || r.status === 'duplicate'))
    .map((r) => ({
      rel: r.rel,
      name: r.originalName || (r.rel ? path.basename(r.rel) : ''),
      md5: r.md5 || ((index.items[r.rel] || {}).md5),
      platform: opts.platform || '',
      sourceUrl: opts.sourceUrl || ''
    }));
  let ruleChanged = 0;
  try { ruleChanged = applyRulesToTargets(targets); }
  catch (e) { logError('applyRulesToTargets', e); }
  if (ruleChanged) { await metadata.save(); schedulePublishPublic(); }
  else if (changed) schedulePublishPublic();
}

/* ---------- 公开标注：作者 / 来源随 Git 同步进入仓库 ---------- */

// 只有这些字段会写进 LTYpicture/attribution.json；描述、备注、许可等仍留在本地
const PUBLIC_ATTRIBUTION_FIELDS = ['author', 'authorUrl', 'source', 'sourceUrl', 'platform'];
let publicAttributionTimer = null;

/**
 * 生成 LTYpicture/attribution.json：按当前索引的 rel 输出作者/来源，供网站或第三方读取。
 * 内容没变时不重写文件，避免每次同步都产生只改 updatedAt 的噪音提交。
 */
async function publishPublicAttribution() {
  const images = {};
  let count = 0;
  for (const rel of Object.keys(index.items || {}).sort()) {
    const it = index.items[rel] || {};
    const entry = metadata.get(it.md5);
    if (!entry) continue;
    const pub = {};
    for (const field of PUBLIC_ATTRIBUTION_FIELDS) if (entry[field]) pub[field] = entry[field];
    if (!Object.keys(pub).length) continue;
    images[rel] = pub;
    count += 1;
  }
  const file = path.join(cfg._paths.imageRoot, 'attribution.json');
  let prev = null;
  try { prev = JSON.parse(await fsp.readFile(file, 'utf8')); } catch (e) { /* 首次生成 */ }
  if (prev && Array.isArray(prev.fields) &&
      prev.fields.join('|') === PUBLIC_ATTRIBUTION_FIELDS.join('|') &&
      JSON.stringify(prev.images || {}) === JSON.stringify(images)) {
    return { file, count, changed: false };
  }
  const data = {
    version: 1,
    updatedAt: new Date().toISOString(),
    fields: PUBLIC_ATTRIBUTION_FIELDS,
    count,
    images
  };
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await fsp.rename(tmp, file);
  return { file, count, changed: true };
}

/** 标注变更后延迟合并写入，避免批量操作时反复重写公开文件 */
function schedulePublishPublic(delay = 1200) {
  if (publicAttributionTimer) clearTimeout(publicAttributionTimer);
  publicAttributionTimer = setTimeout(() => {
    publicAttributionTimer = null;
    publishPublicAttribution().catch((e) => logError('publishPublicAttribution', e));
  }, delay);
}

async function handleUpload(req, res) {
  if (!req.files || req.files.length === 0) return fail(res, 400, '未收到任何文件');
  // 批级选项：以 JSON 字符串随表单上传，前端传 options 字段
  let opts = {};
  try { opts = JSON.parse(req.body.options || '{}'); } catch (e) { /* 选项解析失败按默认处理 */ }

  const files = req.files.map((f) => ({ tmpPath: f.path, originalName: Buffer.from(f.originalname, 'latin1').toString('utf8') }));
  // 注：multer 在部分环境下按 latin1 传输原始文件名，此处转回 utf8 保证中文名展示正常

  if (opts.preflight) {
    // 两阶段上传：只做转换+比对，不落盘；疑似重复时暂存字节等用户裁决
    const { results, summary } = await withProcessLock(() => uploader.processBatch(cfg, index, files, opts));
    ok(res, { results, summary, preflight: true });
    return;
  }

  const { results, summary } = await withProcessLock(() => uploader.processBatch(cfg, index, files, opts));
  await recordUploadMeta(results, opts);
  await history.record(cfg, 'upload',
    `上传 ${summary.total} 张：成功 ${summary.ok} · 重复 ${summary.duplicate} · 失败 ${summary.failed}`,
    { via: 'web', ok: summary.ok, failed: summary.failed });
  ok(res, { results, summary });
}

app.post('/api/upload', wrap(uploadHandler));

/* ---------- 两阶段上传的裁决提交 / 放弃 ---------- */
app.post('/api/upload/commit', wrap(async (req, res) => {
  await getIndex();
  const { decisions } = req.body || {};
  if (!Array.isArray(decisions) || decisions.length === 0) return fail(res, 400, '未指定裁决内容');
  const results = [];
  let okN = 0, failed = 0;
  for (const d of decisions) {
    const token = String((d && d.token) || '').replace(/[^a-f0-9]/gi, '').toLowerCase();
    const decision = (d && d.decision) || 'keepNew';
    const keepRel = d && d.keepRel ? normalizeRelInput(d.keepRel) : '';
    const trashRels = Array.isArray(d && d.trashRels)
      ? [...new Set(d.trashRels.map(normalizeRelInput).filter((rel) => rel && index.items[rel] && safeJoinImage(cfg, rel)))]
      : [];
    if (!/^[0-9a-f]{32}$/.test(token)) { results.push({ token, status: 'failed', error: '无效的裁决令牌' }); failed++; continue; }
    try {
      const r = await withProcessLock(async () => {
        const committed = await uploader.commitPending(cfg, index, token, decision, keepRel);
        // replace 路径会改动标注（metadata.copy），需在锁内持久化
        if (committed.metaCopied) { await metadata.save(); schedulePublishPublic(); }
        let trash = null;
        const committedOk = committed.status === 'ok' || committed.status === 'replaced';
        if (committedOk && trashRels.length) {
          // 合并被清理图片的标注到保留图，再把旧图移入回收站（均可撤销）
          const keepMd5 = index.items[committed.rel] && index.items[committed.rel].md5;
          let metaMerged = 0;
          for (const rel of trashRels) {
            if (keepMd5 && metadata.mergeInto(keepMd5, (index.items[rel] || {}).md5)) metaMerged += 1;
          }
          if (metaMerged) { await metadata.save(); schedulePublishPublic(); }
          trash = await storage.moveToTrash(cfg, trashRels);
          for (const m of trash.moved) if (!m.error) dedup.deleteIndexItem(index, m.rel);
          await dedup.saveIndex(cfg, index);
          await dedup.pruneIgnorePairs(cfg, index);
          if (trash.moved.some((m) => !m.error)) {
            await history.record(cfg, 'trash', `上传裁决后清理 ${trashRels.length} 张疑似重复`, { batchId: trash.batchId });
          }
          committed.trashed = trash.moved.filter((m) => !m.error).length;
          committed.trash = { batchId: trash.batchId };
        }
        return committed;
      });
      results.push({ token, ...r });
      if (r.status === 'ok' || r.status === 'replaced') okN++; else failed++;
    } catch (e) {
      results.push({ token, status: 'failed', error: e.message });
      failed++;
    }
  }
  await history.record(cfg, 'upload', `上传裁决：完成 ${okN} 张，失败 ${failed} 张`, { via: 'web-commit', ok: okN, failed });
  ok(res, { results, summary: { total: results.length, ok: okN, duplicate: 0, pendingDup: 0, failed } });
}));

app.post('/api/upload/discard', wrap(async (req, res) => {
  const { tokens } = req.body || {};
  if (!Array.isArray(tokens)) return fail(res, 400, '未指定要放弃的令牌');
  const root = uploader.pendingDir(cfg);
  let removed = 0;
  for (const raw of tokens) {
    const token = String(raw || '').replace(/[^a-f0-9]/gi, '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(token)) continue;
    const names = await fsp.readdir(root).catch(() => []);
    for (const name of names) {
      if (path.basename(name, path.extname(name)) === token) {
        await fsp.unlink(path.join(root, name)).catch(() => {});
        removed++;
      }
    }
  }
  ok(res, { removed });
}));

/* ---------- 外部工具上传（PicGo / ShareX / 快捷指令） ----------
 * POST /api/external/upload（multipart，任意文件字段名）
 * 选项可走 query 或表单字段：category/theme/convert/quality/onDuplicate/stripMeta/linkType，
 * 缺省使用管理器当前设置；响应顶层直接给首个可用 url（PicGo 自定义图床取 url 字段最省事）。 */
function externalUploadHandler(req, res) {
  return new Promise((resolve, reject) => {
    uploadAnyMiddleware(req, res, (err) => {
      if (err) {
        const msg = /LIMIT_FILE_COUNT/.test(err.code || '') ? `单批最多 ${cfg.upload.maxBatchFiles} 个文件`
          : /LIMIT_FILE_SIZE/.test(err.code || '') ? `单个文件不能超过 ${cfg.upload.maxFileMB} MB`
          : err.message;
        fail(res, 400, msg);
        return resolve();
      }
      handleExternalUpload(req, res).then(resolve, reject);
    });
  });
}

async function handleExternalUpload(req, res) {
  if (!req.files || req.files.length === 0) {
    return fail(res, 400, '未收到任何文件（multipart 任意文件字段名均可，如 file/files/image/sharex）');
  }
  const q = req.query || {};
  const b = req.body || {};
  const pick = (k) => (q[k] != null && q[k] !== '' ? q[k] : b[k]);
  const opts = {
    category: pick('category') || 'auto',
    theme: pick('theme') || '',
    convert: pick('convert') || 'keep',
    quality: Number(pick('quality')) || undefined,
    onDuplicate: pick('onDuplicate') || undefined,
    stripMeta: String(pick('stripMeta')) !== 'false',
    linkType: pick('linkType') || cfg.linkFormat,
    // 外部工具可带 author/source/platform 查询参数，自动写入标注
    author: pick('author') || '',
    source: pick('source') || '',
    platform: pick('platform') || ''
  };
  const files = req.files.map((f) => ({ tmpPath: f.path, originalName: Buffer.from(f.originalname, 'latin1').toString('utf8') }));
  const { results, summary } = await withProcessLock(() => uploader.processBatch(cfg, index, files, opts));
  await recordUploadMeta(results, opts);
  const firstOk = results.find((r) => r.status === 'ok' || r.status === 'duplicate');
  await history.record(cfg, 'upload',
    `外部工具上传 ${summary.total} 张：成功 ${summary.ok} · 重复 ${summary.duplicate} · 失败 ${summary.failed}`,
    { via: 'external', ok: summary.ok, failed: summary.failed });
  ok(res, { url: firstOk ? firstOk.url : '', results, summary });
}

app.post('/api/external/upload', wrap(externalUploadHandler));

/* ---------- 图床配置档案 ---------- */
const PROFILES_FILE = path.join(cfg._paths.moduleRoot, 'profiles.json');

async function readProfilesFile() {
  try {
    const raw = JSON.parse(await fsp.readFile(PROFILES_FILE, 'utf8'));
    return {
      profiles: Array.isArray(raw.profiles) ? raw.profiles : [],
      active: typeof raw.active === 'string' ? raw.active : ''
    };
  } catch (e) {
    return { profiles: [], active: '' };
  }
}

async function writeProfilesFile(data) {
  await fsp.writeFile(PROFILES_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function currentProfileSnapshot(name) {
  return {
    name,
    repo: { ...cfg.repo },
    imageRoot: cfg.imageRoot,
    classify: { ...cfg.classify },
    linkFormat: cfg.linkFormat
  };
}

app.get('/api/profiles', wrap(async (req, res) => {
  const data = await readProfilesFile();
  ok(res, {
    active: data.active,
    profiles: data.profiles.map((p) => ({
      name: p.name,
      repo: p.repo,
      imageRoot: p.imageRoot,
      linkFormat: p.linkFormat
    })),
    current: {
      repo: cfg.repo,
      imageRoot: cfg.imageRoot,
      linkFormat: cfg.linkFormat
    }
  });
}));

app.post('/api/profiles/save', wrap(async (req, res) => {
  const name = String((req.body && req.body.name) || '').trim().slice(0, 40);
  if (!name) return fail(res, 400, '请填写档案名称');
  const data = await readProfilesFile();
  const profile = currentProfileSnapshot(name);
  const i = data.profiles.findIndex((p) => p.name === name);
  if (i >= 0) data.profiles[i] = profile;
  else data.profiles.push(profile);
  data.active = name;
  await writeProfilesFile(data);
  ok(res, { profiles: data.profiles, active: data.active });
}));

app.post('/api/profiles/apply', wrap(async (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  if (!name) return fail(res, 400, '请选择档案');
  const data = await readProfilesFile();
  const p = data.profiles.find((x) => x.name === name);
  if (!p) return fail(res, 404, '档案不存在');
  cfg.repo = { ...cfg.repo, ...(p.repo || {}) };
  cfg.imageRoot = String(p.imageRoot || cfg.imageRoot).replace(/\\/g, '/');
  cfg.classify = { ...cfg.classify, ...(p.classify || {}) };
  cfg.linkFormat = p.linkFormat || cfg.linkFormat;
  cfg._paths.imageRoot = path.resolve(cfg._paths.repoRoot, cfg.imageRoot);
  index = await dedup.loadIndex(cfg);
  scanCache.promise = null;
  scanCache.at = 0;
  scanCache.inFlight = null;
  dupScanCache = { key: '', data: null };
  await fsp.mkdir(cfg._paths.imageRoot, { recursive: true }).catch(() => {});

  // 把当前档案写回 config.json，重启后仍是同一套图床
  const configFile = path.join(cfg._paths.moduleRoot, 'config.json');
  let raw = {};
  try { raw = JSON.parse(await fsp.readFile(configFile, 'utf8')); } catch (e) { raw = {}; }
  raw.repo = cfg.repo;
  raw.imageRoot = cfg.imageRoot;
  raw.classify = cfg.classify;
  raw.linkFormat = cfg.linkFormat;
  await fsp.writeFile(configFile, JSON.stringify(raw, null, 2), 'utf8');
  data.active = name;
  await writeProfilesFile(data);
  await history.record(cfg, 'settings', `切换图床档案：${name}`, { archive: true });
  ok(res, { active: name, repo: cfg.repo, imageRoot: cfg.imageRoot });
}));

/* ---------- 图片库查询 / 统计 / 预览 ---------- */

/**
 * 主色调缓存（按 rel + mtime + size 失效）。颜色分析需要逐张解码缩略图，
 * 结果落盘复用，避免每次打开颜色筛选都重算整个图库。
 */
const colorCacheFile = path.join(cfg._paths.cacheDir, 'colors.json');
let colorCache = null;
let colorSaveChain = Promise.resolve();

async function loadColorCache() {
  if (colorCache) return colorCache;
  try {
    const obj = JSON.parse(await fsp.readFile(colorCacheFile, 'utf8'));
    colorCache = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch (e) {
    colorCache = {};
  }
  return colorCache;
}

function saveColorCache() {
  const snapshot = JSON.stringify(colorCache || {});
  colorSaveChain = colorSaveChain.then(async () => {
    await fsp.mkdir(cfg._paths.cacheDir, { recursive: true });
    const tmp = colorCacheFile + '.tmp';
    await fsp.writeFile(tmp, snapshot, 'utf8');
    await fsp.rename(tmp, colorCacheFile);
  }).catch(() => {});
  return colorSaveChain;
}

/** 主色算法版本：算法升级后旧缓存自动失效并重算 */
const COLOR_ALGO_VERSION = 6;

/* ---------- 颜色科学：sRGB ↔ CIELAB / CIEDE2000 ---------- */

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(c) {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

/** sRGB（0..1）→ CIELAB（D65） */
function rgbToLab(r, g, b) {
  const R = srgbToLinear(r), G = srgbToLinear(g), B = srgbToLinear(b);
  const X = (R * 0.4124564 + G * 0.3575761 + B * 0.1804375) / 0.95047;
  const Y = (R * 0.2126729 + G * 0.7151522 + B * 0.0721750);
  const Z = (R * 0.0193339 + G * 0.1191920 + B * 0.9503041) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X), fy = f(Y), fz = f(Z);
  return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

/** CIELAB → sRGB（0..1，自动裁剪到色域） */
function labToRgb(L, a, b) {
  const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
  const finv = (t) => {
    const t3 = t ** 3;
    return t3 > 0.008856 ? t3 : (t - 16 / 116) / 7.787;
  };
  const X = finv(fx) * 0.95047, Y = finv(fy), Z = finv(fz) * 1.08883;
  const R = X * 3.2404542 + Y * -1.5371385 + Z * -0.4985314;
  const G = X * -0.9692660 + Y * 1.8760108 + Z * 0.0415560;
  const B = X * 0.0556434 + Y * -0.2040259 + Z * 1.0572252;
  return [R, G, B].map((c) => Math.max(0, Math.min(1, linearToSrgb(c))));
}

function rgbHex(r, g, b) {
  return '#' + [r, g, b].map((c) => {
    const v = Math.round(Math.max(0, Math.min(1, c)) * 255);
    return v.toString(16).padStart(2, '0');
  }).join('');
}

function hexToLab(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return { L: 0, a: 0, b: 0 };
  const n = parseInt(m[1], 16);
  return rgbToLab(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

/** CIEDE2000 色差（kL=kC=kH=1），比 RGB/HSV 距离更接近人眼感受 */
function deltaE2000(lab1, lab2) {
  const rad = Math.PI / 180, deg = 180 / Math.PI;
  const { L: L1, a: a1, b: b1 } = lab1;
  const { L: L2, a: a2, b: b2 } = lab2;
  const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2);
  const Cbar = (C1 + C2) / 2;
  const Cbar7 = Cbar ** 7;
  const G = 0.5 * (1 - Math.sqrt(Cbar7 / (Cbar7 + 25 ** 7)));
  const a1p = (1 + G) * a1, a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1), C2p = Math.hypot(a2p, b2);
  const h1p = C1p === 0 ? 0 : (Math.atan2(b1, a1p) * deg + 360) % 360;
  const h2p = C2p === 0 ? 0 : (Math.atan2(b2, a2p) * deg + 360) % 360;
  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    dhp = h2p - h1p;
    if (dhp > 180) dhp -= 360;
    else if (dhp < -180) dhp += 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp * rad) / 2);
  const Lbarp = (L1 + L2) / 2;
  const Cbarp = (C1p + C2p) / 2;
  let hbarp;
  if (C1p * C2p === 0) hbarp = h1p + h2p;
  else if (Math.abs(h1p - h2p) <= 180) hbarp = (h1p + h2p) / 2;
  else if (h1p + h2p < 360) hbarp = (h1p + h2p + 360) / 2;
  else hbarp = (h1p + h2p - 360) / 2;
  const T = 1
    - 0.17 * Math.cos((hbarp - 30) * rad)
    + 0.24 * Math.cos(2 * hbarp * rad)
    + 0.32 * Math.cos((3 * hbarp + 6) * rad)
    - 0.20 * Math.cos((4 * hbarp - 63) * rad);
  const dTheta = 30 * Math.exp(-(((hbarp - 275) / 25) ** 2));
  const RC = 2 * Math.sqrt(Cbarp ** 7 / (Cbarp ** 7 + 25 ** 7));
  const SL = 1 + (0.015 * (Lbarp - 50) ** 2) / Math.sqrt(20 + (Lbarp - 50) ** 2);
  const SC = 1 + 0.045 * Cbarp;
  const SH = 1 + 0.015 * Cbarp * T;
  const RT = -Math.sin(2 * dTheta * rad) * RC;
  return Math.sqrt(
    (dLp / SL) ** 2 + (dCp / SC) ** 2 + (dHp / SH) ** 2 +
    RT * (dCp / SC) * (dHp / SH)
  );
}

/**
 * 归类参考色：每个分类给 3 个明度/饱和度变体，取到任意一个原型的最小色差。
 * 这样深红/浅红、藏蓝/天蓝、棕/橙等不会因为单一原型而跑偏。
 */
const COLOR_PROTOTYPES = {
  red: ['#e53935', '#8e1b1b', '#ff8a80'],
  orange: ['#fb8c00', '#8d4e00', '#ffcc80'],
  yellow: ['#fdd835', '#8d7a00', '#fff59d'],
  green: ['#43a047', '#1b5e20', '#a5d6a7'],
  cyan: ['#00acc1', '#006064', '#80deea'],
  blue: ['#1e88e5', '#0d2b52', '#90caf9'],
  purple: ['#8e24aa', '#4a148c', '#ce93d8'],
  pink: ['#ec407a', '#880e4f', '#f8bbd0']
};
const COLOR_PROTOTYPE_LABS = Object.entries(COLOR_PROTOTYPES).map(([bucket, hexes]) => ({
  bucket,
  labs: hexes.map(hexToLab)
}));

/** 把 Lab 颜色归类到 9 个筛选分类之一 */
function classifyLabColor(L, a, b) {
  if (Math.hypot(a, b) < 5) return 'mono';
  let best = 'mono', bestDist = Infinity;
  for (const { bucket, labs } of COLOR_PROTOTYPE_LABS) {
    for (const lab of labs) {
      const d = deltaE2000({ L, a, b }, lab);
      if (d < bestDist) { bestDist = d; best = bucket; }
    }
  }
  return best;
}

/** 确定性随机数（固定种子，保证同一张图每次聚类结果一致） */
function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** CIELAB 空间 k-means（k-means++ 初始化，固定种子） */
function kmeansLab(points, k, iterations = 12) {
  if (!points.length) return [];
  const rnd = seededRandom(0x9e3779b9);
  const centers = [{ ...points[Math.floor(rnd() * points.length)] }];
  while (centers.length < Math.min(k, points.length)) {
    const d2 = points.map((p) => {
      let min = Infinity;
      for (const c of centers) {
        const d = (p.L - c.L) ** 2 + (p.a - c.a) ** 2 + (p.b - c.b) ** 2;
        if (d < min) min = d;
      }
      return min;
    });
    let total = 0;
    for (const d of d2) total += d;
    let r = rnd() * total;
    let idx = 0;
    while (idx < d2.length - 1 && r > d2[idx]) { r -= d2[idx]; idx += 1; }
    centers.push({ ...points[idx] });
  }
  const sums = centers.map(() => ({ L: 0, a: 0, b: 0, n: 0 }));
  for (let iter = 0; iter < iterations; iter += 1) {
    for (const s of sums) { s.L = 0; s.a = 0; s.b = 0; s.n = 0; }
    for (const p of points) {
      let best = 0, bestDist = Infinity;
      for (let i = 0; i < centers.length; i += 1) {
        const c = centers[i];
        const d = (p.L - c.L) ** 2 + (p.a - c.a) ** 2 + (p.b - c.b) ** 2;
        if (d < bestDist) { bestDist = d; best = i; }
      }
      const s = sums[best];
      s.L += p.L; s.a += p.a; s.b += p.b; s.n += 1;
    }
    let moved = 0;
    for (let i = 0; i < centers.length; i += 1) {
      const s = sums[i];
      if (!s.n) continue;
      const next = { L: s.L / s.n, a: s.a / s.n, b: s.b / s.n };
      moved += Math.abs(next.L - centers[i].L) + Math.abs(next.a - centers[i].a) + Math.abs(next.b - centers[i].b);
      centers[i] = next;
    }
    if (moved < 0.01) break;
  }
  // 用最终中心再分配一次，避免达到迭代上限时簇统计仍对应上一轮中心
  for (const s of sums) { s.L = 0; s.a = 0; s.b = 0; s.n = 0; }
  for (const p of points) {
    let best = 0, bestDist = Infinity;
    for (let i = 0; i < centers.length; i += 1) {
      const c = centers[i];
      const d = (p.L - c.L) ** 2 + (p.a - c.a) ** 2 + (p.b - c.b) ** 2;
      if (d < bestDist) { bestDist = d; best = i; }
    }
    const s = sums[best];
    s.L += p.L; s.a += p.a; s.b += p.b; s.n += 1;
  }
  return sums.filter((s) => s.n > 0).map((s) => ({
    L: s.L / s.n, a: s.a / s.n, b: s.b / s.n,
    count: s.n, chroma: Math.hypot(s.a / s.n, s.b / s.n)
  }));
}

/**
 * 计算图片主色与分类：
 *  1. 缩略图转 CIELAB，用 k-means 聚成 5 个颜色簇（比按色相投票更能处理渐变/多主色）；
 *  2. 排除低彩度的灰白黑簇，按「像素覆盖 × 彩度」选主簇；
 *  3. 主簇中心转回 sRGB 作为代表色，并用 CIEDE2000 最近邻归类；
 *  4. 彩色像素过少时回退为整体平均色（黑白灰）。
 */
async function dominantColorOf(cfg, rel) {
  const buf = await storage.makeThumbnail(cfg, rel, 128);
  const { data, info } = await sharp(buf)
    .resize(64, 64, { fit: 'inside', withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const ch = info.channels;
  const count = info.width * info.height;
  const points = [];
  let sumL = 0, sumA = 0, sumB = 0;

  for (let i = 0; i < count; i += 1) {
    const o = i * ch;
    const alpha = data[o + 3] / 255;
    if (alpha < 0.25) continue; // 基本透明的像素不参与
    const lab = rgbToLab(data[o] / 255, data[o + 1] / 255, data[o + 2] / 255);
    points.push(lab);
    sumL += lab.L; sumA += lab.a; sumB += lab.b;
  }
  if (!points.length) throw new Error('无法读取颜色');

  const avg = { L: sumL / points.length, a: sumA / points.length, b: sumB / points.length };
  const clusters = kmeansLab(points, 5);
  const total = points.length;
  // 低彩度或过暗/过亮的簇不参与主色竞争（但整体平均色仍用于黑白灰回退）
  // 黑白灰判定从严：只要有 1% 以上像素带明显色相，就归入对应颜色，不轻易判成黑白灰
  const chromatic = clusters.filter((c) => c.chroma >= 7 && c.L > 4 && c.L < 98);
  const chromaticCount = chromatic.reduce((n, c) => n + c.count, 0);

  const monoResult = () => {
    const [r, g, b] = labToRgb(avg.L, avg.a, avg.b);
    const color = rgbHex(r, g, b);
    return { color, bucket: 'mono', sets: [{ bucket: 'mono', color, share: 1 }] };
  };
  if (!chromatic.length || chromaticCount < total * 0.01) return monoResult();

  // 按分类聚合成「颜色系」：一张图可以同时拥有多个颜色系（黑白灰不参与多色系）
  const familyMap = new Map();
  for (const c of chromatic) {
    const bucket = classifyLabColor(c.L, c.a, c.b);
    if (bucket === 'mono') continue;
    let f = familyMap.get(bucket);
    if (!f) {
      f = { bucket, count: 0, score: 0, best: c };
      familyMap.set(bucket, f);
    }
    f.count += c.count;
    // 覆盖面积为主，彩度作为同面积时的加分项
    f.score += c.count * (0.55 + 0.45 * Math.min(1, c.chroma / 60));
    if (c.count > f.best.count) f.best = c;
  }
  const families = [...familyMap.values()]
    .map((f) => {
      const [r, g, b] = labToRgb(f.best.L, f.best.a, f.best.b);
      return {
        bucket: f.bucket, color: rgbHex(r, g, b),
        count: f.count, score: f.score, share: f.count / total
      };
    })
    .sort((a, b) => b.score - a.score || b.count - a.count);
  if (!families.length) return monoResult();

  // 主色系必留；并列色系至少占全图 6%，最多保留 3 个
  const picked = [];
  for (const f of families) {
    if (picked.length >= 3) break;
    if (picked.length === 0 || f.count >= total * 0.06) picked.push(f);
  }
  const sets = picked.map((f) => ({
    bucket: f.bucket,
    color: f.color,
    share: Math.round(f.share * 100) / 100
  }));
  return { color: sets[0].color, bucket: sets[0].bucket, sets };
}

app.get('/api/images', wrap(async (req, res) => {
  // 复用带 TTL 的扫描结果：与 /api/stats 并发时只扫一次库，消除重复 stat 与索引竞态
  await getIndex();
  const rows = storage.listImages(index, cfg, {
    category: req.query.category, format: req.query.format, q: req.query.q,
    minSize: req.query.minSize, minWidth: req.query.minWidth
  });
  // 附带本地标注（按内容 md5 关联），前端用于展示、搜索与覆盖率统计
  for (const row of rows) {
    const it = index.items[row.rel] || {};
    row.md5 = it.md5 || '';
    Object.assign(row, metadata.brief(it.md5));
  }
  ok(res, rows);
}));

/* ---------- 作者 / 出处标注（只存本地 manager/.local） ---------- */

/** 把前端/CSV 里的路径规范化为图库相对路径（兼容 LTYpicture/ 前缀与反斜杠） */
function normalizeRelInput(value) {
  let rel = String(value || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const root = String(cfg.imageRoot || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (root && rel.startsWith(`${root}/`)) rel = rel.slice(root.length + 1);
  return rel;
}

/** 解析一组图片路径 → { rel, md5 }；不在索引中的条目跳过 */
function metaTargets(paths) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(paths) ? paths : []) {
    const rel = normalizeRelInput(raw);
    if (!rel || seen.has(rel)) continue;
    const it = index.items[rel];
    if (!it) continue;
    seen.add(rel);
    out.push({ rel, md5: it.md5 || '' });
  }
  return out;
}

/** 单图/批量读取标注（不传路径时只返回覆盖率） */
app.get('/api/meta', wrap(async (req, res) => {
  await getIndex();
  const raw = req.query.p || req.query.paths;
  if (!raw) return ok(res, { coverage: metadata.coverage(index) });
  const paths = Array.isArray(raw) ? raw : String(raw).split(',');
  const items = metaTargets(paths).map((t) => ({
    rel: t.rel,
    md5: t.md5,
    meta: metadata.brief(t.md5)
  }));
  ok(res, { items, coverage: metadata.coverage(index) });
}));

/**
 * 设置标注。body: { paths: string[], patch: { author, authorUrl, source, ... }, onlyEmpty?: boolean }
 * patch 中空字符串 = 清除该字段；onlyEmpty = 只填充当前为空的字段（批量时避免覆盖已有值）。
 */
app.post('/api/meta', wrap(async (req, res) => {
  await getIndex();
  const body = req.body || {};
  const targets = metaTargets(body.paths);
  if (!targets.length) return fail(res, 400, '没有找到可标注的图片');
  const patch = body.patch && typeof body.patch === 'object' ? body.patch : null;
  if (!patch || !Object.keys(patch).length) return fail(res, 400, '缺少要保存的标注字段');
  const onlyEmpty = !!body.onlyEmpty;

  let updated = 0;
  for (const target of targets) {
    let fields = patch;
    if (onlyEmpty) {
      const current = metadata.get(target.md5) || {};
      fields = {};
      for (const [key, value] of Object.entries(patch)) {
        if (!current[key] || !String(current[key]).trim()) fields[key] = value;
      }
      if (!Object.keys(fields).length) continue;
    }
    const before = JSON.stringify(metadata.brief(target.md5));
    metadata.set(target.md5, fields, { lastPath: target.rel, source: 'manual' });
    if (JSON.stringify(metadata.brief(target.md5)) !== before) updated += 1;
  }
  if (updated > 0) { await metadata.save(); schedulePublishPublic(); }
  const items = targets.map((t) => ({ rel: t.rel, md5: t.md5, ...metadata.brief(t.md5) }));
  ok(res, { updated, skipped: targets.length - updated, items, coverage: metadata.coverage(index) });
}));

/**
 * 批量设置标注（供本地批处理脚本使用，保证只有 Web 服务一个写入者）。
 * body: { items: [{ rel?|md5?, patch?, onlyEmpty?, appendNote? }] }
 * 单次建议 <= 50 条，避免 JSON 请求体过大。
 */
app.post('/api/meta/batch', wrap(async (req, res) => {
  await getIndex();
  const body = req.body || {};
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) return fail(res, 400, '缺少 items');
  if (items.length > 200) return fail(res, 400, '单批最多 200 条');

  const md5Set = new Set(Object.values(index.items).map((it) => it && it.md5).filter(Boolean));
  const seen = new Set();
  let updated = 0;
  let skipped = 0;
  const errors = [];
  const out = [];

  for (const item of items) {
    const rel = normalizeRelInput(item && item.rel);
    const it = rel ? index.items[rel] : null;
    const md5 = (it && it.md5) || (item && md5Set.has(item.md5) ? item.md5 : '');
    if (!md5) {
      skipped += 1;
      errors.push(`未匹配：${(item && (item.rel || item.md5)) || '空条目'}`);
      continue;
    }
    const key = rel || md5;
    if (seen.has(key)) { skipped += 1; continue; }
    seen.add(key);

    const lastPath = rel || (metadata.get(md5) || {}).lastPath;
    const patch = item.patch && typeof item.patch === 'object' ? item.patch : {};
    let changed = false;

    if (Object.keys(patch).length) {
      let fields = patch;
      if (item.onlyEmpty) {
        const current = metadata.get(md5) || {};
        fields = {};
        for (const [field, value] of Object.entries(patch)) {
          if (!current[field] || !String(current[field]).trim()) fields[field] = value;
        }
      }
      if (Object.keys(fields).length) {
        const before = JSON.stringify(metadata.brief(md5));
        metadata.set(md5, fields, { lastPath, source: 'batch' });
        if (JSON.stringify(metadata.brief(md5)) !== before) changed = true;
      }
    }

    // appendNote 独立于 onlyEmpty：用于追加“以图搜图证据”，不覆盖用户已有备注
    if (item.appendNote) {
      const current = metadata.get(md5) || {};
      const add = String(item.appendNote).trim();
      if (add && !String(current.note || '').includes(add)) {
        const note = current.note ? `${current.note}\n${add}` : add;
        metadata.set(md5, { note }, { lastPath, source: 'batch' });
        changed = true;
      }
    }

    if (changed) updated += 1;
    out.push({ rel: rel || (metadata.get(md5) || {}).lastPath || '', md5, ...metadata.brief(md5) });
  }

  if (updated > 0) { await metadata.save(); schedulePublishPublic(); }
  ok(res, { updated, skipped, errors, items: out, coverage: metadata.coverage(index) });
}));

/** 清除一组图片的全部标注 */
app.post('/api/meta/clear', wrap(async (req, res) => {
  await getIndex();
  const targets = metaTargets((req.body || {}).paths);
  if (!targets.length) return fail(res, 400, '没有找到可清除的图片');
  let cleared = 0;
  const empty = {};
  for (const field of metadata.FIELDS) empty[field] = '';
  for (const target of targets) {
    if (metadata.get(target.md5)) {
      metadata.set(target.md5, empty, { source: 'clear' });
      cleared += 1;
    }
  }
  if (cleared > 0) { await metadata.save(); schedulePublishPublic(); }
  ok(res, { cleared, coverage: metadata.coverage(index) });
}));

/** 导出全部图片的标注 CSV（Excel 可直接打开；空字段也保留完整行，方便补录） */
app.get('/api/meta/export', wrap(async (req, res) => {
  await getIndex();
  const csv = '\uFEFF' + metadata.exportCsv(index);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="gallery-metadata-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(csv);
}));

/**
 * 导入 CSV。body: { csv: string }
 * 按 md5 优先匹配，其次按 path；单元格空 = 不改动，__clear__ = 清除该字段。
 */
app.post('/api/meta/import', wrap(async (req, res) => {
  await getIndex();
  const csv = String((req.body || {}).csv || '');
  if (!csv.trim()) return fail(res, 400, 'CSV 内容为空');
  if (csv.length > 2 * 1024 * 1024) return fail(res, 400, 'CSV 超过 2MB，请拆分导入');
  const report = metadata.importCsv(csv, index, normalizeRelInput);
  if (report.updated > 0) { await metadata.save(); schedulePublishPublic(); }
  await history.record(cfg, 'metadata',
    `导入标注 CSV：更新 ${report.updated} 张${report.unmatched ? ` · 未匹配 ${report.unmatched}` : ''}`,
    { rows: report.rows, updated: report.updated, cleared: report.cleared });
  ok(res, { ...report, coverage: metadata.coverage(index) });
}));

/** 手动重建公开标注文件（作者/来源 → LTYpicture/attribution.json） */
app.post('/api/meta/publish', wrap(async (req, res) => {
  await getIndex();
  const out = await publishPublicAttribution();
  await history.record(cfg, 'metadata', `生成公开标注文件：${out.count} 张`);
  ok(res, { ...out, file: path.relative(cfg._paths.repoRoot, out.file).replace(/\\/g, '/') });
}));

/** 元数据每日备份列表 */
app.get('/api/meta/backups', wrap(async (req, res) => {
  ok(res, { items: await metadata.listBackups(), keep: 30 });
}));

/** 导出某一份元数据备份（下载 JSON，文件名保持原样） */
app.get('/api/meta/backups/download', wrap(async (req, res) => {
  const name = String(req.query.name || '');
  if (!/^metadata-(?:\d{4}-\d{2}-\d{2}|before-restore-[\w-]+)\.json$/.test(name)) {
    return fail(res, 400, '非法备份文件名');
  }
  const file = path.join(cfg._paths.localDir, 'backups', name);
  const st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile()) return fail(res, 404, '备份文件不存在');
  const raw = await fsp.readFile(file);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.setHeader('Content-Length', raw.length);
  res.end(raw);
}));

/** 标签列表（数量降序） */
app.get('/api/meta/tags', wrap(async (req, res) => {
  await getIndex();
  ok(res, { items: metadata.tagCounts(index) });
}));

/** 给一组图片加/减标签 */
app.post('/api/meta/tags/apply', wrap(async (req, res) => {
  await getIndex();
  const body = req.body || {};
  const targets = metaTargets(body.paths);
  if (!targets.length) return fail(res, 400, '没有找到可操作的图片');
  const clean = (v) => [...new Set((Array.isArray(v) ? v : [])
    .map((s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim())
    .filter(Boolean))].slice(0, 30);
  const add = clean(body.add);
  const removeSet = new Set(clean(body.remove));
  let updated = 0;
  for (const target of targets) {
    const entry = metadata.get(target.md5) || {};
    const current = Array.isArray(entry.tags) ? entry.tags : [];
    const next = [...new Set([
      ...current.filter((t) => !removeSet.has(t)),
      ...add
    ])].slice(0, 30);
    if (JSON.stringify(current) === JSON.stringify(next)) continue;
    metadata.set(target.md5, { tags: next }, { lastPath: target.rel, source: 'tag' });
    updated += 1;
  }
  if (updated) { await metadata.save(); schedulePublishPublic(); }
  ok(res, { updated, items: targets.map((t) => ({ rel: t.rel, ...metadata.brief(t.md5) })) });
}));

/** 重命名/合并标签（to 为空 = 删除该标签） */
app.post('/api/meta/tags/rename', wrap(async (req, res) => {
  await getIndex();
  const body = req.body || {};
  const from = String(body.from || '').trim();
  if (!from) return fail(res, 400, '缺少原标签');
  const to = String(body.to || '').trim();
  const updated = metadata.renameTag(from, to);
  if (updated) { await metadata.save(); schedulePublishPublic(); }
  ok(res, { updated, items: metadata.tagCounts(index) });
}));
/* ---------- 监听本地文件夹：新文件自动导入 ---------- */

const watchState = {
  dir: '', timer: null, seen: new Set(), importing: false,
  error: '', startedAt: 0, imported: 0, lastImportAt: 0
};

function stopFolderWatch() {
  if (watchState.timer) clearInterval(watchState.timer);
  watchState.timer = null;
}

function watchKey(name, st) {
  return `${name}|${st.size}|${st.mtimeMs}`;
}

async function seedFolderWatch() {
  const allowed = new Set(cfg.naming.allowedExt.map((x) => x.toLowerCase()));
  const maxBytes = (Number(cfg.upload.maxFileMB) || 60) * 1024 * 1024;
  watchState.seen = new Set();
  let entries;
  try { entries = await fsp.readdir(watchState.dir, { withFileTypes: true }); }
  catch (e) { return; }
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).slice(1).toLowerCase();
    if (!allowed.has(ext)) continue;
    const st = await fsp.stat(path.join(watchState.dir, ent.name)).catch(() => null);
    if (st && st.size <= maxBytes) watchState.seen.add(watchKey(ent.name, st));
  }
}

async function folderWatchTick() {
  if (!watchState.dir || watchState.importing) return;
  watchState.importing = true;
  try {
    const allowed = new Set(cfg.naming.allowedExt.map((x) => x.toLowerCase()));
    const maxBytes = (Number(cfg.upload.maxFileMB) || 60) * 1024 * 1024;
    const entries = await fsp.readdir(watchState.dir, { withFileTypes: true });
    const candidates = [];
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).slice(1).toLowerCase();
      if (!allowed.has(ext)) continue;
      const abs = path.join(watchState.dir, ent.name);
      const st = await fsp.stat(abs).catch(() => null);
      if (!st || st.size > maxBytes) continue;
      const key = watchKey(ent.name, st);
      if (watchState.seen.has(key)) continue;
      if (Date.now() - st.mtimeMs < 2000) continue; // 等文件写完
      watchState.seen.add(key);
      candidates.push({ src: abs, name: ent.name });
    }
    if (!candidates.length) return;

    const files = [];
    for (const c of candidates) {
      const tmp = path.join(cfg._paths.tmpDir,
        `watch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${c.name}`);
      try {
        await fsp.copyFile(c.src, tmp);
        files.push({ tmpPath: tmp, originalName: c.name });
      } catch (e) { /* 复制失败则跳过 */ }
    }
    if (!files.length) return;
    const { results } = await withProcessLock(() => uploader.processBatch(cfg, index, files, importOptions()));
    await recordUploadMeta(results, {});
    const okN = results.filter((r) => r.status === 'ok').length;
    watchState.imported += okN;
    watchState.lastImportAt = Date.now();
    await history.record(cfg, 'upload', `监听文件夹自动导入 ${files.length} 张（成功 ${okN}）`, {
      dir: watchState.dir
    });
  } catch (e) {
    watchState.error = e.message || String(e);
  } finally {
    watchState.importing = false;
  }
}

app.get('/api/watch', wrap(async (req, res) => {
  ok(res, {
    running: !!watchState.timer,
    dir: watchState.dir,
    startedAt: watchState.startedAt,
    imported: watchState.imported,
    lastImportAt: watchState.lastImportAt,
    error: watchState.error
  });
}));

app.post('/api/watch/start', wrap(async (req, res) => {
  const raw = String((req.body || {}).path || '').trim();
  if (!raw) return fail(res, 400, '请填写要监听的文件夹路径');
  const dir = path.resolve(raw);
  let st;
  try { st = await fsp.stat(dir); } catch (e) { return fail(res, 404, '文件夹不存在'); }
  if (!st.isDirectory()) return fail(res, 400, '不是文件夹');
  const inside = (parent) => dir === parent || dir.startsWith(parent + path.sep);
  if (inside(cfg._paths.imageRoot)) return fail(res, 400, '不能监听图库目录本身');
  if (inside(cfg._paths.repoRoot)) return fail(res, 400, '不能监听仓库目录');
  stopFolderWatch();
  watchState.dir = dir;
  watchState.startedAt = Date.now();
  watchState.error = '';
  watchState.imported = 0;
  watchState.lastImportAt = 0;
  await seedFolderWatch();
  watchState.timer = setInterval(folderWatchTick, 5000);
  await history.record(cfg, 'upload', `开始监听文件夹：${dir}`);
  ok(res, { running: true, dir, seeded: watchState.seen.size });
}));

app.post('/api/watch/stop', wrap(async (req, res) => {
  const dir = watchState.dir;
  stopFolderWatch();
  watchState.dir = '';
  await history.record(cfg, 'upload', `停止监听文件夹${dir ? `：${dir}` : ''}`);
  ok(res, { running: false });
}));

/* ---------- 单图以图搜源（IQDB） ---------- */

// IQDB 对匿名请求有频率限制：串行 + 至少 3 秒间隔；同一内容 24 小时内复用结果
let iqdbChain = Promise.resolve();
let iqdbLastAt = 0;
const iqdbCache = new Map();

function queueIqdbSearch(file) {
  const run = async () => {
    const wait = 3000 - (Date.now() - iqdbLastAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    iqdbLastAt = Date.now();
    return provenance.searchIqdb(file);
  };
  iqdbChain = iqdbChain.then(run, run);
  return iqdbChain;
}

app.post('/api/provenance/iqdb', wrap(async (req, res) => {
  const rel = normalizeRelInput((req.body || {}).rel);
  if (!rel) return fail(res, 400, '缺少图片路径');
  await getIndex();
  const item = index.items[rel];
  if (!item) return fail(res, 404, '图片不在图库索引中');
  const cacheKey = item.md5 || rel;
  const hit = iqdbCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 24 * 60 * 60 * 1000) {
    return ok(res, { rel, ms: 0, results: hit.results, note: '图片已上传到 iqdb.org 检索（结果来自缓存）' });
  }
  const abs = path.join(cfg._paths.imageRoot, rel.replace(/\//g, path.sep));
  const started = Date.now();
  let results;
  try {
    results = await queueIqdbSearch(abs);
  } catch (e) {
    return fail(res, 502, e.message || 'IQDB 查询失败');
  }
  const out = results.slice(0, 8).map((r) => ({
    similarity: r.similarity,
    site: r.site,
    pageUrl: r.pageUrl,
    tags: r.tags.slice(0, 40)
  }));
  // 空结果可能来自 IQDB 临时限流，不缓存，方便稍后重试
  if (out.length) {
    iqdbCache.set(cacheKey, { at: Date.now(), results: out });
    while (iqdbCache.size > 500) iqdbCache.delete(iqdbCache.keys().next().value);
  }
  ok(res, {
    rel,
    ms: Date.now() - started,
    results: out,
    note: '图片已上传到 iqdb.org 进行检索'
  });
}));

/* ---------- 批量以图搜源（SauceNAO，串行限速 + 断点续跑） ---------- */

const provenanceBatch = {
  id: '', running: false, stopRequested: false, total: 0, done: 0,
  matched: 0, noResult: 0, failed: 0, cached: 0,
  startedAt: 0, finishedAt: 0, phase: '', current: '', error: '', items: []
};

/** 下发给前端的候选结果只保留必要字段，避免状态响应过大 */
function trimSauceResult(r) {
  return {
    similarity: Number(r.similarity) || 0,
    creator: r.creator || '',
    title: r.title || '',
    characters: r.characters || '',
    sourceUrl: r.sourceUrl || '',
    sourceLabel: r.sourceLabel || '',
    platform: reverseSearch.platformOf(r.sourceUrl || ''),
    pixivId: r.pixivId || '',
    extUrls: (r.extUrls || []).slice(0, 3)
  };
}

function provenanceBatchSnapshot() {
  return {
    id: provenanceBatch.id,
    running: provenanceBatch.running,
    stopRequested: provenanceBatch.stopRequested,
    total: provenanceBatch.total,
    done: provenanceBatch.done,
    matched: provenanceBatch.matched,
    noResult: provenanceBatch.noResult,
    failed: provenanceBatch.failed,
    cached: provenanceBatch.cached,
    startedAt: provenanceBatch.startedAt,
    finishedAt: provenanceBatch.finishedAt,
    phase: provenanceBatch.phase,
    current: provenanceBatch.current,
    error: provenanceBatch.error,
    items: provenanceBatch.items
  };
}

/** 可被"停止"打断的等待（轮询 stopRequested，避免停止后还要干等 7.5s/90s） */
async function provenanceSleep(ms) {
  const end = Date.now() + Math.max(0, ms);
  while (Date.now() < end) {
    if (provenanceBatch.stopRequested) return false;
    await new Promise((r) => setTimeout(r, Math.min(250, end - Date.now())));
  }
  return !provenanceBatch.stopRequested;
}

async function runProvenanceBatch(delay) {
  const state = reverseSearch.loadState(cfg);
  let searched = 0;
  let consecutiveErrors = 0;
  const pending = provenanceBatch.items.filter((it) => it.status === 'pending');
  for (const item of pending) {
    if (provenanceBatch.stopRequested) break;
    item.status = 'running';
    provenanceBatch.current = item.rel;
    provenanceBatch.phase = `检索 ${provenanceBatch.done + 1}/${provenanceBatch.total}`;
    const abs = path.join(cfg._paths.imageRoot, item.rel.replace(/\//g, path.sep));
    try {
      const results = await reverseSearch.searchSauceFile(abs);
      const trimmed = results.slice(0, 3).map(trimSauceResult);
      item.status = 'done';
      item.results = trimmed;
      item.best = trimmed[0] || null;
      item.error = '';
      state.items[item.md5] = {
        rel: item.rel,
        searchedAt: new Date().toISOString(),
        results: results.slice(0, 5)
      };
      searched += 1;
      if (trimmed.length) provenanceBatch.matched += 1;
      else provenanceBatch.noResult += 1;
      consecutiveErrors = 0;
      if (searched % 5 === 0) await reverseSearch.saveState(cfg, state);
    } catch (e) {
      item.status = 'error';
      item.error = e && e.message ? e.message : String(e);
      item.results = [];
      item.best = null;
      provenanceBatch.failed += 1;
      consecutiveErrors += 1;
      state.items[item.md5] = {
        rel: item.rel,
        searchedAt: new Date().toISOString(),
        error: item.error,
        results: []
      };
      await reverseSearch.saveState(cfg, state).catch(() => {});
      if ((e && e.status === 429) || consecutiveErrors >= 3) {
        provenanceBatch.phase = '连续失败 / 限流，冷却 90 秒后继续…';
        const keepGoing = await provenanceSleep(90000);
        consecutiveErrors = 0;
        if (!keepGoing) {
          provenanceBatch.done += 1;
          provenanceBatch.current = '';
          break;
        }
      } else {
        provenanceBatch.phase = '请求间隔等待（15 秒后继续）…';
        const keepGoing = await provenanceSleep(15000);
        if (!keepGoing) {
          provenanceBatch.done += 1;
          provenanceBatch.current = '';
          break;
        }
      }
    }
    provenanceBatch.done += 1;
    provenanceBatch.current = '';
    // 单张间隔：匿名接口有频率限制，默认 7.5 秒，最低 2 秒（与 CLI 一致）
    if (!await provenanceSleep(delay)) break;
  }
  await reverseSearch.saveState(cfg, state).catch(() => {});
  provenanceBatch.current = '';
  provenanceBatch.running = false;
  provenanceBatch.finishedAt = Date.now();
  provenanceBatch.phase = provenanceBatch.stopRequested ? '已停止（已完成的结果已保存，可稍后继续）' : '完成';
}

app.post('/api/provenance/batch/start', wrap(async (req, res) => {
  if (provenanceBatch.running) {
    return fail(res, 409, '已有批量搜源任务正在进行，请先停止或等待完成');
  }
  const raw = (req.body && req.body.paths) || [];
  if (!Array.isArray(raw) || raw.length === 0) return fail(res, 400, '未指定要检索的图片');
  const paths = [...new Set(raw.map((v) => normalizeRelInput(v)).filter(Boolean))];
  if (!paths.length) return fail(res, 400, '未指定要检索的图片');
  if (paths.length > 5000) return fail(res, 400, '单次最多 5000 张，请分批检索');
  for (const rel of paths) {
    if (!safeJoinImage(cfg, rel)) return fail(res, 400, `非法路径：${rel}`);
  }
  await getIndex();
  const skipCached = req.body && req.body.skipCached !== false;
  const force = !!(req.body && req.body.force);
  const rawDelay = Number(req.body && req.body.delay);
  const delay = Number.isFinite(rawDelay)
    ? Math.max(2000, Math.min(30000, Math.round(rawDelay)))
    : 7500;
  const state = reverseSearch.loadState(cfg);

  let indexChanged = false;
  const items = [];
  for (const rel of paths) {
    let it = index.items[rel];
    if (!it) {
      try {
        it = await dedup.refreshItem(cfg, rel, null, { needCrops: false });
        dedup.setIndexItem(index, rel, it);
        indexChanged = true;
      } catch (e) { continue; } // 文件不存在/读不了，跳过
    }
    if (!it.md5) continue;
    const cached = state.items[it.md5];
    const usableCache = !force && skipCached && cached && cached.searchedAt && !cached.error &&
      Array.isArray(cached.results);
    if (usableCache) {
      const trimmed = cached.results.slice(0, 3).map(trimSauceResult);
      items.push({
        rel, md5: it.md5, status: 'cached', results: trimmed, best: trimmed[0] || null, error: ''
      });
    } else {
      items.push({ rel, md5: it.md5, status: 'pending', results: [], best: null, error: '' });
    }
  }
  if (indexChanged) await dedup.saveIndex(cfg, index);
  if (!items.length) return fail(res, 400, '没有可检索的图片（均缺少指纹或不在图库）');

  const cachedCount = items.filter((it) => it.status === 'cached').length;
  const pending = items.filter((it) => it.status === 'pending');
  Object.assign(provenanceBatch, {
    id: `prov-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
    running: false,
    stopRequested: false,
    total: items.length,
    done: cachedCount,
    matched: items.filter((it) => it.status === 'cached' && it.best).length,
    noResult: items.filter((it) => it.status === 'cached' && !it.best).length,
    failed: 0,
    cached: cachedCount,
    startedAt: Date.now(),
    finishedAt: 0,
    phase: pending.length ? '准备检索…' : '全部命中缓存',
    current: '',
    error: '',
    items
  });
  if (pending.length) {
    provenanceBatch.running = true;
    // 后台串行执行，不阻塞请求；前端轮询 /status 获取进度
    runProvenanceBatch(delay).catch((e) => {
      logError('provenanceBatch', e);
      provenanceBatch.running = false;
      provenanceBatch.finishedAt = Date.now();
      provenanceBatch.error = e && e.message ? e.message : String(e);
      provenanceBatch.phase = '异常终止';
    });
  }
  ok(res, { ...provenanceBatchSnapshot(), pending: pending.length });
}));

app.get('/api/provenance/batch/status', wrap(async (req, res) => {
  ok(res, provenanceBatchSnapshot());
}));

app.post('/api/provenance/batch/stop', wrap(async (req, res) => {
  if (provenanceBatch.running) {
    provenanceBatch.stopRequested = true;
    provenanceBatch.phase = '正在停止…';
  }
  ok(res, provenanceBatchSnapshot());
}));

/**
 * 把批量检索结果写回标注（只填空字段 + 追加证据备注）。
 * 结果以服务端已保存的检索结果为准（批次内存优先，其次状态文件），
 * 前端只传 rel + 结果下标，不能塞入任意内容。
 */
app.post('/api/provenance/batch/apply', wrap(async (req, res) => {
  const body = req.body || {};
  const list = Array.isArray(body.items) ? body.items : (body.rel ? [{ rel: body.rel, index: body.index }] : []);
  if (!list.length) return fail(res, 400, '未指定要写回的图片');
  if (list.length > 500) return fail(res, 400, '一次最多写回 500 张');
  await getIndex();
  const state = reverseSearch.loadState(cfg);
  const results = [];
  let changedCount = 0;
  let saved = false;
  for (const entry of list) {
    const rel = normalizeRelInput(entry && entry.rel);
    if (!rel) { results.push({ rel: '', ok: false, error: '缺少图片路径' }); continue; }
    if (!safeJoinImage(cfg, rel)) { results.push({ rel, ok: false, error: '非法路径' }); continue; }
    const md5 = (index.items[rel] || {}).md5;
    if (!md5) { results.push({ rel, ok: false, error: '图片不在图库索引中' }); continue; }
    let candidates = null;
    const memItem = provenanceBatch.items.find((it) => it.rel === rel && Array.isArray(it.results) && it.results.length);
    if (memItem) candidates = memItem.results;
    else if (state.items[md5] && Array.isArray(state.items[md5].results) && state.items[md5].results.length) {
      candidates = state.items[md5].results.map(trimSauceResult);
    }
    if (!candidates || !candidates.length) {
      results.push({ rel, ok: false, error: '这张图还没有可写回的检索结果' });
      continue;
    }
    const idx = Math.max(0, Math.min(candidates.length - 1, Number(entry && entry.index) || 0));
    const best = candidates[idx];
    try {
      const out = reverseSearch.applyCandidate(md5, rel, best);
      if (out.changed) { changedCount += 1; saved = true; }
      results.push({ rel, ok: true, changed: out.changed, patch: out.patch || {}, similarity: best.similarity });
    } catch (e) {
      results.push({ rel, ok: false, error: e.message || '写回失败' });
    }
  }
  if (saved) {
    await metadata.save();
    schedulePublishPublic();
    await history.record(cfg, 'metadata', `批量搜源写回标注 ${changedCount} 张`, { updated: changedCount });
  }
  ok(res, { updated: changedCount, items: results });
}));

/* ---------- 后台任务与整库快照 ---------- */

const jobs = new Map();
let jobSeq = 0;

function createJob(label, type = 'task') {
  const id = `job-${Date.now()}-${++jobSeq}`;
  const job = {
    id, type, label, state: 'running', phase: '准备中', detail: '',
    done: 0, total: 0, bytes: 0, bytesTotal: 0,
    error: '', createdAt: Date.now(), finishedAt: 0, canceled: false, result: null
  };
  jobs.set(id, job);
  return job;
}

function finishJob(job, err) {
  job.state = err ? 'failed' : 'done';
  job.error = err ? (err.message || String(err)) : '';
  job.finishedAt = Date.now();
  job.phase = err ? '失败' : '完成';
  const finished = [...jobs.values()].filter((j) => j.state !== 'running')
    .sort((a, b) => b.finishedAt - a.finishedAt);
  for (const old of finished.slice(30)) jobs.delete(old.id);
}

app.get('/api/jobs/:id', wrap(async (req, res) => {
  const job = jobs.get(String(req.params.id || ''));
  if (!job) return fail(res, 404, '任务不存在或已过期');
  ok(res, job);
}));

app.post('/api/jobs/:id/cancel', wrap(async (req, res) => {
  const job = jobs.get(String(req.params.id || ''));
  if (!job) return fail(res, 404, '任务不存在或已过期');
  job.canceled = true;
  ok(res, { id: job.id, canceled: true });
}));

const SNAPSHOT_SKIP = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

async function walkFiles(root, base = root, out = []) {
  let entries = [];
  try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch (e) { return out; }
  for (const ent of entries) {
    const abs = path.join(root, ent.name);
    if (ent.isDirectory()) await walkFiles(abs, base, out);
    else if (ent.isFile() && !SNAPSHOT_SKIP.has(ent.name)) {
      out.push({ abs, rel: path.relative(base, abs).replace(/\\/g, '/') });
    }
  }
  return out;
}

function snapshotStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

async function freeBytesAt(dir) {
  try {
    const st = await fsp.statfs(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch (e) { return null; }
}

async function copyFilePreserve(src, dst) {
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  await fsp.copyFile(src, dst);
  try {
    const st = await fsp.stat(src);
    await fsp.utimes(dst, st.atime, st.mtime);
  } catch (e) { /* 时间戳失败不影响文件内容 */ }
}

async function snapshotCreateJob(job, target, withImages) {
  const dir = path.join(target, `LTY-snapshot-${snapshotStamp()}-${Math.random().toString(36).slice(2, 6)}`);
  job.detail = dir;
  await fsp.mkdir(dir, { recursive: false });

  job.phase = '写入元数据';
  for (const [src, name] of [
    [cfg._paths.metaFile, 'metadata.json'],
    [cfg._paths.indexFile, 'index.json'],
    [path.join(cfg._paths.imageRoot, 'attribution.json'), 'attribution.json']
  ]) {
    try { await fsp.copyFile(src, path.join(dir, name)); } catch (e) { /* 文件不存在则跳过 */ }
  }
  try {
    const checks = {};
    for (const [rel, it] of Object.entries(index.items || {})) if (it && it.md5) checks[rel] = it.md5;
    await fsp.writeFile(path.join(dir, 'checksums.json'), JSON.stringify(checks), 'utf8');
  } catch (e) { /* 校验清单失败不影响快照 */ }

  let files = 0;
  let bytes = 0;
  if (withImages) {
    job.phase = '统计文件';
    const list = await walkFiles(cfg._paths.imageRoot);
    const sizes = [];
    let totalBytes = 0;
    for (const f of list) {
      const st = await fsp.stat(f.abs).catch(() => null);
      sizes.push(st);
      if (st) totalBytes += st.size;
    }
    job.total = list.length;
    job.bytesTotal = totalBytes;
    const free = await freeBytesAt(target);
    if (free != null && free < totalBytes + 50 * 1024 * 1024) {
      throw new Error(`备份盘剩余空间不足：需要约 ${storage.humanSize(totalBytes + 50 * 1024 * 1024)}，当前 ${storage.humanSize(free)}`);
    }
    job.phase = '复制图片';
    for (let i = 0; i < list.length; i += 1) {
      if (job.canceled) throw new Error('任务已取消');
      const f = list[i];
      const st = sizes[i];
      if (!st) continue;
      const dst = path.join(dir, 'images', f.rel);
      await copyFilePreserve(f.abs, dst);
      job.done += 1;
      job.bytes += st.size;
      files += 1;
      bytes += st.size;
      job.detail = f.rel;
    }
    job.phase = '校验';
    const copied = await walkFiles(path.join(dir, 'images'));
    if (copied.length !== files) throw new Error(`快照文件数不一致：${copied.length}/${files}`);
  }

  const data = {
    version: 1,
    created: new Date().toISOString(),
    source: cfg.imageRoot,
    images: withImages,
    files,
    bytes,
    metadata: true,
    index: true
  };
  await fsp.writeFile(path.join(dir, 'snapshot.json'), JSON.stringify(data, null, 2) + '\n', 'utf8');
  finishJob(job);
  job.result = { path: dir, files, bytes, images: withImages };
  return dir;
}

app.post('/api/maintenance/snapshot', wrap(async (req, res) => {
  const raw = String((req.body || {}).target || '').trim();
  if (!raw) return fail(res, 400, '请填写备份目录');
  const target = path.resolve(raw);
  const inside = (root) => target === root || target.startsWith(root + path.sep);
  if (inside(cfg._paths.repoRoot)) return fail(res, 400, '备份目录不能放在仓库内部（避免把快照提交进 Git）');
  try { await fsp.mkdir(target, { recursive: true }); }
  catch (e) { return fail(res, 400, `无法创建备份目录：${e.message}`); }
  const withImages = (req.body || {}).images !== false;
  const job = createJob(withImages ? '创建整库快照' : '备份元数据', 'snapshot');
  snapshotCreateJob(job, target, withImages).catch((e) => {
    if (job.canceled) e = new Error('任务已取消');
    finishJob(job, e);
  });
  ok(res, { jobId: job.id });
}));

app.get('/api/maintenance/snapshots', wrap(async (req, res) => {
  const raw = String(req.query.target || '').trim();
  if (!raw) return ok(res, { items: [] });
  const target = path.resolve(raw);
  let entries = [];
  try { entries = await fsp.readdir(target, { withFileTypes: true }); }
  catch (e) { return ok(res, { items: [] }); }
  const items = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !ent.name.startsWith('LTY-snapshot-')) continue;
    const dir = path.join(target, ent.name);
    let snap;
    try { snap = JSON.parse(await fsp.readFile(path.join(dir, 'snapshot.json'), 'utf8')); }
    catch (e) { continue; }
    items.push({ name: ent.name, path: dir, ...snap });
  }
  items.sort((a, b) => String(b.created).localeCompare(String(a.created)));
  ok(res, { items });
}));

async function snapshotVerifyJob(job, dir, deep) {
  const snap = JSON.parse(await fsp.readFile(path.join(dir, 'snapshot.json'), 'utf8'));
  job.phase = '检查文件';
  const result = { files: 0, bytes: 0, expectedFiles: snap.files || 0, expectedBytes: snap.bytes || 0, md5Checked: 0, md5Mismatch: 0, missing: [] };
  if (snap.images) {
    const list = await walkFiles(path.join(dir, 'images'));
    job.total = list.length;
    let checks = {};
    if (deep) {
      try { checks = JSON.parse(await fsp.readFile(path.join(dir, 'checksums.json'), 'utf8')); }
      catch (e) { checks = {}; }
    }
    for (let i = 0; i < list.length; i += 1) {
      if (job.canceled) throw new Error('任务已取消');
      const f = list[i];
      const st = await fsp.stat(f.abs).catch(() => null);
      if (st) { result.files += 1; result.bytes += st.size; }
      if (deep && checks[f.rel]) {
        const hash = crypto.createHash('md5').update(await fsp.readFile(f.abs)).digest('hex');
        result.md5Checked += 1;
        if (hash !== checks[f.rel]) result.md5Mismatch += 1;
      }
      job.done += 1;
      job.detail = f.rel;
    }
  }
  if (snap.images && (result.files !== result.expectedFiles || result.bytes !== result.expectedBytes)) {
    throw new Error(`快照校验失败：文件 ${result.files}/${result.expectedFiles}，字节 ${result.bytes}/${result.expectedBytes}`);
  }
  if (deep && result.md5Mismatch) throw new Error(`快照 MD5 校验失败：${result.md5Mismatch} 个文件不一致`);
  finishJob(job);
  job.result = result;
}

app.post('/api/maintenance/snapshot/verify', wrap(async (req, res) => {
  const dir = path.resolve(String((req.body || {}).path || '').trim());
  if (!/^LTY-snapshot-/.test(path.basename(dir))) return fail(res, 400, '不是有效的快照目录');
  try { await fsp.access(path.join(dir, 'snapshot.json')); }
  catch (e) { return fail(res, 404, '快照清单不存在'); }
  const job = createJob('校验快照', 'verify');
  snapshotVerifyJob(job, dir, !!(req.body || {}).deep).catch((e) => finishJob(job, e));
  ok(res, { jobId: job.id });
}));

async function fullRestoreJob(job, dir) {
  const snap = JSON.parse(await fsp.readFile(path.join(dir, 'snapshot.json'), 'utf8'));
  if (!snap.images) throw new Error('这个快照只包含元数据，不能恢复整库');
  const imagesDir = path.join(dir, 'images');
  const list = await walkFiles(imagesDir);
  job.total = list.length;
  job.bytesTotal = snap.bytes || 0;

  const stamp = snapshotStamp();
  const safetyRoot = path.join(cfg._paths.trashDir, `restore-${stamp}`);
  await fsp.mkdir(safetyRoot, { recursive: true });
  const oldRoot = path.join(safetyRoot, 'LTYpicture');
  const metaBackup = path.join(cfg._paths.localDir, 'backups', `metadata-before-full-restore-${stamp}.json`);
  const indexBackup = path.join(cfg._paths.localDir, 'backups', `index-before-full-restore-${stamp}.json`);
  try { await fsp.copyFile(cfg._paths.metaFile, metaBackup); } catch (e) { /* 无文件 */ }
  try { await fsp.copyFile(cfg._paths.indexFile, indexBackup); } catch (e) { /* 无文件 */ }

  let renamed = false;
  try {
    if (await fsp.stat(cfg._paths.imageRoot).catch(() => null)) {
      await fsp.rename(cfg._paths.imageRoot, oldRoot);
      renamed = true;
    }
    await fsp.mkdir(cfg._paths.imageRoot, { recursive: true });
    job.phase = '复制快照图片';
    for (let i = 0; i < list.length; i += 1) {
      if (job.canceled) throw new Error('任务已取消');
      const f = list[i];
      const dst = path.join(cfg._paths.imageRoot, f.rel);
      await copyFilePreserve(f.abs, dst);
      const st = await fsp.stat(f.abs).catch(() => null);
      job.done += 1;
      if (st) job.bytes += st.size;
      job.detail = f.rel;
    }
    job.phase = '恢复元数据';
    try { await fsp.copyFile(path.join(dir, 'metadata.json'), cfg._paths.metaFile); } catch (e) { /* 快照无元数据 */ }
    try { await fsp.copyFile(path.join(dir, 'index.json'), cfg._paths.indexFile); } catch (e) { /* 快照无索引 */ }
    try { await fsp.copyFile(path.join(dir, 'attribution.json'), path.join(cfg._paths.imageRoot, 'attribution.json')); } catch (e) { /* 无公开标注 */ }
    await metadata.load(cfg);
    index = await dedup.loadIndex(cfg);
    scanCache.promise = null;
    scanCache.at = 0;
    await publishPublicAttribution().catch(() => null);
    finishJob(job);
    job.result = { path: dir, files: list.length, oldRoot: renamed ? oldRoot : '' };
  } catch (e) {
    // 回滚：删除新图库，恢复旧图库与元数据
    await fsp.rm(cfg._paths.imageRoot, { recursive: true, force: true }).catch(() => {});
    if (renamed) await fsp.rename(oldRoot, cfg._paths.imageRoot).catch(() => {});
    try { await fsp.copyFile(metaBackup, cfg._paths.metaFile); } catch (err) { /* 无备份 */ }
    try { await fsp.copyFile(indexBackup, cfg._paths.indexFile); } catch (err) { /* 无备份 */ }
    await metadata.load(cfg).catch(() => {});
    if (indexBackup) index = await dedup.loadIndex(cfg).catch(() => index);
    throw e;
  }
}

app.post('/api/maintenance/snapshot/restore', wrap(async (req, res) => {
  const body = req.body || {};
  const dir = path.resolve(String(body.path || '').trim());
  if (!/^LTY-snapshot-/.test(path.basename(dir))) return fail(res, 400, '不是有效的快照目录');
  let snap;
  try { snap = JSON.parse(await fsp.readFile(path.join(dir, 'snapshot.json'), 'utf8')); }
  catch (e) { return fail(res, 404, '快照清单不存在'); }

  if (body.mode !== 'full') {
    const metaSrc = path.join(dir, 'metadata.json');
    let parsed;
    try { parsed = JSON.parse(await fsp.readFile(metaSrc, 'utf8')); }
    catch (e) { return fail(res, 400, '快照里没有可用的 metadata.json'); }
    if (!parsed || !parsed.entries || typeof parsed.entries !== 'object') return fail(res, 400, '快照元数据格式不正确');
    const backupDir = path.join(cfg._paths.localDir, 'backups');
    await fsp.mkdir(backupDir, { recursive: true });
    const before = path.join(backupDir, `metadata-before-snapshot-restore-${snapshotStamp()}.json`);
    try { await fsp.copyFile(cfg._paths.metaFile, before); } catch (e) { /* 当前无元数据 */ }
    await fsp.copyFile(metaSrc, cfg._paths.metaFile);
    await metadata.load(cfg);
    try { await fsp.copyFile(path.join(dir, 'attribution.json'), path.join(cfg._paths.imageRoot, 'attribution.json')); } catch (e) { /* 无公开标注 */ }
    await publishPublicAttribution().catch(() => null);
    await history.record(cfg, 'maintenance', `从快照恢复元数据：${path.basename(dir)}`);
    return ok(res, { mode: 'metadata', entries: Object.keys(parsed.entries).length });
  }

  const job = createJob('恢复整库快照', 'restore');
  fullRestoreJob(job, dir).catch((e) => finishJob(job, e));
  ok(res, { jobId: job.id });
}));

/* ---------- 备份导出（浏览器下载 ZIP；目录结构兼容整库快照） ----------
 * 两步走：POST 校验上限并生成一次性任务 → GET 按任务 id 流式下载（浏览器原生进度）。
 * 元数据备份只含标注/设置/规则等小文件；完整备份额外带 index.json 与 images/**。
 * 解压后的 LTY-snapshot-export-… 目录可直接填到上方快照备份目录做校验/恢复。 */
const backupExportJobs = new Map(); // id → { entries, fileName, at }
const BACKUP_EXPORT_TTL_MS = 10 * 60 * 1000;

function pruneBackupExportJobs() {
  for (const [id, job] of backupExportJobs) {
    if (Date.now() - job.at > BACKUP_EXPORT_TTL_MS) backupExportJobs.delete(id);
  }
}

app.post('/api/maintenance/backup/export', wrap(async (req, res) => {
  await getIndex();
  const withImages = !!(req.body && req.body.images);
  let plan;
  try {
    plan = await backup.prepareBackup(cfg, index, { images: withImages });
  } catch (e) {
    return fail(res, 400, `准备备份失败：${e.message}`);
  }
  if (plan.entries.length > backup.MAX_ENTRIES) {
    return fail(res, 400, `备份文件数过多（${plan.entries.length}），超过单包 ${backup.MAX_ENTRIES} 个文件上限；请改用「创建完整快照」写入本机目录`);
  }
  if (plan.totalBytes > backup.MAX_BYTES) {
    return fail(res, 400, `备份体积过大（${storage.humanSize(plan.totalBytes)}），超过单包 ${storage.humanSize(backup.MAX_BYTES)} 上限；请改用「创建完整快照」写入本机目录`);
  }
  pruneBackupExportJobs();
  const id = crypto.randomBytes(8).toString('hex');
  backupExportJobs.set(id, { entries: plan.entries, fileName: plan.fileName, at: Date.now() });
  ok(res, {
    id,
    fileName: plan.fileName,
    rootName: plan.rootName,
    count: plan.fileCount,
    totalBytes: plan.totalBytes,
    images: plan.images,
    imageCount: plan.imageCount,
    imageFiles: plan.imageFiles,
    imageBytes: plan.imageBytes
  });
}));

app.get('/api/maintenance/backup/export', wrap(async (req, res) => {
  const id = String(req.query.id || '');
  const job = backupExportJobs.get(id);
  if (!job) return fail(res, 404, '导出任务不存在或已过期，请重新发起');
  backupExportJobs.delete(id);
  await zipstream.streamZip(res, job.entries, job.fileName);
}));

/* ---------- 自动规则（按目录/文件名/来源域名补标注） ---------- */

const rulesFile = path.join(cfg._paths.localDir, 'rules.json');
let rulesStore = [];
let rulesWriteChain = Promise.resolve();

function cleanRuleTags(v) {
  const arr = Array.isArray(v) ? v : String(v == null ? '' : v).split(/[,，;；|]/);
  return [...new Set(arr.map((s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim())
    .filter(Boolean))].slice(0, 30);
}

function normalizeRuleDir(v) {
  return String(v || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function normalizeRule(input) {
  const rule = input && typeof input === 'object' ? input : {};
  const match = {
    dir: normalizeRuleDir(rule.match && rule.match.dir),
    filename: String((rule.match && rule.match.filename) || '').trim().slice(0, 200),
    sourceHost: String((rule.match && rule.match.sourceHost) || '').trim().toLowerCase().slice(0, 120)
  };
  if (!match.dir && !match.filename && !match.sourceHost) throw new Error('至少填写一个匹配条件（目录 / 文件名 / 来源域名）');
  if (match.filename) {
    try { new RegExp(match.filename, 'i'); }
    catch (e) { throw new Error(`文件名正则不合法：${e.message}`); }
  }
  const apply = {
    tags: cleanRuleTags(rule.apply && rule.apply.tags),
    platform: String((rule.apply && rule.apply.platform) || '').trim().slice(0, 40),
    source: String((rule.apply && rule.apply.source) || '').trim().slice(0, 500),
    license: String((rule.apply && rule.apply.license) || '').trim().slice(0, 200),
    note: String((rule.apply && rule.apply.note) || '').trim().slice(0, 1000)
  };
  if (!apply.tags.length && !apply.platform && !apply.source && !apply.license && !apply.note) {
    throw new Error('至少填写一个动作（标签 / 平台 / 来源 / 许可 / 备注）');
  }
  return {
    id: /^r-[\w-]{1,80}$/.test(String(rule.id || '')) ? rule.id : `r-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: String(rule.name || '').trim().slice(0, 60) || '未命名规则',
    enabled: rule.enabled !== false,
    match,
    apply
  };
}

async function loadRules() {
  try {
    const raw = JSON.parse(await fsp.readFile(rulesFile, 'utf8'));
    const list = raw && Array.isArray(raw.rules) ? raw.rules : [];
    rulesStore = list.map((r) => normalizeRule(r)).slice(0, 100);
  } catch (e) {
    rulesStore = [];
  }
  return rulesStore;
}

function saveRules() {
  const json = JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), rules: rulesStore }, null, 2);
  rulesWriteChain = rulesWriteChain.then(async () => {
    await fsp.mkdir(path.dirname(rulesFile), { recursive: true });
    const tmp = `${rulesFile}.tmp`;
    await fsp.writeFile(tmp, json, 'utf8');
    await fsp.rename(tmp, rulesFile);
  }).catch((e) => console.error('[规则] 保存失败：', e.message));
  return rulesWriteChain;
}

function ruleMatches(rule, ctx) {
  const m = rule.match || {};
  if (m.dir) {
    const dir = m.dir.replace(/\/+$/, '');
    if (!(ctx.rel === dir || ctx.rel.startsWith(`${dir}/`))) return false;
  }
  if (m.filename) {
    try { if (!new RegExp(m.filename, 'i').test(ctx.name || '')) return false; }
    catch (e) { return false; }
  }
  if (m.sourceHost) {
    const hay = [ctx.platform, ctx.sourceUrl].filter(Boolean).join(' ').toLowerCase();
    if (!hay.includes(m.sourceHost)) return false;
  }
  return true;
}

function applyRulesToEntry(entry, ctx, rules) {
  const working = { ...entry };
  let matched = false;
  for (const rule of rules) {
    if (!rule.enabled || !ruleMatches(rule, ctx)) continue;
    matched = true;
    const a = rule.apply || {};
    const tags = [...new Set([
      ...(Array.isArray(working.tags) ? working.tags : []),
      ...(a.tags || [])
    ])].slice(0, 30);
    if (tags.length) working.tags = tags;
    for (const field of ['platform', 'source', 'license']) {
      if (!working[field] && a[field]) working[field] = a[field];
    }
    if (a.note && !String(working.note || '').includes(a.note)) {
      working.note = working.note ? `${working.note}\n${a.note}`.slice(0, 1000) : a.note;
    }
  }
  return matched ? working : null;
}

/** 把规则应用到一组目标；targets: [{rel, name, md5, platform?, sourceUrl?}] */
function applyRulesToTargets(targets, rules = rulesStore) {
  const active = (rules || []).filter((r) => r.enabled);
  if (!active.length || !targets.length) return 0;
  let updated = 0;
  for (const t of targets) {
    if (!t || !t.md5) continue;
    const entry = metadata.get(t.md5) || {};
    const working = applyRulesToEntry(entry, {
      rel: t.rel || entry.lastPath || '',
      name: t.name || path.basename(t.rel || ''),
      platform: entry.platform || t.platform || '',
      sourceUrl: entry.sourceUrl || t.sourceUrl || ''
    }, active);
    if (!working) continue;
    const patch = {};
    let diff = false;
    for (const field of metadata.FIELDS) {
      if (JSON.stringify(entry[field]) === JSON.stringify(working[field])) continue;
      patch[field] = field === 'tags' ? (working.tags || []) : (working[field] || '');
      diff = true;
    }
    if (!diff) continue;
    metadata.set(t.md5, patch, { lastPath: t.rel || entry.lastPath, source: 'rule' });
    updated += 1;
  }
  return updated;
}

app.get('/api/rules', wrap(async (req, res) => {
  ok(res, { rules: rulesStore });
}));

app.post('/api/rules/save', wrap(async (req, res) => {
  const list = Array.isArray((req.body || {}).rules) ? req.body.rules : null;
  if (!list) return fail(res, 400, '缺少 rules');
  if (list.length > 100) return fail(res, 400, '最多 100 条规则');
  try {
    rulesStore = list.map((r) => normalizeRule(r));
  } catch (e) {
    return fail(res, 400, e.message);
  }
  await saveRules();
  ok(res, { rules: rulesStore });
}));

app.post('/api/rules/test', wrap(async (req, res) => {
  await getIndex();
  let rule;
  try { rule = normalizeRule((req.body || {}).rule); }
  catch (e) { return fail(res, 400, e.message); }
  const sample = [];
  let matched = 0;
  for (const [rel, it] of Object.entries(index.items)) {
    if (!it || !it.md5) continue;
    const entry = metadata.get(it.md5) || {};
    const ctx = {
      rel, name: path.basename(rel),
      platform: entry.platform || '',
      sourceUrl: entry.sourceUrl || ''
    };
    if (!ruleMatches(rule, ctx)) continue;
    matched += 1;
    if (sample.length < 10) sample.push(rel);
  }
  ok(res, { matched, sample });
}));

app.post('/api/rules/apply', wrap(async (req, res) => {
  await getIndex();
  const id = String((req.body || {}).id || '').trim();
  const rules = id ? rulesStore.filter((r) => r.id === id) : rulesStore;
  if (!rules.length) return fail(res, 400, '没有可用的规则');
  const targets = Object.entries(index.items).map(([rel, it]) => ({
    rel, name: path.basename(rel), md5: it && it.md5
  }));
  const updated = applyRulesToTargets(targets, rules);
  if (updated) { await metadata.save(); schedulePublishPublic(); }
  await history.record(cfg, 'metadata', `应用自动规则：更新 ${updated} 张`);
  ok(res, { updated, total: targets.length, rules: rules.length });
}));

/* ---------- 本地自动化（每日颜色/查重/索引） ---------- */

const automationFile = path.join(cfg._paths.localDir, 'automation.json');
const automationSettings = {
  enabled: false, hour: 3,
  tasks: { index: true, colors: true, dedup: true },
  lastRunDay: '', lastRun: '', lastResult: null
};
let automationRunning = false;
let automationJobId = '';

function todayKey() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function loadAutomation() {
  try {
    const raw = JSON.parse(await fsp.readFile(automationFile, 'utf8'));
    if (raw && typeof raw === 'object') {
      if (typeof raw.enabled === 'boolean') automationSettings.enabled = raw.enabled;
      const hour = Number(raw.hour);
      if (Number.isFinite(hour)) automationSettings.hour = Math.max(0, Math.min(23, Math.round(hour)));
      if (raw.tasks && typeof raw.tasks === 'object') {
        for (const key of ['index', 'colors', 'dedup']) {
          if (typeof raw.tasks[key] === 'boolean') automationSettings.tasks[key] = raw.tasks[key];
        }
      }
      if (raw.lastRunDay) automationSettings.lastRunDay = String(raw.lastRunDay);
      if (raw.lastRun) automationSettings.lastRun = String(raw.lastRun);
      if (raw.lastResult) automationSettings.lastResult = raw.lastResult;
    }
  } catch (e) { /* 首次运行 */ }
}

function saveAutomation() {
  const json = JSON.stringify({
    enabled: automationSettings.enabled,
    hour: automationSettings.hour,
    tasks: automationSettings.tasks,
    lastRunDay: automationSettings.lastRunDay,
    lastRun: automationSettings.lastRun,
    lastResult: automationSettings.lastResult
  }, null, 2);
  return fsp.mkdir(path.dirname(automationFile), { recursive: true })
    .then(() => fsp.writeFile(automationFile, json, 'utf8'))
    .catch((e) => console.error('[自动化] 保存失败：', e.message));
}

async function runAutomation(job) {
  const tasks = automationSettings.tasks;
  if (tasks.index) {
    job.phase = '重建索引';
    scanCache.promise = null;
    scanCache.at = 0;
    await getIndex();
  } else {
    await getIndex();
  }

  let colorAdded = 0;
  if (tasks.colors) {
    job.phase = '补全颜色';
    const cache = await loadColorCache();
    const rels = Object.keys(index.items).filter((rel) => {
      if (storage.categoryOf(rel, cfg) === 'emoticon') return false;
      const it = index.items[rel] || {};
      const hit = cache[rel];
      return !(hit && hit.v === COLOR_ALGO_VERSION && hit.mtime === it.mtime &&
        hit.size === it.size && hit.color && hit.bucket);
    });
    job.total = rels.length;
    job.done = 0;
    let cursor = 0;
    let changed = false;
    const workers = Array.from({ length: Math.min(4, rels.length) }, async () => {
      for (;;) {
        const i = cursor++;
        if (i >= rels.length || job.canceled) return;
        const rel = rels[i];
        try {
          const result = await dominantColorOf(cfg, rel);
          const it = index.items[rel] || {};
          cache[rel] = {
            v: COLOR_ALGO_VERSION, mtime: it.mtime, size: it.size,
            color: result.color, bucket: result.bucket, sets: result.sets
          };
          changed = true;
          colorAdded += 1;
        } catch (e) { /* 单张失败跳过 */ }
        job.done += 1;
        job.detail = rel;
      }
    });
    await Promise.all(workers);
    if (changed) await saveColorCache();
  }

  let groupResult = null;
  if (tasks.dedup) {
    job.phase = '查重扫描';
    job.detail = '';
    const scan = await dedup.scanLibrary(cfg, { deep: false, withCrops: true });
    const merged = await dedup.reconcileScan(cfg, scan.items, index.items);
    index.items = merged.items;
    if (merged.changed) await dedup.saveIndex(cfg, index);
    const threshold = Number(cfg.dedup.hammingThreshold) || 5;
    const cropThreshold = Number(cfg.dedup.cropThreshold) || 5;
    const muted = await dedup.loadIgnoreSet(cfg);
    const groups = dedup.findDuplicateGroups(index, threshold, muted, { cfg, cropThreshold });
    groupResult = {
      scanned: Object.keys(index.items).length,
      exactGroups: groups.exactGroups.length,
      similarGroups: groups.similarGroups.length,
      exactImages: groups.exactGroups.reduce((n, g) => n + g.length, 0),
      similarImages: groups.similarGroups.reduce((n, g) => n + g.length, 0)
    };
  }

  automationSettings.lastRunDay = todayKey();
  automationSettings.lastRun = new Date().toISOString();
  automationSettings.lastResult = {
    at: automationSettings.lastRun,
    colorAdded,
    dedup: groupResult
  };
  await saveAutomation();
  job.result = { colorAdded, dedup: groupResult, lastRun: automationSettings.lastRun };
  finishJob(job);
}

async function checkAutomation() {
  if (!automationSettings.enabled || automationRunning) return;
  if (!automationSettings.tasks.index && !automationSettings.tasks.colors && !automationSettings.tasks.dedup) return;
  const now = new Date();
  if (now.getHours() < automationSettings.hour) return;
  if (automationSettings.lastRunDay === todayKey()) return;
  automationSettings.lastRunDay = todayKey();
  await saveAutomation();
  const job = createJob('每日自动任务', 'automation');
  automationRunning = true;
  automationJobId = job.id;
  runAutomation(job).catch((e) => finishJob(job, e)).finally(() => {
    automationRunning = false;
    automationJobId = '';
  });
}

app.get('/api/automation', wrap(async (req, res) => {
  ok(res, {
    ...automationSettings,
    running: automationRunning,
    jobId: automationJobId
  });
}));

app.post('/api/automation/save', wrap(async (req, res) => {
  const body = req.body || {};
  if (typeof body.enabled === 'boolean') automationSettings.enabled = body.enabled;
  const hour = Number(body.hour);
  if (Number.isFinite(hour)) automationSettings.hour = Math.max(0, Math.min(23, Math.round(hour)));
  if (body.tasks && typeof body.tasks === 'object') {
    for (const key of ['index', 'colors', 'dedup']) {
      if (typeof body.tasks[key] === 'boolean') automationSettings.tasks[key] = body.tasks[key];
    }
  }
  await saveAutomation();
  ok(res, { ...automationSettings });
}));

app.post('/api/automation/run', wrap(async (req, res) => {
  if (automationRunning && automationJobId) return ok(res, { jobId: automationJobId, already: true });
  const job = createJob('手动自动任务', 'automation');
  automationRunning = true;
  automationJobId = job.id;
  runAutomation(job).catch((e) => finishJob(job, e)).finally(() => {
    automationRunning = false;
    automationJobId = '';
  });
  ok(res, { jobId: job.id });
}));

setInterval(() => { checkAutomation().catch(() => {}); }, 60 * 1000);
setTimeout(() => { checkAutomation().catch(() => {}); }, 4000);

/* ---------- 图库维护中心 ---------- */

async function dirStats(dir) {
  let files = 0;
  let size = 0;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch (e) { return { files: 0, size: 0 }; }
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const st = await fsp.stat(path.join(dir, ent.name)).catch(() => null);
    if (!st) continue;
    files += 1;
    size += st.size;
  }
  return { files, size };
}

app.get('/api/maintenance/report', wrap(async (req, res) => {
  await getIndex();
  const trash = await storage.listTrash(cfg);
  const trashBatches = new Set(trash.map((t) => t.batchId));
  const thumbs = await dirStats(cfg._paths.thumbDir);
  const colorCache = await loadColorCache();
  const colorEntries = Object.values(colorCache);
  const colorV6 = colorEntries.filter((x) => x && x.v === COLOR_ALGO_VERSION).length;

  let publicFile = null;
  try {
    const file = path.join(cfg._paths.imageRoot, 'attribution.json');
    const raw = await fsp.readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    const st = await fsp.stat(file);
    publicFile = {
      count: parsed.count || Object.keys(parsed.images || {}).length,
      updatedAt: parsed.updatedAt || '',
      size: st.size
    };
  } catch (e) { /* 尚未生成 */ }

  ok(res, {
    images: Object.keys(index.items).length,
    trash: { batches: trashBatches.size, files: trash.length, size: trash.reduce((n, t) => n + (t.size || 0), 0) },
    thumbs,
    colors: { entries: colorEntries.length, current: colorV6, version: COLOR_ALGO_VERSION },
    metadata: { ...metadata.stats(index), coverage: metadata.coverage(index) },
    publicAttribution: publicFile,
    cacheDir: cfg._paths.cacheDir,
    trashDir: cfg._paths.trashDir
  });
}));

/* ---------- 全库健康体检（只读报告；重复扫描与链接体检由前端分别触发） ---------- */
app.get('/api/maintenance/health', wrap(async (req, res) => {
  await getIndex();
  const report = await health.buildReport(cfg, index);
  // Git 状态单独取，失败不影响其余体检项
  let git = null;
  if (cfg.git.enabled === false) {
    git = { enabled: false };
  } else {
    try {
      const st = await gitops.status(cfg);
      git = {
        enabled: true,
        ok: !!st.ok,
        error: st.error || '',
        count: Number(st.count) || 0,
        ahead: Number(st.ahead) || 0,
        behind: Number(st.behind) || 0,
        pendingPush: !!st.pendingPush,
        branch: st.branch || '',
        lastCommit: st.lastCommit || ''
      };
    } catch (e) {
      git = { enabled: true, ok: false, error: e.message };
    }
  }
  ok(res, { ...report, git });
}));

app.post('/api/maintenance/reindex', wrap(async (req, res) => {
  scanCache.promise = null;
  scanCache.at = 0;
  await getIndex();
  await history.record(cfg, 'maintenance', `重建图库索引：${Object.keys(index.items).length} 张`);
  ok(res, { images: Object.keys(index.items).length });
}));

app.post('/api/maintenance/clean-thumbs', wrap(async (req, res) => {
  const days = Number((req.body || {}).days);
  const retention = Number.isFinite(days) && days >= 0 ? days * 24 * 60 * 60 * 1000 : 30 * 24 * 60 * 60 * 1000;
  const removed = await storage.cleanThumbCache(cfg, retention);
  await history.record(cfg, 'maintenance', `清理缩略图缓存：${removed} 个文件`);
  ok(res, { removed, days: Math.round(retention / 86400000) });
}));

app.post('/api/maintenance/purge-trash', wrap(async (req, res) => {
  const list = await storage.listTrash(cfg);
  const batches = [...new Set(list.map((t) => t.batchId))];
  let removed = 0;
  for (const batchId of batches) {
    const r = await storage.purgeTrash(cfg, batchId).catch(() => null);
    if (r) removed += Number(r.removed) || 0;
  }
  await history.record(cfg, 'maintenance', `清空回收站：${batches.length} 个批次，${removed} 个文件`);
  ok(res, { batches: batches.length, removed });
}));

/** 某张图片的标注变更历史（rel 或 md5 二选一） */
app.get('/api/meta/history', wrap(async (req, res) => {
  await getIndex();
  const rel = normalizeRelInput(req.query.rel);
  const md5 = String(req.query.md5 || '').trim() ||
    (rel && index.items[rel] ? index.items[rel].md5 : '');
  if (!md5) return fail(res, 404, '图片不在索引中，请改用 md5 查询');
  const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
  const items = await metadata.historyOf(md5, limit);
  const entry = metadata.brief(md5);
  ok(res, { md5, rel: rel || entry.lastPath || '', items, current: entry });
}));

/** 恢复到某条历史（side=before|after；after 为空即删除） */
app.post('/api/meta/history/restore', wrap(async (req, res) => {
  await getIndex();
  const body = req.body || {};
  const rel = normalizeRelInput(body.rel);
  const md5 = String(body.md5 || '').trim() ||
    (rel && index.items[rel] ? index.items[rel].md5 : '');
  const id = String(body.id || '').trim();
  if (!md5 || !id) return fail(res, 400, '缺少 md5 或历史记录 id');
  const items = await metadata.historyOf(md5, 100000);
  const rec = items.find((r) => r.id === id);
  if (!rec) return fail(res, 404, '历史记录不存在（可能已被轮转）');
  const side = body.side === 'after' ? 'after' : 'before';
  const snapshot = side === 'after' ? rec.after : rec.before;
  const entry = metadata.replaceEntry(md5, snapshot, { op: 'restore', ts: rec.ts });
  await metadata.save();
  schedulePublishPublic();
  const lastPath = (entry && entry.lastPath) || (rec.before && rec.before.lastPath) || rel || '';
  await history.record(cfg, 'metadata', `恢复标注历史：${lastPath || md5.slice(0, 8)}`, { md5, id, side });
  ok(res, {
    md5, rel: lastPath, side,
    item: entry ? { rel: lastPath, md5, ...metadata.brief(md5) } : null
  });
}));

/** 最近被删除/清空的标注 */
app.get('/api/meta/history/deleted', wrap(async (req, res) => {
  const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 30));
  const items = (await metadata.deletedEntries(limit)).map((r) => ({
    id: r.id, ts: r.ts, md5: r.md5,
    rel: (r.before && r.before.lastPath) || '',
    before: r.before
  }));
  ok(res, { items });
}));

/** 从备份恢复元数据（恢复前会自动生成 before-restore 快照） */
app.post('/api/meta/restore', wrap(async (req, res) => {
  const name = String((req.body || {}).name || '');
  if (!name) return fail(res, 400, '缺少备份文件名');
  let out;
  try {
    out = await metadata.restoreBackup(name);
  } catch (e) {
    return fail(res, 400, e.message || '恢复失败');
  }
  await getIndex();
  const pub = await publishPublicAttribution().catch(() => null);
  await history.record(cfg, 'metadata', `恢复元数据备份 ${name}（${out.entries} 条）`);
  ok(res, { ...out, publicAttribution: pub ? pub.count : null, coverage: metadata.coverage(index) });
}));

// 批量分析图片主色调：前端做颜色筛选时按批调用，结果按文件版本缓存
app.post('/api/colors', wrap(async (req, res) => {
  const raw = req.body && req.body.rels;
  if (!Array.isArray(raw)) return fail(res, 400, '缺少图片列表');
  const rels = [...new Set(raw.map((v) => String(v || '')).filter(Boolean))];
  if (!rels.length) return fail(res, 400, '缺少图片列表');
  if (rels.length > 500) return fail(res, 400, '一次最多分析 500 张图片');

  await getIndex();
  const cache = await loadColorCache();
  // 表情包不参与颜色分类：GIF/透明背景的颜色不可靠，直接跳过（不返回 color/bucket）
  const emoticonRoot = String((cfg.classify && cfg.classify.emoticonDir) || 'emoticon')
    .replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const colors = {};
  const buckets = {};
  const sets = {};
  const failed = {};
  let analyzed = 0;
  let cached = 0;
  let changed = false;

  let cursor = 0;
  const workers = Array.from({ length: Math.min(6, rels.length) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= rels.length) return;
      const rel = rels[i];
      if (emoticonRoot && (rel === emoticonRoot || rel.startsWith(`${emoticonRoot}/`))) continue;
      const it = index.items[rel];
      if (!it) { failed[rel] = '图片不在索引中'; continue; }
      const hit = cache[rel];
      if (hit && hit.v === COLOR_ALGO_VERSION && hit.mtime === it.mtime && hit.size === it.size &&
          hit.color && hit.bucket && Array.isArray(hit.sets) && hit.sets.length) {
        colors[rel] = hit.color;
        buckets[rel] = hit.bucket;
        sets[rel] = hit.sets;
        cached += 1;
        continue;
      }
      try {
        const result = await dominantColorOf(cfg, rel);
        cache[rel] = {
          v: COLOR_ALGO_VERSION, mtime: it.mtime, size: it.size,
          color: result.color, bucket: result.bucket, sets: result.sets
        };
        colors[rel] = result.color;
        buckets[rel] = result.bucket;
        sets[rel] = result.sets;
        analyzed += 1;
        changed = true;
      } catch (e) {
        failed[rel] = e.message || '颜色分析失败';
      }
    }
  });
  await Promise.all(workers);
  if (changed) await saveColorCache();
  ok(res, { colors, buckets, sets, failed, analyzed, cached });
}));

app.get('/api/stats', wrap(async (req, res) => {
  // 与 /api/images 共用同一份扫描结果（TTL 内合并），避免重复扫库
  await getIndex();
  const stats = storage.buildStats(index, cfg);
  // 磁盘剩余空间（图库所在卷）。statfs 不可用的环境（旧 Node/平台限制）返回 null，前端自动隐藏
  let disk = null;
  try {
    if (typeof fsp.statfs === 'function') {
      const s = await fsp.statfs(cfg._paths.imageRoot);
      disk = { free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) };
    }
  } catch (e) { /* 降级为本功能缺席，不影响统计主体 */ }
  ok(res, { ...stats, disk });
}));

// 缩略图（动态生成 + 落盘缓存）
app.get('/api/thumb', wrap(async (req, res) => {
  const abs = requireSafePath(req, res);
  if (!abs) return;
  const rel = path.relative(cfg._paths.imageRoot, abs).replace(/\\/g, '/');
  const width = Math.max(64, Math.min(2400, parseInt(req.query.w, 10) || 360));
  try {
    const buf = await storage.makeThumbnail(cfg, rel, width);
    res.set('Content-Type', 'image/webp');
    // private：响应可能随身携带鉴权 Cookie，只允许本浏览器缓存，不允许中间代理共用
    res.set('Cache-Control', 'private, max-age=86400'); // 缓存键含 mtime，图片更新自动失效
    res.send(buf);
  } catch (e) {
    fail(res, 404, `无法生成缩略图：${e.message}`);
  }
}));

// 原图预览（浏览器内查看大图）
app.get('/api/raw', wrap(async (req, res) => {
  const abs = requireSafePath(req, res);
  if (!abs) return;
  res.sendFile(abs);
}));

/* ---------- 重复图片检测 ---------- */

/**
 * 查重结果缓存。findDuplicateGroups 是 O(n²) 的重计算（当前千张图库约十几秒），
 * 而用户经常连续点几次扫描。这里以"索引全部条目的 rel/mtime/size/指纹 + 阈值 +
 * 忽略集合"为 key：图库、阈值、忽略项任一变化都会换 key，缓存自然失效。
 * 只缓存最后一次结果，内存开销可控；进程重启后自动清空。
 */
let dupScanCache = { key: '', data: null };

function dupScanCacheKey(index, cfg, muted) {
  const parts = [];
  // 排序保证 key 与对象键顺序无关
  for (const rel of Object.keys(index.items).sort()) {
    const it = index.items[rel] || {};
    parts.push(`${rel}|${it.mtime || 0}|${it.size || 0}|${it.w || 0}|${it.h || 0}|${it.md5 || ''}|${it.dhash || ''}|${it.cropVersion || 0}`);
  }
  parts.push(
    `t=${cfg.dedup.hammingThreshold}|c=${cfg.dedup.cropThreshold}|cv=${dedup.CROP_VERSION}` +
    `|k=${dedup.keepPriorityOf(cfg).join(',')}|a=${cfg.classify.avatarRatioMax}` +
    `|wd=${cfg.classify.wallpaperDir}|ed=${cfg.classify.emoticonDir}`
  );
  parts.push(`m=${[...muted].sort().join('||')}`);
  return crypto.createHash('sha1').update(parts.join('\n')).digest('hex');
}

/** 查重组装饰：附带缩略图信息 + 方向 + 默认保留标记，前端直接渲染 */
function decorateDupGroup(group, cropThreshold) {
  // 内部条目保留裁切指纹/缩略图，用于判断谁是被截取的图；响应中不下发这些大字段
  const internal = group.map((rel) => ({ rel, ...(index.items[rel] || {}) }));
  const items = internal.map((it) => ({
    rel: it.rel, name: path.basename(it.rel), w: it.w || 0, h: it.h || 0,
    size: it.size || 0, sizeText: storage.humanSize(it.size), mtime: it.mtime || 0,
    orientation: dedup.orientationOfItem({ rel: it.rel, w: it.w, h: it.h }, cfg),
    crossOrientation: false,
    cropGroup: false,
    isCrop: false,
    keepReason: 'rule',
    keeper: false
  }));
  // 组内出现横/方/竖不同方向 → 可能来自"整图 + 局部裁切"识别
  const orientations = new Set(items.map((it) => it.orientation).filter(Boolean));
  const cross = orientations.size > 1;
  for (const it of items) it.crossOrientation = cross;

  // 跨方向裁切组：智能识别完整原图，保留原图、去除被截取的图；
  // 非裁切组仍按方向规则（横 > 方 > 竖）选保留项。
  const cropInfo = dedup.pickCropKeeper(internal, cfg, cropThreshold);
  const keep = cropInfo ? { rel: cropInfo.keepRel } : dedup.pickKeep(items, cfg);
  const cropSet = new Set(cropInfo ? cropInfo.cropRels : []);
  for (const it of items) {
    it.keeper = it.rel === keep.rel;
    it.cropGroup = !!cropInfo;
    it.isCrop = cropSet.has(it.rel);
    it.keepReason = cropInfo ? 'crop' : 'rule';
  }
  return items;
}

app.post('/api/duplicates/scan', wrap(async (req, res) => {
  const deep = !!(req.body && req.body.deep);
  // deep=true 时补齐缺失的整图指纹；withCrops 确保壁纸拥有局部裁切指纹（首次会慢一些）
  const scan = await dedup.scanLibrary(cfg, {
    deep: deep || Object.values(index.items).every((i) => !i.dhash),
    withCrops: true
  });
  // 与内存索引对账：查重扫描可能持续几十秒，期间上传的新图/删除的文件
  // 不能被扫描开始时的旧快照覆盖（否则新图会在索引里暂时消失）。
  const merged = await dedup.reconcileScan(cfg, scan.items, index.items);
  index.items = merged.items;
  if (merged.changed) await dedup.saveIndex(cfg, index);
  const threshold = Number(cfg.dedup.hammingThreshold) || 5;
  const cropThreshold = Number(cfg.dedup.cropThreshold) || 5;
  // 手动忽略：用户确认"看着像但不是重复"的图片，相似归组时彻底跳过
  const muted = await dedup.loadIgnoreSet(cfg);
  // 图库/阈值/忽略集合都没变时直接复用上次分组结果，避免重复十几秒的重计算
  const cacheKey = dupScanCacheKey(index, cfg, muted);
  if (dupScanCache.key === cacheKey && dupScanCache.data) {
    return ok(res, dupScanCache.data);
  }
  const groups = await dedup.findDuplicateGroupsAsync(index, threshold, muted, {
    cfg,
    cropThreshold,
    cacheFile: cfg._paths.dedupPairsFile,
    concurrency: Number(cfg.dedup.scanConcurrency) || undefined,
    onWorkerError: (e) => logError('dedupWorker', e)
  });
  // 扫描期间可能发生的上传/删除：结果按当前索引再过滤一次，避免返回已删除的图
  const live = new Set(Object.keys(index.items));
  const prune = (list) => list
    .map((g) => g.filter((rel) => live.has(rel)))
    .filter((g) => g.length > 1);
  const data = {
    exactGroups: prune(groups.exactGroups).map((g) => decorateDupGroup(g, cropThreshold)),
    similarGroups: prune(groups.similarGroups).map((g) => decorateDupGroup(g, cropThreshold)),
    keepPriority: dedup.keepPriorityOf(cfg),
    cropThreshold,
    scanned: live.size,
    ignoredPairs: muted.size
  };
  dupScanCache = { key: cacheKey, data };
  ok(res, data);
}));

/* ---------- 单张图片查重（只刷新这一张的指纹，其余复用索引） ---------- */
app.post('/api/duplicates/scan-one', wrap(async (req, res) => {
  const rel = normalizeRelInput(req.body && req.body.rel);
  if (!rel) return fail(res, 400, '缺少图片路径');
  await getIndex();
  const cached = index.items[rel];
  if (!cached) return fail(res, 404, '图片不在图库索引中');
  let fresh;
  try {
    fresh = await dedup.refreshItem(cfg, rel, cached, { needCrops: true });
  } catch (e) {
    return fail(res, 404, `无法读取图片：${e.message}`);
  }
  const changed = cached.mtime !== fresh.mtime || cached.size !== fresh.size ||
    cached.md5 !== fresh.md5 || cached.dhash !== fresh.dhash || cached.cropVersion !== fresh.cropVersion;
  index.items[rel] = fresh;
  if (changed) await dedup.saveIndex(cfg, index);

  const threshold = Number(cfg.dedup.hammingThreshold) || 5;
  const cropThreshold = Number(cfg.dedup.cropThreshold) || 5;
  // 手动忽略过的图片不再参与提示
  const muted = await dedup.loadIgnoreSet(cfg);
  const cmp = dedup.compareAgainstLibrary(index, fresh.md5, fresh.dhash, threshold, {
    cfg, cropThreshold, item: { rel, ...fresh }
  });
  const others = (list) => [...new Set(list)].filter((r) => r && r !== rel && !muted.has(r));
  const exactRels = others(cmp.exact);
  const similarRels = others(cmp.similar.map((x) => x.rel));

  ok(res, {
    exactGroups: exactRels.length ? [decorateDupGroup([rel, ...exactRels], cropThreshold)] : [],
    similarGroups: similarRels.length ? [decorateDupGroup([rel, ...similarRels], cropThreshold)] : [],
    keepPriority: dedup.keepPriorityOf(cfg),
    cropThreshold,
    scanned: Object.keys(index.items).length,
    target: rel,
    ignoredPairs: muted.size
  });
}));

/* ---------- 库内找相似：从一张图出发，查全库相似 / 同系列图片 ---------- */

/** 把库内路径补全为相似结果渲染所需的图片信息（/api/similar 与外部反查共用） */
function enrichSimilarLibraryItem(item) {
  const it = index.items[item.rel] || {};
  return {
    ...item,
    name: path.basename(item.rel),
    w: Number(it.w) || 0,
    h: Number(it.h) || 0,
    size: Number(it.size) || 0,
    sizeText: storage.humanSize(it.size),
    mtime: Number(it.mtime) || 0,
    category: storage.categoryOf(item.rel, cfg),
    orientation: dedup.orientationOfItem({ rel: item.rel, ...it }, cfg)
  };
}

function normalizeSimilarThreshold(raw) {
  const n = Number(raw);
  return Number.isFinite(n)
    ? Math.max(1, Math.min(24, Math.round(n)))
    : (Number(cfg.dedup.hammingThreshold) || 5);
}

app.post('/api/similar', wrap(async (req, res) => {
  await getIndex();
  const rel = normalizeRelInput(req.body && req.body.rel);
  if (!rel) return fail(res, 400, '缺少图片路径');
  if (!safeJoinImage(cfg, rel)) return fail(res, 400, '非法路径');
  const cached = index.items[rel];
  if (!cached) return fail(res, 404, '图片不在图库索引中');

  // 只刷新目标这一张的指纹（复用查重缓存），不做全库重扫
  let fresh;
  try {
    fresh = await dedup.refreshItem(cfg, rel, cached, { needCrops: true });
  } catch (e) {
    return fail(res, 404, `无法读取图片：${e.message}`);
  }
  const changed = cached.mtime !== fresh.mtime || cached.size !== fresh.size ||
    cached.md5 !== fresh.md5 || cached.dhash !== fresh.dhash ||
    cached.cropVersion !== fresh.cropVersion;
  if (changed) {
    dedup.setIndexItem(index, rel, fresh);
    await dedup.saveIndex(cfg, index);
  }

  // 相似阈值：前端可选严格/标准/宽松，限定在安全范围；缺省沿用查重设置
  const threshold = normalizeSimilarThreshold(req.body && req.body.threshold);
  const cropThreshold = Number(cfg.dedup.cropThreshold) || 5;

  // 复用查重同一套判定（整图 dHash / 局部裁切 / NCC / 同图异字），放宽返回条数
  const cmp = dedup.compareAgainstLibrary(index, fresh.md5, fresh.dhash, threshold, {
    cfg, cropThreshold, item: fresh, limit: 60
  });

  const exact = (cmp.exact || [])
    .filter((r) => r && r !== rel)
    .map((r) => enrichSimilarLibraryItem({ rel: r, match: 'exact', via: 'md5', distance: 0, score: 1 }));
  const similar = (cmp.similar || [])
    .filter((x) => x && x.rel && x.rel !== rel)
    .map((x) => enrichSimilarLibraryItem({ ...x, match: 'similar' }));

  ok(res, {
    target: {
      rel,
      name: path.basename(rel),
      w: Number(fresh.w) || Number(cached.w) || 0,
      h: Number(fresh.h) || Number(cached.h) || 0,
      size: Number(fresh.size) || Number(cached.size) || 0,
      sizeText: storage.humanSize(Number(fresh.size) || Number(cached.size)),
      md5: fresh.md5 || '',
      mtime: Number(fresh.mtime) || Number(cached.mtime) || 0,
      category: storage.categoryOf(rel, cfg)
    },
    threshold,
    cropThreshold,
    exact,
    similar,
    total: exact.length + similar.length
  });
}));

/* ---------- 任意图片反查库内：拖入 / 粘贴 / URL 图片，查库内是否已有重复或相似 ---------- */

/**
 * 计算一张外部查询图的指纹并在全库比对。
 * 复用查重同一套引擎（MD5 完全重复 / dHash / 局部裁切 / NCC / 同图异字），
 * ignoreScope=true 允许跨全部分类与表情包主题比对（外部图片没有目录归属）。
 */
async function queryLibraryByBuffer(buffer, thresholdRaw, name = 'query-image', size = 0) {
  if (!buffer || !buffer.length) { const e = new Error('查询图片内容为空'); e.status = 400; throw e; }
  let meta;
  try {
    meta = await sharp(buffer, { limitInputPixels: false }).metadata();
  } catch (e) {
    const err = new Error('无法识别为图片（仅支持常见静态/动图格式）');
    err.status = 400;
    throw err;
  }
  let w = Number(meta.width) || 0;
  let h = Number(meta.height) || 0;
  if (meta.orientation >= 5 && meta.orientation <= 8) [w, h] = [h, w];
  const md5 = dedup.md5Of(buffer);
  const dhash = await dedup.dhashOf(buffer).catch(() => '');
  if (!md5 || !dhash) { const e = new Error('无法计算图片指纹'); e.status = 400; throw e; }
  // 壁纸类查询图补局部裁切指纹：跨方向/二次裁切也能被识别
  let cropData = null;
  try { cropData = await dedup.cropHashesOf(buffer, cfg); } catch (e) { /* 个别格式裁切指纹失败不阻断 dHash 比对 */ }
  await getIndex();
  const threshold = normalizeSimilarThreshold(thresholdRaw);
  const cropThreshold = Number(cfg.dedup.cropThreshold) || 5;
  // 伪路径放在壁纸目录下：让裁切/NCC 通道识别为壁纸；ignoreScope 跳过表情包目录作用域限制
  const pseudoRel = `${cfg.classify.wallpaperDir}/heng/__query__`;
  const item = {
    rel: pseudoRel, md5, dhash, w, h,
    chash: cropData && cropData.chash,
    crops: cropData && cropData.crops,
    cropVersion: cropData && cropData.cropVersion,
    thumb: cropData && cropData.thumb,
    rowProf: cropData && cropData.rowProf,
    colProf: cropData && cropData.colProf
  };
  const cmp = dedup.compareAgainstLibrary(index, md5, dhash, threshold, {
    cfg, cropThreshold, item, limit: 60, ignoreScope: true
  });
  const exact = (cmp.exact || [])
    .filter(Boolean)
    .map((r) => enrichSimilarLibraryItem({ rel: r, match: 'exact', via: 'md5', distance: 0, score: 1 }));
  const similar = (cmp.similar || [])
    .filter((x) => x && x.rel)
    .map((x) => enrichSimilarLibraryItem({ ...x, match: 'similar' }));
  return {
    target: {
      name: String(name || 'query-image').slice(0, 200),
      w, h,
      size: Number(size) || buffer.length,
      sizeText: storage.humanSize(Number(size) || buffer.length),
      md5,
      format: String(meta.format || '').toLowerCase()
    },
    threshold,
    cropThreshold,
    exact,
    similar,
    total: exact.length + similar.length,
    scanned: Object.keys(index.items).length
  };
}

// 单文件上传中间件：字段名固定为 file，阈值等参数走表单字段 threshold
const queryMiddleware = multer({
  storage: uploadDiskStorage,
  limits: { files: 1, fileSize: uploadLimits.fileSize }
}).single('file');

function queryFileHandler(req, res) {
  return new Promise((resolve, reject) => {
    queryMiddleware(req, res, (err) => {
      if (err) {
        const msg = /LIMIT_FILE_SIZE/.test(err.code || '') ? `单个文件不能超过 ${cfg.upload.maxFileMB} MB`
          : err.message;
        fail(res, 400, msg);
        return resolve();
      }
      handleQueryFile(req, res).then(resolve, reject);
    });
  });
}

async function handleQueryFile(req, res) {
  const tmpPath = req.file && req.file.path;
  try {
    if (!req.file) return fail(res, 400, '未收到要反查的图片文件');
    const buffer = await fsp.readFile(tmpPath);
    const rawName = String((req.body && req.body.name) || req.file.originalname || 'query-image').slice(0, 200);
    const out = await queryLibraryByBuffer(buffer, req.body && req.body.threshold, rawName, buffer.length);
    ok(res, out);
  } catch (e) {
    return fail(res, e.status || 400, e.message || '反查失败');
  } finally {
    if (tmpPath) await fsp.unlink(tmpPath).catch(() => {});
  }
}

app.post('/api/similar/query', wrap(queryFileHandler));

// URL 图片反查：服务端下载后按同样方式指纹比对（限制为 http/https 且拒绝内网地址）
app.post('/api/similar/query-url', wrap(async (req, res) => {
  const raw = String((req.body && req.body.url) || '').trim();
  let u;
  try { u = new URL(raw); } catch (e) { return fail(res, 400, 'URL 格式不正确'); }
  if (!['http:', 'https:'].includes(u.protocol)) return fail(res, 400, '仅支持 http/https URL');
  if (isPrivateHost(u.hostname)) return fail(res, 400, '不允许查询本机或内网地址');

  const maxBytes = (Number(cfg.upload.maxFileMB) || 60) * 1024 * 1024;
  let response;
  try {
    response = await fetch(u, {
      signal: AbortSignal.timeout(60000),
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
        'Accept': 'image/*,*/*;q=0.8'
      }
    });
  } catch (e) {
    return fail(res, 502, `下载失败：${e.message}`);
  }
  if (!response.ok) return fail(res, 502, `下载失败（HTTP ${response.status}）`);
  const ctype = String(response.headers.get('content-type') || '').toLowerCase();
  // 明确是网页/文本时直接拒绝，省得下载一整页 HTML 再识别失败
  if (ctype && !ctype.startsWith('image/') && /^(text\/|application\/(json|xml|xhtml))/.test(ctype)) {
    return fail(res, 415, '该地址返回的不是图片');
  }
  const len = Number(response.headers.get('content-length') || 0);
  if (len > maxBytes) return fail(res, 413, `文件超过 ${cfg.upload.maxFileMB} MB`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) return fail(res, 400, '下载内容为空');
  if (buffer.length > maxBytes) return fail(res, 413, `文件超过 ${cfg.upload.maxFileMB} MB`);

  let base = 'url-image';
  try { base = decodeURIComponent(path.basename(u.pathname)) || base; } catch (e) { /* 保留默认名 */ }
  try {
    const out = await queryLibraryByBuffer(buffer, req.body && req.body.threshold, base, buffer.length);
    ok(res, out);
  } catch (e) {
    return fail(res, e.status || 400, e.message || '反查失败');
  }
}));

/* ---------- 查重手动忽略 ---------- */

// 查看全部被忽略的图片（取消忽略管理界面用）
app.get('/api/duplicates/ignored', wrap(async (req, res) => {
  const muted = await dedup.loadIgnoreSet(cfg);
  const items = [...muted].map((rel) => {
    const it = index.items[rel] || {};
    return {
      rel, name: path.basename(rel), w: it.w || 0, h: it.h || 0,
      size: it.size || 0, mtime: it.mtime || 0, sizeText: storage.humanSize(it.size)
    };
  });
  ok(res, { items });
}));

// 新增忽略：整组图片全部静音（按图忽略，之后相似归组彻底跳过这些图）
app.post('/api/duplicates/ignore', wrap(async (req, res) => {
  const { paths } = req.body || {};
  if (!Array.isArray(paths) || paths.length === 0) return fail(res, 400, '未指定图片');
  ok(res, await dedup.addIgnorePairs(cfg, index, paths));
}));

// 取消忽略（按图片路径），恢复参与相似归组
app.post('/api/duplicates/unignore', wrap(async (req, res) => {
  const { keys } = req.body || {};
  if (!Array.isArray(keys) || keys.length === 0) return fail(res, 400, '未指定要取消的忽略项');
  ok(res, await dedup.removeIgnorePairs(cfg, keys));
}));

/* ---------- 批量格式转换 ---------- */

app.post('/api/convert', wrap(async (req, res) => {
  const { paths, target, quality, replaceOriginal, allowAnimatedLoss, linkType } = req.body || {};
  if (!Array.isArray(paths) || paths.length === 0) return fail(res, 400, '未指定要转换的图片');
  if (!converter.TARGETS[target] || target === 'keep') return fail(res, 400, '无效的目标格式');
  const chosenLinkType = linkType || cfg.linkFormat;
  const results = [];
  let metaCopied = 0;
  for (const rel of paths) {
    const abs = safeJoinImage(cfg, rel);
    if (!abs) { results.push({ rel, ok: false, error: '非法路径' }); continue; }
    const oldMd5 = (index.items[rel] || {}).md5 || '';
    try {
      const input = await fsp.readFile(abs);
      const processed = await converter.processImage(input, {
        target, quality, stripMeta: true, allowAnimatedLoss: !!allowAnimatedLoss,
        sourceName: rel // heif 容器歧义（avif vs heic）时的扩展名兜底
      });
      // 动图保护：格式未变时不落盘、不动原图，只回报跳过原因
      if (processed.skipped) {
        results.push({
          rel, ok: true, skipped: true, converted: false,
          notice: processed.notice || '已跳过',
          url: safeLink(rel, chosenLinkType)
        });
        continue;
      }
      // 与上传共用编号互斥锁：扫描最大编号 → 原子落盘，避免与并发上传撞号
      const { newRel, st } = await withProcessLock(async () => {
        const cat = storage.categoryOf(rel, cfg);
        const relDir = cat === 'emoticon'
          ? `${cfg.classify.emoticonDir}/${path.basename(path.dirname(rel))}` // 表情包保持原主题目录
          : classify.categoryDir(cat, '', cfg);
        const dirAbs = path.join(cfg._paths.imageRoot, relDir.replace(/\//g, path.sep));
        const padding = cat === 'emoticon' ? cfg.naming.emoticonPadding : cfg.naming.padding;
        const maxNo = await classify.scanMaxNumber(dirAbs, cfg.naming.allowedExt);
        const allocated = await classify.allocatePath(dirAbs, maxNo, padding, processed.ext, cfg);
        const tmpTarget = allocated.absPath + '.tmp';
        await fsp.writeFile(tmpTarget, processed.buffer);
        await fsp.rename(tmpTarget, allocated.absPath);
        return { newRel: `${relDir}/${allocated.fileName}`, st: await fsp.stat(allocated.absPath) };
      });
      const md5 = dedup.md5Of(processed.buffer);
      // 转换改变字节，把旧内容的作者/出处迁移到新内容（保留旧条目，避免误伤同内容副本）
      if (metadata.copy(oldMd5, md5)) metaCopied += 1;
      // 壁纸类补充局部裁切指纹，转换后的新文件同样参与跨方向裁切匹配；
      // dHash 与裁切指纹互不依赖，并行解码缩短转换单张的墙钟时间
      const newCat = storage.categoryOf(newRel, cfg);
      const [dhash, cropData] = await Promise.all([
        dedup.dhashOf(processed.buffer).catch(() => ''),
        ['heng', 'shu', 'avatar'].includes(newCat)
          ? dedup.cropHashesOf(processed.buffer, cfg).catch(() => null)
          : Promise.resolve(null)
      ]);
      dedup.setIndexItem(index, newRel, {
        mtime: st.mtimeMs, size: st.size, w: processed.width, h: processed.height, md5, dhash,
        chash: cropData && cropData.chash,
        crops: cropData && cropData.crops,
        cropVersion: cropData && cropData.cropVersion,
        thumb: cropData && cropData.thumb,
        rowProf: cropData && cropData.rowProf,
        colProf: cropData && cropData.colProf
      });

      // 替换原图：原文件移入回收站（可恢复），并从索引移除；记录批次供历史一键撤销
      let trashed = false;
      let trashBatchId = '';
      let trashFlat = '';
      if (replaceOriginal) {
        dedup.deleteIndexItem(index, rel);
        const trashRes = await storage.moveToTrash(cfg, [rel]);
        const movedEntry = (trashRes.moved || []).find((m) => !m.error);
        if (!movedEntry) throw new Error('原图移入回收站失败，未执行替换');
        trashed = true;
        trashBatchId = trashRes.batchId;
        trashFlat = movedEntry.flat;
      }
      results.push({
        rel, ok: true, newRel, converted: processed.converted,
        notice: processed.notice || '', trashed, oldMd5, newMd5: md5,
        ...(trashed ? { trashBatchId, trashFlat } : {}),
        url: safeLink(newRel, chosenLinkType)
      });
    } catch (e) {
      results.push({ rel, ok: false, error: e.message }); // 单文件失败不阻断批次
    }
  }
  // 批末一次性持久化索引（仅当本批确有成功转换时），避免逐张写盘
  if (results.some((r) => r.ok)) await dedup.saveIndex(cfg, index);
  if (metaCopied > 0) { await metadata.save(); schedulePublishPublic(); }
  const convOk = results.filter((r) => r.ok && !r.skipped).length;
  const undoItems = results
    .filter((r) => r.ok && !r.skipped && r.newRel)
    .map((r) => ({
      rel: r.rel, newRel: r.newRel, trashed: !!r.trashed,
      ...(r.trashed ? { trashBatchId: r.trashBatchId, trashFlat: r.trashFlat } : {})
    }));
  await history.record(cfg, 'convert',
    `批量转换 ${convOk} 张为 ${target.toUpperCase()}${replaceOriginal ? '（原图已入回收站）' : ''}`,
    {
      target, ok: convOk, skipped: results.filter((r) => r.skipped).length, failed: results.filter((r) => !r.ok).length,
      ...(undoItems.length ? { undo: { kind: 'convert', replaceOriginal: !!replaceOriginal, items: undoItems } } : {})
    });
  ok(res, { results });
}));

/* ---------- 图片原位替换（保持路径/编号/链接不变，旧图可回滚） ---------- */

// 单文件上传中间件：字段名固定为 file，其余参数走表单字段（rel）
const replaceMiddleware = multer({
  storage: uploadDiskStorage,
  limits: { files: 1, fileSize: uploadLimits.fileSize }
}).single('file');

function replaceHandler(req, res) {
  return new Promise((resolve, reject) => {
    replaceMiddleware(req, res, (err) => {
      if (err) {
        const msg = /LIMIT_FILE_SIZE/.test(err.code || '') ? `单个文件不能超过 ${cfg.upload.maxFileMB} MB`
          : err.message;
        fail(res, 400, msg);
        return resolve();
      }
      handleReplace(req, res).then(resolve, reject);
    });
  });
}

async function handleReplace(req, res) {
  const tmpPath = req.file && req.file.path;
  try {
    if (!req.file) return fail(res, 400, '未收到要替换的图片文件');
    await getIndex();
    const rel = normalizeRelInput(req.body && req.body.rel);
    if (!rel) return fail(res, 400, '缺少要替换的图片路径');
    if (!safeJoinImage(cfg, rel)) return fail(res, 400, '非法路径');
    if (!index.items[rel]) return fail(res, 404, '图片不在图库索引中');

    const buf = await fsp.readFile(tmpPath);
    const quality = Number(req.body && req.body.quality) || cfg.upload.quality;
    // 与上传/转换共用处理锁：避免替换写盘期间与索引持久化交错
    const result = await withProcessLock(async () => {
      const r = await replace.replaceImage(cfg, index, rel, buf, { quality });
      await dedup.saveIndex(cfg, index);
      return r;
    });
    if (result.metaCopied) {
      await metadata.save();
      schedulePublishPublic();
    }
    await history.record(cfg, 'replace',
      `替换图片：${rel}（${storage.humanSize(result.oldSize)} → ${storage.humanSize(result.newSize)}）`,
      { rel, backupId: result.backupId });
    let url = '';
    try { url = links.buildLink(cfg, rel, cfg.linkFormat); } catch (e) { /* 链接生成失败不影响替换结果 */ }
    ok(res, { ...result, url });
  } finally {
    // 暂存文件无论成败都要清理，避免 manager/.cache/tmp 残留
    if (tmpPath) await fsp.unlink(tmpPath).catch(() => {});
  }
}

app.post('/api/replace', wrap(replaceHandler));

/** 回滚到指定替换记录（省略 id 时回滚最近一次） */
app.post('/api/replace/rollback', wrap(async (req, res) => {
  await getIndex();
  const rel = normalizeRelInput(req.body && req.body.rel);
  if (!rel) return fail(res, 400, '缺少图片路径');
  if (!safeJoinImage(cfg, rel)) return fail(res, 400, '非法路径');
  const id = String((req.body && req.body.id) || '');
  const result = await withProcessLock(async () => {
    const r = await replace.rollbackReplace(cfg, index, rel, id);
    await dedup.saveIndex(cfg, index);
    return r;
  });
  if (result.metaCopied) {
    await metadata.save();
    schedulePublishPublic();
  }
  await history.record(cfg, 'replace', `回滚图片：${rel}`, { rel, backupId: result.backupId });
  let url = '';
  try { url = links.buildLink(cfg, rel, cfg.linkFormat); } catch (e) { /* 忽略链接生成失败 */ }
  ok(res, { ...result, url });
}));

/** 某张图片的替换历史（新→旧） */
app.get('/api/replace/history', wrap(async (req, res) => {
  const rel = normalizeRelInput(req.query ? req.query.rel : '');
  if (!rel) return fail(res, 400, '缺少图片路径');
  ok(res, { rel, items: await replace.listHistory(cfg, rel) });
}));

/* ---------- 图片旋转（修正物理方向 + 可选自动归类） ---------- */

app.post('/api/rotate', wrap(async (req, res) => {
  const { paths, angle, reclassify } = req.body || {};
  if (!Array.isArray(paths) || paths.length === 0) return fail(res, 400, '未指定图片');
  for (const rel of paths) {
    if (!safeJoinImage(cfg, rel)) return fail(res, 400, `非法路径：${rel}`);
  }
  const deg = Number(angle);
  if (![90, -90, 180].includes(deg)) return fail(res, 400, '旋转角度无效（仅支持 90° / -90° / 180°）');

  // 旋转前先备份原图原始字节，供操作历史"撤销"把图片还原回来
  const backup = undoBackup.createSession(cfg, 'rotate');
  let results;
  try {
    // 旋转后可能移动分类并重新分配编号，与上传/转换共用同一把编号锁
    results = await withProcessLock(() => rotate.rotateImages(cfg, index, paths, {
      angle: deg,
      reclassify: reclassify !== false,
      quality: cfg.upload.quality,
      backupOriginal: async (info) => {
        await backup.add(info.rel, info.buffer, { newRel: info.newRel, moved: !!info.moved });
      }
    }));
  } catch (e) {
    await backup.abort();
    throw e;
  }

  const okResults = results.filter((r) => r.ok && !r.skipped);
  if (okResults.length > 0) {
    await dedup.saveIndex(cfg, index);
    // 旋转改变字节，把旧内容的作者/出处迁移到新内容
    let metaCopied = 0;
    for (const r of okResults) if (metadata.copy(r.oldMd5, r.newMd5)) metaCopied += 1;
    if (metaCopied > 0) { await metadata.save(); schedulePublishPublic(); }
    if (okResults.some((r) => r.moved)) await dedup.pruneIgnorePairs(cfg, index);
  }
  // 只保留真正旋转成功的项（失败的项原图未变，不能混进撤销清单）
  const okByRel = new Map(okResults.map((r) => [r.rel, r]));
  backup.retain((entry) => {
    const r = okByRel.get(entry.rel);
    return !!r && r.newRel === entry.newRel;
  });
  const undoId = okResults.length ? await backup.finalize({ angle: deg }) : null;
  if (!undoId) await backup.abort();
  const movedN = okResults.filter((r) => r.moved).length;
  const skippedN = results.filter((r) => r.skipped).length;
  const failedN = results.filter((r) => !r.ok).length;
  const angleLabel = deg === 90 ? '顺时针 90°' : deg === -90 ? '逆时针 90°' : '180°';
  await history.record(cfg, 'rotate',
    `旋转 ${okResults.length} 张（${angleLabel}）${movedN ? ` · ${movedN} 张已归类` : ''}${skippedN ? ` · 跳过 ${skippedN} 张` : ''}${failedN ? ` · 失败 ${failedN} 张` : ''}`,
    {
      angle: deg, ok: okResults.length, moved: movedN, skipped: skippedN, failed: failedN,
      ...(undoId ? { undo: { kind: 'rotate', id: undoId } } : {})
    });
  ok(res, { results });
}));

/* ---------- 链接生成与导出 ---------- */

// 单图链接包（含 Markdown/HTML/BBCode 片段）
app.get('/api/link', wrap(async (req, res) => {
  const abs = requireSafePath(req, res);
  if (!abs) return;
  const rel = path.relative(cfg._paths.imageRoot, abs).replace(/\\/g, '/');
  const it = index.items[rel] || {};
  ok(res, links.linkBundle(cfg, { rel, name: path.basename(rel), w: it.w, h: it.h }, req.query.type || cfg.linkFormat));
}));

/* ---------- 随机图 API（给网站小挂件/分享用） ---------- */
/**
 * 随机图公共处理：dirOverride 来自路径式 API（/api/random/<目录>），
 * 查询参数仍可叠加 category/format/tag/color/link/redirect 等过滤。
 */
async function handleRandomImage(req, res, dirOverride) {
  await getIndex();
  const q = req.query || {};
  let rows = storage.listImages(index, cfg, {
    category: q.category, format: q.format, q: q.q,
    minSize: q.minSize, minWidth: q.minWidth
  });
  const rawDir = dirOverride != null ? dirOverride : q.dir;
  const dir = String(rawDir || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (dir) {
    if (dir.split('/').some((seg) => seg === '..' || seg === '.')) {
      return fail(res, 400, '非法目录');
    }
    rows = rows.filter((r) => r.rel === dir || r.rel.startsWith(`${dir}/`));
  }
  const tag = String(q.tag || '').trim().toLowerCase();
  if (tag) {
    rows = rows.filter((r) => {
      const brief = metadata.brief((index.items[r.rel] || {}).md5);
      return Array.isArray(brief.tags) &&
        brief.tags.some((t) => String(t).toLowerCase().includes(tag));
    });
  }
  const color = String(q.color || '').trim();
  if (color) {
    rows = rows.filter((r) => r.category !== 'emoticon'); // 表情包不参与颜色分类
    const cache = await loadColorCache();
    rows = rows.filter((r) => {
      const it = index.items[r.rel] || {};
      const hit = cache[r.rel];
      if (!hit || !hit.color || hit.mtime !== it.mtime || hit.size !== it.size) return false;
      if (Array.isArray(hit.sets) && hit.sets.length) return hit.sets.some((s) => s.bucket === color);
      return hit.bucket === color;
    });
  }
  if (!rows.length) return fail(res, 404, '没有符合条件的图片');
  const row = rows[Math.floor(Math.random() * rows.length)];
  const it = index.items[row.rel] || {};
  const url = links.buildLink(cfg, row.rel, q.link || cfg.linkFormat);
  const brief = metadata.brief(it.md5);
  const out = {
    rel: row.rel, name: row.name, w: row.w || 0, h: row.h || 0,
    size: row.size || 0, category: row.category, url
  };
  if (brief.tags) out.tags = brief.tags;
  if (brief.alt) out.alt = brief.alt;
  res.setHeader('Cache-Control', 'no-store');
  if (q.redirect === '1' || q.redirect === 'true') return res.redirect(302, url);
  ok(res, out);
}

app.get('/api/random', wrap((req, res) => handleRandomImage(req, res, null)));
// 路径式：/api/random/wallpapers%26illustration/avatar、/api/random/emoticon/流光 …
app.get('/api/random/*', wrap((req, res) => handleRandomImage(req, res, req.params[0] || '')));

// 批量导出（返回文本，前端负责复制/下载）
app.post('/api/links/export', wrap(async (req, res) => {
  const { paths, linkType, format } = req.body || {};
  if (!Array.isArray(paths) || paths.length === 0) return fail(res, 400, '未指定图片');
  const rows = paths.map((rel) => {
    const it = index.items[rel] || {};
    return { rel, name: path.basename(rel), w: it.w, h: it.h, size: it.size, category: storage.categoryOf(rel, cfg) };
  });
  const text = links.exportLinks(cfg, rows, linkType || cfg.linkFormat, format || 'txt');
  ok(res, { text, count: rows.length });
}));

/* ---------- 链接体检 ---------- */
async function probeUrl(url) {
  const started = Date.now();
  const timeout = () => AbortSignal.timeout(8000);
  try {
    let r = await fetch(url, { method: 'HEAD', signal: timeout(), redirect: 'follow' });
    if (r.status === 405 || r.status === 403 || r.status === 501) {
      r = await fetch(url, { headers: { Range: 'bytes=0-0' }, signal: timeout(), redirect: 'follow' });
    }
    return { url, ok: r.ok || r.status === 206, status: r.status, ms: Date.now() - started };
  } catch (e) {
    return { url, ok: false, error: e.message, ms: Date.now() - started };
  }
}

app.post('/api/links/check', wrap(async (req, res) => {
  const rels = Array.isArray(req.body && req.body.rels)
    ? req.body.rels.filter((r) => typeof r === 'string' && r.trim()).slice(0, 200)
    : [];
  if (!rels.length) return fail(res, 400, '未指定图片');
  const type = ['jsdelivr', 'fastly', 'testingcf', 'gcore', 'raw'].includes(req.body.type)
    ? req.body.type
    : cfg.linkFormat;
  const results = new Array(rels.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= rels.length) return;
      const rel = rels[i];
      if (!safeJoinImage(cfg, rel)) {
        results[i] = { rel, ok: false, error: '非法路径' };
        continue;
      }
      let url;
      try { url = links.buildLink(cfg, rel, type); }
      catch (e) { results[i] = { rel, ok: false, error: e.message }; continue; }
      results[i] = { rel, ...(await probeUrl(url)) };
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, rels.length) }, worker));
  ok(res, { results, okCount: results.filter((r) => r.ok).length, total: results.length });
}));

/* ---------- URL 导入 / 文件夹导入 ---------- */
function isPrivateHost(hostname) {
  // Node 的 URL.hostname 对 IPv6 会保留方括号（如 "[::1]"），先去掉再判断
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h === '::' || h === '0.0.0.0' || h.startsWith('fe80:') || /^f[cd][0-9a-f]{2}:/i.test(h)) return true;
  if (/^::ffff:(127\.|10\.|192\.168\.|169\.254\.)/.test(h)) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  const m = h.match(/^172\.(\d+)\./);
  return !!(m && Number(m[1]) >= 16 && Number(m[1]) <= 31);
}

function importOptions() {
  return {
    category: 'auto',
    convert: 'keep',
    quality: cfg.upload.quality,
    onDuplicate: 'skip',
    stripMeta: true
  };
}

app.post('/api/import/url', wrap(async (req, res) => {
  const raw = String((req.body && req.body.url) || '').trim();
  let u;
  try { u = new URL(raw); } catch (e) { return fail(res, 400, 'URL 格式不正确'); }
  if (!['http:', 'https:'].includes(u.protocol)) return fail(res, 400, '仅支持 http/https URL');
  if (isPrivateHost(u.hostname)) return fail(res, 400, '不允许导入本机或内网地址');
  // 网页抓图会带上来源页 Referer，部分图床（Pixiv/小红书等）需要它才允许下载
  let referer = '';
  const rawReferer = String((req.body && req.body.referer) || '').trim();
  if (rawReferer) {
    try {
      const ru = new URL(rawReferer);
      if (['http:', 'https:'].includes(ru.protocol)) referer = ru.href;
    } catch (e) { /* 忽略非法 Referer */ }
  }
  const maxBytes = (Number(cfg.upload.maxFileMB) || 60) * 1024 * 1024;
  let response;
  try {
    response = await fetch(u, {
      signal: AbortSignal.timeout(60000),
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
        ...(referer ? { Referer: referer } : {})
      }
    });
  } catch (e) {
    return fail(res, 502, `下载失败：${e.message}`);
  }
  if (!response.ok) return fail(res, 502, `下载失败（HTTP ${response.status}）`);
  const len = Number(response.headers.get('content-length') || 0);
  if (len > maxBytes) return fail(res, 413, `文件超过 ${cfg.upload.maxFileMB} MB`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) return fail(res, 400, '下载内容为空');
  if (buffer.length > maxBytes) return fail(res, 413, `文件超过 ${cfg.upload.maxFileMB} MB`);

  const mimeExt = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
    'image/gif': 'gif', 'image/bmp': 'bmp', 'image/avif': 'avif',
    'image/heic': 'heic', 'image/heif': 'heif'
  };
  const allowed = new Set(cfg.naming.allowedExt.map((x) => x.toLowerCase()));
  let ext = (path.extname(u.pathname) || '').slice(1).toLowerCase();
  if (!allowed.has(ext)) {
    ext = mimeExt[String(response.headers.get('content-type') || '').split(';')[0].trim()] || '';
  }
  if (!ext) return fail(res, 415, '无法识别图片格式');
  let base = 'url-image';
  try { base = decodeURIComponent(path.basename(u.pathname)) || base; } catch (e) { /* 保留默认名 */ }
  if (!path.extname(base)) base += '.' + ext;
  const tmpPath = path.join(cfg._paths.tmpDir, `url-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`);
  await fsp.writeFile(tmpPath, buffer);
  try {
    const { results, summary } = await withProcessLock(() =>
      uploader.processBatch(cfg, index, [{ tmpPath, originalName: base }], importOptions())
    );
    await recordUploadMeta(results, { sourceUrl: u.href, platform: u.hostname });
    await history.record(cfg, 'upload',
      `URL 导入 ${base}：成功 ${summary.ok} · 重复 ${summary.duplicate} · 失败 ${summary.failed}`,
      { via: 'url', url: u.href });
    ok(res, { results, summary });
  } catch (e) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw e;
  }
}));

/* ---------- 网页抓图：拉取页面里的图片候选，供前端勾选后导入 ---------- */

function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function parseTagAttrs(tag) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = re.exec(tag))) {
    attrs[m[1].toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

app.post('/api/import/page', wrap(async (req, res) => {
  const raw = String((req.body && req.body.url) || '').trim();
  let u;
  try { u = new URL(raw); } catch (e) { return fail(res, 400, 'URL 格式不正确'); }
  if (!['http:', 'https:'].includes(u.protocol)) return fail(res, 400, '仅支持 http/https URL');
  if (isPrivateHost(u.hostname)) return fail(res, 400, '不允许抓取本机或内网地址');

  let response;
  try {
    response = await fetch(u, {
      signal: AbortSignal.timeout(30000),
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,image/*;q=0.8,*/*;q=0.5',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6'
      }
    });
  } catch (e) {
    return fail(res, 502, `抓取失败：${e.message}`);
  }
  if (!response.ok) return fail(res, 502, `抓取失败（HTTP ${response.status}）`);
  const finalUrl = response.url || u.href;
  const contentType = String(response.headers.get('content-type') || '').toLowerCase();

  // 直接贴了图片链接：返回单张候选，前端仍可走勾选导入
  if (contentType.startsWith('image/')) {
    const name = decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || 'image');
    return ok(res, {
      page: { url: finalUrl, title: '', author: '', site: new URL(finalUrl).hostname, description: '' },
      images: [{ url: finalUrl, name, w: 0, h: 0 }]
    });
  }

  const len = Number(response.headers.get('content-length') || 0);
  if (len > 5 * 1024 * 1024) return fail(res, 413, '页面超过 5MB，暂不支持');
  const html = (await response.text()).slice(0, 3 * 1024 * 1024);

  const metas = {};
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const a = parseTagAttrs(m[0]);
    const key = String(a.property || a.name || '').toLowerCase();
    if (key && a.content) metas[key] = a.content;
  }
  let title = metas['og:title'] || metas['twitter:title'] || '';
  if (!title) {
    const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    if (t) title = decodeHtmlEntities(t[1]).replace(/\s+/g, ' ').trim();
  }
  const author = metas.author || metas['article:author'] || metas['og:article:author'] || '';
  const site = metas['og:site_name'] || new URL(finalUrl).hostname;
  const description = metas['og:description'] || metas.description || '';

  const allowed = new Set(cfg.naming.allowedExt.map((x) => x.toLowerCase()));
  const images = [];
  const seen = new Set();
  const push = (rawUrl, w, h) => {
    if (!rawUrl || images.length >= 60) return;
    let abs;
    try { abs = new URL(String(rawUrl).trim(), finalUrl); } catch (e) { return; }
    if (!['http:', 'https:'].includes(abs.protocol)) return;
    if (isPrivateHost(abs.hostname)) return;
    const href = abs.href;
    if (seen.has(href)) return;
    const ext = (path.extname(abs.pathname) || '').slice(1).toLowerCase();
    if (ext && !allowed.has(ext)) return;
    seen.add(href);
    let name = '';
    try { name = decodeURIComponent(abs.pathname.split('/').pop() || ''); } catch (e) { /* 保留默认名 */ }
    images.push({ url: href, name: name || `image-${images.length + 1}`, w: Number(w) || 0, h: Number(h) || 0 });
  };

  // og:image / twitter:image 优先
  for (const key of Object.keys(metas)) {
    if (/^(og:image(?::secure_url)?|twitter:image|twitter:image:src)$/.test(key)) push(metas[key]);
  }
  // 页面里的 img：跳过明显的小图标；srcset 取最后一个（通常最大）
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const a = parseTagAttrs(m[0]);
    const w = Number(a.width) || 0;
    const h = Number(a.height) || 0;
    if (w && h && (w < 80 || h < 80)) continue;
    let src = a.src || a['data-src'] || a['data-original'] || '';
    if (a.srcset) {
      const list = String(a.srcset).split(',').map((s) => s.trim().split(/\s+/)[0]).filter(Boolean);
      if (list.length) src = list[list.length - 1];
    }
    push(src, w, h);
  }

  ok(res, {
    page: { url: finalUrl, title, author, site, description },
    images
  });
}));

app.post('/api/import/folder', wrap(async (req, res) => {
  const raw = String((req.body && req.body.path) || '').trim();
  if (!raw) return fail(res, 400, '请填写服务器上的文件夹绝对路径');
  const dir = path.resolve(raw);
  let st;
  try { st = await fsp.stat(dir); } catch (e) { return fail(res, 404, '文件夹不存在'); }
  if (!st.isDirectory()) return fail(res, 400, '不是文件夹');
  const allowed = new Set(cfg.naming.allowedExt.map((x) => x.toLowerCase()));
  const maxBytes = (Number(cfg.upload.maxFileMB) || 60) * 1024 * 1024;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch (e) { return fail(res, 403, `无法读取文件夹：${e.message}`); }
  const candidates = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).slice(1).toLowerCase();
    if (!allowed.has(ext)) continue;
    const src = path.join(dir, ent.name);
    const s = await fsp.stat(src).catch(() => null);
    if (!s || s.size > maxBytes) continue;
    candidates.push({ src, name: ent.name });
    if (candidates.length >= (Number(cfg.upload.maxBatchFiles) || 200)) break;
  }
  if (!candidates.length) return fail(res, 400, '文件夹里没有可导入的图片');
  const files = [];
  try {
    for (const item of candidates) {
      const tmpPath = path.join(cfg._paths.tmpDir,
        `folder-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${path.extname(item.name).toLowerCase()}`);
      await fsp.copyFile(item.src, tmpPath);
      files.push({ tmpPath, originalName: item.name });
    }
    const { results, summary } = await withProcessLock(() =>
      uploader.processBatch(cfg, index, files, importOptions())
    );
    await recordUploadMeta(results, {});
    await history.record(cfg, 'upload',
      `文件夹导入 ${candidates.length} 个：成功 ${summary.ok} · 重复 ${summary.duplicate} · 失败 ${summary.failed}`,
      { via: 'folder', dir });
    ok(res, { results, summary });
  } catch (e) {
    for (const f of files) await fsp.unlink(f.tmpPath).catch(() => {});
    throw e;
  }
}));

/* ---------- 打包下载（ZIP，stored 无压缩流式输出） ----------
 * 两步走：POST 校验路径并创建一次性任务（5 分钟有效）→ GET 按任务 id 流式下载。
 * 这样浏览器原生下载（显示系统下载进度）不受 fetch 内存 Blob 的大小限制。 */
const zipJobs = new Map(); // id → { entries: [{abs, name}], at }

app.post('/api/download/zip', wrap(async (req, res) => {
  const { paths } = req.body || {};
  if (!Array.isArray(paths) || paths.length === 0) return fail(res, 400, '未指定图片');
  const entries = [];
  let totalBytes = 0;
  for (const rel of paths) {
    const abs = safeJoinImage(cfg, rel);
    if (!abs) return fail(res, 400, `非法路径：${rel}`);
    const st = await fsp.stat(abs).catch(() => null);
    if (!st) return fail(res, 404, `文件不存在：${rel}`);
    totalBytes += st.size;
    // 包内文件名：相对路径压平（/ → __），中文名原样保留（ZIP 头标 UTF-8）
    entries.push({ abs, name: rel.replace(/\//g, '__') });
  }
  if (entries.length > 60000 || totalBytes > 3.5e9) {
    return fail(res, 400, '单次打包上限约 3.5GB / 6 万文件，请缩小选择范围分批下载');
  }
  const id = crypto.randomBytes(8).toString('hex');
  zipJobs.set(id, { entries, at: Date.now() });
  // 顺手清理过期任务，防止 Map 无限增长
  for (const [k, v] of zipJobs) if (Date.now() - v.at > 5 * 60 * 1000) zipJobs.delete(k);
  ok(res, { id, count: entries.length, totalBytes });
}));

app.get('/api/download/zip', wrap(async (req, res) => {
  const id = String(req.query.id || '');
  const job = zipJobs.get(id);
  if (!job) return fail(res, 404, '下载任务不存在或已过期，请重新发起');
  zipJobs.delete(id);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const name = `洛佬の美图-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.zip`;
  await zipstream.streamZip(res, job.entries, name);
}));

/* ---------- 回收站 ---------- */

app.post('/api/trash', wrap(async (req, res) => {
  const { paths } = req.body || {};
  if (!Array.isArray(paths) || paths.length === 0) return fail(res, 400, '未指定图片');
  // 全部路径必须合法（防穿越），任一非法则整批拒绝
  for (const rel of paths) {
    if (!safeJoinImage(cfg, rel)) return fail(res, 400, `非法路径：${rel}`);
  }
  const result = await storage.moveToTrash(cfg, paths);
  // 仅对成功移入回收站的文件移除索引；批末统一持久化一次，避免逐张写盘
  for (const m of result.moved) {
    if (!m.error) dedup.deleteIndexItem(index, m.rel);
  }
  await dedup.saveIndex(cfg, index);
  const movedOk = result.moved.filter((m) => !m.error).length;
  const singleRel = movedOk === 1 && result.moved.length === 1 && !result.moved[0].error ? result.moved[0].rel : undefined;
  await history.record(cfg, 'trash', `移入回收站 ${movedOk} 张`, {
    moved: movedOk, failed: result.moved.length - movedOk, rel: singleRel,
    batchId: result.batchId // 记录批次号，历史面板才能凭它整批恢复
  });
  ok(res, result);
}));

app.get('/api/trash', wrap(async (req, res) => ok(res, await storage.listTrash(cfg))));

/* ---------- 查重清理：按方向规则保留（横>方>竖）+ 序号压到组内最小值 ---------- */

app.post('/api/duplicates/keep-best', wrap(async (req, res) => {
  const { group, keep: requestedKeep, manual } = req.body || {};
  if (!Array.isArray(group) || group.length < 2) {
    return fail(res, 400, '参数不完整：需要至少 2 张图片的 group 数组');
  }
  for (const rel of group) {
    if (!safeJoinImage(cfg, rel)) return fail(res, 400, `非法路径：${rel}`);
  }

  // 默认由服务端决策：跨方向裁切组保留完整原图、去除截取图；
  // 其他组仍按方向规则（横图 > 方图 > 竖图，同方向取最高清）。
  // 只有显式 manual=true 才允许前端指定 keep 覆盖默认决策。
  const items = group.map((rel) => ({ rel, ...(index.items[rel] || {}) }));
  const cropInfo = dedup.pickCropKeeper(items, cfg, Number(cfg.dedup.cropThreshold) || 5);
  const auto = cropInfo ? { rel: cropInfo.keepRel } : dedup.pickKeep(items, cfg);
  let keep = auto.rel;
  if (manual) {
    if (!requestedKeep || !group.includes(requestedKeep)) {
      return fail(res, 400, '手动指定的保留图片不在组内');
    }
    keep = requestedKeep;
  }
  if (!index.items[keep]) return fail(res, 400, '保留的图片不在索引中');
  // 删除前把被删图的标签/作者/出处并入保留图（md5 稳定，后续压缩改名不受影响）
  const keepMd5 = (index.items[keep] || {}).md5;
  let metaMerged = 0;
  for (const rel of group) {
    if (rel === keep) continue;
    if (metadata.mergeInto(keepMd5, (index.items[rel] || {}).md5)) metaMerged += 1;
  }
  if (metaMerged) { await metadata.save(); schedulePublishPublic(); }
  const keepOrientation = dedup.orientationOfItem({ rel: keep, ...index.items[keep] }, cfg);

  // 先把同组其他图片移入回收站
  const result = await storage.moveToTrash(cfg, group.filter((rel) => rel !== keep));
  const failed = result.moved.filter((m) => m.error);
  for (const m of result.moved) {
    if (!m.error) dedup.deleteIndexItem(index, m.rel);
  }

  // 全部移入成功才改名；否则保留图仍留在原序号，避免半成功状态
  let compact = { keptRel: keep, renamed: false, reason: 'trash-failed' };
  if (failed.length === 0) {
    try {
      compact = await organize.compactKeptSequence(cfg, index, group, keep);
    } catch (e) {
      compact = { keptRel: keep, renamed: false, reason: e.message };
    }
  }

  await dedup.saveIndex(cfg, index);
  await dedup.pruneIgnorePairs(cfg, index);
  ok(res, {
    trash: result,
    compact,
    keep,
    keepOrientation,
    keepReason: manual ? 'manual' : (cropInfo ? 'crop' : 'rule'),
    cropRels: cropInfo ? cropInfo.cropRels : [],
    keepPriority: dedup.keepPriorityOf(cfg),
    metaMerged
  });
}));

/* ---------- 查重清理：人工删除后把唯一保留图压回组内最小序号 ---------- */

app.post('/api/duplicates/compact', wrap(async (req, res) => {
  const { group, keep } = req.body || {};
  if (!Array.isArray(group) || group.length < 2) {
    return fail(res, 400, '参数不完整：需要至少 2 张图片的 group 数组');
  }
  for (const rel of group) {
    if (!safeJoinImage(cfg, rel)) return fail(res, 400, `非法路径：${rel}`);
  }
  const keepRel = String(keep || '').trim();
  if (!keepRel || !group.includes(keepRel)) {
    return fail(res, 400, '保留图片不在组内');
  }
  await getIndex();
  if (!index.items[keepRel]) {
    return fail(res, 404, '保留的图片不在索引中（可能已被移动或删除）');
  }
  const compact = await organize.compactKeptSequence(cfg, index, group, keepRel);
  if (compact.renamed) await dedup.saveIndex(cfg, index);
  ok(res, { compact });
}));

/* ---------- 查重清理：一键保留原图（当前所有组） ---------- */

app.post('/api/duplicates/keep-original-all', wrap(async (req, res) => {
  const { groups } = req.body || {};
  if (!Array.isArray(groups) || groups.length === 0) {
    return fail(res, 400, '参数不完整：需要至少一个分组');
  }
  const seen = new Set();
  for (const group of groups) {
    if (!Array.isArray(group) || group.length < 2) {
      return fail(res, 400, '每个分组至少需要 2 张图片');
    }
    for (const rel of group) {
      if (!safeJoinImage(cfg, rel)) return fail(res, 400, `非法路径：${rel}`);
      if (seen.has(rel)) return fail(res, 400, `图片重复出现在多个分组：${rel}`);
      if (!index.items[rel]) return fail(res, 400, `图片不在索引中：${rel}`);
      seen.add(rel);
    }
  }

  // 每组独立决策：裁切组保留完整原图，其他组保留像素面积最大的一张
  const cropThreshold = Number(cfg.dedup.cropThreshold) || 5;
  const plans = groups.map((group) => {
    const items = group.map((rel) => ({ rel, ...index.items[rel] }));
    const original = dedup.pickOriginal(items, cfg, cropThreshold);
    return {
      group,
      keep: original.rel,
      keepReason: original.reason,
      cropRels: original.cropRels,
      toTrash: group.filter((rel) => rel !== original.rel)
    };
  });

  // 所有组待删图片合并成一次回收站批次，便于一键撤销
  let metaMerged = 0;
  for (const plan of plans) {
    const keepMd5 = (index.items[plan.keep] || {}).md5;
    for (const rel of plan.toTrash) {
      if (metadata.mergeInto(keepMd5, (index.items[rel] || {}).md5)) metaMerged += 1;
    }
  }
  if (metaMerged) { await metadata.save(); schedulePublishPublic(); }
  const result = await storage.moveToTrash(cfg, plans.flatMap((p) => p.toTrash));
  const failedRels = new Set(result.moved.filter((m) => m.error).map((m) => m.rel));
  for (const m of result.moved) {
    if (!m.error) dedup.deleteIndexItem(index, m.rel);
  }

  const results = [];
  for (const plan of plans) {
    const failed = plan.toTrash.filter((rel) => failedRels.has(rel));
    // 本组全部移入成功才压缩保留图序号，避免半成功状态
    let compact = { keptRel: plan.keep, renamed: false, reason: 'trash-failed' };
    if (failed.length === 0 && index.items[plan.keep]) {
      try {
        compact = await organize.compactKeptSequence(cfg, index, plan.group, plan.keep);
      } catch (e) {
        compact = { keptRel: plan.keep, renamed: false, reason: e.message };
      }
    }
    results.push({
      keep: plan.keep,
      keepReason: plan.keepReason,
      cropRels: plan.cropRels,
      compact,
      failed
    });
  }

  await dedup.saveIndex(cfg, index);
  await dedup.pruneIgnorePairs(cfg, index);
  const movedOk = result.moved.filter((m) => !m.error).length;
  const failedN = result.moved.length - movedOk;
  await history.record(cfg, 'trash', `一键保留原图：${results.length} 组，移入回收站 ${movedOk} 张`, {
    groups: results.length, moved: movedOk, failed: failedN,
    batchId: result.batchId // 所有组合并成同一批次，便于一次撤销
  });
  ok(res, {
    groups: results,
    kept: results.length,
    trashed: movedOk,
    failed: failedN,
    trash: result,
    metaMerged
  });
}));

// 回收站条目缩略图（恢复前预览）
app.get('/api/trash/thumb', wrap(async (req, res) => {
  const batchId = String(req.query.b || '');
  const flat = String(req.query.f || '');
  // 与恢复接口相同的标识校验（黑名单拒绝分隔符/非法字符/..）
  const flatOk = typeof flat === 'string' && flat.length > 0 &&
    !/[\\/:*?"<>|]/.test(flat) && !flat.includes('..');
  if (!flatOk || !/^[\w-]+$/.test(batchId)) return fail(res, 400, '非法标识');
  try {
    const buf = await storage.makeTrashThumbnail(cfg, batchId, flat, 264);
    res.set('Content-Type', 'image/webp');
    // 同上：带鉴权 Cookie 的响应只允许本浏览器缓存
    res.set('Cache-Control', 'private, max-age=86400');
    res.send(buf);
  } catch (e) {
    fail(res, 404, `无法生成缩略图：${e.message}`);
  }
}));

// 单条恢复（防覆盖：目标编号被占时自动改号，renamed=true 提示前端）
app.post('/api/trash/restore', wrap(async (req, res) => {
  const { batchId, flat } = req.body || {};
  if (!batchId || !flat) return fail(res, 400, '缺少批次或文件标识');
  // 标识校验：flat 由服务端用 rel 压平生成（分隔符→"__"），此处按"黑名单"拒绝
  // 路径分隔符与 Windows 非法文件名字符（含 ".."，防穿越）；中文等 Unicode 字符必须放行，
  // 旧白名单正则 [\w&.-] 不匹配中文，导致中文主题目录（如 emoticon/流光/）的文件无法恢复。
  // 分隔符/越界的最终防线在 storage.restoreFromTrash 内（path.basename 比对 + 目标路径校验）。
  const flatOk = typeof flat === 'string' && flat.length > 0 &&
    !/[\\/:*?"<>|]/.test(flat) && !flat.includes('..');
  if (!flatOk || !/^[\w-]+$/.test(batchId)) return fail(res, 400, '非法标识');
  const { rel, renamed } = await storage.restoreFromTrash(cfg, batchId, flat);
  // 恢复后重新入索引
  const scan = await dedup.scanLibrary(cfg, { deep: false });
  index.items = scan.items;
  await history.record(cfg, 'restore', `从回收站恢复 ${rel}${renamed ? '（编号冲突已改号）' : ''}`, { rel });
  ok(res, { restored: rel, renamed });
}));

// 整批恢复：遍历批次 manifest 逐条还原，单条失败不阻断
app.post('/api/trash/restore-batch', wrap(async (req, res) => {
  const { batchId } = req.body || {};
  if (!batchId || !/^[\w-]+$/.test(batchId)) return fail(res, 400, '非法批次标识');
  // undoOf：被撤销那条历史记录的时间戳，用于在历史面板里标记「已撤销」
  const undoOf = Number(req.body && req.body.undoOf) || 0;
  const result = await storage.restoreBatch(cfg, batchId);
  const scan = await dedup.scanLibrary(cfg, { deep: false });
  index.items = scan.items;
  // 注意：restoreBatch 返回的是 { batchId, results }，
  // 旧代码误读 result.restored，导致历史摘要里的“恢复 N 张”永远是 0
  const restoredN = Array.isArray(result.results) ? result.results.filter((r) => !r.error).length : 0;
  await history.record(cfg, 'restore', `整批恢复回收站批次（${restoredN} 张）`, undoOf ? { undoOf } : null);
  ok(res, result);
}));

// 彻底删除（不可逆）：单条或整批；仅回收站内容可被 purge
app.post('/api/trash/purge', wrap(async (req, res) => {
  const { batchId, flats } = req.body || {};
  if (!batchId || !/^[\w-]+$/.test(batchId)) return fail(res, 400, '非法批次标识');
  // flats 缺省=整批清空；一旦提供必须是字符串数组，避免畸形请求被当成"整批清空"
  if (flats != null && (!Array.isArray(flats) || flats.some((f) => typeof f !== 'string'))) {
    return fail(res, 400, '非法文件列表');
  }
  const result = await storage.purgeTrash(cfg, batchId, flats);
  await history.record(cfg, 'purge',
    Array.isArray(flats) && flats.length ? `彻底删除回收站 ${flats.length} 条` : '清空回收站批次');
  ok(res, result);
}));

/* ---------- 图库整理：移动分类 / 编号规整 / 主题改名 ---------- */

/**
 * 把 organize 返回的 [旧路径, 新路径] 映射，转成撤销接口要的「新路径 → 旧路径」对。
 * 只有把回滚数据写进操作历史，历史面板里的「撤销」在关掉页面/重启之后才依然可用。
 */
function toUndoPairs(mapping) {
  return (Array.isArray(mapping) ? mapping : [])
    .map((p) => ({ from: p && p[1], to: p && p[0] }))
    .filter((p) => p.from && p.to && p.from !== p.to);
}

// 移动文件到其他分类（目标内按最大编号续排；批次内任一失败则全部回滚）
app.post('/api/move', wrap(async (req, res) => {
  const { paths, category, theme } = req.body || {};
  if (!Array.isArray(paths) || paths.length === 0) return fail(res, 400, '未指定图片');
  // 全部路径必须合法（防穿越），任一非法则整批拒绝——移动会重命名文件，
  // 不能让 "../xxx" 把图库外的文件搬进图库。
  for (const rel of paths) {
    if (!safeJoinImage(cfg, rel)) return fail(res, 400, `非法路径：${rel}`);
  }
  if (!classify.CATEGORIES.includes(category) || category === 'auto') {
    return fail(res, 400, `无效分类：${category}`);
  }
  if (category === 'emoticon' && !String(theme || '').trim()) {
    return fail(res, 400, '移动到表情包需要指定主题');
  }
  const { results, movedCount } = await organize.moveImages(cfg, index, paths, { category, theme });
  if (movedCount > 0) {
    await dedup.saveIndex(cfg, index);
    await dedup.pruneIgnorePairs(cfg, index); // 路径已变，清理含失效路径的忽略对
    // pairs 存「新路径 → 旧路径」，供历史面板事后撤销
    const undoPairs = results.filter((r) => r.ok && r.newRel).map((r) => ({ from: r.newRel, to: r.rel }));
    await history.record(cfg, 'move',
      `移动 ${movedCount} 张到 ${category}${theme ? ' · ' + theme : ''}`,
      { category, theme, moved: movedCount, pairs: undoPairs });
  }
  ok(res, { results, movedCount });
}));

// 目录编号规整（消除删除空洞，1..N 连续；旧链接会失效，前端负责二次确认）
app.post('/api/renumber', wrap(async (req, res) => {
  const { dir } = req.body || {};
  if (!dir) return fail(res, 400, '未指定目录');
  // 目录必须是图库内的标准归档目录，拒绝任意路径
  const norm = String(dir).replace(/\\/g, '/');
  const known = new Set([
    `${cfg.classify.wallpaperDir}/heng`, `${cfg.classify.wallpaperDir}/shu`,
    `${cfg.classify.wallpaperDir}/avatar`, cfg.classify.temporaryDir
  ]);
  const isTheme = norm.startsWith(`${cfg.classify.emoticonDir}/`) && !norm.includes('..');
  if (!known.has(norm) && !isTheme) return fail(res, 400, `不支持的目录：${dir}`);
  const result = await organize.renumberDirectory(cfg, index, norm);
  if (result.renumbered > 0) {
    await dedup.saveIndex(cfg, index);
    await dedup.pruneIgnorePairs(cfg, index); // 编号已变，清理含失效路径的忽略对
    await history.record(cfg, 'renumber',
      `编号规整 ${norm}：填补 ${result.filled} 个空位，重命名 ${result.renumbered} 张（保持 ${result.alreadyInPlace} 张不变）`,
      { pairs: toUndoPairs(result.mapping) });
  }
  ok(res, result);
}));

// 手动调整目录内图片顺序（按新顺序改写编号）
app.post('/api/reorder', wrap(async (req, res) => {
  const { dir, order } = req.body || {};
  if (!dir) return fail(res, 400, '未指定目录');
  if (!Array.isArray(order) || order.length === 0) return fail(res, 400, '未指定排序列表');
  const norm = String(dir).replace(/\\/g, '/');
  const known = new Set([
    `${cfg.classify.wallpaperDir}/heng`, `${cfg.classify.wallpaperDir}/shu`,
    `${cfg.classify.wallpaperDir}/avatar`, cfg.classify.temporaryDir
  ]);
  const isTheme = norm.startsWith(`${cfg.classify.emoticonDir}/`) && !norm.includes('..');
  if (!known.has(norm) && !isTheme) return fail(res, 400, `不支持的目录：${dir}`);

  // 与上传/转换共用编号互斥锁：避免排序改名期间有并发编号分配
  const result = await withProcessLock(() => organize.reorderDirectory(cfg, index, norm, order));
  if (result.renumbered > 0) {
    await dedup.saveIndex(cfg, index);
    await dedup.pruneIgnorePairs(cfg, index); // 旧路径已变，清理失效的忽略记录
    await history.record(cfg, 'reorder',
      `手动排序 ${norm}：重命名 ${result.renumbered} 张（共 ${result.total} 张，${result.unchanged} 张保持原名）`,
      { pairs: toUndoPairs(result.mapping) });
  }
  ok(res, result);
}));

// 表情包主题目录改名
app.post('/api/rename-theme', wrap(async (req, res) => {
  const { from, to } = req.body || {};
  if (!from || !to) return fail(res, 400, '缺少旧主题名或新主题名');
  const result = await organize.renameTheme(cfg, index, from, to);
  await dedup.saveIndex(cfg, index);
  await dedup.pruneIgnorePairs(cfg, index); // 主题路径已变，清理含失效路径的忽略对
  await history.record(cfg, 'rename-theme', `表情包主题改名：${from} → ${to}`, {
    from, to, count: result.count,
    undo: { kind: 'rename-theme', from, to }
  });
  ok(res, result);
}));

/**
 * 撤销重命名：把当前路径批量还原为旧路径。用于移动分类 / 编号规整 / 手动排序后的
 * 一键回退。采用"先全部移到临时名、再落到目标名"的两阶段改名，支持编号互换等环形映射；
 * 目标被非本批次文件占用时整批拒绝，绝不覆盖现有图片。
 */
app.post('/api/undo/rename', wrap(async (req, res) => {
  const raw = req.body && req.body.pairs;
  if (!Array.isArray(raw) || raw.length === 0) return fail(res, 400, '缺少撤销映射');
  // undoOf：被撤销那条历史记录的时间戳。写进本次撤销记录里，
  // 历史面板据此把原记录标成「已撤销」并收起撤销按钮。
  const undoOf = Number(req.body && req.body.undoOf) || 0;
  if (raw.length > 2000) return fail(res, 400, '一次最多撤销 2000 个文件');

  const pairs = [];
  const seenFrom = new Set();
  const seenTo = new Set();
  for (const item of raw) {
    const from = String((item && item.from) || '');
    const to = String((item && item.to) || '');
    if (!from || !to || from === to) continue;
    const fromAbs = safeJoinImage(cfg, from);
    const toAbs = safeJoinImage(cfg, to);
    if (!fromAbs || !toAbs) return fail(res, 400, `非法路径：${from} → ${to}`);
    if (seenFrom.has(fromAbs) || seenTo.has(toAbs)) return fail(res, 400, '撤销映射存在重复路径');
    seenFrom.add(fromAbs);
    seenTo.add(toAbs);
    pairs.push({ from, to, fromAbs, toAbs, temp: '' });
  }
  if (!pairs.length) return fail(res, 400, '撤销映射为空');

  const result = await withProcessLock(async () => {
    const fromSet = new Set(pairs.map((p) => p.fromAbs));
    // 预检：源文件必须存在；目标位置被占用时必须正好是本批次即将移走的源文件
    for (const p of pairs) {
      const src = await fsp.stat(p.fromAbs).catch(() => null);
      if (!src || !src.isFile()) return { ok: false, status: 409, error: `源文件不存在：${p.from}` };
      const dst = await fsp.stat(p.toAbs).catch(() => null);
      if (dst && !fromSet.has(p.toAbs)) {
        return { ok: false, status: 409, error: `目标位置已被占用，无法撤销：${p.to}` };
      }
    }

    try {
      // 第一阶段：全部移走，释放所有旧路径（支持 0003↔0005 这类互换）
      for (const p of pairs) {
        await fsp.mkdir(path.dirname(p.toAbs), { recursive: true });
        const temp = `${p.fromAbs}.undo-${crypto.randomBytes(4).toString('hex')}`;
        await fsp.rename(p.fromAbs, temp);
        p.temp = temp;
      }
      // 第二阶段：落到旧路径
      for (const p of pairs) {
        await fsp.rename(p.temp, p.toAbs);
        p.temp = '';
        p.done = true;
      }
      return { ok: true };
    } catch (e) {
      // 尽力回滚：已到位的先退回临时名，再把全部临时名退回源路径
      for (const p of pairs) {
        if (p.done) {
          await fsp.rename(p.toAbs, `${p.fromAbs}.undo-${crypto.randomBytes(4).toString('hex')}`)
            .then((tmp) => { p.temp = tmp; p.done = false; })
            .catch(() => {});
        }
      }
      for (const p of pairs) {
        if (p.temp) await fsp.rename(p.temp, p.fromAbs).catch(() => {});
      }
      return { ok: false, status: 500, error: `撤销失败：${e.message}` };
    }
  });

  if (!result.ok) return fail(res, result.status || 500, result.error);
  // 全量重扫（图库通常 <2000 张，耗时可接受），确保索引与磁盘完全一致
  const scan = await dedup.scanLibrary(cfg, { deep: false });
  index.items = scan.items;
  await dedup.saveIndex(cfg, index);
  await dedup.pruneIgnorePairs(cfg, index);
  await history.record(cfg, 'undo', `撤销重命名/移动 ${pairs.length} 张`, undoOf ? { undoOf } : null);
  ok(res, { restored: pairs.length });
}));

/* ---------- 撤销：旋转 / 格式转换 / 主题改名 ----------
 * 回滚数据由服务端在记录历史时自行保存（历史记录里的 detail.undo），
 * 前端只传 undoOf（被撤销那条历史的 ts），不依赖前端回传的映射。 */

/** 读取一条待撤销的历史记录并校验类型，失败时已写好响应并返回 null */
async function readUndoEntry(res, undoOf, type) {
  if (!undoOf) { fail(res, 400, '缺少撤销记录标识'); return null; }
  const en = await history.find(cfg, undoOf);
  if (!en || en.type !== type) { fail(res, 404, '找不到对应的操作记录'); return null; }
  return en;
}

// 撤销旋转：把备份的原始字节写回操作前路径，移除旋转后产生的新路径
app.post('/api/undo/rotate', wrap(async (req, res) => {
  const undoOf = Number(req.body && req.body.undoOf) || 0;
  const en = await readUndoEntry(res, undoOf, 'rotate');
  if (!en) return;
  const undo = en.detail && en.detail.undo;
  if (!undo || undo.kind !== 'rotate' || !undo.id) {
    return fail(res, 400, '这条旋转记录没有备份（旧版本记录不支持撤销）');
  }
  let manifest;
  try { manifest = await undoBackup.loadManifest(cfg, undo.id); }
  catch (e) { return fail(res, 404, e.message || '旋转备份不存在或已清理'); }
  const entries = (manifest.files || []).filter((e) => e && e.rel && e.file);
  if (!entries.length) return fail(res, 400, '旋转备份为空，无法撤销');

  await getIndex();
  // 预检：旋转后的当前文件必须存在；跨路径旋转时旧路径不能被其他文件占用
  const prepared = [];
  for (const e of entries) {
    const oldRel = normalizeRelInput(e.rel);
    const newRel = normalizeRelInput(e.newRel || e.rel);
    const oldAbs = safeJoinImage(cfg, oldRel);
    const newAbs = safeJoinImage(cfg, newRel);
    if (!oldAbs || !newAbs) return fail(res, 400, '旋转备份包含非法路径');
    const curSt = await fsp.stat(newAbs).catch(() => null);
    if (!curSt || !curSt.isFile()) return fail(res, 409, `旋转后的文件不存在（可能已移动或删除）：${newRel}`);
    if (newRel !== oldRel) {
      const oldSt = await fsp.stat(oldAbs).catch(() => null);
      if (oldSt) return fail(res, 409, `原路径已被其他文件占用，无法撤销：${oldRel}`);
    }
    let buffer;
    try { buffer = await undoBackup.readFileBuffer(cfg, undo.id, e.file); }
    catch (err) { return fail(res, 409, `原图备份已丢失，无法撤销：${oldRel}`); }
    prepared.push({ oldRel, newRel, oldAbs, newAbs, buffer });
  }

  await withProcessLock(async () => {
    // 先把全部备份写到临时文件，再统一 rename 到目标位置，尽量避免中途失败留下半成品
    for (const p of prepared) {
      await fsp.mkdir(path.dirname(p.oldAbs), { recursive: true });
      await fsp.writeFile(`${p.oldAbs}.undo.tmp`, p.buffer);
    }
    for (const p of prepared) {
      await fsp.rename(`${p.oldAbs}.undo.tmp`, p.oldAbs);
    }
    for (const p of prepared) {
      if (p.newRel !== p.oldRel) await fsp.unlink(p.newAbs).catch(() => {});
    }
  }).catch(async (e) => {
    for (const p of prepared) await fsp.unlink(`${p.oldAbs}.undo.tmp`).catch(() => {});
    throw e;
  });

  const scan = await dedup.scanLibrary(cfg, { deep: false });
  index.items = scan.items;
  await dedup.saveIndex(cfg, index);
  await dedup.pruneIgnorePairs(cfg, index);
  await history.record(cfg, 'undo', `撤销旋转 ${prepared.length} 张`, { undoOf });
  await undoBackup.remove(cfg, undo.id);
  ok(res, { restored: prepared.length });
}));

// 撤销格式转换：恢复原图（若已入回收站）并把转换出的新文件移入回收站
app.post('/api/undo/convert', wrap(async (req, res) => {
  const undoOf = Number(req.body && req.body.undoOf) || 0;
  const en = await readUndoEntry(res, undoOf, 'convert');
  if (!en) return;
  const undo = en.detail && en.detail.undo;
  if (!undo || undo.kind !== 'convert' || !Array.isArray(undo.items) || !undo.items.length) {
    return fail(res, 400, '这条转换记录没有可撤销的数据（旧版本记录不支持撤销）');
  }
  await getIndex();

  const prepared = [];
  for (const raw of undo.items) {
    const rel = normalizeRelInput(raw && raw.rel);
    const newRel = normalizeRelInput(raw && raw.newRel);
    const abs = safeJoinImage(cfg, rel);
    const newAbs = safeJoinImage(cfg, newRel);
    if (!rel || !newRel || !abs || !newAbs) return fail(res, 400, '转换记录包含非法路径');
    const st = await fsp.stat(newAbs).catch(() => null);
    if (!st || !st.isFile()) return fail(res, 409, `转换出的文件不存在（可能已移动或删除）：${newRel}`);
    let trash = null;
    if (raw.trashed) {
      const batchId = String(raw.trashBatchId || '');
      const flat = String(raw.trashFlat || '');
      if (!/^[\w-]+$/.test(batchId) || !flat || flat !== path.basename(flat)) {
        return fail(res, 409, `缺少原图的回收站记录，无法撤销：${rel}`);
      }
      const trashAbs = path.join(cfg._paths.trashDir, batchId, flat);
      const trashSt = await fsp.stat(trashAbs).catch(() => null);
      if (!trashSt || !trashSt.isFile()) {
        return fail(res, 409, `原图已不在回收站（可能已清理），无法撤销：${rel}`);
      }
      trash = { batchId, flat };
    }
    prepared.push({ rel, newRel, abs, newAbs, trash });
  }

  const restored = [];
  const precheckRenamed = [];
  await withProcessLock(async () => {
    // 1) 先把移入回收站的原图恢复回原来的位置（被占用时 storage 会自动改号，不覆盖现有图）
    for (const p of prepared) {
      if (!p.trash) continue;
      const r = await storage.restoreFromTrash(cfg, p.trash.batchId, p.trash.flat);
      restored.push({ rel: p.rel, finalRel: r.rel, renamed: !!r.renamed });
      if (r.renamed) precheckRenamed.push(`${p.rel} → ${r.rel}`);
    }
    // 2) 把转换出的新文件整批移入回收站（可恢复，不物理删除）
    const newRels = [...new Set(prepared.map((p) => p.newRel))];
    const trashRes = await storage.moveToTrash(cfg, newRels);
    const failed = (trashRes.moved || []).filter((m) => m.error);
    if (failed.length) throw new Error(`部分转换文件移入回收站失败：${failed[0].rel}（${failed[0].error}）`);
  });

  const scan = await dedup.scanLibrary(cfg, { deep: false });
  index.items = scan.items;
  await dedup.saveIndex(cfg, index);
  await dedup.pruneIgnorePairs(cfg, index);
  const note = restored.length ? `，恢复原图 ${restored.length} 张` : '';
  await history.record(cfg, 'undo',
    `撤销格式转换 ${prepared.length} 张${note}（转换结果已移入回收站）${precheckRenamed.length ? ` · ${precheckRenamed.length} 张原图改号` : ''}`,
    { undoOf });
  ok(res, { restored: restored.length, trashed: prepared.length, renamed: precheckRenamed });
}));

// 撤销表情包主题改名：把主题目录名改回旧名
app.post('/api/undo/rename-theme', wrap(async (req, res) => {
  const undoOf = Number(req.body && req.body.undoOf) || 0;
  const en = await readUndoEntry(res, undoOf, 'rename-theme');
  if (!en) return;
  const undo = (en.detail && en.detail.undo) || en.detail || {};
  const from = String(undo.from || '');
  const to = String(undo.to || '');
  if (!from || !to) return fail(res, 400, '这条主题改名记录缺少旧/新主题名');
  let result;
  try {
    result = await withProcessLock(() => organize.renameTheme(cfg, index, to, from));
  } catch (e) {
    return fail(res, 409, `无法撤销主题改名：${e.message || e}`);
  }
  await dedup.saveIndex(cfg, index);
  await dedup.pruneIgnorePairs(cfg, index);
  await history.record(cfg, 'undo', `撤销主题改名：${to} → ${from}`, { undoOf });
  ok(res, result);
}));

/* ---------- 设置（持久化到 config.json 的白名单字段） ---------- */

app.get('/api/settings', wrap(async (req, res) => {
  ok(res, settings.publicView(cfg));
}));

app.post('/api/settings', wrap(async (req, res) => {
  const { runtime, applied, invalid } = await settings.update(req.body || {});
  // 热生效：深合并到运行中的 cfg。runtime 片段是嵌套对象（如 {git:{purgeCdn}}），
  // 浅 Object.assign 会用片段整体替换 cfg.git，把 enabled/timeoutMs 等未编辑字段丢掉，
  // 导致"同步功能已在配置中关闭"——必须逐键深合并（与 config.deepMerge 同语义）。
  deepMergeInto(cfg, runtime);
  ok(res, { settings: settings.publicView(cfg), applied, invalid });
}));

/** 把更新片段深合并进目标对象（仅覆盖片段中出现的键，目标其余键原样保留） */
function deepMergeInto(target, patch) {
  for (const k of Object.keys(patch)) {
    const pv = patch[k];
    if (pv && typeof pv === 'object' && !Array.isArray(pv) &&
        target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) {
      deepMergeInto(target[k], pv);
    } else {
      target[k] = pv;
    }
  }
}

/* ---------- Git 手动同步 ---------- */

app.get('/api/git/status', wrap(async (req, res) => {
  if (cfg.git.enabled === false) {
    return ok(res, {
      enabled: false, ok: false, count: 0, entries: [],
      branch: '', upstream: '', ahead: 0, behind: 0, pendingPush: false, lastCommit: ''
    });
  }
  ok(res, { enabled: true, ...(await gitops.status(cfg)) });
}));

// 冲突检查：只读列出未解决冲突与进行中的 merge/rebase，供同步失败后排查
app.get('/api/git/conflicts', wrap(async (req, res) => {
  if (cfg.git.enabled === false) return fail(res, 403, '同步功能已在配置中关闭');
  ok(res, await gitops.conflicts(cfg));
}));

app.post('/api/git/sync', wrap(async (req, res) => {
  if (cfg.git.enabled === false) return fail(res, 403, '同步功能已在配置中关闭');
  // 作者/来源先写入 LTYpicture/attribution.json，再让 git add 把公开标注一起提交
  const pub = await publishPublicAttribution();
  const result = await gitops.sync(cfg, { message: req.body && req.body.message });
  if (Array.isArray(result.steps)) {
    result.steps.unshift({
      step: '公开标注',
      ok: true,
      detail: `${pub.count} 张作者/来源 → LTYpicture/attribution.json${pub.changed ? '' : '（无变化）'}`
    });
  }
  result.publicAttribution = { count: pub.count, changed: pub.changed };
  await history.record(cfg, 'sync', `Git 同步${result.ok ? '成功' : '失败'}${result.detail ? '：' + String(result.detail).slice(0, 120) : ''}`);
  ok(res, result);
}));

// 只推送本地已提交但未推送的提交：用于 commit 成功、push 因网络失败后的补救
app.post('/api/git/push', wrap(async (req, res) => {
  if (cfg.git.enabled === false) return fail(res, 403, '同步功能已在配置中关闭');
  const result = await gitops.pushOnly(cfg);
  // 没有待推送提交时不写历史，避免手动调用产生噪音
  if (!result.ok || (Number(result.ahead) || 0) > 0) {
    await history.record(cfg, 'sync', `Git 推送${result.ok ? '成功' : '失败'}：${String(result.message || '').slice(0, 120)}`);
  }
  ok(res, result);
}));

/* ---------- 操作历史 ---------- */

app.get('/api/history', wrap(async (req, res) => {
  ok(res, await history.list(cfg, req.query.limit, req.query.offset));
}));

/* ---------- 静态资源（Web 界面） ---------- */

// 静态资源固定取自快照内/源码内的 public 目录（ASSET_ROOT），与可写数据根无关。
//
// 缓存策略说明（为什么从 no-store 改成「协商缓存」）：
//  - 旧策略 no-store 会导致每次刷新都把约 560KB 的 HTML/JS/CSS 完整重传一遍；
//    服务端是单线程的，还要同时响应缩略图请求，首屏因此被拖慢。
//  - 新策略 Cache-Control: no-cache + ETag/Last-Modified：浏览器每次仍会向服务端确认，
//    文件一旦改动立刻生效（不会出现「功能改完点击没反应、界面还跑旧脚本」的老问题），
//    但内容没变时服务端只回 304，不再重复传正文。
//  - 同时用 Node 自带的 zlib 对文本资源做 gzip 预压缩，不引入任何第三方依赖，避免改动 exe 体积。
const zlib = require('zlib');
const PUBLIC_DIR = path.join(ASSET_ROOT, 'public');
// 需要 gzip 的扩展名：图片/字体本身已是压缩格式，再压缩只是白烧 CPU，故不列入
const GZIP_EXT = new Set(['.html', '.css', '.js', '.json', '.svg', '.txt', '.map']);
// 超过该大小的单个文本资源不再预压缩，防止压缩结果长期常驻内存（当前前端文件都远小于 2MB）
const GZIP_MAX_BYTES = 2 * 1024 * 1024;
// 压缩结果缓存：key = 文件绝对路径，value = { mtimeMs, size, buf, etag }
// 文件被改动后 mtime/size 变化，下次请求会自动重建对应条目
const gzipCache = new Map();

// 在 express.static 之前拦截：仅处理「客户端声明支持 gzip 的 GET/HEAD 文本资源」
// 其余情况一律 next()，交回 express.static 按原样返回，保证行为不变
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  // 接口请求直接放行：否则每个 API 请求都要多做一次无意义的文件 stat
  if (req.path.startsWith('/api/')) return next();
  if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next();

  // '/' 等价于 /index.html（与 express.static 的 index 默认行为保持一致）
  let relPath;
  try {
    relPath = req.path === '/' ? 'index.html' : decodeURIComponent(req.path.replace(/^\/+/, ''));
  } catch (e) {
    return next(); // 非法 URL 转义：交回后续中间件按原逻辑处理
  }
  const file = path.resolve(PUBLIC_DIR, relPath);
  // 目录穿越防护：解析后的绝对路径必须仍在 public 目录内
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) return next();
  if (!GZIP_EXT.has(path.extname(file).toLowerCase())) return next();

  fsp.stat(file).then((st) => {
    // 目录、超大文件不压缩，交回 static（同样触发不到这里时也不会破坏兜底路由）
    if (!st.isFile() || st.size > GZIP_MAX_BYTES) return next();

    // 缓存命中条件：文件修改时间与体积都没变
    let entry = gzipCache.get(file);
    if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
      const raw = fs.readFileSync(file);
      // level 6 是速度与压缩比的常用折中；该压缩只在文件首次加载或改动后执行一次
      const buf = zlib.gzipSync(raw, { level: 6 });
      // ETag 用「体积 + 修改时间」组成弱校验标识：内容一改，ETag 必然变化，协商缓存随即失效
      const etag = `W/"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}-gz"`;
      entry = { mtimeMs: st.mtimeMs, size: st.size, buf, etag };
      gzipCache.set(file, entry);
    }

    // 公共响应头：类型沿用 express 的扩展名映射，内容编码声明 gzip
    res.type(path.extname(file));
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding'); // 同一 URL 可能返回压缩/未压缩两种内容，缓存需按编码区分
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('ETag', entry.etag);
    res.setHeader('Last-Modified', st.mtime.toUTCString());

    // 协商命中：内容未变，只回 304（不传正文，也不该带 Content-Length）
    if (req.headers['if-none-match'] === entry.etag) {
      res.statusCode = 304;
      res.end();
      return;
    }

    res.setHeader('Content-Length', entry.buf.length);
    res.statusCode = 200;
    if (req.method === 'HEAD') return res.end();
    res.end(entry.buf);
  }).catch(() => next()); // 文件不存在等异常：交回后续中间件（含单页兜底）处理
});

app.use(express.static(PUBLIC_DIR, {
  etag: true,          // 恢复 ETag，浏览器重复请求时可回 304
  lastModified: true,  // 提供修改时间，配合 ETag 做协商
  cacheControl: true,
  // no-cache 而非 no-store：允许缓存但每次必须校验，改动即时生效
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache')
}));
// 单页应用兜底：未匹配路径回到首页
app.get(/^\/(?!api\/).*/, (req, res) => {
  res.sendFile(path.join(ASSET_ROOT, 'public', 'index.html'));
});

/* ---------- 启动 ---------- */

(async () => {
  await ensureDirs();
  await cleanTmp(); // 清理上次异常退出可能遗留的上传暂存文件
  uploader.cleanExpiredPending(cfg).catch((e) => logError('cleanPending', e));
  // 运行期也定期清理过期待裁决文件（用户上传后一直不裁决时兜底，避免磁盘堆积）
  const pendingSweep = setInterval(() => {
    uploader.cleanExpiredPending(cfg).catch((e) => logError('cleanPending', e));
  }, 60 * 60 * 1000);
  pendingSweep.unref && pendingSweep.unref();
  await metadata.load(cfg); // 本地作者/出处标注（manager/.local/metadata.json）
  await loadRules(); // 自动规则（manager/.local/rules.json）
  await loadAutomation(); // 每日自动任务设置（manager/.local/automation.json）
  index = await dedup.loadIndex(cfg);
  // 生成公开的作者/来源文件（作者/来源会随 Git 同步进入仓库）
  schedulePublishPublic(800);

  // 缩略图缓存清理（异步、不阻塞启动）：删除超过保留期的孤儿缓存，防止 .cache 只增不减
  storage.cleanThumbCache(cfg).then((n) => {
    if (n > 0) console.log(`[缓存] 已清理 ${n} 个超期缩略图缓存文件`);
  }).catch((e) => logError('cleanThumbCache', e));

  // 回收站过期清理（异步、不阻塞启动）：入站超过保留期的批次连同文件一起清除
  storage.cleanExpiredTrash(cfg).then(({ batches, freed }) => {
    if (batches > 0) console.log(`[回收站] 已清理 ${batches} 个过期批次，释放 ${storage.humanSize(freed)}`);
  }).catch((e) => logError('cleanExpiredTrash', e));

  // 端口占用自愈：自动递增重试，保证服务总能启动
  let port = Number(cfg.port) || 3210;
  const maxTry = 10;
  for (let i = 0; i < maxTry; i++) {
    try {
      await new Promise((resolve, reject) => {
        const server = app.listen(port, cfg.host, () => resolve(server));
        server.on('error', reject);
      });
      break;
    } catch (e) {
      if (e.code === 'EADDRINUSE' && i < maxTry - 1) {
        console.warn(`[启动] 端口 ${port} 被占用，尝试 ${port + 1}`);
        port += 1;
      } else {
        await logError('startup', e);
        process.exitCode = 1;
        return;
      }
    }
  }

  const url = `http://${cfg.host}:${port}`;
  console.log('──────────────────────────────────────────────');
  console.log('  智能图床管理器已启动（独立模块，未改动原有图床）');
  console.log(`  管理界面：${url}`);
  console.log(`  图库目录：${cfg._paths.imageRoot}`);
  // 安全提示：本工具已移除访问令牌鉴权，没有任何访问控制，
  // 因此非回环监听等同于把图库管理权限交给整个局域网，仅能用于本机自用。
  if (!['127.0.0.1', 'localhost', '::1'].includes(cfg.host)) {
    console.warn(`  [安全提示] 监听地址为 ${cfg.host}（非本机回环），本工具没有任何访问控制，`);
    console.warn('  [安全提示] 局域网内任何设备都能上传/删除图库，建议把 host 改回 127.0.0.1');
  }
  console.log('  按 Ctrl+C 停止服务');
  console.log('──────────────────────────────────────────────');

  // 自动打开浏览器（失败不影响服务）
  if (process.argv.includes('--no-open')) return;
  const { exec } = require('child_process');
  exec(`start "" "${url}"`, { shell: 'cmd.exe' }, () => {});
})().catch(async (e) => {
  // 启动阶段异常兜底：记录日志并以非零码退出，便于排障
  await logError('startup', e);
  process.exitCode = 1;
});
