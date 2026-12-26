'use strict';
/**
 * 模块：重复图片智能检测 + 图库索引缓存
 * ---------------------------------------------------------------
 * 两级检测策略：
 *  1. MD5 字节级哈希  ：完全相同的文件（同一张图重复上传）——判定"完全重复"
 *  2. dHash 感知哈希  ：将图片缩放为 9×8 灰度格，比较每行相邻像素明暗梯度，
 *     得到 64 位指纹；两张图指纹的"汉明距离"≤ 阈值（默认 5）判定"疑似相似"
 *
 * 归组范围：壁纸三分类（横图/方图/竖图）跨目录统一比对；表情包只在各自
 * 主题目录（emoticon/<主题>/）内比对，不跨主题、不跨分类。同一张作品的不同
 * 方向版本若指纹相近会进入同一组。
 *
 * 局部裁切识别：跨方向（竖图是横图的一部分截取）和同方向（横图被二次裁切后
 * 宽高比明显变化，如 4800×2620 → 1852×1080）都会在整图 dHash 不命中时，
 * 用多位置裁切指纹 / 缩略图滑窗 NCC 兜底；只剩约 10% 面积的同方向细节裁切，
 * 另走 patch dHash 粗筛 + 96px 局部 NCC 复核；同图异字/局部覆盖（同一海报的
 * 有字/无字版）用 8×4 分块灰度相关中位数识别，文字/Logo 只破坏部分区块也能归组。
 * 跨方向裁切若因缩放/水印/重绘导致一维 NCC 只有 0.5~0.7，再用 72px 多尺度
 * patch dHash 粗筛 + 96px 二维缩放/平移 NCC 对齐 + 8×4 分块相关兜底；
 * 若竖图是横图去水印/局部重绘后再裁切，则用 3×3 局部分块的一致变换识别。
 *
 * 保留规则（清理相似/重复组时的默认决策）：
 *  - 跨方向局部裁切组、以及宽高比差异明显（≥2%）的同方向裁切组：
 *    智能识别哪张是被截取的图，保留完整原图、去除截取版本，
 *    不再按方向强制保留（完整图可能是横图，也可能是竖图/方图）
 *  - 其他组：横图 > 方图 > 竖图；同方向面积差 >1% 时保留面积更大者，
 *    面积差 ≤1% 时优先文件体积更大（质量更高）的一张。
 *    可通过 dedup.keepPriority 覆盖顺序。
 *
 * 索引缓存（.cache/index.json）：
 *  - 记录每个图库文件的 mtime/size/宽高/md5/dhash
 *  - 增量策略：mtime 与 size 均未变化的文件直接复用缓存哈希，只对新文件/变更文件
 *    重新计算，全量扫描时性能开销极小
 *  - 索引文件仅存于 manager/.cache/（模块私有目录，已列入 .gitignore）
 */

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const sharp = require('sharp');

/** 图库内认可的图片扩展名（小写） */
function extSetOf(cfg) {
  return new Set(cfg.naming.allowedExt.map((e) => e.toLowerCase()));
}

/** 计算字节级 MD5 */
function md5Of(buffer) {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

/**
 * 计算 dHash 感知指纹：
 *  1. 忽略 EXIF 方向差异（rotate），缩放到 9×8 灰度（fit:fill 拉伸，保留整体明暗结构）
 *  2. 每行 9 个像素产生 8 个相邻差值，8 行共 64 位
 *  3. 输出 16 位十六进制字符串
 */
async function dhashOf(buffer) {
  const { data } = await sharp(buffer)
    .rotate()
    .resize(9, 8, { fit: 'fill' })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let hex = '';
  for (let y = 0; y < 8; y++) {
    let bits = 0;
    for (let x = 0; x < 8; x++) {
      bits = (bits << 1) | (data[y * 9 + x] < data[y * 9 + x + 1] ? 1 : 0);
    }
    hex += bits.toString(16).padStart(2, '0');
  }
  return hex;
}

/** 4 位十六进制值 → 二进制 1 的个数（查表比逐位循环快，跨方向裁切比对次数多） */
const POPCOUNT4 = new Uint8Array(16);
for (let i = 0; i < 16; i++) POPCOUNT4[i] = (i & 1) + ((i >> 1) & 1) + ((i >> 2) & 1) + ((i >> 3) & 1);

/** ASCII 十六进制字符 → 4 位值。旧实现每个字符 parseInt，查重热路径上会调用千万次，
 *  改成 charCode 直查表后去掉解析开销（非 hex 字符落到 0，指纹本身只含 0-9a-f）。 */
const HEX_VALUE = new Uint8Array(128);
for (let i = 0; i < 10; i++) HEX_VALUE[48 + i] = i;          // '0'-'9'
for (let i = 0; i < 6; i++) {
  HEX_VALUE[97 + i] = 10 + i;                                // 'a'-'f'
  HEX_VALUE[65 + i] = 10 + i;                                // 'A'-'F'
}

/** 汉明距离：两个 64 位指纹（16 hex）逐位比较不同位的数量 */
function hammingDistance(a, b) {
  if (!a || !b || a.length !== b.length) return 64; // 缺失指纹按"最不相似"处理
  if (a === b) return 0;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca > 127 || cb > 127) return 64; // 非 ASCII 不可能是合法指纹
    diff += POPCOUNT4[HEX_VALUE[ca] ^ HEX_VALUE[cb]];
  }
  return diff;
}

/* ---------------------------------------------------------------
 * 跨方向局部裁切指纹
 * ---------------------------------------------------------------
 * 问题：竖图可能是横图的一部分截取（或反过来）。整图 dHash 会把两张图各自
 * 拉伸到 9×8，截取导致的内容范围不同，距离通常很大，无法归组。
 *
 * 方案：为每张壁纸额外保存一组"多位置、多宽高比"的裁切指纹：
 *  - 横图保存竖裁切 + 方裁切（横图内部可能包含一张竖图）
 *  - 竖图保存横裁切 + 方裁切（竖图内部可能包含一张横图）
 *  - 方图保存横裁切 + 竖裁切
 * 每个宽高比在 0%/25%/50%/75%/100% 五个位置各取一次，覆盖常见的居中/偏左/偏右截取。
 *
 * 实现：先把图片转正并缩到最长边 512px 的灰度图，建立积分图；任意矩形区域的
 * 平均值 O(1) 可得，因此 9×8 指纹的计算非常快，且整图与裁切指纹使用完全相同的
 * 采样方式，跨方向比较不会因重采样差异产生假距离。
 *
 * 比较：固定位置裁切指纹用于跨方向快速命中；滑窗 NCC 跨方向始终启用，
 * 同方向则在宽高比明显不同时启用（见 sameOrientationCropCandidate）。
 */

const CROP_VERSION = 3; // v3 = 缩略图提升到 96px + 小裁切 patch/NCC 复核
const CROP_MAX_DIM = 512; // 裁切指纹的工作分辨率：9×8 输出足够，512px 兼顾细长裁切
const CROP_POSITIONS = [0, 0.25, 0.5, 0.75, 1];
const CROP_PORTRAIT_AR = [0.5625, 0.6667, 0.75]; // 9:16 / 2:3 / 3:4
const CROP_LANDSCAPE_AR = [1.3333, 1.5, 1.7778]; // 4:3 / 3:2 / 16:9
const CROP_AR_BY_ORIENTATION = {
  heng: [...CROP_PORTRAIT_AR, 1],
  shu: [...CROP_LANDSCAPE_AR, 1],
  avatar: [...CROP_PORTRAIT_AR, ...CROP_LANDSCAPE_AR]
};
/** 整图宽高比与裁切目标宽高比的最大相对偏差（30% 足以覆盖 0.63~0.75 等常见竖图比例） */
const CROP_AR_TOLERANCE = 0.3;

/* ---- 滑窗 NCC 参数 ----
 * 固定位置的裁切指纹只能命中"恰好对齐"的截图；真实截图位置任意。
 * 这里额外保存一张最长边 96px 的灰度缩略图 + 32 段行列投影：
 *  - 行列投影做廉价预筛（不相关的图直接挡掉）
 *  - 预筛通过后，把两张缩略图归一化到 48px，沿被裁切的方向逐像素滑动求 NCC
 * 实测本图库：两对真实局部裁切 NCC = 0.995 / 0.958，最高误报 0.82。
 */
const CROP_THUMB_MAX = 96; // 96px 才能分辨约 10% 面积的细节裁切
const CROP_PROFILE_SAMPLES = 32;
/* 投影预筛阈值：真实裁切可能只覆盖原图的局部区间，整轴投影相关会被稀释
 * （实测 heng/0005 + shu/0009 这对真裁切仅 0.71）。0.7 仍能挡掉约 85% 的无关
 * 组合，同时放行这批低投影真命中；最终由 NCC ≥ 0.9 判定。 */
const CROP_PROFILE_MIN = 0.7;
/** 同方向也做局部裁切复核的最小宽高比相对差异：低于该值构图窗口基本一致，交给整图 dHash */
const CROP_SAME_AR_DIFF_MIN = 0.02;
const CROP_NCC_SIZE = 48;
const CROP_NCC_MIN = 0.9;
/* 两级 NCC：先用 24px 缩略图做廉价预筛，分数低于 0.6 的组合直接放弃；
 * 通过后再用 48px 精算。24px 的像素/偏移量约为 48px 的 1/8，可把大量
 * “投影碰巧相关但内容无关”的候选挡在精算之前。阈值取 0.6 偏保守，
 * 明显低于真实裁切在 24px 下的相关度，避免漏判。 */
const CROP_NCC_PREFLIGHT_SIZE = 24;
const CROP_NCC_PREFLIGHT_MIN = 0.6;
/* 灰区缩放复核：同一作品如果被缩放后再裁切，固定 48px 归一化的 NCC 会掉到 0.82~0.90。
 * 对灰区候选再做 ±6% 的小范围缩放搜索即可把真命中拉回 0.92+，而无关图仍 <0.81。
 * 只对灰区候选执行，全库通常只有十几对，开销可忽略。 */
const CROP_NCC_REFINE_MIN = 0.75;
const CROP_REFINE_SCALES = [0.94, 0.97, 1.03, 1.06];
/* 二维缩放+平移复核：裁切图可能同时在两个方向被缩放和裁切，一维滑窗无法对齐。
 * 直接用 96px 原始缩略图（不先归一化），在完整图内按多种缩放比例二维滑窗；
 * 要求裁切区域至少覆盖完整图面积的 20%，避免小区域碰巧高相关。 */
const CROP_NCC_2D_MIN = 0.78;
const CROP_2D_MIN_COVERAGE = 0.2;
const CROP_2D_SCALE_MIN = 0.3;
const CROP_2D_SCALE_STEP = 0.01;
/* 二维搜索粗到细：旧实现每个候选要扫 70 档尺度 × 全位置，单对约 90ms。
 * 先用 3% 尺度步长 + 2px 位置步长粗搜，再在最佳点 ±3% / ±3px 内按原步长细化。
 * 只影响搜索路径，不改变 NCC 阈值与判定结果。 */
const CROP_2D_COARSE_SCALE_STEP = 0.03;
const CROP_2D_COARSE_POS_STEP = 2;
const CROP_2D_REFINE_SCALE = 0.03;
const CROP_2D_REFINE_POS = 3;
/* 同方向“细节裁切”通道：一张图可能只保留另一张约 10% 面积的一块。
 * 72px 缩略图上该区域仅二十几像素，NCC 低于 0.9；这里先用多尺度 patch dHash
 * 在 72px 上廉价筛出候选，再用 96px 缩略图在候选位置做局部 NCC 验证。
 * 只处理同方向、面积比 ≤25%、宽高比差 ≤5% 的组合，避免全量高分辨率搜索。 */
const CROP_SMALL_AREA_MAX = 0.25;
const CROP_SMALL_AR_DIFF = 0.05;
const CROP_SMALL_PATCH_MAX = 14;
const CROP_PATCH_THUMB_MAX = 72;
const CROP_PATCH_SCALE_STEP = 0.02;
const CROP_PATCH_PX_STEP = 0.125;
const CROP_PATCH_PY_STEP = 0.0625;
/* 粗到细搜索：旧实现每对候选都要跑 1400~3200 次 patch 指纹，95% 以上在证明
 * “不相关”上浪费。先用稀疏网格（尺度步长 0.1、位置步长 0.125）粗搜，粗搜
 * 距离超过 24 直接放弃；命中才在最佳点附近用原细步长复核。 */
const CROP_PATCH_COARSE_SCALE_STEP = 0.1;
const CROP_PATCH_COARSE_POS_STEP = 0.125;
const CROP_PATCH_COARSE_MAX = 30; // 宽松门槛，只用于决定是否进入细搜；最终仍按 14 判定
/* 同图异字/局部覆盖版本：同方向、同构图，但一张图带 Logo/文字/大色块。
 * 文字只破坏部分区块，把 96px 缩略图切成 8×4 格，逐格算灰度相关并取中位数；
 * 实测真对（有字/无字海报）中位数 0.995，同构图无关对最高仅 0.529。 */
const CROP_TEXT_AR_DIFF = 0.02;
const CROP_TEXT_COLS = 8;
const CROP_TEXT_ROWS = 4;
const CROP_TEXT_MEDIAN_MIN = 0.9;
const CROP_TEXT_MIN_CELLS = 16; // 8×4=32 格，至少一半有效格（排除大面积纯色）
/* 跨方向低分裁切兜底：真实竖图/横图裁切可能经过缩放、加字或重新渲染，一维 NCC 只有
 * 0.5~0.7，二维 NCC 也达不到 0.9，但对应窗口的局部结构仍然高度一致。
 *  1. 多尺度 patch dHash 廉价筛出“完整图里确实存在相似窗口”的候选；
 *  2. 二维 NCC 在完整图内对齐缩放比例与偏移；
 *  3. 在最佳对齐处做 8×4 分块灰度相关，取中位数与 ≥0.8 块占比。
 * 实测 竖0027+横0552：patch 距离 1，二维 NCC 0.812，分块中位数 0.887、≥0.8 块占 75%；
 * 其余 29 对 patch 距离 ≤10 的候选分块中位数均 ≤0.355、≥0.8 块占比 ≤0.04。
 * 分块指标只统计有效块（纯色块方差为 0 时跳过），因此文字/水印/大色块只破坏局部。 */
const CROSS_PREFLIGHT_MIN = 0.55; // 24px 一维 NCC 下限（低于常规 0.6 预筛）
const CROSS_NCC_MIN = 0.5; // 48px 一维 NCC 下限，避免对完全无关的图做 patch 搜索
const CROSS_PATCH_SCALES = [0.5, 0.6, 0.7, 0.8, 0.9, 1];
const CROSS_PATCH_POSITIONS = [0, 0.25, 0.5, 0.75, 1];
const CROSS_PATCH_MAX = 10; // patch dHash 最大汉明距离；真命中实测 1~3
const CROSS_PATCH_MIN_AREA = 0.03; // 小于 3% 面积的裁切交给其他通道/不处理
const CROSS_2D_MIN = 0.75; // 二维 NCC 仅作粗对齐门槛，最终由分块指标判定
const CROSS_BLOCK_COLS = 8;
const CROSS_BLOCK_ROWS = 4;
const CROSS_BLOCK_MEDIAN_MIN = 0.75;
const CROSS_BLOCK_FRAC_MIN = 0.5;
const CROSS_BLOCK_MIN_CELLS = 16;
/* 同作品“去水印/局部重绘 + 竖裁切”衍生版本：
 * 横图去掉水印后裁成竖图时，水印区/脸部可能被重绘，整图 NCC 只有 0.60~0.75，
 * 但身体、服装、背景仍能在同一变换下对齐。这里把竖图切成 3×3 块，逐块在横图中
 * 搜索最佳 NCC，并把每块的最佳位置换算成“整张竖图”的缩放/平移；若至少 5 块
 * 指向同一变换（其中至少 4 块 NCC ≥0.75），判定为同作品衍生裁切。
 * 仅处理 2:3 左右的竖图、面积占横图 3%~12% 的低分候选，避免全库高开销搜索。
 * 实测 横0589+竖0008：8 块有效，5 块一致（4 块强相关）；无关的横0061+竖0308
 * 只有 4 块一致（3 块强相关），会被拒绝。 */
