import 'package:flutter_cache_manager/flutter_cache_manager.dart';

/// 全局统一的图片磁盘缓存。
///
/// 默认的 DefaultCacheManager 只保留 200 个对象（约十几 MB），
/// 而图库有 1600+ 张缩略图：滑动浏览时旧图会被不断淘汰，回头再看又要重新下载，手机流量下很浪费。
/// 这里把上限调大到 3000 个对象、30 天过期，让整库缩略图基本常驻磁盘缓存；
/// 同时仍然有数量上限，不会无限增长。
///
/// 注意：所有 CachedNetworkImage / CachedNetworkImageProvider 都必须传同一个实例，
/// 否则同一个 URL 会被不同 cacheKey 的缓存各存一份。
final CacheManager ltyImageCacheManager = CacheManager(
  Config(
    'ltyImageCache',
    stalePeriod: const Duration(days: 30),
    maxNrOfCacheObjects: 3000,
  ),
);
