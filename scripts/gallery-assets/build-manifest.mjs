#!/usr/bin/env node
/**
 * 画廊资产构建脚本（缩略图 + 清单）
 *
 * 解决的问题（画廊页面卡顿）：
 *  1. 图床原图平均 2.79MB / 最大 27.8MB，直接当卡片缩略图使用，
 *     浏览器要下载并解码全尺寸图片才能显示约 300px 宽的卡片，
 *     滚动时解码线程打满，肉眼可见掉帧。
 *     → 本脚本为每张图生成宽 640 的 WebP 缩略图（约 60~150KB，20 倍以上降幅），
 *       画廊卡片用缩略图，点开预览仍用原图保证清晰度。
 *  2. 原清单只有 path/size，没有宽高。前端只能先按 4:5 占位、图片加载完再
 *     用 naturalWidth 校正比例，559 张图各触发一次瀑布流整列重排。
 *     → 本脚本用 sharp 读出真实宽高写进清单，前端首帧即可算出正确比例，零重排。
 *
 * 产出（写入 --out 目录）：
 *  - <out>/manifest.json   清单，条目为 { path, size, width, height, hash, thumb, large? }
 *  - <out>/thumbs/<path>-<hash>.webp  缩略图（文件名带内容哈希，图库重排/换图不会复用旧文件）
 *  - <out>/thumbs/<path>-<hash>-anim.webp  动图缩略图（GIF/APNG 等多帧源，保留动画）
 *  - <out>/large/<path>-<hash>.webp   可选高清预览图（传 --large-width 时生成，如 1600；
 *                                      动图源不生成，灯箱回退原 GIF 以保留动画）
 *
 * 动图处理：
 *   所有图都生成静态首帧 thumb（网格默认只加载它，避免大量动图同时解码）；
 *   多帧源再用 animated: true 读取全部帧，额外生成 animThumb 动态 WebP，
 *   仅在悬停卡片/灯箱时按需加载。灯箱的 large 对动图留空，前端回退原始
 *   GIF，既保留动画也避免再生成一份大体积动态 large。
 *
 * 为什么变体文件名要带内容哈希：
 *   图库管理器会做“编号规整/去重后重排”，同一序号路径可能从 A 图换成 B 图。
 *   旧实现按 mtime 跳过已有缩略图，且 CDN 对固定路径缓存 7 天，
 *   会导致网格缩略图仍是 A、灯箱原图已是 B 的错位。文件名带源内容哈希后，
 *   换图必然产生新 URL，旧变体由孤儿清理删除，缓存天然失效。
 *
 * 用法：
 *  node build-manifest.mjs --root <含图片前缀目录的根目录> --out <资产输出目录>
 *   --root 默认 ./assets（本机部署场景：assets/LTYpicture/**）
 *   --out  默认与 --root 相同
 *   --prefix 图片目录名前缀，默认 LTYpicture
 *   --width  缩略图宽度，默认 640
 *   --quality 缩略图质量，默认 72
 *   --large-width 高清预览图宽度；不传则不生成 large/（避免增加 Worker 资产体积）
 *
 * 依赖：sharp（本机复用博客项目 node_modules；CI 中需 npm install sharp）
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// 支持的图片扩展名（与前端 galleryShared.ts / deploy-local.mjs 保持一致）
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif'];

/** 参数解析：支持 --key value 形式 */
const parseArgs = (argv) => {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = true; // 布尔开关
    }
  }
  return out;
};

/** 递归收集目录下的图片文件（返回绝对路径） */
const walkImages = (dir, acc = []) => {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      walkImages(full, acc);
      continue;
    }
    const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
    if (IMAGE_EXTS.includes(ext)) acc.push(full);
  }
  return acc;
};

/**
 * 依赖加载：sharp 用动态 import，按 Node 模块解析规则向上查找
 * （本机命中博客项目根 node_modules，CI 命中工作目录的 node_modules）
 */
const loadSharp = async () => {
  try {
    const mod = await import('sharp');
    return mod.default ?? mod;
  } catch (error) {
    throw new Error(
      `无法加载 sharp（${error instanceof Error ? error.message : '未知错误'}）。` +
      '本机请确认博客项目已安装依赖；CI 请先执行 npm install --no-save sharp'
    );
  }
};