const WM_PROFILE_MIN = 0.9;
const WM_AREA_MIN = 0.03;
const WM_AREA_MAX = 0.12;
const WM_CROP_AR_MIN = 0.55;
const WM_CROP_AR_MAX = 0.8;
const WM_NCC_MIN = 0.6;
const WM_NCC_MAX = 0.75;
const WM_PATCH_COLS = 3;
const WM_PATCH_ROWS = 3;
const WM_PATCH_SCALE_MIN = 0.4;
const WM_PATCH_SCALE_MAX = 0.85;
const WM_PATCH_SCALE_STEP = 0.02;
const WM_PATCH_SCORE_MIN = 0.7;
const WM_PATCH_STRONG_MIN = 0.75;
const WM_CONSENSUS_SCALE = 0.09;
const WM_CONSENSUS_TX = 4;
const WM_CONSENSUS_TY = 5;
const WM_CONSENSUS_MIN = 5;
const WM_STRONG_MIN = 4;

/** 索引条目的宽高比；尺寸缺失返回 0 */
function arOf(item) {
  const w = Number(item && item.w) || 0;
  const h = Number(item && item.h) || 0;
  return w > 0 && h > 0 ? w / h : 0;
}

/**
 * 同方向是否值得做局部裁切复核。
 * 宽高比差异小说明两张图的构图窗口基本一致，整图 dHash 足够；差异明显
 * （如 1.832 vs 1.715）往往是二次裁切/重新构图，dHash 会因内容窗口不同而失真。
 */
function sameOrientationCropCandidate(a, b) {
  const arA = arOf(a);
  const arB = arOf(b);
  if (!arA || !arB) return false;
  return Math.abs(arA - arB) / Math.max(arA, arB) >= CROP_SAME_AR_DIFF_MIN;
}

/**
 * 每图描述量缓存（方向 / 宽高比 / 面积 / 是否壁纸）。
 * 全库查重会做上百万次两两比较，这些量只与图片本身和当前配置有关；
 * 重复跑路径正则与除法会被比较次数放大。WeakMap 以条目对象为键，
 * 不往索引数据里塞字段；配置对象变化时自动失效（测试会传不同的 cfg）。
 */
const itemDescCache = new WeakMap();
function descOf(item, cfg) {
  if (!item) return null;
  const hit = itemDescCache.get(item);
  if (hit && hit.cfg === cfg) return hit;
  const d = {
    cfg,
    // rel 为空时返回 false；需要"无 rel 也放行"语义的调用方自行用 rel 判断
    wp: isWallpaperRel(item.rel, cfg),
    orient: orientationOfItem(item, cfg),
    ar: arOf(item),
    area: (Number(item.w) || 0) * (Number(item.h) || 0),
    emoticon: emoticonThemeOf(item.rel, cfg)
  };
  itemDescCache.set(item, d);
  return d;
}

/** 壁纸目录正则（按配置缓存，避免逐文件重复构造；支持自定义 wallpaperDir） */
let wallpaperReCache = { base: '', re: null };
function wallpaperDirRe(cfg) {
  const base = (cfg && cfg.classify && cfg.classify.wallpaperDir) || 'wallpapers&illustration';
  if (wallpaperReCache.base !== base) {
    const escaped = String(base).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    wallpaperReCache = { base, re: new RegExp(`^${escaped}/(heng|avatar|shu)/`) };
  }
  return wallpaperReCache.re;
}

/** 裁切指纹只对壁纸三分类有意义：表情包/临时目录不参与跨方向裁切匹配 */
function isWallpaperRel(rel, cfg) {
  return wallpaperDirRe(cfg).test(String(rel || ''));
}

/**
 * 表情包主题目录：
 *  - 非表情包路径返回 null
 *  - emoticon/<主题>/... 返回主题名（同一主题下的子目录视为同一作用域）
 *  - 直接位于 emoticon/ 根目录返回 ''
 */
function emoticonThemeOf(rel, cfg) {
  const base = String((cfg && cfg.classify && cfg.classify.emoticonDir) || 'emoticon')
    .replace(/\\/g, '/').replace(/\/+$/, '');
  const p = String(rel || '').replace(/\\/g, '/');
  if (!p.startsWith(`${base}/`)) return null;
  const rest = p.slice(base.length + 1);
  const slash = rest.indexOf('/');
  return slash < 0 ? '' : rest.slice(0, slash);
}

/**
 * 表情包只在各自主题目录内比对，不跨文件夹：
 *  - 双方都不是表情包 → 允许（壁纸仍按横/方/竖跨目录比对）
 *  - 任一方是表情包 → 必须双方同属一个主题目录
 */
function emoticonPairAllowed(aRel, bRel, cfg) {
  const ta = emoticonThemeOf(aRel, cfg);
  const tb = emoticonThemeOf(bRel, cfg);
  if (ta === null && tb === null) return true;
  return ta !== null && ta === tb;
}

/** 灰度图积分图：任意矩形像素和可 O(1) 求出 */
function buildIntegral(data, width, height) {
  const I = new Uint32Array((width + 1) * (height + 1));
  for (let y = 1; y <= height; y++) {
    let row = 0;
    for (let x = 1; x <= width; x++) {
      row += data[(y - 1) * width + (x - 1)];
      I[y * (width + 1) + x] = I[(y - 1) * (width + 1) + x] + row;
    }
  }
  return I;
}

/* hashRect 在局部裁切搜索里会被调用数百万次；复用同一块 72 元素暂存区，
 * 避免每次 new Float64Array 造成分配/GC 抖动（单线程同步调用，无重入）。 */
const HASH_RECT_VALS = new Float64Array(72);

/** 对积分图中的任意矩形计算 9×8 dHash（与整图使用同一套采样） */
function hashRect(I, width, x0, y0, x1, y1) {
  const vals = HASH_RECT_VALS;
  const stride = width + 1;
  const dx = x1 - x0;
  const dy = y1 - y0;
  for (let ty = 0; ty < 8; ty++) {
    const ya = Math.floor(y0 + dy * ty / 8);
    const yb = Math.max(ya + 1, Math.floor(y0 + dy * (ty + 1) / 8));
    const row0 = ya * stride;
    const row1 = yb * stride;
    for (let tx = 0; tx < 9; tx++) {
      const xa = Math.floor(x0 + dx * tx / 9);
      const xb = Math.max(xa + 1, Math.floor(x0 + dx * (tx + 1) / 9));
      // 内联 rectAverage：省掉 72 次函数调用
      const sum = I[row1 + xb] - I[row0 + xb] - I[row1 + xa] + I[row0 + xa];
      vals[ty * 9 + tx] = sum / ((xb - xa) * (yb - ya));
    }
  }
  let hex = '';
  for (let ty = 0; ty < 8; ty++) {
    let bits = 0;
    for (let tx = 0; tx < 8; tx++) {
      bits = (bits << 1) | (vals[ty * 9 + tx] < vals[ty * 9 + tx + 1] ? 1 : 0);
    }
    hex += bits.toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * 32 段行列投影：每行/每列的平均灰度，再归一化为零均值、单位方差。
 * 用于 NCC 前的廉价预筛——裁剪后的图沿"未裁切轴"的投影应与原图高度相关。
 */
function profilesOf(data, width, height) {
  const n = CROP_PROFILE_SAMPLES;
  const row = new Float64Array(n);
  const col = new Float64Array(n);
  const rowCount = new Uint32Array(n);
  const colCount = new Uint32Array(n);
  for (let y = 0; y < height; y++) {
    const ry = Math.min(n - 1, Math.floor(y * n / height));
    for (let x = 0; x < width; x++) {
      const v = data[y * width + x];
      const cx = Math.min(n - 1, Math.floor(x * n / width));
      row[ry] += v; rowCount[ry]++;
      col[cx] += v; colCount[cx]++;
    }
  }
  const normalize = (arr, counts) => {
    const vals = new Array(n);
    for (let i = 0; i < n; i++) vals[i] = counts[i] ? arr[i] / counts[i] : 0;
    const mean = vals.reduce((s, v) => s + v, 0) / n;
    let variance = 0;
    for (const v of vals) variance += (v - mean) * (v - mean);
    const sd = Math.sqrt(variance / n) || 1;
    return vals.map((v) => Math.round(((v - mean) / sd) * 10000) / 10000);
  };
  return { row: normalize(row, rowCount), col: normalize(col, colCount) };
}

/**
 * 计算一张图片的裁切识别数据：
 *  - chash / crops：整图 + 多位置裁切指纹（固定位置，快速命中）
 *  - thumb / rowProf / colProf：最长边 96px 灰度缩略图与行列投影（任意位置滑窗 NCC）
 * 只解码一次：先按 EXIF 转正并缩到最长边 512px，再建积分图 / 生成缩略图。
 *
 * @returns {Promise<{chash:string, crops:Array<[number,...string]>, cropVersion:number,
 *   thumb:{w:number,h:number,data:string}, rowProf:number[], colProf:number[]}>}
 *   crops 形如 [[0.5625, 'hash1', 'hash2', ...], ...]，同一宽高比下重复的位置指纹已去重
 */
async function cropHashesOf(buffer, cfg) {
  const { data, info } = await sharp(buffer)
    .rotate()
    .resize({ width: CROP_MAX_DIM, height: CROP_MAX_DIM, fit: 'inside', withoutEnlargement: true })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const width = info.width;
  const height = info.height;
  if (!width || !height) throw new Error('无法读取图片尺寸');
  if (info.channels !== 1) throw new Error('灰度转换未得到单通道数据');

  const integral = buildIntegral(data, width, height);
  const chash = hashRect(integral, width, 0, 0, width, height);
  const orientation = orientationOf(width, height, cfg);
  const ars = CROP_AR_BY_ORIENTATION[orientation] || [...CROP_PORTRAIT_AR, ...CROP_LANDSCAPE_AR, 1];

  const crops = [];
  for (const ar of ars) {
    let cw, ch;
    if (ar < width / height) { ch = height; cw = Math.round(height * ar); }
    else { cw = width; ch = Math.round(width / ar); }
    cw = Math.max(1, Math.min(width, cw));
    ch = Math.max(1, Math.min(height, ch));

    const hashes = [];
    for (const pos of CROP_POSITIONS) {
      const x = Math.round((width - cw) * pos);
      const y = Math.round((height - ch) * pos);
      hashes.push(hashRect(integral, width, x, y, x + cw, y + ch));
    }
    crops.push([ar, ...new Set(hashes)]); // 宽高比与图片一致时五个位置相同，去重
  }

  // 缩略图：从 512px 灰度图再缩到最长边 96px，用于任意位置的滑窗 NCC / 局部验证
  const { data: thumbData, info: thumbInfo } = await sharp(data, {
    raw: { width, height, channels: 1 }
  })
    .resize({ width: CROP_THUMB_MAX, height: CROP_THUMB_MAX, fit: 'inside', withoutEnlargement: true })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { row, col } = profilesOf(thumbData, thumbInfo.width, thumbInfo.height);

  return {
    chash,
    crops,
    cropVersion: CROP_VERSION,
    thumb: {
      w: thumbInfo.width,
      h: thumbInfo.height,
      data: thumbData.toString('base64')
    },
    rowProf: row,
    colProf: col
  };
}

/** 在裁切指纹组中找与目标宽高比匹配、汉明距离最小的一条 */
function bestCropMatch(chash, crops, targetAR) {
  let best = 64;
  if (!chash || !Array.isArray(crops) || !targetAR) return best;
  for (const group of crops) {
    const ar = Number(group[0]);
    if (!Number.isFinite(ar) || ar <= 0) continue;
    if (Math.abs(ar - targetAR) / targetAR > CROP_AR_TOLERANCE) continue;
    for (let i = 1; i < group.length; i++) {
      const d = hammingDistance(chash, group[i]);
      if (d < best) best = d;
    }
  }
  return best;
}

/**
 * 跨方向裁切相似度：仅当两张图方向不同时启用（固定位置裁切指纹只为跨方向生成）。
 * 双向比较——A 的整图可能对应 B 的某个部位，反之亦然。
 * 同方向的二次裁切没有对应宽高比的裁切指纹，由 nccCropMatch 兜底。
 * @returns {number|null} 命中返回最小距离，未命中返回 null
 */
function cropDistanceOf(a, b, cropThreshold, cfg) {
  if (!a || !b || !a.chash || !b.chash || !Array.isArray(a.crops) || !Array.isArray(b.crops)) return null;
  const da = descOf(a, cfg);
  const db = descOf(b, cfg);
  // 仅壁纸三分类参与裁切比对（旧索引若给表情包残留过裁切指纹，这里直接拒绝）。
  // 保留原有的 "rel 为空则放行" 语义：无 rel 的临时对象仍可走裁切比对。
  if ((a.rel && !da.wp) || (b.rel && !db.wp)) return null;
  if (!da.orient || !db.orient || da.orient === db.orient) return null; // 同方向交给整图 dHash
  if (!da.ar || !db.ar) return null;

  // A 整图 vs B 中与 A 同宽高比的裁切；B 整图 vs A 中与 B 同宽高比的裁切
  const d = Math.min(
    bestCropMatch(a.chash, b.crops, da.ar),
    bestCropMatch(b.chash, a.crops, db.ar)
  );
  return d <= cropThreshold ? d : null;
}

/* ---------------------------------------------------------------
 * 任意位置裁切：投影预筛 + 缩略图滑窗 NCC
 * ---------------------------------------------------------------
 * 固定位置的裁切指纹对"刚好对齐"的截图有效，但真实截取位置是任意的。
 * 这里用最长边 96px 的缩略图做逐像素滑动，位置连续覆盖：
 *  1. 行列投影预筛：裁剪图沿未裁切轴的投影与原图高度相关（先把 85% 的组合挡掉）
 *  2. 同宽纵向 / 同高横向两种归一化，各自滑动求最大 NCC
 *  3. NCC ≥ 0.9 判定为同一作品的局部截取；0.75~0.9 的灰区再做 ±6% 小幅缩放复核，
 *     覆盖"先缩放再裁切"的版本；一维仍不足时用 96px 缩略图做二维缩放+平移搜索
 *     （裁切区域至少覆盖完整图 20%），覆盖两个方向同时缩放/偏移的情况；
 *     只剩约 10% 面积的细节裁切走独立的 patch dHash 粗筛 + 96px 局部 NCC 通道
 * 跨方向始终启用；同方向仅在宽高比差异 ≥ 2% 时启用。且只对壁纸三分类生效。
 */

/** 两个已归一化投影的相关系数（点积均值） */
function profileCorr(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return -1;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum / a.length;
}

/** 双线性缩放单通道灰度图 */
function resizeGray(src, sw, sh, tw, th) {
  const out = new Uint8Array(tw * th);
  for (let y = 0; y < th; y++) {
    const sy = (y + 0.5) * sh / th - 0.5;
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(sy)));
    const y1 = Math.min(sh - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sy - y0));
    for (let x = 0; x < tw; x++) {
      const sx = (x + 0.5) * sw / tw - 0.5;
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(sx)));
      const x1 = Math.min(sw - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const a = src[y0 * sw + x0];
      const b = src[y0 * sw + x1];
      const c = src[y1 * sw + x0];
      const d = src[y1 * sw + x1];
      out[y * tw + x] = Math.round(
        a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) +
        c * (1 - fx) * fy + d * fx * fy
      );
    }
  }
  return out;
}

