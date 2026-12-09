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
const links = require('./core/links');
const gitops = require('./core/gitops');
const uploader = require('./core/uploader');
const converter = require('./core/converter');
const rotate = require('./core/rotate');
const organize = require('./core/organize');
const settings = require('./core/settings');
const history = require('./core/history');
const zipstream = require('./core/zipstream');

/* ---------------------------------------------------------------
 * 启动准备：配置、私有目录、索引
 * --------------------------------------------------------------- */
const cfg = loadConfig();

/** 确保模块私有目录存在（全部位于 manager/.cache 与 manager/.trash，不碰图库） */
async function ensureDirs() {
  for (const dir of [cfg._paths.tmpDir, cfg._paths.thumbDir, cfg._paths.logDir, cfg._paths.trashDir]) {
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

/* ---------- 访问令牌鉴权（可选，config.accessToken 非空时启用） ----------
 * 启用场景：监听局域网地址 / 开放外部工具上传时。
 * 放行规则：Authorization: Bearer <token> 或 ?token=<token>（后者给浏览器下载/外部工具用）。
 * 健康检查放行，便于监控探活；比较使用恒定时间算法，避免时序侧信道。 */
function tokenMatch(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
app.use('/api', (req, res, next) => {
  if (!cfg.accessToken) return next();
  if (req.path === '/health') return next();
  const bearer = String(req.headers.authorization || '');
  const token = bearer.startsWith('Bearer ') ? bearer.slice(7)
    : (typeof req.query.token === 'string' ? req.query.token : '');
  if (tokenMatch(token, cfg.accessToken)) return next();
  fail(res, 401, '未授权：缺少或错误的访问令牌');
});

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

// 前端所需配置（脱敏：不暴露服务器内部路径与令牌）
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
  authRequired: !!cfg.accessToken,          // 前端据此决定是否可能弹出令牌输入框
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

async function handleUpload(req, res) {
  if (!req.files || req.files.length === 0) return fail(res, 400, '未收到任何文件');
  // 批级选项：以 JSON 字符串随表单上传，前端传 options 字段
  let opts = {};
  try { opts = JSON.parse(req.body.options || '{}'); } catch (e) { /* 选项解析失败按默认处理 */ }

  const files = req.files.map((f) => ({ tmpPath: f.path, originalName: Buffer.from(f.originalname, 'latin1').toString('utf8') }));
  // 注：multer 在部分环境下按 latin1 传输原始文件名，此处转回 utf8 保证中文名展示正常

  const { results, summary } = await withProcessLock(() => uploader.processBatch(cfg, index, files, opts));
  await history.record(cfg, 'upload',
    `上传 ${summary.total} 张：成功 ${summary.ok} · 重复 ${summary.duplicate} · 失败 ${summary.failed}`,
    { via: 'web', ok: summary.ok, failed: summary.failed });
  ok(res, { results, summary });
}

app.post('/api/upload', wrap(uploadHandler));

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
    linkType: pick('linkType') || cfg.linkFormat
  };
  const files = req.files.map((f) => ({ tmpPath: f.path, originalName: Buffer.from(f.originalname, 'latin1').toString('utf8') }));
  const { results, summary } = await withProcessLock(() => uploader.processBatch(cfg, index, files, opts));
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

/** 用缩略图缩到 1×1 得到整体平均色；透明背景按白底处理，避免 PNG 变成黑色 */
async function averageColorOf(cfg, rel) {
  const buf = await storage.makeThumbnail(cfg, rel, 96);
  const raw = await sharp(buf)
    .flatten({ background: '#ffffff' })
    .resize(1, 1, { fit: 'fill' })
    .removeAlpha()
    .raw()
    .toBuffer();
  if (raw.length < 3) throw new Error('无法读取颜色');
  return '#' + [raw[0], raw[1], raw[2]].map((n) => Number(n).toString(16).padStart(2, '0')).join('');
}

app.get('/api/images', wrap(async (req, res) => {
  // 复用带 TTL 的扫描结果：与 /api/stats 并发时只扫一次库，消除重复 stat 与索引竞态
  await getIndex();
  ok(res, storage.listImages(index, cfg, {
    category: req.query.category, format: req.query.format, q: req.query.q,
    minSize: req.query.minSize, minWidth: req.query.minWidth
  }));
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
  const colors = {};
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
      const it = index.items[rel];
      if (!it) { failed[rel] = '图片不在索引中'; continue; }
      const hit = cache[rel];
      if (hit && hit.mtime === it.mtime && hit.size === it.size && hit.color) {
        colors[rel] = hit.color;
        cached += 1;
        continue;
      }
      try {
        const color = await averageColorOf(cfg, rel);
        cache[rel] = { mtime: it.mtime, size: it.size, color };
        colors[rel] = color;
        analyzed += 1;
        changed = true;
      } catch (e) {
        failed[rel] = e.message || '颜色分析失败';
      }
    }
  });
  await Promise.all(workers);
  if (changed) await saveColorCache();
  ok(res, { colors, failed, analyzed, cached });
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
    res.set('Cache-Control', 'public, max-age=86400'); // 缓存键含 mtime，图片更新自动失效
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
  const groups = dedup.findDuplicateGroups(index, threshold, muted, { cfg, cropThreshold });
  // 组内附带缩略图信息 + 方向 + 默认保留标记，前端直接渲染
  const decorate = (group) => {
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
  };
  const data = {
    exactGroups: groups.exactGroups.map(decorate),
    similarGroups: groups.similarGroups.map(decorate),
    keepPriority: dedup.keepPriorityOf(cfg),
    cropThreshold,
    scanned: Object.keys(index.items).length,
    ignoredPairs: muted.size
  };
  dupScanCache = { key: cacheKey, data };
  ok(res, data);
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
  for (const rel of paths) {
    const abs = safeJoinImage(cfg, rel);
    if (!abs) { results.push({ rel, ok: false, error: '非法路径' }); continue; }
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

      // 替换原图：原文件移入回收站（可恢复），并从索引移除
      let trashed = false;
      if (replaceOriginal) {
        dedup.deleteIndexItem(index, rel);
        await storage.moveToTrash(cfg, [rel]);
        trashed = true;
      }
      results.push({
        rel, ok: true, newRel, converted: processed.converted,
        notice: processed.notice || '', trashed,
        url: safeLink(newRel, chosenLinkType)
      });
    } catch (e) {
      results.push({ rel, ok: false, error: e.message }); // 单文件失败不阻断批次
    }
  }
  // 批末一次性持久化索引（仅当本批确有成功转换时），避免逐张写盘
  if (results.some((r) => r.ok)) await dedup.saveIndex(cfg, index);
  const convOk = results.filter((r) => r.ok && !r.skipped).length;
  await history.record(cfg, 'convert',
    `批量转换 ${convOk} 张为 ${target.toUpperCase()}${replaceOriginal ? '（原图已入回收站）' : ''}`,
    { target, ok: convOk, skipped: results.filter((r) => r.skipped).length, failed: results.filter((r) => !r.ok).length });
  ok(res, { results });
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

  // 旋转后可能移动分类并重新分配编号，与上传/转换共用同一把编号锁
  const results = await withProcessLock(() => rotate.rotateImages(cfg, index, paths, {
    angle: deg,
    reclassify: reclassify !== false,
    quality: cfg.upload.quality
  }));

  const okResults = results.filter((r) => r.ok && !r.skipped);
  if (okResults.length > 0) {
    await dedup.saveIndex(cfg, index);
    if (okResults.some((r) => r.moved)) await dedup.pruneIgnorePairs(cfg, index);
  }
  const movedN = okResults.filter((r) => r.moved).length;
  const skippedN = results.filter((r) => r.skipped).length;
  const failedN = results.filter((r) => !r.ok).length;
  const angleLabel = deg === 90 ? '顺时针 90°' : deg === -90 ? '逆时针 90°' : '180°';
  await history.record(cfg, 'rotate',
    `旋转 ${okResults.length} 张（${angleLabel}）${movedN ? ` · ${movedN} 张已归类` : ''}${skippedN ? ` · 跳过 ${skippedN} 张` : ''}${failedN ? ` · 失败 ${failedN} 张` : ''}`,
    { angle: deg, ok: okResults.length, moved: movedN, skipped: skippedN, failed: failedN });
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
  const maxBytes = (Number(cfg.upload.maxFileMB) || 60) * 1024 * 1024;
  let response;
  try {
    response = await fetch(u, { signal: AbortSignal.timeout(60000), redirect: 'follow' });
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
    await history.record(cfg, 'upload',
      `URL 导入 ${base}：成功 ${summary.ok} · 重复 ${summary.duplicate} · 失败 ${summary.failed}`,
      { via: 'url', url: u.href });
    ok(res, { results, summary });
  } catch (e) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw e;
  }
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
    moved: movedOk, failed: result.moved.length - movedOk, rel: singleRel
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
    keepPriority: dedup.keepPriorityOf(cfg)
  });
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
    groups: results.length, moved: movedOk, failed: failedN
  });
  ok(res, {
    groups: results,
    kept: results.length,
    trashed: movedOk,
    failed: failedN,
    trash: result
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
    res.set('Cache-Control', 'public, max-age=86400');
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
  const result = await storage.restoreBatch(cfg, batchId);
  const scan = await dedup.scanLibrary(cfg, { deep: false });
  index.items = scan.items;
  const restoredN = Array.isArray(result.restored) ? result.restored.filter((r) => !r.error).length : 0;
  await history.record(cfg, 'restore', `整批恢复回收站批次（${restoredN} 张）`);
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
    await history.record(cfg, 'move',
      `移动 ${movedCount} 张到 ${category}${theme ? ' · ' + theme : ''}`, { category, theme, moved: movedCount });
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
      `编号规整 ${norm}：填补 ${result.filled} 个空位，重命名 ${result.renumbered} 张（保持 ${result.alreadyInPlace} 张不变）`);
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
      `手动排序 ${norm}：重命名 ${result.renumbered} 张（共 ${result.total} 张，${result.unchanged} 张保持原名）`);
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
  await history.record(cfg, 'rename-theme', `表情包主题改名：${from} → ${to}`);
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
  await history.record(cfg, 'undo', `撤销重命名/移动 ${pairs.length} 张`);
  ok(res, { restored: pairs.length });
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
  const result = await gitops.sync(cfg, { message: req.body && req.body.message });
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
// 显式禁用一切缓存（no-store）：本管理器为本地单机工具，静态资源无缓存收益，
// 若依赖浏览器默认的启发式缓存，会导致「前端文件已更新、界面仍跑旧脚本」的排查困扰
// （典型表现：功能改完点击无反应，但服务端接口实测正常）。
app.use(express.static(path.join(ASSET_ROOT, 'public'), {
  etag: false,
  lastModified: false,
  cacheControl: true,
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-store')
}));
// 单页应用兜底：未匹配路径回到首页
app.get(/^\/(?!api\/).*/, (req, res) => {
  res.sendFile(path.join(ASSET_ROOT, 'public', 'index.html'));
});

/* ---------- 启动 ---------- */

(async () => {
  await ensureDirs();
  await cleanTmp(); // 清理上次异常退出可能遗留的上传暂存文件
  index = await dedup.loadIndex(cfg);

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
  // 安全提示：非回环监听时必须配合访问令牌，否则等同于把图库管理权交给整个局域网
  if (!['127.0.0.1', 'localhost', '::1'].includes(cfg.host)) {
    if (cfg.accessToken) {
      console.log('  访问令牌：已启用（局域网访问需凭令牌）');
    } else {
      console.warn(`  [安全告警] 监听地址为 ${cfg.host}（非本机回环）且未配置 accessToken！`);
      console.warn('  [安全告警] 局域网内任何设备都可上传/删除你的图库，请立即在 config.json 设置 accessToken');
    }
  } else if (cfg.accessToken) {
    console.log('  访问令牌：已启用');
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