/**
 * 生成画廊资产（缩略图 + 清单）
 *
 * @param {object} options
 * @param {string} options.root    含图片前缀目录的根目录
 * @param {string} options.out     资产输出目录
 * @param {string} [options.prefix] 图片目录名前缀，默认 LTYpicture
 * @param {number} [options.width]  缩略图宽度，默认 640
 * @param {number} [options.quality] 缩略图质量，默认 72
 * @param {number} [options.largeWidth] 高清预览图宽度；0 表示不生成 large/
 * @param {number} [options.concurrency] 并行处理数，默认 4（限制内存峰值）
 * @returns {Promise<{count:number, thumbsCreated:number, thumbsSkipped:number}>}
 */
export const buildGalleryAssets = async (options) => {
  const {
    root,
    out,
    prefix = 'LTYpicture',
    width = 640,
    quality = 72,
    largeWidth = 0,
    concurrency = 4,
  } = options;

  const sourceDir = join(root, prefix);
  if (!existsSync(sourceDir)) {
    throw new Error(`找不到图片目录：${sourceDir}`);
  }

  const sharp = await loadSharp();
  const files = walkImages(sourceDir);
  const largeEnabled = largeWidth > 0;
  console.log(
    `扫描到 ${files.length} 张图片，开始生成缩略图（宽 ${width}，质量 ${quality}）` +
    (largeEnabled ? `，高清预览图（宽 ${largeWidth}）` : '') +
    '...'
  );

  const thumbsDir = join(out, 'thumbs');
  const largeDir = join(out, 'large');
  mkdirSync(thumbsDir, { recursive: true });
  if (largeEnabled) mkdirSync(largeDir, { recursive: true });

  const images = [];
  let created = 0;
  let skipped = 0;
  let animCreated = 0;
  let animSkipped = 0;
  let largeCreated = 0;
  let largeSkipped = 0;
  let animatedCount = 0;
  let processed = 0;

  // 队列式并发：避免一次性把 559 张图全部丢给 sharp 造成内存峰值
  const queue = [...files];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (queue.length > 0) {
        const srcFile = queue.shift();
        if (!srcFile) break;

        // 清单 key：相对 root 的路径（统一为 / 分隔），与部署后的访问路径一致
        const key = relative(root, srcFile).split('\\').join('/');
        // 读一次源文件，同时用于内容指纹和 sharp 编码。
        // 文件名带内容哈希：图库“整体 -1”重排后，同一序号路径换了图，
        // 也不会复用/命中旧缩略图，彻底避免“缩略图与灯箱原图对不上”。
        const buffer = readFileSync(srcFile);
        const hash = createHash('sha1').update(buffer).digest('hex').slice(0, 8);
        const extless = key.replace(/\.[^.]+$/, '');

        // 读取原图真实宽高（清单里给前端用；超过 8000px 的横幅需放开像素上限）。
        // 同时用 pages 判断是否多帧：GIF/APNG/动态 WebP 必须走 animated 管道，
        // 否则 sharp 只取第一帧，转出来的 WebP 不会动。
        const meta = await sharp(buffer, { limitInputPixels: false }).metadata();
        const imgWidth = meta.width || 0;
        const imgHeight = meta.height || 0;
        const isAnimated = (meta.pages ?? 1) > 1;
        if (isAnimated) animatedCount += 1;

        // 网格默认只加载静态首帧缩略图：几百张动图同时解码会把主线程打满，
        // 滚动明显掉帧。动图另存一份动态 WebP，仅在悬停/灯箱时按需加载。
        const thumbKey = `thumbs/${extless}-${hash}.webp`;
        const thumbFile = join(out, thumbKey);

        // 内容哈希已在文件名里：文件存在就意味着内容一致，直接跳过编码
        let needBuild = true;
        if (existsSync(thumbFile)) {
          needBuild = false;
          skipped++;
        }

        if (needBuild) {
          // 缩略图目录层级与原图一致，写入前必须递归创建父目录
          mkdirSync(dirname(thumbFile), { recursive: true });
          // 等比缩放到目标宽度（不放大），统一转 WebP；静态首帧不传 animated
          await sharp(buffer, { limitInputPixels: false })
            .resize({ width, withoutEnlargement: true })
            .webp({ quality, effort: 4 })
            .toFile(thumbFile);
          created++;
        }

        // 动图的动态预览：文件名带 -anim 区分静态首帧，避免缓存串用
        let animThumbKey;
        if (isAnimated) {
          animThumbKey = `thumbs/${extless}-${hash}-anim.webp`;
          const animThumbFile = join(out, animThumbKey);
          let needAnimBuild = true;
          if (existsSync(animThumbFile)) {
            needAnimBuild = false;
            animSkipped++;
          }
          if (needAnimBuild) {
            mkdirSync(dirname(animThumbFile), { recursive: true });
            // 动图必须传 animated: true，WebP 编码器才会写入全部帧和帧延迟
            await sharp(buffer, { limitInputPixels: false, animated: true })
              .resize({ width, withoutEnlargement: true })
              .webp({ quality, effort: 4 })
              .toFile(animThumbFile);
            animCreated++;
          }
        }

        // 可选：生成灯箱用的高清预览图，避免前端直接加载十几 MB 原图。
        // 动图跳过：动态大图体积不可控，灯箱的 large 留空后前端会回退原 GIF，
        // 动画仍然保留，且只在点开单张时下载。
        let largeKey;
        if (largeEnabled && !isAnimated) {
          largeKey = `large/${extless}-${hash}.webp`;
          const largeFile = join(out, largeKey);
          let needLarge = true;
          if (existsSync(largeFile)) {
            needLarge = false;
            largeSkipped++;
          }
          if (needLarge) {
            mkdirSync(dirname(largeFile), { recursive: true });
            await sharp(buffer, { limitInputPixels: false })
              .resize({ width: largeWidth, withoutEnlargement: true })
              .webp({ quality: Math.max(quality, 78), effort: 4 })
              .toFile(largeFile);
            largeCreated++;
          }
        }

        images.push({
          path: key,
          size: statSync(srcFile).size,
          width: imgWidth,
          height: imgHeight,
          hash,
          thumb: thumbKey,
          ...(animThumbKey ? { animThumb: animThumbKey } : {}),
          ...(largeKey ? { large: largeKey } : {}),
          ...(isAnimated ? { animated: true } : {}),
        });

        processed++;
        if (processed % 50 === 0) {
          console.log(`   进度 ${processed}/${files.length}`);
        }
      }
    })
  );

  // 清单路径必须是干净的 UTF-8 文本：U+FFFD 说明文件名在某个环节被错误解码，
  // 控制字符也不应出现在路径里。这样的路径一旦写入清单，前端会按损坏目录
  // 生成一个“乱码分类”，因此必须在生成清单前直接中止部署。
  const brokenPathEntries = images.filter(
    (x) =>
      /[\uFFFD\u0000-\u001F]/.test(x.path) ||
      /[\uFFFD\u0000-\u001F]/.test(x.thumb || '') ||
      /[\uFFFD\u0000-\u001F]/.test(x.animThumb || '') ||
      /[\uFFFD\u0000-\u001F]/.test(x.large || '')
  );
  if (brokenPathEntries.length > 0) {
    brokenPathEntries.slice(0, 10).forEach((x) => console.error('  -', JSON.stringify(x.path)));
    throw new Error(`清单中有 ${brokenPathEntries.length} 个路径包含替换字符或控制字符，已中止生成`);
  }

  // 变体目录必须与原图目录一致，避免 thumb/large 指向另一张图（或旧路径）
  const inconsistentVariants = images.filter((x) => {
    const extless = x.path.slice(0, x.path.lastIndexOf('.'));
    if (!x.thumb.startsWith(`thumbs/${extless}-`)) return true;
    if (x.animThumb && !x.animThumb.startsWith(`thumbs/${extless}-`)) return true;
    if (x.large && !x.large.startsWith(`large/${extless}-`)) return true;
    return false;
  });
  if (inconsistentVariants.length > 0) {
    inconsistentVariants.slice(0, 10).forEach((x) =>
      console.error('  -', JSON.stringify(x.path), JSON.stringify(x.thumb))
    );
    throw new Error(`清单中有 ${inconsistentVariants.length} 个条目的缩略图/高清图路径与原图不匹配，已中止生成`);
  }

  // 按路径排序，保证清单顺序稳定（前端签名比对依赖顺序一致）
  images.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // 清理孤儿缩略图：原图被删除或改名后，对应的 .webp 会滞留在 thumbs 目录里，
  // 既不会被清单引用，又会白白占用部署体积（Workers 每版本有文件数上限）
  const orphanRemoved = removeOrphanVariants(thumbsDir, images, ['thumb', 'animThumb']);
  const largeOrphanRemoved = largeEnabled
    ? removeOrphanVariants(largeDir, images, 'large')
    : 0;

  const manifest = {
    generatedAt: new Date().toISOString(),
    count: images.length,
    images,
  };
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest));

  console.log(`✔ 清单已写入：${join(out, 'manifest.json')}（${images.length} 张）`);
  console.log(`✔ 静态缩略图：新建 ${created} 张，跳过（已是最新）${skipped} 张，清理孤儿 ${orphanRemoved} 张`);
  if (animatedCount > 0) {
    console.log(
      `✔ 动图预览：${animatedCount} 张（新建 ${animCreated} 张，跳过 ${animSkipped} 张；悬停/灯箱按需加载）`
    );
  }
  if (largeEnabled) {
    console.log(`✔ 高清预览图：新建 ${largeCreated} 张，跳过 ${largeSkipped} 张，清理孤儿 ${largeOrphanRemoved} 张`);
  }

  return { count: images.length, thumbsCreated: created, thumbsSkipped: skipped, orphansRemoved: orphanRemoved };
};