/**
 * 取某张图在指定归一化模式下的 48px 缩略图（结果缓存）。
 * mode='w'：统一宽度，适合"同宽、纵向被裁"的图；
 * mode='h'：统一高度，适合"同高、横向被裁"的图。
 */
function thumbVariant(item, mode, cache, size = CROP_NCC_SIZE) {
  if (!item || !item.thumb || typeof item.thumb.data !== 'string') return null;
  const key = `${item.rel || ''}|${mode}|${size}`;
  if (cache && cache.has(key)) return cache.get(key);
  const sw = Number(item.thumb.w) || 0;
  const sh = Number(item.thumb.h) || 0;
  if (!sw || !sh) return null;
  const src = Buffer.from(item.thumb.data, 'base64');
  if (src.length < sw * sh) return null;
  let tw, th;
  if (mode === 'w') {
    tw = size;
    th = Math.max(1, Math.round(sh * size / sw));
  } else {
    th = size;
    tw = Math.max(1, Math.round(sw * size / sh));
  }
  const variant = { data: resizeGray(src, sw, sh, tw, th), w: tw, h: th };
  if (cache) cache.set(key, variant);
  return variant;
}

/** 两块灰度图在给定偏移下的皮尔逊相关系数 */
function nccAt(full, crop, ox, oy) {
  const x1 = Math.min(crop.w, full.w - ox);
  const y1 = Math.min(crop.h, full.h - oy);
  if (x1 <= 0 || y1 <= 0) return -1;
  let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let y = 0; y < y1; y++) {
    let fi = (y + oy) * full.w + ox;
    let ci = y * crop.w;
    for (let x = 0; x < x1; x++) {
      const a = crop.data[ci + x];
      const b = full.data[fi + x];
      n++; sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b;
    }
  }
  if (n < 32) return -1;
  const cov = sab - sa * sb / n;
  const va = saa - sa * sa / n;
  const vb = sbb - sb * sb / n;
  if (va <= 0 || vb <= 0) return -1;
  return cov / Math.sqrt(va * vb);
}

/**
 * 一维滑窗 NCC（与逐偏移 nccAt 数学等价，但复用不变量）：
 *  - 裁切图的 Σa、Σa² 固定，只算一次；
 *  - 完整图的 Σb、Σb² 用逐行（或逐列）前缀和 O(1) 取得；
 *  - 每个偏移只需重算 Σab。
 * 旧实现每个偏移都把 5 个统计量从头累加，内层多出 4 次加法与 2 次乘法；
 * 这是查重扫描 44% CPU 的热点，优化后不改变任何判定结果。
 * @param {{w:number,h:number,data:Uint8Array}} full 完整图缩略图
 * @param {{w:number,h:number,data:Uint8Array}} crop 裁切图缩略图
 * @param {'x'|'y'} axis 滑动方向：y=纵向（统一宽度后上下滑），x=横向（统一高度后左右滑）
 * @returns {number} 最大 NCC；没有有效窗口返回 -1
 */
function nccSlide1D(full, crop, axis) {
  const cw = crop.w;
  const ch = crop.h;
  const n = cw * ch;
  if (n < 32 || cw > full.w || ch > full.h) return -1;

  let sa = 0;
  let saa = 0;
  for (let i = 0; i < n; i++) {
    const v = crop.data[i];
    sa += v;
    saa += v * v;
  }
  const va = saa - sa * sa / n;
  if (va <= 0) return -1;

  let best = -1;
  if (axis === 'y') {
    const fw = full.w;
    const fh = full.h;
    // 完整图逐行窗口和（宽度固定 cw）与前缀和
    const rowSum = new Float64Array(fh + 1);
    const rowSqSum = new Float64Array(fh + 1);
    for (let y = 0; y < fh; y++) {
      let s = 0;
      let s2 = 0;
      const base = y * fw;
      for (let x = 0; x < cw; x++) {
        const v = full.data[base + x];
        s += v;
        s2 += v * v;
      }
      rowSum[y + 1] = rowSum[y] + s;
      rowSqSum[y + 1] = rowSqSum[y] + s2;
    }
    for (let oy = 0; oy <= fh - ch; oy++) {
      const sb = rowSum[oy + ch] - rowSum[oy];
      const sbb = rowSqSum[oy + ch] - rowSqSum[oy];
      const vb = sbb - sb * sb / n;
      if (vb <= 0) continue;
      let sab = 0;
      for (let y = 0; y < ch; y++) {
        const fi = (y + oy) * fw;
        const ci = y * cw;
        for (let x = 0; x < cw; x++) sab += crop.data[ci + x] * full.data[fi + x];
      }
      const v = (sab - sa * sb / n) / Math.sqrt(va * vb);
      if (v > best) best = v;
    }
    return best;
  }

  const fw = full.w;
  const fh = full.h;
  // 完整图逐列窗口和（高度固定 ch）与前缀和
  const colSum = new Float64Array(fw + 1);
  const colSqSum = new Float64Array(fw + 1);
  for (let x = 0; x < fw; x++) {
    let s = 0;
    let s2 = 0;
    for (let y = 0; y < ch; y++) {
      const v = full.data[y * fw + x];
      s += v;
      s2 += v * v;
    }
    colSum[x + 1] = colSum[x] + s;
    colSqSum[x + 1] = colSqSum[x] + s2;
  }
  for (let ox = 0; ox <= fw - cw; ox++) {
    const sb = colSum[ox + cw] - colSum[ox];
    const sbb = colSqSum[ox + cw] - colSqSum[ox];
    const vb = sbb - sb * sb / n;
    if (vb <= 0) continue;
    let sab = 0;
    for (let y = 0; y < ch; y++) {
      const fi = y * fw + ox;
      const ci = y * cw;
      for (let x = 0; x < cw; x++) sab += crop.data[ci + x] * full.data[fi + x];
    }
    const v = (sab - sa * sb / n) / Math.sqrt(va * vb);
    if (v > best) best = v;
  }
  return best;
}

/**
 * 两张缩略图的最大 NCC，并记录"谁被放进谁里面滑动"。
 * 滑窗方向即裁切方向：被放入内部滑动的那张就是局部截图。
 * @returns {{score:number, cropRel:string, fullRel:string, mode:string}}
 */
function nccBest(a, b, cache, size = CROP_NCC_SIZE) {
  let best = { score: -1, cropRel: '', fullRel: '', mode: '' };
  for (const mode of ['w', 'h']) {
    const va = thumbVariant(a, mode, cache, size);
    const vb = thumbVariant(b, mode, cache, size);
    if (!va || !vb) continue;
    if (mode === 'w') {
      // 统一宽度后，较矮的一张在较高的一张内部纵向滑动
      const aIsFull = va.h >= vb.h;
      const full = aIsFull ? va : vb;
      const crop = aIsFull ? vb : va;
      const cropRel = aIsFull ? b.rel : a.rel;
      const fullRel = aIsFull ? a.rel : b.rel;
      const v = nccSlide1D(full, crop, 'y');
      if (v > best.score) best = { score: v, cropRel, fullRel, mode };
    } else {
      // 统一高度后，较窄的一张在较宽的一张内部横向滑动
      const aIsFull = va.w >= vb.w;
      const full = aIsFull ? va : vb;
      const crop = aIsFull ? vb : va;
      const cropRel = aIsFull ? b.rel : a.rel;
      const fullRel = aIsFull ? a.rel : b.rel;
      const v = nccSlide1D(full, crop, 'x');
      if (v > best.score) best = { score: v, cropRel, fullRel, mode };
    }
  }
  return best;
}

/** 兼容旧调用：只要最大 NCC 分数 */
function nccScore(a, b, cache) {
  return nccBest(a, b, cache).score;
}

/**
 * 灰区缩放复核：把 48px 缩略图再按给定比例缩放后重复滑窗。
 * 只缩放任一方向作为"裁切图"的一侧，覆盖"缩放后再裁切"的组合；
 * 结果按 rel|mode|scale 缓存，避免同一张图在多个图对里重复重采样。
 */
function nccScaledBest(a, b, cache) {
  let best = { score: -1, cropRel: '', fullRel: '', mode: '' };
  const scaleVariant = (v, rel, mode, scale) => {
    if (scale === 1) return v;
    const key = `${rel}|${mode}|${CROP_NCC_SIZE}|s${scale}`;
    if (cache && cache.has(key)) return cache.get(key);
    const w = Math.max(1, Math.round(v.w * scale));
    const h = Math.max(1, Math.round(v.h * scale));
    const out = { data: resizeGray(v.data, v.w, v.h, w, h), w, h };
    if (cache) cache.set(key, out);
    return out;
  };
  for (const mode of ['w', 'h']) {
    const va = thumbVariant(a, mode, cache);
    const vb = thumbVariant(b, mode, cache);
    if (!va || !vb) continue;
    for (const scale of CROP_REFINE_SCALES) {
      for (const [baseFull, baseCrop, fullRel, cropRel] of [
        [va, vb, a.rel, b.rel],
        [vb, va, b.rel, a.rel]
      ]) {
        const crop = scaleVariant(baseCrop, cropRel, mode, scale);
        if (crop.w > baseFull.w || crop.h > baseFull.h) continue;
        if (mode === 'w') {
          for (let oy = 0; oy <= baseFull.h - crop.h; oy++) {
            const v = nccAt(baseFull, crop, 0, oy);
            if (v > best.score) best = { score: v, cropRel, fullRel, mode };
          }
        } else {
          for (let ox = 0; ox <= baseFull.w - crop.w; ox++) {
            const v = nccAt(baseFull, crop, ox, 0);
            if (v > best.score) best = { score: v, cropRel, fullRel, mode };
          }
        }
      }
    }
  }
  return best;
}

/**
 * 取 96px 原始缩略图（不归一化），供二维缩放+平移复核使用。
 * 与 thumbVariant 分开缓存，避免和 48px 归一化变体混用。
 */
function rawThumbOf(item, cache) {
  if (!item || !item.thumb || typeof item.thumb.data !== 'string') return null;
  const key = `${item.rel || ''}|2d`;
  if (cache && cache.has(key)) return cache.get(key);
  const w = Number(item.thumb.w) || 0;
  const h = Number(item.thumb.h) || 0;
  const src = Buffer.from(item.thumb.data, 'base64');
  if (!w || !h || src.length < w * h) return null;
  const v = { data: src, w, h };
  if (cache) cache.set(key, v);
  return v;
}

/**
 * 二维缩放+平移复核：在完整图内以 30% 起的多种缩放比例、逐像素扫描裁切图。
 * 相比一维滑窗，能覆盖"裁切图同时被缩放并在两个方向偏移"的情况；
 * 覆盖率低于 20% 的小区域直接跳过，避免碰巧高相关造成误报。
 * @returns {{score:number, cropRel:string, fullRel:string, mode:string, scale:number}}
 */
function ncc2dBest(a, b, cache) {
  let best = { score: -1, cropRel: '', fullRel: '', mode: '2d', scale: 1, ox: 0, oy: 0 };
  const va = rawThumbOf(a, cache);
  const vb = rawThumbOf(b, cache);
  if (!va || !vb) return best;
  for (const [full, baseCrop, fullRel, cropRel] of [
    [va, vb, a.rel, b.rel],
    [vb, va, b.rel, a.rel]
  ]) {
    const fullArea = full.w * full.h;
    const maxScale = Math.min(1, full.w / baseCrop.w, full.h / baseCrop.h);
    if (maxScale < CROP_2D_SCALE_MIN) continue;

    // 第一轮：稀疏尺度 + 2px 位置粗搜
    let coarse = { score: -1, scale: 1, ox: 0, oy: 0 };
    for (let scale = CROP_2D_SCALE_MIN; scale <= maxScale + 1e-9; scale += CROP_2D_COARSE_SCALE_STEP) {
      const cw = Math.max(1, Math.round(baseCrop.w * scale));
      const ch = Math.max(1, Math.round(baseCrop.h * scale));
      if (cw > full.w || ch > full.h) continue;
      if (cw * ch < fullArea * CROP_2D_MIN_COVERAGE) continue;
      const crop = scale === 1
        ? baseCrop
        : { w: cw, h: ch, data: resizeGray(baseCrop.data, baseCrop.w, baseCrop.h, cw, ch) };
      const maxOx = full.w - cw;
      const maxOy = full.h - ch;
      for (let oy = 0; oy <= maxOy; oy += CROP_2D_COARSE_POS_STEP) {
        for (let ox = 0; ox <= maxOx; ox += CROP_2D_COARSE_POS_STEP) {
          const v = nccAt(full, crop, ox, oy);
          if (v > coarse.score) coarse = { score: v, scale, ox, oy };
        }
      }
    }
    if (coarse.score < 0) continue;

    // 第二轮：围绕粗搜最佳点做小范围细化（尺度 ±3%、位置 ±3px）
    const scale0 = Math.max(CROP_2D_SCALE_MIN, coarse.scale - CROP_2D_REFINE_SCALE);
    const scale1 = Math.min(maxScale, coarse.scale + CROP_2D_REFINE_SCALE);
    for (let scale = scale0; scale <= scale1 + 1e-9; scale += CROP_2D_SCALE_STEP) {
      const cw = Math.max(1, Math.round(baseCrop.w * scale));
      const ch = Math.max(1, Math.round(baseCrop.h * scale));
      if (cw > full.w || ch > full.h) continue;
      if (cw * ch < fullArea * CROP_2D_MIN_COVERAGE) continue;
      const crop = scale === 1
        ? baseCrop
        : { w: cw, h: ch, data: resizeGray(baseCrop.data, baseCrop.w, baseCrop.h, cw, ch) };
      const ox0 = Math.max(0, coarse.ox - CROP_2D_REFINE_POS);
      const ox1 = Math.min(full.w - cw, coarse.ox + CROP_2D_REFINE_POS);
      const oy0 = Math.max(0, coarse.oy - CROP_2D_REFINE_POS);
      const oy1 = Math.min(full.h - ch, coarse.oy + CROP_2D_REFINE_POS);
      for (let oy = oy0; oy <= oy1; oy++) {
        for (let ox = ox0; ox <= ox1; ox++) {
          const v = nccAt(full, crop, ox, oy);
          if (v > best.score) best = { score: v, cropRel, fullRel, mode: '2d', scale, ox, oy };
        }
      }
    }
  }
  return best;
}

/**
 * 72px patch 粗筛缩略图：从 96px 校验缩略图降采样，并预建积分图与整图 hash。
 * 结果按 rel 缓存，供同方向“细节裁切”通道复用。
 */
function patchThumbOf(item, cache) {
  if (!item || !item.thumb) return null;
  const key = `${item.rel || ''}|patch72`;
  if (cache && cache.has(key)) return cache.get(key);
  const raw = rawThumbOf(item, cache);
  if (!raw) return null;
  const scale = Math.min(1, CROP_PATCH_THUMB_MAX / Math.max(raw.w, raw.h));
  const w = Math.max(1, Math.round(raw.w * scale));
  const h = Math.max(1, Math.round(raw.h * scale));
  const data = w === raw.w && h === raw.h
    ? raw.data
    : resizeGray(raw.data, raw.w, raw.h, w, h);
  const I = buildIntegral(data, w, h);
  const v = { data, w, h, I, hash: hashRect(I, w, 0, 0, w, h) };
  if (cache) cache.set(key, v);
  return v;
}

/**
 * 同方向“细节裁切”通道（补现有 NCC 的盲区）：
 *  1. 只处理同方向、面积比 ≤25%、宽高比差 ≤5%、投影 ≥0.7 的壁纸对；
 *  2. 在 72px 缩略图上按面积比估计裁切尺度，用多尺度 patch dHash 粗筛；
 *  3. 对粗筛命中在 96px 缩略图上做局部 NCC 验证，≥0.9 才归组。
 * 一张图只保留另一张约 10% 面积时，低分辨率整图 NCC 会失效，这条通道负责兜底。
 * @returns {number|null} 命中返回 NCC 分数
 */