/**
 * 删除没有被当前 manifest 引用的孤儿缩略图 / 高清预览图
 *
 * 变体文件名现在是 `<原路径去扩展名>-<内容哈希>.webp`，因此直接按
 * manifest 里的 `thumb` / `large` 相对路径做集合比对即可；路径换了或内容
 * 变了都会产生新文件名，旧文件在这里清理，不会继续占用 Worker 文件数。
 *
 * @param variantsDir - thumbs/ 或 large/ 目录
 * @param images - 已构建的清单条目
 * @param {string|string[]} fields - 需要保留的字段（如 thumb / animThumb / large）
 * @returns 删除的文件数量
 */
const removeOrphanVariants = (variantsDir, images, fields) => {
  if (!existsSync(variantsDir)) return 0;

  const fieldList = Array.isArray(fields) ? fields : [fields];
  const prefix = fieldList[0] === 'large' ? 'large/' : 'thumbs/';
  const valid = new Set(
    images
      .flatMap(item => fieldList.map(field => item[field]))
      .filter(Boolean)
      .map(value => value.slice(prefix.length))
  );

  let removed = 0;
  const walkVariants = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walkVariants(full);
        continue;
      }
      if (!name.toLowerCase().endsWith('.webp')) continue;

      const rel = relative(variantsDir, full).split('\\').join('/');
      if (!valid.has(rel)) {
        unlinkSync(full);
        removed++;
      }
    }
  };
  walkVariants(variantsDir);

  return removed;
};

// 作为 CLI 直接执行时的入口
if (process.argv[1] && process.argv[1].endsWith('build-manifest.mjs')) {
  const args = parseArgs(process.argv.slice(2));
  /*
    路径解析规则：
    - 未传参数：默认处理脚本同级的 assets/ 目录（本机部署场景，图片与缩略图同目录）
    - 传了 --root / --out：按调用者的当前工作目录解析（CI 场景：在仓库根执行，
      --root . 指向 checkout 根、--out worker/assets 指向 Worker 资产目录）
  */
  const defaultRoot = join(__dirname, 'assets');
  const root = typeof args.root === 'string' ? resolve(process.cwd(), args.root) : defaultRoot;
  buildGalleryAssets({
    root,
    out: typeof args.out === 'string' ? resolve(process.cwd(), args.out) : root,
    prefix: typeof args.prefix === 'string' ? args.prefix : 'LTYpicture',
    width: Number(args.width) || 640,
    quality: Number(args.quality) || 72,
    largeWidth: Number(args['large-width']) || 0,
  }).catch((error) => {
    console.error('✘ 构建失败:', error.message);
    process.exit(1);
  });
}