function smallCropMatch(a, b, cache, cfg) {
  if (!a || !b || !a.rel || !b.rel) return null;
  const da = descOf(a, cfg);
  const db = descOf(b, cfg);
  if (!da.wp || !db.wp) return null;
  if (!da.orient || !db.orient || da.orient !== db.orient) return null;

  const areaA = da.area;
  const areaB = db.area;
  if (!areaA || !areaB) return null;
  const areaRatio = Math.min(areaA, areaB) / Math.max(areaA, areaB);
  if (areaRatio > CROP_SMALL_AREA_MAX) return null;
  if (!da.ar || !db.ar) return null;
  if (Math.abs(da.ar - db.ar) / Math.max(da.ar, db.ar) > CROP_SMALL_AR_DIFF) return null;

  const profile = Math.max(
    profileCorr(a.rowProf, b.rowProf),
    profileCorr(a.colProf, b.colProf)
  );
  if (profile < CROP_PROFILE_MIN) return null;

  const [full, crop] = areaA >= areaB ? [a, b] : [b, a];
  const fullPatch = patchThumbOf(full, cache);
  const cropPatch = patchThumbOf(crop, cache);
  if (!fullPatch || !cropPatch) return null;
  if (cropPatch.w < 8 || cropPatch.h < 8 || fullPatch.w < 16 || fullPatch.h < 16) return null;

  const patchAR = cropPatch.w / cropPatch.h;
  const baseScale = Math.sqrt(areaRatio);
  const fMin = baseScale * 0.8;
  const fMax = baseScale * 1.25;

  // 第一轮：稀疏尺度 + 稀疏位置粗搜（约 160~400 次指纹计算）
  let best = { d: 64, f: baseScale, px: 0, py: 0 };
  for (let f = fMin; f <= fMax + 1e-9; f += CROP_PATCH_COARSE_SCALE_STEP) {
    const cw = Math.max(8, Math.round(fullPatch.w * f));
    const ch = Math.max(8, Math.round(cw / patchAR));
    if (cw > fullPatch.w || ch > fullPatch.h) continue;
    for (let px = 0; px <= 1.0001; px += CROP_PATCH_COARSE_POS_STEP) {
      for (let py = 0; py <= 1.0001; py += CROP_PATCH_COARSE_POS_STEP) {
        const x = Math.round((fullPatch.w - cw) * px);
        const y = Math.round((fullPatch.h - ch) * py);
        const d = hammingDistance(
          hashRect(fullPatch.I, fullPatch.w, x, y, x + cw, y + ch),
          cropPatch.hash
        );
        if (d < best.d) best = { d, f, px, py };
      }
    }
  }
  if (best.d > CROP_PATCH_COARSE_MAX) return null;

  // 第二轮：只在粗搜最佳点附近用原细步长复核，避免粗网格量化误差造成漏判
  const fine = { ...best };
  const rf0 = Math.max(fMin, best.f - CROP_PATCH_COARSE_SCALE_STEP);
  const rf1 = Math.min(fMax, best.f + CROP_PATCH_COARSE_SCALE_STEP);
  const px0 = Math.max(0, best.px - CROP_PATCH_COARSE_POS_STEP);
  const px1 = Math.min(1, best.px + CROP_PATCH_COARSE_POS_STEP);
  const py0 = Math.max(0, best.py - CROP_PATCH_COARSE_POS_STEP);
  const py1 = Math.min(1, best.py + CROP_PATCH_COARSE_POS_STEP);
  for (let f = rf0; f <= rf1 + 1e-9; f += CROP_PATCH_SCALE_STEP) {
    const cw = Math.max(8, Math.round(fullPatch.w * f));
    const ch = Math.max(8, Math.round(cw / patchAR));
    if (cw > fullPatch.w || ch > fullPatch.h) continue;
    for (let px = px0; px <= px1 + 1e-9; px += CROP_PATCH_PX_STEP) {
      for (let py = py0; py <= py1 + 1e-9; py += CROP_PATCH_PY_STEP) {
        const x = Math.round((fullPatch.w - cw) * px);
        const y = Math.round((fullPatch.h - ch) * py);
        const d = hammingDistance(
          hashRect(fullPatch.I, fullPatch.w, x, y, x + cw, y + ch),
          cropPatch.hash
        );
        if (d < fine.d) { fine.d = d; fine.f = f; fine.px = px; fine.py = py; }
      }
    }
  }
  if (fine.d > CROP_SMALL_PATCH_MAX) return null;
  best = fine;

  // 96px 局部 NCC 验证：围绕 patch 最佳位置做小范围缩放/平移细化
  const fullRaw = rawThumbOf(full, cache);
  const cropRaw = rawThumbOf(crop, cache);
  if (!fullRaw || !cropRaw) return null;
  const rawAR = cropRaw.w / cropRaw.h;
  let score = -1;
  for (let f = best.f - 0.02; f <= best.f + 0.02 + 1e-9; f += 0.005) {
    const cw = Math.max(8, Math.round(fullRaw.w * f));
    const ch = Math.max(8, Math.round(cw / rawAR));
    if (cw > fullRaw.w || ch > fullRaw.h) continue;
    const cropScaled = resizeGray(cropRaw.data, cropRaw.w, cropRaw.h, cw, ch);
    const baseX = Math.round((fullRaw.w - cw) * best.px);
    const baseY = Math.round((fullRaw.h - ch) * best.py);
    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -2; dy <= 2; dy++) {
        const x = Math.min(fullRaw.w - cw, Math.max(0, baseX + dx));
        const y = Math.min(fullRaw.h - ch, Math.max(0, baseY + dy));
        const v = nccAt(fullRaw, { w: cw, h: ch, data: cropScaled }, x, y);
        if (v > score) score = v;
      }
    }
  }
  return score >= CROP_NCC_MIN ? score : null;
}

/**
 * 跨方向低分裁切的多尺度 patch 粗筛：
 * 在完整图的 72px patch 缩略图上，按固定比例和位置枚举与裁切图同宽高比的窗口，
 * 取整图 9×8 dHash 的最小汉明距离。只做廉价筛选，最终由二维 NCC + 分块相关判定。
 */
function crossPatchDistance(fullPatch, cropPatch) {
  const cropAR = cropPatch.w / cropPatch.h;
  let best = 64;
  const seen = new Set();
  for (const scale of CROSS_PATCH_SCALES) {
    let ch = Math.round(fullPatch.h * scale);
    let cw = Math.round(ch * cropAR);
    if (cw > fullPatch.w) {
      // 宽裁切放在竖图里时，按宽度缩放才会出现有效窗口
      cw = Math.round(fullPatch.w * scale);
      ch = Math.round(cw / cropAR);
    }
    if (cw < 8 || ch < 8 || cw > fullPatch.w || ch > fullPatch.h) continue;
    const key = `${cw}x${ch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const px of CROSS_PATCH_POSITIONS) {
      for (const py of CROSS_PATCH_POSITIONS) {
        const x = Math.round((fullPatch.w - cw) * px);
        const y = Math.round((fullPatch.h - ch) * py);
        const d = hammingDistance(
          hashRect(fullPatch.I, fullPatch.w, x, y, x + cw, y + ch),
          cropPatch.hash
        );
        if (d < best) best = d;
      }
    }
  }
  return best;
}

/**
 * 在已对齐的位置上计算 8×4 分块灰度相关。
 * 只统计有效块（方差为 0 的纯色块跳过）；文字/Logo/大色块只会拉低少数块，
 * 中位数和 ≥0.8 块占比仍能反映主体结构是否一致。
 * @returns {{median:number, frac80:number, valid:number}|null}
 */
function crossBlockStats(full, crop, ox, oy) {
  const cols = CROSS_BLOCK_COLS;
  const rows = CROSS_BLOCK_ROWS;
  const bw = Math.floor(crop.w / cols);
  const bh = Math.floor(crop.h / rows);
  if (bw < 3 || bh < 3) return null;
  const vals = [];
  for (let ry = 0; ry < rows; ry++) {
    for (let rx = 0; rx < cols; rx++) {
      let n = 0;
      let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
      for (let yy = 0; yy < bh; yy++) {
        const y = ry * bh + yy;
        const ai = y * crop.w + rx * bw;
        const bi = (y + oy) * full.w + ox + rx * bw;
        for (let xx = 0; xx < bw; xx++) {
          const a = crop.data[ai + xx];
          const b = full.data[bi + xx];
          n++; sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b;
        }
      }
      if (n < 16) continue;
      const cov = sab - sa * sb / n;
      const va = saa - sa * sa / n;
      const vb = sbb - sb * sb / n;
      if (va <= 1e-9 || vb <= 1e-9) continue;
      vals.push(cov / Math.sqrt(va * vb));
    }
  }
  if (vals.length < CROSS_BLOCK_MIN_CELLS) return null;
  vals.sort((x, y) => x - y);
  const mid = vals.length >> 1;
  const median = vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
  return {
    median,
    frac80: vals.filter((v) => v >= 0.8).length / vals.length,
    valid: vals.length
  };
}

/**
 * 围绕二维 NCC 的最佳点做小范围分块相关细化。
 * 二维 NCC 优化的是整窗相关，局部缩放/偏移略有误差时，分块中位数可能更高；
 * 只在少量候选上执行（±2% 缩放、±2px 平移），开销可忽略。
 */
function crossBlockBest(full, crop, seed) {
  const maxScale = Math.min(1, full.w / crop.w, full.h / crop.h);
  if (maxScale < CROP_2D_SCALE_MIN) return null;
  let best = null;
  const scale0 = Math.max(CROP_2D_SCALE_MIN, (seed.scale || 1) - 0.02);
  const scale1 = Math.min(maxScale, (seed.scale || 1) + 0.02);
  for (let scale = scale0; scale <= scale1 + 1e-9; scale += CROP_2D_SCALE_STEP) {
    const cw = Math.max(1, Math.round(crop.w * scale));
    const ch = Math.max(1, Math.round(crop.h * scale));
    if (cw > full.w || ch > full.h) continue;
    const scaled = scale === 1
      ? crop
      : { w: cw, h: ch, data: resizeGray(crop.data, crop.w, crop.h, cw, ch) };
    const ox0 = Math.max(0, (seed.ox || 0) - 2);
    const ox1 = Math.min(full.w - cw, (seed.ox || 0) + 2);
    const oy0 = Math.max(0, (seed.oy || 0) - 2);
    const oy1 = Math.min(full.h - ch, (seed.oy || 0) + 2);
    for (let oy = oy0; oy <= oy1; oy++) {
      for (let ox = ox0; ox <= ox1; ox++) {
        const st = crossBlockStats(full, scaled, ox, oy);
        if (!st) continue;
        if (!best || st.median > best.median ||
            (st.median === best.median && st.frac80 > best.frac80)) {
          best = { ...st, scale, ox, oy };
        }
      }
    }
  }
  return best;
}

/**
 * 跨方向低分裁切兜底（补一维/二维 NCC 都达不到 0.9 的真裁切）：
 *  1. 仅不同方向、投影 ≥0.7、面积比 ≥3% 的壁纸对；
 *  2. 72px 多尺度 patch dHash 粗筛，最小距离 ≤10 才继续；
 *  3. 96px 二维缩放+平移 NCC 对齐（≥0.75 仅作粗对齐）；
 *  4. 最佳对齐处 8×4 分块相关：中位数 ≥0.75 且 ≥0.8 块占比 ≥50% 才归组。
 * 方向由二维 NCC 决定：被放进另一张内部滑动的图是截取图。
 * @returns {{score:number, cropRel:string, fullRel:string, ...}|null}
 */
function crossCropMatch(a, b, cache, cfg) {
  if (!a || !b || !a.rel || !b.rel) return null;
  if (!isWallpaperRel(a.rel, cfg) || !isWallpaperRel(b.rel, cfg)) return null;
  const orientA = orientationOfItem(a, cfg);
  const orientB = orientationOfItem(b, cfg);
  if (!orientA || !orientB || orientA === orientB) return null;
  if (!Array.isArray(a.rowProf) || !Array.isArray(b.rowProf) ||
      !Array.isArray(a.colProf) || !Array.isArray(b.colProf)) return null;
  const profile = Math.max(
    profileCorr(a.rowProf, b.rowProf),
    profileCorr(a.colProf, b.colProf)
  );
  if (profile < CROP_PROFILE_MIN) return null;

  const areaA = (Number(a.w) || 0) * (Number(a.h) || 0);
  const areaB = (Number(b.w) || 0) * (Number(b.h) || 0);
  if (!areaA || !areaB) return null;
  const areaRatio = Math.min(areaA, areaB) / Math.max(areaA, areaB);
  if (areaRatio < CROSS_PATCH_MIN_AREA || areaRatio > 0.95) return null;

  // 先用面积较小的一张作为“裁切图”做 patch 粗筛（竖图通常是横图的一块）
  const [fullIt, cropIt] = areaA >= areaB ? [a, b] : [b, a];
  const fullPatch = patchThumbOf(fullIt, cache);
  const cropPatch = patchThumbOf(cropIt, cache);
  if (!fullPatch || !cropPatch) return null;
  if (cropPatch.w < 8 || cropPatch.h < 8 || fullPatch.w < 16 || fullPatch.h < 16) return null;
  const patchDistance = crossPatchDistance(fullPatch, cropPatch);
  if (patchDistance > CROSS_PATCH_MAX) return null;

  const twoD = ncc2dBest(a, b, cache);
  if (twoD.score < CROSS_2D_MIN || !twoD.cropRel || !twoD.fullRel) return null;

  const rawA = rawThumbOf(a, cache);
  const rawB = rawThumbOf(b, cache);
  const full = twoD.fullRel === a.rel ? rawA : rawB;
  const crop = twoD.cropRel === a.rel ? rawA : rawB;
  if (!full || !crop) return null;

  const block = crossBlockBest(full, crop, twoD);
  if (!block) return null;
  if (block.median < CROSS_BLOCK_MEDIAN_MIN || block.frac80 < CROSS_BLOCK_FRAC_MIN) return null;

  return {
    score: block.median,
    patchDistance,
    twoD: twoD.score,
    blockMedian: block.median,
    blockFrac: block.frac80,
    cropRel: twoD.cropRel,
    fullRel: twoD.fullRel,
    via: '2d-block',
    scale: block.scale,
    ox: block.ox,
    oy: block.oy
  };
}

/**
 * 同作品“去水印/局部重绘 + 竖裁切”衍生版本识别。
 * 与 crossCropMatch 的区别：不要求整图/分块高度一致，只要求竖图被切成 3×3 块后，
 * 多数块能在横图中找到同一缩放/平移下的高相关位置。水印和脸部重绘只会让少数块
 * 失配，身体/服装/背景仍会形成一致变换。
 * @param {number} [score1d] 调用方已算出的 48px 一维 NCC，避免重复计算
 * @returns {{score:number, cropRel:string, fullRel:string, ...}|null}
 */
function watermarkCropMatch(a, b, cache, cfg, score1d) {
  if (!a || !b || !a.rel || !b.rel) return null;
  if (!isWallpaperRel(a.rel, cfg) || !isWallpaperRel(b.rel, cfg)) return null;
  const orientA = orientationOfItem(a, cfg);
  const orientB = orientationOfItem(b, cfg);
  if (!orientA || !orientB || orientA === orientB) return null;

  const areaA = (Number(a.w) || 0) * (Number(a.h) || 0);
  const areaB = (Number(b.w) || 0) * (Number(b.h) || 0);
  if (!areaA || !areaB) return null;
  const areaRatio = Math.min(areaA, areaB) / Math.max(areaA, areaB);
  if (areaRatio < WM_AREA_MIN || areaRatio > WM_AREA_MAX) return null;
  const [fullIt, cropIt] = areaA >= areaB ? [a, b] : [b, a];
  if (orientationOfItem(cropIt, cfg) !== 'shu') return null;
  if (orientationOfItem(fullIt, cfg) === 'shu') return null;
  const cropAR = arOf(cropIt);
  if (!cropAR || cropAR < WM_CROP_AR_MIN || cropAR > WM_CROP_AR_MAX) return null;

  if (!Array.isArray(a.rowProf) || !Array.isArray(b.rowProf) ||
      !Array.isArray(a.colProf) || !Array.isArray(b.colProf)) return null;
  const profile = Math.max(
    profileCorr(a.rowProf, b.rowProf),
    profileCorr(a.colProf, b.colProf)
  );
  if (profile < WM_PROFILE_MIN) return null;

  const ncc1d = Number.isFinite(Number(score1d))
    ? Number(score1d)
    : nccBest(a, b, cache).score;
  if (ncc1d < WM_NCC_MIN || ncc1d > WM_NCC_MAX) return null;

  const full = patchThumbOf(fullIt, cache);
  const crop = patchThumbOf(cropIt, cache);
  if (!full || !crop) return null;
  const pw = Math.floor(crop.w / WM_PATCH_COLS);
  const ph = Math.floor(crop.h / WM_PATCH_ROWS);
  if (pw < 6 || ph < 6 || full.w < 16 || full.h < 12) return null;

  const good = [];
  for (let ry = 0; ry < WM_PATCH_ROWS; ry++) {
    for (let rx = 0; rx < WM_PATCH_COLS; rx++) {
      const patch = Buffer.alloc(pw * ph);
      for (let y = 0; y < ph; y++) {
        for (let x = 0; x < pw; x++) {
          patch[y * pw + x] = crop.data[(ry * ph + y) * crop.w + rx * pw + x];
        }
      }
      let best = { score: -1, f: 1, ox: 0, oy: 0 };
      for (let f = WM_PATCH_SCALE_MIN; f <= WM_PATCH_SCALE_MAX + 1e-9; f += WM_PATCH_SCALE_STEP) {
        const cw = Math.max(6, Math.round(pw * f));
        const ch = Math.max(6, Math.round(ph * f));
        if (cw > full.w || ch > full.h) continue;
        const scaled = { w: cw, h: ch, data: resizeGray(patch, pw, ph, cw, ch) };
        // 每个尺度先按 2px 步长粗搜，再在该尺度的最佳点 ±2px 内逐像素细化
        let local = { score: -1, ox: 0, oy: 0 };
        for (let oy = 0; oy <= full.h - ch; oy += 2) {
          for (let ox = 0; ox <= full.w - cw; ox += 2) {
            const v = nccAt(full, scaled, ox, oy);
            if (v > local.score) local = { score: v, ox, oy };
          }
        }
        if (local.score < 0) continue;
        const ox0 = Math.max(0, local.ox - 2);
        const ox1 = Math.min(full.w - cw, local.ox + 2);
        const oy0 = Math.max(0, local.oy - 2);
        const oy1 = Math.min(full.h - ch, local.oy + 2);
        for (let oy = oy0; oy <= oy1; oy++) {
          for (let ox = ox0; ox <= ox1; ox++) {
            const v = nccAt(full, scaled, ox, oy);
            if (v > local.score) local = { score: v, ox, oy };
          }
        }
        if (local.score > best.score) best = { score: local.score, f, ox: local.ox, oy: local.oy };
      }
      if (best.score < WM_PATCH_SCORE_MIN) continue;
      good.push({
        rx, ry,
        score: best.score,
        f: best.f,
        // 把“块在横图中的位置”换算成“整张竖图左上角”的位置
        tx: best.ox - rx * pw * best.f,
        ty: best.oy - ry * ph * best.f
      });
    }
  }
  if (good.length < WM_CONSENSUS_MIN) return null;

  let group = { count: 0, members: [], anchor: null };
  for (const anchor of good) {
    const members = good.filter((p) =>
      Math.abs(p.f - anchor.f) <= WM_CONSENSUS_SCALE &&
      Math.abs(p.tx - anchor.tx) <= WM_CONSENSUS_TX &&
      Math.abs(p.ty - anchor.ty) <= WM_CONSENSUS_TY
    );
    if (members.length > group.count) group = { count: members.length, members, anchor };
  }
  const strong = group.members.filter((p) => p.score >= WM_PATCH_STRONG_MIN).length;
  if (group.count < WM_CONSENSUS_MIN || strong < WM_STRONG_MIN) return null;

  const score = group.members.reduce((sum, p) => sum + p.score, 0) / group.members.length;
  return {
    score,
    cropRel: cropIt.rel,
    fullRel: fullIt.rel,
    via: 'watermark',
    consensus: group.count,
    strong,
    scale: group.anchor.f,
    tx: group.anchor.tx,
    ty: group.anchor.ty
  };
}

/**
 * 同图异字/局部覆盖版本识别（例如同一张海报的有字版与无字版）。
 * 文字、Logo、大色块只会破坏部分 8×4 区块；未被覆盖区块的灰度相关仍很高，
 * 因此取逐格 Pearson 相关的中位数作为鲁棒分数。纯色区块方差为 0，直接跳过；
 * 有效区块少于一半时不做判断，避免误报。
 * @returns {number|null} 命中返回中位数分数
 */
function textVariantMatch(a, b, cache, cfg) {
  if (!a || !b || !a.rel || !b.rel) return null;
  const da = descOf(a, cfg);
  const db = descOf(b, cfg);
  if (!da.wp || !db.wp) return null;
  if (!da.orient || !db.orient || da.orient !== db.orient) return null;
  if (!da.ar || !db.ar) return null;
  if (Math.abs(da.ar - db.ar) / Math.max(da.ar, db.ar) > CROP_TEXT_AR_DIFF) return null;

  const va = rawThumbOf(a, cache);
  const vb = rawThumbOf(b, cache);
  if (!va || !vb) return null;
  // 两张缩略图可能因取整差 1px，取公共区域，避免越界
  const w = Math.min(va.w, vb.w);
  const h = Math.min(va.h, vb.h);
  const cw = Math.floor(w / CROP_TEXT_COLS);
  const ch = Math.floor(h / CROP_TEXT_ROWS);
  if (cw < 3 || ch < 3) return null;

  // 通过条件等价于"有效区块数 ≥16 且低于 0.9 的区块不超过 floor((有效数-1)/2)"。
  // 逐块扫描时用剩余块数上界提前判断：一旦即使剩余块全部有效也无法满足，
  // 立即返回 null。判定结果与原实现完全一致，只是不再算完 32 个区块。
  const vals = [];
  let below = 0;
  for (let ry = 0; ry < CROP_TEXT_ROWS; ry++) {
    for (let rx = 0; rx < CROP_TEXT_COLS; rx++) {
      const remain = (CROP_TEXT_ROWS - ry) * CROP_TEXT_COLS - rx - 1;
      const maxValid = vals.length + remain + 1; // 当前块 + 剩余块全部有效时的上限
      if (maxValid < CROP_TEXT_MIN_CELLS || below > Math.floor((maxValid - 1) / 2)) return null;
      let n = 0;
      let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
      for (let y = ry * ch; y < (ry + 1) * ch; y++) {
        const ai = y * va.w;
        const bi = y * vb.w;
        for (let x = rx * cw; x < (rx + 1) * cw; x++) {
          const av = va.data[ai + x];
          const bv = vb.data[bi + x];
          n++; sa += av; sb += bv; saa += av * av; sbb += bv * bv; sab += av * bv;
        }
      }
      if (n < 16) continue;
      const cov = sab - sa * sb / n;
      const vaa = saa - sa * sa / n;
      const vbb = sbb - sb * sb / n;
      // 纯色/近纯色区块无法计算相关，跳过（常见于海报的纯色文字条）
      if (vaa <= 1e-6 || vbb <= 1e-6) continue;
      const corr = cov / Math.sqrt(vaa * vbb);
      if (corr < CROP_TEXT_MEDIAN_MIN) below += 1;
      vals.push(corr);
    }
  }
  if (vals.length < CROP_TEXT_MIN_CELLS) return null;
  vals.sort((x, y) => x - y);
  const mid = vals.length >> 1;
  const median = vals.length % 2
    ? vals[mid]
    : (vals[mid - 1] + vals[mid]) / 2;
  return median >= CROP_TEXT_MEDIAN_MIN ? median : null;
}

/**
 * 先固定尺度求 NCC；灰区先做一维缩放复核，仍不足时再做二维缩放+平移复核。
 * 返回最优的方向与分数，供归组（只关心分数）和保留决策（关心方向）共用。
 */
function nccBestRefined(a, b, cache) {
  const best = nccBest(a, b, cache);
  if (best.score >= CROP_NCC_MIN || best.score < CROP_NCC_REFINE_MIN) return best;
  const refined = nccScaledBest(a, b, cache);
  let winner = refined.score > best.score ? refined : best;
  if (winner.score >= CROP_NCC_MIN) return winner;
  // 一维缩放仍不够：裁切图可能同时在两个方向被缩放/平移
  if (best.score >= CROP_NCC_2D_MIN) {
    const twoD = ncc2dBest(a, b, cache);
    if (twoD.score > winner.score) winner = twoD;
  }
  return winner;
}

/**
 * 任意位置裁切匹配：投影预筛 → 滑窗 NCC → 灰区缩放复核。
 * 跨方向始终复核；同方向在宽高比差异明显时复核（同方向二次裁切）。
 * @returns {number|null} 命中返回 NCC 分数，未命中返回 null
 */
function nccCropMatch(a, b, cache, cfg) {
  if (!a || !b || !a.thumb || !b.thumb ||
      !Array.isArray(a.rowProf) || !Array.isArray(b.rowProf) ||
      !Array.isArray(a.colProf) || !Array.isArray(b.colProf)) return null;
  const da = descOf(a, cfg);
  const db = descOf(b, cfg);
  // 与旧实现一致：rel 为空的对象不因"非壁纸"被拒绝
  if ((a.rel && !da.wp) || (b.rel && !db.wp)) return null;
  if (!da.orient || !db.orient) return null;
  if (da.orient === db.orient) {
    if (!da.ar || !db.ar) return null;
    if (Math.abs(da.ar - db.ar) / Math.max(da.ar, db.ar) < CROP_SAME_AR_DIFF_MIN) return null;
  }

  const profile = Math.max(
    profileCorr(a.rowProf, b.rowProf),
    profileCorr(a.colProf, b.colProf)
  );
  if (profile < CROP_PROFILE_MIN) return null;
  // 24px 廉价预筛：通过后再做 48px 精算（以及灰区缩放/二维复核）
  const pre = nccBest(a, b, cache, CROP_NCC_PREFLIGHT_SIZE);
  const crossOrientation = da.orient !== db.orient;
  if (pre.score < CROP_NCC_PREFLIGHT_MIN) {
    // 跨方向真裁切可能因缩放/水印导致一维 NCC 只有 0.55~0.6；
    // 这类候选交给 patch 粗筛 + 二维 NCC + 分块相关兜底。
    if (crossOrientation && pre.score >= CROSS_PREFLIGHT_MIN) {
      const cross = crossCropMatch(a, b, cache, cfg);
      if (cross) return cross.score;
    }
    return null;
  }
  const best = nccBestRefined(a, b, cache);
  if (best.score >= CROP_NCC_MIN) return best.score;
  // 一维/二维 NCC 都不到 0.9 时，跨方向再用分块相关做最后复核
  if (crossOrientation && best.score >= CROSS_NCC_MIN) {
    const cross = crossCropMatch(a, b, cache, cfg);
    if (cross) return cross.score;
  }
  // 去水印/局部重绘后裁切：整图相关低，但多个局部块能对齐到同一变换
  if (crossOrientation) {
    const wm = watermarkCropMatch(a, b, cache, cfg, best.score);
    if (wm) return wm.score;
  }
  return null;
}

/**
 * 判断两张图之间的裁切方向（谁是完整图、谁是被截取的图）。
 *  - 固定位置裁切指纹先给方向：A 的整图命中 B 的裁切 → A 是被截取的那张
 *  - 未命中时用滑窗 NCC 的方向：被放入另一张内部滑动的那张是截取图
 * @returns {{cropRel:string, fullRel:string, via:'crop'|'ncc', distance:number, score?:number}|null}
 */
function cropRelationOf(a, b, cropThreshold, cfg, cache) {
  if (!a || !b || !a.rel || !b.rel) return null;
  if (!isWallpaperRel(a.rel, cfg) || !isWallpaperRel(b.rel, cfg)) return null;
  const orientA = orientationOfItem(a, cfg);
  const orientB = orientationOfItem(b, cfg);
  if (!orientA || !orientB) return null;

  const arA = arOf(a);
  const arB = arOf(b);
  if (orientA === orientB) {
    // 同方向构图窗口相近时方向不可靠；只有宽高比差异明显才交给 NCC 判断
    if (!arA || !arB) return null;
    if (Math.abs(arA - arB) / Math.max(arA, arB) < CROP_SAME_AR_DIFF_MIN) return null;
  }

  if (arA && arB && a.chash && b.chash && Array.isArray(a.crops) && Array.isArray(b.crops)) {
    const dA = bestCropMatch(a.chash, b.crops, arA); // A 整图 = B 的局部 → A 是截取图
    const dB = bestCropMatch(b.chash, a.crops, arB); // B 整图 = A 的局部 → B 是截取图
    const candidates = [];
    if (dA <= cropThreshold) candidates.push({ distance: dA, cropRel: a.rel, fullRel: b.rel, via: 'crop' });
    if (dB <= cropThreshold) candidates.push({ distance: dB, cropRel: b.rel, fullRel: a.rel, via: 'crop' });
    if (candidates.length) {
      candidates.sort((x, y) => x.distance - y.distance);
      // 两个方向等距命中时方向不明确，不用它做保留决策
      if (candidates.length > 1 && candidates[0].distance === candidates[1].distance) return null;
      return candidates[0];
    }
  }

  const best = nccBestRefined(a, b, cache || new Map());
  if (best.score < CROP_NCC_MIN) {
    // 一维/二维 NCC 都不到 0.9：跨方向再走 patch + 分块相关兜底，
    // 让保留决策也能识别“低分真裁切”的完整原图。
    const cross = crossCropMatch(a, b, cache || new Map(), cfg);
    if (cross) {
      return {
        cropRel: cross.cropRel,
        fullRel: cross.fullRel,
        via: 'ncc',
        distance: Math.round((1 - cross.score) * 64),
        score: cross.score
      };
    }
    // 去水印/局部重绘后的竖裁切：多个局部块一致指向同一变换
    const wm = watermarkCropMatch(a, b, cache || new Map(), cfg, best.score);
    if (!wm) return null;
    return {
      cropRel: wm.cropRel,
      fullRel: wm.fullRel,
      via: 'ncc',
      distance: Math.round((1 - wm.score) * 64),
      score: wm.score
    };
  }
  return {
    cropRel: best.cropRel,
    fullRel: best.fullRel,
    via: 'ncc',
    distance: Math.round((1 - best.score) * 64),
    score: best.score
  };
}

/**
 * 跨方向裁切组，以及同方向但宽高比差异明显（≥2%）的裁切组：
 * 智能识别完整原图，保留它并去掉被截取的图。
 * 与方向优先级（横>方>竖）无关——完整图可能是竖图，也可能横图。
 * 同方向且宽高比接近时方向不可靠，返回 null，由调用方回退 pickKeep()。
 *
 * @returns {{keepRel:string, cropRels:string[], via:string}|null}
 *   非裁切组（同方向/无裁切关系/方向成环）返回 null，调用方回退 pickKeep()
 */
function pickCropKeeper(items, cfg, cropThreshold, cache) {
  const list = Array.isArray(items) ? items : [];
  if (list.length < 2) return null;
  const workCache = cache || new Map();
  const cropCount = new Map();
  const fullCount = new Map();
  const relations = [];

  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const rel = cropRelationOf(list[i], list[j], cropThreshold, cfg, workCache);
      if (!rel) continue;
      relations.push(rel);
      cropCount.set(rel.cropRel, (cropCount.get(rel.cropRel) || 0) + 1);
      fullCount.set(rel.fullRel, (fullCount.get(rel.fullRel) || 0) + 1);
    }
  }
  if (!relations.length) return null;

  // 保留被判定为"截取"次数最少、作为完整图次数最多的一张；
  // 次数相同再取像素面积更大的（分辨率更高）。
  let keeper = null;
  for (const it of list) {
    const c = cropCount.get(it.rel) || 0;
    const f = fullCount.get(it.rel) || 0;
    const area = (Number(it.w) || 0) * (Number(it.h) || 0);
    if (!keeper || c < keeper.c ||
        (c === keeper.c && f > keeper.f) ||
        (c === keeper.c && f === keeper.f && area > keeper.area)) {
      keeper = { rel: it.rel, c, f, area };
    }
  }
  // 所有图都被判定为截取 → 方向成环/不明确，回退方向规则
  if (!keeper || keeper.c > 0) return null;

  const cropRels = list
    .map((it) => it.rel)
    .filter((rel) => rel !== keeper.rel && (cropCount.get(rel) || 0) > 0);

  return {
    keepRel: keeper.rel,
    cropRels,
    via: relations.some((r) => r.via === 'ncc') ? 'ncc' : 'crop'
  };
}

/**
 * "保留原图"决策（一键批量清理用）：
 *  1. 能识别出裁切关系时，保留完整原图（与 pickCropKeeper 一致）；
 *  2. 否则保留像素面积最大的一张；面积差 ≤1% 视为同尺寸，优先文件体积更大
 *     （质量更高）的一张，不按方向优先——"原图"通常指信息最全、质量最高的版本。
 * @returns {{rel:string, reason:'crop'|'area', cropRels:string[]}}
 */
function pickOriginal(items, cfg, cropThreshold, cache) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return { rel: '', reason: 'area', cropRels: [] };
  const cropInfo = pickCropKeeper(list, cfg, cropThreshold, cache);
  if (cropInfo) {
    return { rel: cropInfo.keepRel, reason: 'crop', cropRels: cropInfo.cropRels };
  }
  const areaOf = (it) => (Number(it.w) || 0) * (Number(it.h) || 0);
  const sizeOf = (it) => Number(it.size) || 0;
  let best = list[0];
  for (const it of list) {
    const area = areaOf(it);
    const bestArea = areaOf(best);
    const areaClose = bestArea > 0 &&
      Math.abs(area - bestArea) / Math.max(area, bestArea) <= KEEP_AREA_TOLERANCE;
    if (areaClose) {
      if (sizeOf(it) > sizeOf(best)) best = it;
    } else if (area > bestArea || (area === bestArea && sizeOf(it) > sizeOf(best))) {
      best = it;
    }
  }
  return { rel: best.rel, reason: 'area', cropRels: [] };
}

/* ---------------------------------------------------------------
 * 索引缓存管理
 * --------------------------------------------------------------- */

/** 索引结构版本：2 = 增加整图裁切指纹（chash）与多位置裁切指纹（crops） */
const INDEX_VERSION = 2;

/** 读取索引缓存；文件损坏/缺失时返回空索引（自动降级，不报错中断） */
async function loadIndex(cfg) {
  try {
    const raw = await fsp.readFile(cfg._paths.indexFile, 'utf8');
    const obj = JSON.parse(raw);
    if (obj && obj.items && typeof obj.items === 'object') return obj;
  } catch (e) { /* ENOENT 或 JSON 损坏均按空索引处理 */ }
  return { version: INDEX_VERSION, items: {} };
}

/** 写回索引缓存（原子写：先写临时文件再改名，防中途崩溃损坏索引） */
async function saveIndex(cfg, index) {
  await fsp.mkdir(path.dirname(cfg._paths.indexFile), { recursive: true });
  index.version = INDEX_VERSION;
  const tmp = cfg._paths.indexFile + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(index), 'utf8');
  await fsp.rename(tmp, cfg._paths.indexFile);
}

/**
 * 递归扫描图库目录，收集全部图片文件的相对路径。
 * 跳过隐藏文件与 .tmp 暂存文件。
 */
async function walkImages(cfg, dirAbs = cfg._paths.imageRoot, relBase = '') {
  const exts = extSetOf(cfg);
  const out = [];
  let entries;
  try {
    entries = await fsp.readdir(dirAbs, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return out; // 图库目录尚未创建
    throw e;
  }
  for (const ent of entries) {
    const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      out.push(...await walkImages(cfg, path.join(dirAbs, ent.name), rel));
    } else if (ent.isFile()) {
      const ext = path.extname(ent.name).slice(1).toLowerCase();
      if (!exts.has(ext)) continue;
      if (ent.name.startsWith('.')) continue;
      out.push(rel);
    }
  }
  return out;
}

/**
 * 刷新单个文件的索引条目（惰性计算：只在缺失/变更时重算，避免 deep 扫描重复解码）
 * @param {object|null} cached 索引中的旧条目（可为 null）
 * @param {object} opts.needCrops 是否确保裁切指纹存在（查重扫描 / 新增壁纸时）
 */
async function refreshItem(cfg, rel, cached, { needCrops = false } = {}) {
  const abs = path.join(cfg._paths.imageRoot, rel.replace(/\//g, path.sep));
  const st = await fsp.stat(abs);
  const changed = !cached || cached.mtime !== st.mtimeMs || cached.size !== st.size;
  const eligible = isWallpaperRel(rel, cfg); // 只有壁纸三分类需要局部裁切指纹
  const needCropsNow = needCrops && eligible;
  const hasHash = !!(cached && cached.md5 && cached.dhash);
  const hasCrops = !!(eligible && cached && cached.cropVersion === CROP_VERSION &&
    cached.chash && Array.isArray(cached.crops) &&
    cached.thumb && Array.isArray(cached.rowProf) && Array.isArray(cached.colProf));
  const staleCrops = !!(!eligible && cached && cached.cropVersion); // 旧索引可能给表情包算过，需剔除

  // 文件未变且所需指纹齐全 → 直接复用（deep 扫描也只补缺失项）
  if (!changed && !staleCrops && hasHash && (!needCropsNow || hasCrops)) return { rel, ...cached };

  const buf = await fsp.readFile(abs);
  let w = cached && cached.w, h = cached && cached.h;
  try {
    const meta = await sharp(buf).metadata();
    w = meta.width; h = meta.height;
    // EXIF 5–8 表示需要旋转 90°/270°，物理宽高与显示宽高相反
    if (meta.orientation && meta.orientation >= 5 && meta.orientation <= 8) [w, h] = [h, w];
  } catch (e) { /* 个别损坏图片读不出尺寸，记录为 0，不中断整体扫描 */ w = 0; h = 0; }

  let md5, dhash;
  if (changed || !hasHash) {
    md5 = md5Of(buf);
    try { dhash = await dhashOf(buf); } catch (e) { dhash = ''; }
  } else {
    md5 = cached.md5;
    dhash = cached.dhash;
  }

  // 裁切识别数据：仅壁纸三分类计算；文件变更或缓存缺失时重算，未变文件复用缓存
  let chash, crops, cropVersion, thumb, rowProf, colProf;
  if (!eligible) {
    // 表情包/临时目录：明确不写裁切字段（同时清掉旧索引可能残留的值）
    chash = undefined; crops = undefined; cropVersion = undefined;
    thumb = undefined; rowProf = undefined; colProf = undefined;
  } else if (needCropsNow && (changed || !hasCrops)) {
    try {
      const c = await cropHashesOf(buf, cfg);
      chash = c.chash; crops = c.crops; cropVersion = c.cropVersion;
      thumb = c.thumb; rowProf = c.rowProf; colProf = c.colProf;
    } catch (e) {
      // 指纹失败不阻断扫库；cropVersion=0 让下次扫描重试
      chash = ''; crops = []; cropVersion = 0;
      thumb = undefined; rowProf = undefined; colProf = undefined;
    }
  } else if (!changed && cached) {
    chash = cached.chash; crops = cached.crops; cropVersion = cached.cropVersion;
    thumb = cached.thumb; rowProf = cached.rowProf; colProf = cached.colProf;
  }

  return {
    rel,
    mtime: st.mtimeMs, size: st.size,
    w: w || 0, h: h || 0, md5, dhash,
    chash, crops, cropVersion, thumb, rowProf, colProf
  };
}

/**
 * 判断索引条目是否与缓存条目等价。
 * 逐字段比较：旧实现用 JSON.stringify 比较整串，每个文件都要把对象序列化成字符串，
 * 全库扫描时开销随文件数线性放大；这里改为 O(字段数) 的直接比较。
 * 裁切指纹由 mtime/size + cropVersion 唯一确定，无需逐条比较数组内容。
 */
function sameItem(a, b) {
  if (!a) return false;
  return a.mtime === b.mtime && a.size === b.size &&
    a.w === b.w && a.h === b.h && a.md5 === b.md5 && a.dhash === b.dhash &&
    a.chash === b.chash && a.cropVersion === b.cropVersion &&
    (!!a.thumb === !!b.thumb);
}

/**
 * 把一次磁盘扫描结果与当前内存索引对账，避免耗时扫描期间的上传/删除被旧快照覆盖。
 *
 * scanLibrary 返回的是"扫描开始那一刻"的磁盘快照；查重扫描可能持续几十秒，
 * 期间上传的新图、删除/改名的文件都不在快照里。直接 index.items = scan.items
 * 会让这些变更暂时消失（直到下次扫描）。对账规则：
 *  1. 以扫描结果为基线（磁盘真实存在）；
 *  2. 内存索引有、扫描结果没有的条目，文件仍存在则补回（扫描期间新增/改名）；
 *  3. 扫描结果有、内存索引没有的条目，文件已不存在则剔除（扫描期间删除）。
 *
 * @param {object} cfg
 * @param {object} scanItems 本次扫描结果
 * @param {object} liveItems 当前内存索引（启动时加载并被增量更新）
 * @returns {Promise<{items:object, changed:boolean}>}
 */
async function reconcileScan(cfg, scanItems, liveItems) {
  const merged = { ...(scanItems || {}) };
  const live = liveItems || {};
  if (Object.keys(live).length === 0) return { items: merged, changed: false };

  const exists = async (rel) => {
    const abs = path.join(cfg._paths.imageRoot, rel.replace(/\//g, path.sep));
    try { await fsp.stat(abs); return true; } catch (e) { return false; }
  };

  let changed = false;
  // 扫描期间新增/改名：内存有、快照没有，且文件确实存在
  for (const [rel, item] of Object.entries(live)) {
    if (merged[rel]) continue;
    if (await exists(rel)) { merged[rel] = item; changed = true; }
  }
  // 扫描期间删除：快照有、内存已移除，且文件已不在磁盘上
  for (const rel of Object.keys(merged)) {
    if (live[rel]) continue;
    if (!(await exists(rel))) { delete merged[rel]; changed = true; }
  }
  return { items: merged, changed };
}

/**
 * 全量扫描图库并增量更新索引
 * @param {object} opts.deep 首次全量查重时确保缺失的整图指纹被补齐
 * @param {object} opts.withCrops 是否确保壁纸的局部裁切指纹存在（查重扫描时开启）
 * @returns {{items:object, changed:boolean}}
 */
async function scanLibrary(cfg, { deep = false, withCrops = false, concurrency = 4 } = {}) {
  const index = await loadIndex(cfg);
  const rels = await walkImages(cfg);
  const nextItems = {};
  let changed = false;

  // 并发扫描：冷启动需要逐张解码计算 dHash/裁切指纹，串行在千张图库上要两分钟；
  // 限制并发数（默认 4）避免一次性把大图解码任务全丢给 sharp 造成内存峰值。
  // 结果按下标回填，保证索引键顺序与目录顺序一致（查重归组结果稳定）。
  const items = new Array(rels.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, Number(concurrency) || 4), rels.length) },
    async () => {
      for (;;) {
        const i = cursor++;
        if (i >= rels.length) return;
        const rel = rels[i];
        const cached = index.items[rel] || null;
        try {
          // deep 不再强制重算已有指纹，只补缺失项；withCrops 控制裁切指纹
          items[i] = await refreshItem(cfg, rel, cached, { needCrops: withCrops || deep });
        } catch (e) {
          if (e && e.code === 'ENOENT') { items[i] = null; continue; } // 扫描期间被删除
          throw e;
        }
      }
    }
  );
  await Promise.all(workers);

  for (let i = 0; i < rels.length; i++) {
    const rel = rels[i];
    const cached = index.items[rel] || null;
    const item = items[i];
    if (!item) { changed = true; continue; } // 扫描期间消失，不再写入索引
    nextItems[rel] = {
      mtime: item.mtime, size: item.size, w: item.w, h: item.h,
      md5: item.md5, dhash: item.dhash,
      chash: item.chash, crops: item.crops, cropVersion: item.cropVersion,
      thumb: item.thumb, rowProf: item.rowProf, colProf: item.colProf
    };
    if (!sameItem(cached, nextItems[rel])) changed = true;
  }

  // 清理索引中已不存在的文件（图库文件被外部删除/改名后自动失效）
  for (const rel of Object.keys(index.items)) {
    if (!nextItems[rel]) { delete index.items[rel]; changed = true; }
  }
  index.items = nextItems;
  index.version = INDEX_VERSION;
  if (changed) await saveIndex(cfg, index);
  return { items: index.items, changed };
}

/**
 * 仅更新内存索引条目（不落盘）。
 * 批量操作（上传/转换/删除）应在批次结束时统一调用一次 saveIndex 持久化：旧实现
 * 每处理一张就写一次磁盘，多图批次会产生大量重复 IO。改为内存更新 + 批末一次落盘。
 */
function setIndexItem(index, rel, {
  mtime, size, w, h, md5, dhash, chash, crops, cropVersion,
  thumb, rowProf, colProf
}) {
  const item = { mtime, size, w, h, md5, dhash };
  // 裁切字段仅在有值时写入，避免旧调用方产生大量空字段
  if (chash) item.chash = chash;
  if (Array.isArray(crops)) item.crops = crops;
  if (cropVersion) item.cropVersion = cropVersion;
  if (thumb && typeof thumb.data === 'string') item.thumb = thumb;
  if (Array.isArray(rowProf)) item.rowProf = rowProf;
  if (Array.isArray(colProf)) item.colProf = colProf;
  index.items[rel] = item;
}

/** 仅从内存索引移除条目（不落盘）：由调用方在批次结束时统一持久化 */
function deleteIndexItem(index, rel) {
  if (index.items[rel]) delete index.items[rel];
}

/* ---------------------------------------------------------------
 * 查重判定
 * --------------------------------------------------------------- */

/* ---------- 查重手动忽略 ----------
 * "疑似相似"但用户确认不想再看到归组提示的图片。
 * 语义：按【图片】忽略（muted）——被忽略的图片彻底退出 dHash 相似归组，
 * 不再与任何图片组队（v1 曾按"两两对"忽略，但聚类会把被忽略的图继续与
 * 其他图组队，用户视角等于"忽略了还在提示"，故升级）。
 * MD5 字节级完全重复是客观事实，不受忽略影响。
 * 存储：.cache/dedup-ignore.json，version 2 = { muted: [rel...] }；
 * 读取时兼容 v1 { pairs: ["a||b"...] }——自动把旧对的两端迁移为 muted。
 */

const SEP = '||';
const IGNORE_VERSION = 2;

/** 读取被忽略图片集合（文件缺失/损坏按空集合处理，绝不因此中断查重） */
async function loadIgnoreSet(cfg) {
  try {
    const raw = await fsp.readFile(cfg._paths.ignoreFile, 'utf8');
    const obj = JSON.parse(raw);
    const muted = new Set();
    if (Array.isArray(obj.muted)) {
      for (const m of obj.muted) if (typeof m === 'string' && m) muted.add(m);
    }
    // v1 兼容：旧"两两对"迁移为按图忽略
    if (Array.isArray(obj.pairs)) {
      for (const p of obj.pairs) {
        if (typeof p !== 'string' || !p.includes(SEP)) continue;
        const [a, b] = p.split(SEP);
        muted.add(a); muted.add(b);
      }
    }
    return muted;
  } catch (e) { /* ENOENT 或损坏按空处理 */ }
  return new Set();
}

/** 原子写回被忽略图片集合（排序后存储，diff 友好） */
async function saveIgnoreSet(cfg, muted) {
  await fsp.mkdir(path.dirname(cfg._paths.ignoreFile), { recursive: true });
  const tmp = cfg._paths.ignoreFile + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify({ version: IGNORE_VERSION, muted: [...muted].sort() }, null, 2), 'utf8');
  await fsp.rename(tmp, cfg._paths.ignoreFile);
}

/** 新增忽略图片；索引中不存在的路径（已删除/移动）自动跳过
 * @returns {{added:number, skipped:number, total:number}} */
async function addIgnorePairs(cfg, index, paths) {
  const muted = await loadIgnoreSet(cfg);
  let added = 0, skipped = 0;
  for (const rel of Array.isArray(paths) ? paths : []) {
    if (!index.items[rel]) { skipped++; continue; }
    if (!muted.has(rel)) { muted.add(rel); added++; }
  }
  if (added > 0) await saveIgnoreSet(cfg, muted);
  return { added, skipped, total: muted.size };
}

/** 取消忽略（按图片路径），该图恢复参与相似归组
 * @returns {{removed:number, total:number}} */
async function removeIgnorePairs(cfg, keys) {
  const muted = await loadIgnoreSet(cfg);
  let removed = 0;
  for (const k of Array.isArray(keys) ? keys : []) {
    if (muted.delete(k)) removed++;
  }
  if (removed > 0) await saveIgnoreSet(cfg, muted);
  return { removed, total: muted.size };
}

/** 图库文件路径变更（移动/改名/删除）后同步清理：剔除索引中已不存在的忽略项 */
async function pruneIgnorePairs(cfg, index) {
  const muted = await loadIgnoreSet(cfg);
  if (!muted.size) return { pruned: 0 };
  let pruned = 0;
  for (const rel of [...muted]) {
    if (!index.items[rel]) { muted.delete(rel); pruned++; }
  }
  if (pruned > 0) await saveIgnoreSet(cfg, muted);
  return { pruned };
}

/**
 * 上传前查重：将新文件的 md5/dhash（以及可选的裁切指纹）与索引内全部文件比对
 * @param {object} opts.item 新文件的 { rel, w, h, chash, crops }
 *   rel 为预计落点（如 emoticon/<主题>/__incoming__），用于表情包同目录比对；
 *   省略时不做目录限定（兼容旧调用）
 * @param {object} opts.cfg 运行配置（方向判定/目录作用域用）
 * @param {number} opts.cropThreshold 局部裁切相似阈值
 * @returns {{exact: Array<string>, similar: Array<{rel, distance, via}>}}
 *   exact   —— MD5 完全相同的库内文件（相对路径）
 *   similar —— 整图 dHash 或局部裁切命中（升序，最相似在前）；via='crop' 表示裁切命中
 */
function compareAgainstLibrary(index, md5, dhash, threshold, opts = {}) {
  const cfg = opts.cfg || null;
  const incoming = opts.item || null;
  const incomingRel = incoming && incoming.rel;
  const cropThreshold = Number.isFinite(Number(opts.cropThreshold)) ? Number(opts.cropThreshold) : 5;
  const exact = [];
  const similar = [];
  const nccCache = new Map();

  for (const [rel, item] of Object.entries(index.items)) {
    // 表情包只与本主题目录内的文件比对；壁纸/临时目录不受影响。
    // ignoreScope=true 供"任意图片反查库内"使用：外部查询图没有目录归属，
    // 允许跨全部主题/分类比对，结果仍通过备注展示目标所属目录。
    if (!opts.ignoreScope && incomingRel && !emoticonPairAllowed(incomingRel, rel, cfg)) continue;
    if (md5 && item.md5 === md5) { exact.push(rel); continue; }

    let distance = 64;
    let via = '';
    let score = 0;
    if (dhash && item.dhash) {
      const d = hammingDistance(dhash, item.dhash);
      if (d <= threshold) { distance = d; via = 'dhash'; }
    }
    // 整图不像时，先看是否为"同图异字/局部覆盖"版本（同方向、同构图，文字只破坏部分区块）；
    // 再看新图是否为库内某图的局部裁切。
    if (!via && incoming) {
      const inItem = { rel: '', ...incoming };
      const libItem = { rel, ...item };
      const text = textVariantMatch(inItem, libItem, nccCache, cfg);
      if (text !== null) {
        score = text;
        distance = Math.round((1 - text) * 64);
        via = 'text';
      } else {
        const d = cropDistanceOf(inItem, libItem, cropThreshold, cfg);
        if (d !== null) {
          distance = d;
          via = 'crop';
        } else {
          const ncc = nccCropMatch(inItem, libItem, nccCache, cfg);
          if (ncc !== null) {
            score = ncc;
            distance = Math.round((1 - ncc) * 64); // 伪距离：NCC 越高越靠前
            via = 'ncc';
          } else {
            const small = smallCropMatch(inItem, libItem, nccCache, cfg);
            if (small !== null) {
              score = small;
              distance = Math.round((1 - small) * 64);
              via = 'ncc';
            }
          }
        }
      }
    }
    if (via) similar.push({ rel, distance, via, ...(via === 'ncc' || via === 'text' ? { score } : {}) });
  }
  similar.sort((a, b) => a.distance - b.distance);
  // 默认最多返回 8 条（上传前查重提示，避免刷屏）；「库内找相似」可通过 opts.limit 放宽数量
  const rawLimit = Number(opts.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(200, Math.floor(rawLimit))
    : 8;
  return { exact, similar: similar.slice(0, limit) };
}

/* ---------------------------------------------------------------
 * 清理保留规则（横 > 方 > 竖）
 * --------------------------------------------------------------- */

/** 默认保留优先级：横图 > 方图 > 竖图（可被 config.dedup.keepPriority 覆盖） */
const KEEP_PRIORITY = ['heng', 'avatar', 'shu'];

/** 方向在默认规则中的权重：横图最高、方图次之、竖图最后 */
const KEEP_RANK = { heng: 3, avatar: 2, shu: 1 };

/** 同方向面积差 ≤1% 视为同尺寸，优先保留文件体积更大（质量更高）的一张 */
const KEEP_AREA_TOLERANCE = 0.01;

/** 方向中文名（服务端/前端提示共用语义） */
const ORIENTATION_LABELS = { heng: '横图', avatar: '方图', shu: '竖图' };

/**
 * 按真实宽高判定方向，阈值与 classify.decideCategory 保持一致：
 *  长边/短边 ≤ avatarRatioMax → 方图，否则宽>高为横图、宽≤高为竖图。
 * @returns {'heng'|'avatar'|'shu'|''} 尺寸缺失返回空串
 */
function orientationOf(width, height, cfg) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w <= 0 || h <= 0) return '';
  const limit = Number(cfg && cfg.classify && cfg.classify.avatarRatioMax) || 1.2;
  const ratio = Math.max(w, h) / Math.min(w, h);
  if (ratio <= limit) return 'avatar';
  return w > h ? 'heng' : 'shu';
}

/** 尺寸缺失时按目录兜底判定方向（索引旧条目可能没有 w/h） */
function orientationOfItem(item, cfg) {
  if (!item) return '';
  const bySize = orientationOf(item.w, item.h, cfg);
  if (bySize) return bySize;
  const m = wallpaperDirRe(cfg).exec(String(item.rel || ''));
  return m ? m[1] : '';
}

/** 读取保留优先级；非法/缺失时回退默认值（必须是 heng/avatar/shu 的完整排列） */
function keepPriorityOf(cfg) {
  const p = cfg && cfg.dedup && cfg.dedup.keepPriority;
  if (Array.isArray(p) && p.length === KEEP_PRIORITY.length) {
    const set = new Set(p);
    if (set.size === KEEP_PRIORITY.length && KEEP_PRIORITY.every((k) => set.has(k))) {
      return p.slice();
    }
  }
  return KEEP_PRIORITY.slice();
}

/**
 * 非裁切组的保留决策（同方向/无截取关系时使用）：
 *  1. 方向优先级：横图 > 方图 > 竖图（可由 dedup.keepPriority 调整）
 *  2. 同方向：面积差 >1% 时保留面积更大者；面积差 ≤1% 视为同尺寸，
 *     优先保留文件体积更大（质量更高）的一张
 *  3. 面积与体积都相同：保持组内原顺序（稳定，避免每次扫描结果跳动）
 *
 * @param {Array<{rel:string,w?:number,h?:number,size?:number}>} items
 * @param {object} cfg
 * @returns {{rel:string, orientation:string, index:number, priority:string[]}}
 */
function pickKeep(items, cfg) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return { rel: '', orientation: '', index: -1, priority: keepPriorityOf(cfg) };

  const priority = keepPriorityOf(cfg);
  const rank = new Map(priority.map((key, i) => [key, priority.length - i]));
  let bestIndex = 0;
  let bestRank = -1;
  let bestArea = -1;
  let bestSize = -1;
  let bestOrientation = '';

  list.forEach((item, index) => {
    const orientation = orientationOfItem(item, cfg);
    const r = rank.get(orientation) || 0;
    const area = (Number(item.w) || 0) * (Number(item.h) || 0);
    const size = Number(item.size) || 0;
    // 逐级比较：方向 > 面积（差 >1%）> 文件体积（面积几乎相同时）> 原顺序
    const areaClose = bestArea > 0 &&
      Math.abs(area - bestArea) / Math.max(area, bestArea) <= KEEP_AREA_TOLERANCE;
    const better = r > bestRank ||
      (r === bestRank && areaClose && size > bestSize) ||
      (r === bestRank && areaClose && size === bestSize && area > bestArea) ||
      (r === bestRank && !areaClose && area > bestArea);
    if (better) {
      bestIndex = index;
      bestRank = r;
      bestArea = area;
      bestSize = size;
      bestOrientation = orientation;
    }
  });

  return { rel: list[bestIndex].rel, orientation: bestOrientation, index: bestIndex, priority };
}

/**
 * 全库查重：返回"重复组"列表
 *  - exactGroups：MD5 相同的组
 *  - similarGroups：整图 dHash 相近，或跨方向/同方向局部裁切指纹与 NCC 匹配的组
 *    （贪心聚类，已归组的文件不再参与后续分组，避免组爆炸）；
 *    壁纸三分类不限目录；表情包只在同一主题目录内比对，不跨文件夹；
 *    手动忽略（muted）的图片彻底退出相似归组
 *
 * @param {object} opts.cfg 运行配置（用于方向判定，可省略）
 * @param {number} opts.cropThreshold 局部裁切相似阈值（默认 5）
 */
function findDuplicateGroups(index, threshold, muted = new Set(), opts = {}) {
  const cfg = opts.cfg || null;
  const cropThreshold = Number.isFinite(Number(opts.cropThreshold)) ? Number(opts.cropThreshold) : 5;
  const prepared = prepareGrouping(index, muted, cfg);
  const { exactGroups, order, itemOf } = prepared;
  const used = new Set(exactGroups.flat());
  const similarGroups = [];
  const nccCache = new Map(); // 缩略图 48px 版本缓存，跨组复用

  for (let i = 0; i < order.length; i++) {
    if (used.has(order[i])) continue;
    const pivot = itemOf(order[i]);
    const group = [order[i]];
    used.add(order[i]);
    for (let j = i + 1; j < order.length; j++) {
      if (used.has(order[j])) continue;
      const other = itemOf(order[j]);
      if (!pairMatch(pivot, other, nccCache, cfg, threshold, cropThreshold)) continue;
      group.push(order[j]);
      used.add(order[j]);
    }
    if (group.length > 1) similarGroups.push(group);
  }
  return { exactGroups, similarGroups };
}

/**
 * 单对相似判定（查重扫描的最小工作单元）。
 * 顺序与原实现完全一致：表情包作用域 → 整图 dHash → 同图异字 → 固定裁切指纹
 * → 滑窗 NCC → 小面积细节裁切。返回命中信息或 null；判定结果与拆出前逐字节一致。
 * 抽成独立函数后，worker 线程与主线程可以跑同一份判定代码。
 *
 * @returns {{distance:number, via:'dhash'|'text'|'crop'|'ncc', score?:number}|null}
 */
function pairMatch(pivot, other, cache, cfg, threshold, cropThreshold) {
  if (!pivot || !other) return null;
  const da = descOf(pivot, cfg);
  const db = descOf(other, cfg);
  // 表情包只与本主题目录内的文件比对，避免跨主题/跨分类误报
  if (da.emoticon === null && db.emoticon === null) {
    // 双方都不是表情包：允许
  } else if (da.emoticon === null || db.emoticon === null || da.emoticon !== db.emoticon) {
    return null;
  }

  let d = pivot.dhash && other.dhash ? hammingDistance(pivot.dhash, other.dhash) : 64;
  if (d <= threshold) return { distance: d, via: 'dhash' };

  // 局部裁切链路只对壁纸三分类有意义
  if (!da.wp || !db.wp) return null;
  const sameOrient = !!da.orient && da.orient === db.orient;
  const arDiff = da.ar && db.ar ? Math.abs(da.ar - db.ar) / Math.max(da.ar, db.ar) : 1;

  // 同图异字/局部覆盖：同方向、构图窗口基本一致
  if (sameOrient && arDiff <= CROP_TEXT_AR_DIFF) {
    const text = textVariantMatch(pivot, other, cache, cfg);
    if (text !== null) return { distance: Math.round((1 - text) * 64), via: 'text', score: text };
  }
  // 跨方向先试固定位置裁切指纹（快），再走投影预筛 + 滑窗 NCC
  if (!sameOrient) {
    const cropD = cropDistanceOf(pivot, other, cropThreshold, cfg);
    if (cropD !== null) return { distance: cropD, via: 'crop' };
  }
  // 同方向只在宽高比差异明显时复核（同方向二次裁切）
  if (!sameOrient || arDiff >= CROP_SAME_AR_DIFF_MIN) {
    const nccD = nccCropMatch(pivot, other, cache, cfg);
    if (nccD !== null) return { distance: nccD, via: 'ncc', score: nccD };
  }
  // 同方向细节裁切：只处理小面积（≤25%）候选
  if (sameOrient && arDiff <= CROP_SMALL_AR_DIFF && da.area && db.area &&
      Math.min(da.area, db.area) / Math.max(da.area, db.area) <= CROP_SMALL_AREA_MAX) {
    const smallD = smallCropMatch(pivot, other, cache, cfg);
    if (smallD !== null) return { distance: smallD, via: 'ncc', score: smallD };
  }
  return null;
}

/**
 * 归组前的公共准备：MD5 精确组 + 参与相似比较的稳定顺序 + 带 rel 的条目包装。
 * findDuplicateGroups（同步）、并行扫描与增量扫描共用，确保三者的顺序与作用域一致。
 */
function prepareGrouping(index, muted, cfg) {
  const items = (index && index.items) || {};
  const rels = Object.keys(items);

  // —— MD5 精确分组（不受忽略影响：字节级相同是客观事实） ——
  //     表情包按主题目录隔离：同 md5 也不跨主题、不跨分类归组 ——
  const byMd5 = new Map();
  for (const rel of rels) {
    const m = (items[rel] || {}).md5;
    if (!m) continue;
    const theme = emoticonThemeOf(rel, cfg);
    const key = theme === null ? m : `${m}#emoticon:${theme}`;
    if (!byMd5.has(key)) byMd5.set(key, []);
    byMd5.get(key).push(rel);
  }
  const exactGroups = [...byMd5.values()].filter((g) => g.length > 1);
  const exactSet = new Set(exactGroups.flat());

  // —— 相似贪心聚类：整图 dHash 优先；不命中时追加局部裁切比对 ——
  //     被忽略（muted）的图片不参与相似归组；无任何指纹的条目不参与 ——
  const order = rels.filter((r) => !exactSet.has(r) && (items[r].dhash || items[r].chash) && !muted.has(r));

  // 索引条目本身不含 rel（rel 是 Map 的 key），而裁切比对需要 rel 做
  // 壁纸目录判断与缩略图缓存键；这里统一包一层，避免缓存键全部变成 undefined。
  const decorated = new Map();
  const itemOf = (rel) => {
    if (!decorated.has(rel)) decorated.set(rel, { rel, ...items[rel] });
    return decorated.get(rel);
  };

  return { exactGroups, order, itemOf };
}

/* ---------------------------------------------------------------
 * 并行 / 增量查重
 * ---------------------------------------------------------------
 * 目录里 1600 张图时，两两比较约 103 万对，同步执行会占满事件循环十几秒，
 * 期间上传、缩略图等请求全部排队。这里把"逐对打分"交给 worker 线程，
 * 主线程只做归组重放；同时把已确认的正样本对落盘，图库只增删少量文件时
 * 只计算新涉及的对。
 *
 * 正确性关键：全量扫描会计算【所有】i<j 的对（包括贪心会跳过的对），
 * 因此缓存是一份完整的"正样本矩阵"（未出现即判定为不相似）。之后无论
 * 顺序如何变化，用同一份矩阵重放贪心，结果都与全量扫描一致。
 * --------------------------------------------------------------- */

const DEDUP_SCAN_ALGO = 1; // 判定逻辑版本：通道/阈值实现变化时递增，令旧缓存失效
const PAIRS_CACHE_VERSION = 1;
const INLINE_PAIR_LIMIT = 30000; // 少于该对数时主线程分片执行，省掉 worker 克隆成本
const WORKER_YIELD_EVERY = 4096;

/** 查重结果缓存键：阈值、忽略集合、分类目录等任一变化都换 key */
function pairsCacheKey(cfg, threshold, cropThreshold, muted) {
  const c = (cfg && cfg.classify) || {};
  return crypto.createHash('sha1').update([
    `algo=${DEDUP_SCAN_ALGO}`,
    `crop=${CROP_VERSION}`,
    `t=${threshold}`,
    `ct=${cropThreshold}`,
    `wd=${c.wallpaperDir || ''}`,
    `ed=${c.emoticonDir || ''}`,
    `ar=${c.avatarRatioMax || ''}`,
    `m=${[...muted].sort().join('\u0000')}`
  ].join('|')).digest('hex');
}

/** 单图指纹签名：参与判定的字段任一变化即视为变更（宁可不必要地全量，也不复用旧判定） */
function itemSignature(it) {
  if (!it) return '';
  return [
    it.md5 || '', it.dhash || '', it.chash || '', it.cropVersion || 0,
    it.w || 0, it.h || 0,
    it.thumb ? 1 : 0,
    Array.isArray(it.crops) ? it.crops.length : 0,
    Array.isArray(it.rowProf) ? 1 : 0,
    Array.isArray(it.colProf) ? 1 : 0
  ].join('|');
}

async function loadPairsCache(file) {
  try {
    const obj = JSON.parse(await fsp.readFile(file, 'utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch (e) { return null; }
}

/** 同一进程内的缓存写入串行化：避免两次并发扫描同时写同一个 tmp 文件 */
let pairsCacheWriteChain = Promise.resolve();

function savePairsCache(file, data) {
  const run = async () => {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(data), 'utf8');
    await fsp.rename(tmp, file);
  };
  const p = pairsCacheWriteChain.then(run, run);
  pairsCacheWriteChain = p.catch(() => {});
  return p;
}

/** 默认 worker 数：留一点余量给主线程/系统，最多 8 个 */
function defaultScanConcurrency() {
  const n = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.min(8, Math.max(2, n));
}

/**
 * 生成按行分片的配对计划：
 *  - matrix（全量）：行 i 有 n-1-i 对
 *  - incremental：行 i 为新增项时取所有 j>i；否则只取 j 为新增项且 j>i
 * 返回 rowStarts（前缀和）与 addStart（非新增行在 addedIdx 中的起点）。
 */
function buildPairPlan(n, addedIdx, isAdded) {
  const rowStarts = new Array(n + 1);
  const addStart = new Array(n);
  const len = addedIdx ? addedIdx.length : 0;
  let total = 0;
  let k = 0;
  for (let i = 0; i < n; i++) {
    rowStarts[i] = total;
    if (addedIdx) {
      while (k < len && addedIdx[k] <= i) k += 1;
      addStart[i] = k;
      total += isAdded[i] ? (n - 1 - i) : (len - k);
    } else {
      total += n - 1 - i;
    }
  }
  rowStarts[n] = total;
  return { rowStarts, addStart, total };
}

/** 行内第 off 个配对对应的 j（matrix 与 incremental 共用） */
function pairJOf(ctx, i, off) {
  if (!ctx.addedIdx || ctx.isAdded[i]) return i + 1 + off;
  return ctx.addedIdx[ctx.addStart[i] + off];
}

/** 主线程分片执行（小任务/worker 不可用时），每 4096 对让出一次事件循环 */
async function computePairsInline(ctx) {
  const { order, itemOf, cfg, threshold, cropThreshold, rowStarts } = ctx;
  const cache = new Map();
  const out = [];
  let tick = 0;
  for (let i = 0; i < order.length; i++) {
    const rows = rowStarts[i + 1] - rowStarts[i];
    const pivot = itemOf(order[i]);
    for (let k = 0; k < rows; k++) {
      const j = pairJOf(ctx, i, k);
      const hit = pairMatch(pivot, itemOf(order[j]), cache, cfg, threshold, cropThreshold);
      if (hit) out.push({ i, j, d: hit.distance, via: hit.via, score: hit.score });
      tick += 1;
      if (tick % WORKER_YIELD_EVERY === 0) await new Promise((r) => setImmediate(r));
    }
  }
  return out;
}

/** 取单图参与判定的最小字段集（不把 md5/size/标注等无关字段复制进 worker） */
function slimItemForScan(it) {
  if (!it) return {};
  return {
    dhash: it.dhash, w: it.w, h: it.h,
    chash: it.chash, crops: it.crops, cropVersion: it.cropVersion,
    thumb: it.thumb, rowProf: it.rowProf, colProf: it.colProf
  };
}

/**
 * worker 并行执行：按配对总数均分区间，每个 worker 只处理自己的一段。
 * workerData 会各复制一份条目快照（13MB 量级），相对于十几秒的计算可忽略。
 */
function computePairsWorkers(ctx, concurrency) {
  const { Worker } = require('worker_threads');
  const workerFile = path.join(__dirname, 'dedup-worker.js');
  const total = ctx.total;
  const want = Math.max(1, Math.min(Number(concurrency) || defaultScanConcurrency(), 16, total));
  const ranges = [];
  for (let w = 0; w < want; w += 1) {
    const start = Math.floor(total * w / want);
    const end = Math.floor(total * (w + 1) / want);
    if (start < end) ranges.push({ start, end });
  }

  const workerItems = {};
  for (const rel of ctx.order) workerItems[rel] = slimItemForScan(ctx.items[rel]);
  const basePayload = {
    items: workerItems,
    order: ctx.order,
    cfg: { classify: (ctx.cfg && ctx.cfg.classify) || {} },
    threshold: ctx.threshold,
    cropThreshold: ctx.cropThreshold,
    rowStarts: ctx.rowStarts,
    addStart: ctx.addStart,
    addedIdx: ctx.addedIdx,
    isAdded: ctx.isAdded
  };

  const runOne = (range) => new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(workerFile, { workerData: { ...basePayload, start: range.start, end: range.end } });
    } catch (e) { reject(e); return; }
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (worker) worker.terminate().catch(() => {});
      if (err) reject(err); else resolve(value);
    };
    worker.once('message', (msg) => finish(null, msg));
    worker.once('error', (err) => finish(err));
    worker.once('exit', (code) => {
      if (!settled && code !== 0) finish(new Error(`查重 worker 异常退出（code ${code}）`));
    });
  });

  return Promise.all(ranges.map(runOne)).then((msgs) => {
    const out = [];
    for (const msg of msgs) {
      for (const p of (msg && msg.positives) || []) {
        out.push({ i: p[0], j: p[1], d: p[2], via: p[3], score: p[4] });
      }
    }
    return out;
  });
}

/**
 * 并行 + 增量查重（server 使用）。
 * @param {object} opts.cfg 运行配置
 * @param {number} opts.cropThreshold 局部裁切阈值
 * @param {string} [opts.cacheFile] 正样本缓存文件（省略则不使用缓存）
 * @param {number} [opts.concurrency] worker 数
 * @param {Function} [opts.onWorkerError] worker 失败降级时的回调
 * @returns {Promise<{exactGroups:Array<string[]>, similarGroups:Array<string[]>}>}
 */
async function findDuplicateGroupsAsync(index, threshold, muted = new Set(), opts = {}) {
  const cfg = opts.cfg || null;
  const cropThreshold = Number.isFinite(Number(opts.cropThreshold)) ? Number(opts.cropThreshold) : 5;
  const prepared = prepareGrouping(index, muted, cfg);
  const { exactGroups, order } = prepared;
  const n = order.length;
  if (!n) return { exactGroups, similarGroups: [] };

  const currentSig = new Map();
  for (const rel of order) currentSig.set(rel, itemSignature(index.items[rel]));

  const useCache = opts.useCache !== false && !!opts.cacheFile;
  const cacheKey = pairsCacheKey(cfg, threshold, cropThreshold, muted);
  const cache = useCache ? await loadPairsCache(opts.cacheFile) : null;

  // hits：数值键 i*n+j → 命中信息。全量时来自本次计算；增量时先装载旧矩阵。
  const hits = new Map();
  let added = order;
  let incremental = false;

  if (cache && cache.v === PAIRS_CACHE_VERSION && cache.algo === DEDUP_SCAN_ALGO &&
      cache.key === cacheKey && cache.complete === true &&
      Array.isArray(cache.order) && cache.sigs && Array.isArray(cache.positives)) {
    let changed = false;
    const kept = [];
    for (const rel of cache.order) {
      if (!currentSig.has(rel)) continue; // 已删除/移出查重范围
      if (cache.sigs[rel] !== currentSig.get(rel)) { changed = true; break; }
      kept.push(rel);
    }
    if (changed) {
      // 有图片内容变化：旧矩阵不再可信，走全量
    } else {
      const keptSet = new Set(kept);
      added = order.filter((rel) => !keptSet.has(rel));
      incremental = true;
      const orderSet = new Set(order);
      const idxOf = new Map(order.map((rel, i) => [rel, i]));
      for (const p of cache.positives) {
        if (!Array.isArray(p) || p.length < 3) continue;
        const a = p[0], b = p[1];
        if (!orderSet.has(a) || !orderSet.has(b)) continue;
        const ia = idxOf.get(a), ib = idxOf.get(b);
        if (ia === undefined || ib === undefined || ia === ib) continue;
        const lo = Math.min(ia, ib), hi = Math.max(ia, ib);
        hits.set(lo * n + hi, { distance: Number(p[2]) || 0, via: p[3] || '', score: p[4] });
      }
    }
  }

  // 需要新计算的对：全量 = 全部 i<j；增量 = 任一端为新增项
  let addedIdx = null;
  let isAdded = null;
  if (incremental) {
    const idxOf = new Map(order.map((rel, i) => [rel, i]));
    addedIdx = added.map((rel) => idxOf.get(rel)).sort((a, b) => a - b);
    isAdded = new Uint8Array(n);
    for (const i of addedIdx) isAdded[i] = 1;
  }

  const plan = buildPairPlan(n, addedIdx, isAdded);
  if (plan.total > 0) {
    const ctx = {
      items: index.items,
      order,
      itemOf: prepared.itemOf,
      cfg,
      threshold,
      cropThreshold,
      rowStarts: plan.rowStarts,
      addStart: plan.addStart,
      addedIdx: addedIdx && addedIdx.length ? addedIdx : null,
      isAdded,
      total: plan.total
    };
    let results;
    const inlineLimit = Number.isFinite(Number(opts.inlineLimit)) ? Number(opts.inlineLimit) : INLINE_PAIR_LIMIT;
    if (plan.total <= inlineLimit) {
      results = await computePairsInline(ctx);
    } else {
      try {
        results = await computePairsWorkers(ctx, opts.concurrency);
      } catch (e) {
        if (typeof opts.onWorkerError === 'function') {
          try { opts.onWorkerError(e); } catch (ignored) { /* 回调异常不影响降级 */ }
        }
        results = await computePairsInline(ctx);
      }
    }
    for (const r of results) hits.set(r.i * n + r.j, { distance: r.d, via: r.via, score: r.score });
  }

  // —— 贪心重放：与全量扫描使用同一份完整矩阵与同一遍历顺序 ——
  const used = new Set(exactGroups.flat());
  const similarGroups = [];
  for (let i = 0; i < n; i++) {
    if (used.has(order[i])) continue;
    const group = [order[i]];
    used.add(order[i]);
    for (let j = i + 1; j < n; j++) {
      if (used.has(order[j])) continue;
      if (!hits.has(i * n + j)) continue;
      group.push(order[j]);
      used.add(order[j]);
    }
    if (group.length > 1) similarGroups.push(group);
  }

  // —— 写回完整正样本矩阵，供下次增量扫描复用 ——
  if (useCache) {
    const positives = [];
    for (const [key, r] of hits) {
      const i = Math.floor(key / n);
      const j = key % n;
      if (!(i < j) || !order[i] || !order[j]) continue;
      positives.push([order[i], order[j], r.distance, r.via, r.score]);
    }
    const data = {
      v: PAIRS_CACHE_VERSION,
      algo: DEDUP_SCAN_ALGO,
      key: cacheKey,
      complete: true,
      createdAt: Date.now(),
      order: order.slice(),
      sigs: Object.fromEntries(currentSig),
      positives
    };
    try { await savePairsCache(opts.cacheFile, data); } catch (e) { /* 缓存写失败不影响本次结果 */ }
  }

  return { exactGroups, similarGroups };
}

module.exports = {
  md5Of, dhashOf, hammingDistance,
  loadIndex, saveIndex, scanLibrary, reconcileScan, setIndexItem, deleteIndexItem, walkImages,
  refreshItem,
  compareAgainstLibrary, findDuplicateGroups, findDuplicateGroupsAsync, extSetOf,
  prepareGrouping, pairMatch,
  orientationOf, orientationOfItem, keepPriorityOf, pickKeep,
  cropHashesOf, cropDistanceOf, nccCropMatch, nccScore, profileCorr, CROP_VERSION,
  cropRelationOf, pickCropKeeper, pickOriginal, smallCropMatch, textVariantMatch,
  crossCropMatch, watermarkCropMatch,
  KEEP_PRIORITY, ORIENTATION_LABELS,
  loadIgnoreSet, saveIgnoreSet, addIgnorePairs, removeIgnorePairs, pruneIgnorePairs
};
