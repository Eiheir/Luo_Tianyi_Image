import 'dart:async';
import 'dart:io';
import 'dart:math';

import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:path_provider/path_provider.dart';
import 'package:photo_manager/photo_manager.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/format.dart';
import '../core/image_cache_manager.dart';
import '../core/paths.dart';
import '../core/settings.dart';
import '../data/favorites_store.dart';
import '../data/fingerprint_store.dart';
import '../data/manage_service.dart';
import '../data/manifest.dart';
import '../data/recent_store.dart';
import '../data/rotate_service.dart';
import '../platform/native_bridge.dart';
import '../providers.dart';
import 'link_sheet.dart';
import 'similar_page.dart';

/// 灯箱大图的解码宽度：按屏幕物理宽度的 1.5 倍取值，下限 1080、上限 1600（即 large 原始宽度）。
/// 原因：低分辨率手机只需约 1080 宽就够看，不必为 1600 宽 WebP 付出 2 倍多的位图内存；
/// 高分辨率手机则保持原尺寸，放大看细节不发虚。
int _lightboxDecodeWidth(BuildContext context) {
  final media = MediaQuery.of(context);
  final physical = media.size.width * media.devicePixelRatio;
  return (physical * 1.5).clamp(1080, 1600).round();
}

/// 图库缩略图与灯箱共用的 Hero 标签。
/// 这里用 rel（相对路径）而不是 localKey：localKey 对同内容图片取的是同一个 hash，
/// 图库里有重复图时会出现多个相同 tag，触发 Hero 的重复 tag 断言。
String viewerHeroTagFor(RemoteImage image) => 'lty-viewer-${image.rel}';

class ViewerPage extends ConsumerStatefulWidget {
  const ViewerPage({super.key, required this.images, required this.initialIndex});
  final List<RemoteImage> images;
  final int initialIndex;

  @override
  ConsumerState<ViewerPage> createState() => _ViewerPageState();
}

class _ViewerPageState extends ConsumerState<ViewerPage>
    with SingleTickerProviderStateMixin {
  late final PageController _controller;
  late int _index;
  bool _zoomed = false;
  bool _busy = false;
  int _zoomEpoch = 0;
  bool _fullScreen = false;
  Timer? _timer;
  bool _slideshow = false;
  bool _randomMode = false;
  int _intervalSeconds = 5;
  bool _advancing = false;

  /// 底部信息栏是否展开：默认收起成两行摘要，避免常驻占屏
  bool _infoExpanded = false;

  /// 下滑关闭的位移：用 ValueNotifier 驱动局部刷新。
  /// 旧实现拖动时每帧 setState，会把整页（PageView + 底部信息栏）都重建一遍，滑动容易掉帧。
  final _dragOffset = ValueNotifier<double>(0);

  /// 下滑松手后的回弹 / 关闭动画控制器（给位移补上缓动，避免硬跳回去）
  late final AnimationController _dragAnim;
  double _dragFrom = 0;
  double _dragTo = 0;
  bool _dismissing = false;

  @override
  void initState() {
    super.initState();
    _index = widget.initialIndex.clamp(0, widget.images.length - 1);
    _controller = PageController(initialPage: _index);
    _dragAnim = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 200),
    )..addListener(() {
        // 用缓动曲线把 0→1 映射成位移值，direct 更新 _dragOffset 只重绘位移层
        final t = Curves.easeOutCubic.transform(_dragAnim.value);
        _dragOffset.value = _dragFrom + (_dragTo - _dragFrom) * t;
      });
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _afterPageChanged(_index);
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    NativeBridge.setKeepScreenOn(false);
    SystemChrome.setEnabledSystemUIMode(
      SystemUiMode.edgeToEdge,
      overlays: SystemUiOverlay.values,
    );
    _dragAnim.dispose();
    _controller.dispose();
    _dragOffset.dispose();
    super.dispose();
  }

  RemoteImage get _current => widget.images[_index];

  void _afterPageChanged(int index) {
    if (widget.images.isEmpty) return;
    if (index < 0 || index >= widget.images.length) return;
    final image = widget.images[index];
    ref.read(recentProvider.notifier).record(image);
    _precacheAround(index);
  }

  void _precacheAround(int index) {
    if (!mounted) return;
    final settings = ref.read(settingsProvider).valueOrNull;
    if (settings == null) return;
    // 预取与灯箱显示共用同一个解码宽度，既让两边的图片缓存键一致（不会重复解码），
    // 也避免 1600 宽 WebP 在低端机上按原尺寸解码（约 15 MB/张，预取 2 张峰值过高）。
    final decodeWidth = _lightboxDecodeWidth(context);
    // 预取左右各 2 张：只预取 ±1 张时快速连翻两页以上会露出"从缩略图淡入"
    for (final delta in const [-2, -1, 1, 2]) {
      final i = index + delta;
      if (i < 0 || i >= widget.images.length) continue;
      final image = widget.images[i];
      final thumbUrl = image.thumbUrl(settings.cdnBase);
      // 缩略图都预热（含动图和待同步条目）：翻过去时至少能立刻看到图
      if (thumbUrl.startsWith('http')) {
        precacheImage(
          CachedNetworkImageProvider(thumbUrl, cacheManager: ltyImageCacheManager),
          context,
        ).catchError((_) {});
      }
      // 只预取 manifest 里的 1600 宽 WebP；跳过动图、乐观条目和 absolute raw URL
      // 大图解码占内存多（每张 1080~1600 宽约 5~15 MB），只预热左右相邻 1 张；
      // 更远的 ±2 只预热缩略图，避免低端机同时解码 4 张大图
      if (delta.abs() > 1) continue;
      if (image.animated || image.pending) continue;
      if (image.large.trim().isEmpty || image.large.startsWith('http')) continue;
      final largeUrl = image.largeUrl(settings.cdnBase);
      if (largeUrl.isEmpty || largeUrl == thumbUrl) continue;
      precacheImage(
        ResizeImage(
          CachedNetworkImageProvider(largeUrl, cacheManager: ltyImageCacheManager),
          width: decodeWidth,
        ),
        context,
      ).catchError((_) {});
    }
  }

  /// 用户开始触摸画面：正在播放幻灯片时立即停止，避免自动翻页打断缩放/拖动
  void _onUserTouch() {
    if (_slideshow) _stopSlideshow();
  }

  /// 单击画面：切换全屏（沉浸）
  void _handleTap() {
    _onUserTouch();
    _toggleFullScreen();
  }

  /// 位移动画：返回 true 表示动画正常播放完，false 表示被新手势打断
  Future<bool> _animateDragTo(
    double target, {
    Duration duration = const Duration(milliseconds: 200),
  }) async {
    _dragFrom = _dragOffset.value;
    _dragTo = target;
    _dragAnim.duration = duration;
    try {
      await _dragAnim.forward(from: 0).orCancel;
      return true;
    } catch (_) {
      // TickerCanceled：被新的拖动打断，直接结束
      return false;
    }
  }

  /// 松手但没达到关闭阈值：缓动回弹到 0，而不是瞬间跳回
  void _settleDragBack() {
    if (_dragOffset.value <= 0.5) {
      _dragOffset.value = 0;
      return;
    }
    unawaited(_animateDragTo(0));
  }

  /// 达到关闭阈值：先把内容继续滑出屏幕一点，再退出页面，避免"啪"地消失
  Future<void> _dismissByDrag() async {
    if (_dismissing) return;
    _dismissing = true;
    final ok = await _animateDragTo(
      MediaQuery.sizeOf(context).height * 0.22,
      duration: const Duration(milliseconds: 160),
    );
    _dismissing = false;
    if (!ok || !mounted) return;
    Navigator.of(context).maybePop();
  }

  void _toggleFullScreen() {
    final next = !_fullScreen;
    setState(() => _fullScreen = next);
    SystemChrome.setEnabledSystemUIMode(
      next ? SystemUiMode.immersiveSticky : SystemUiMode.edgeToEdge,
      overlays: next ? const [] : SystemUiOverlay.values,
    );
  }

  Future<void> _showSlideshowSheet() async {
    if (_slideshow) {
      _stopSlideshow();
      return;
    }
    var interval = _intervalSeconds;
    var random = _randomMode;
    final start = await showModalBottomSheet<bool>(
      context: context,
      showDragHandle: true,
      builder: (context) => StatefulBuilder(
        builder: (context, setSheet) => SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(18, 0, 18, 18),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text('幻灯片',
                    style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
                const SizedBox(height: 12),
                const Text('间隔', style: TextStyle(fontSize: 12, color: Colors.grey)),
                const SizedBox(height: 6),
                Wrap(
                  spacing: 6,
                  children: [
                    for (final s in const [3, 5, 10])
                      ChoiceChip(
                        label: Text('$s 秒'),
                        selected: interval == s,
                        onSelected: (_) => setSheet(() => interval = s),
                      ),
                  ],
                ),
                SwitchListTile(
                  contentPadding: EdgeInsets.zero,
                  value: random,
                  onChanged: (v) => setSheet(() => random = v),
                  title: const Text('随机播放', style: TextStyle(fontSize: 13)),
                  subtitle:
                      const Text('顺序播放到结尾后回到第一张', style: TextStyle(fontSize: 11)),
                ),
                const SizedBox(height: 6),
                SizedBox(
                  width: double.infinity,
                  child: FilledButton.icon(
                    onPressed: () => Navigator.pop(context, true),
                    icon: const Icon(Icons.play_arrow_rounded),
                    label: const Text('开始播放'),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
    if (start == true && mounted) {
      _intervalSeconds = interval;
      _randomMode = random;
      _startSlideshow();
    }
  }

  void _startSlideshow() {
    _timer?.cancel();
    setState(() => _slideshow = true);
    NativeBridge.setKeepScreenOn(true);
    _timer = Timer.periodic(Duration(seconds: _intervalSeconds), (_) => _advanceAuto());
  }

  void _stopSlideshow() {
    _timer?.cancel();
    _timer = null;
    if (!_slideshow) return;
    setState(() => _slideshow = false);
    NativeBridge.setKeepScreenOn(false);
  }

  void _advanceAuto() {
    if (!_slideshow || widget.images.length < 2) return;
    // 用户正在放大查看时不要自动翻页（触摸一般已经停止幻灯片，这里再兜一层）
    if (_zoomed) return;
    var next = (_index + 1) % widget.images.length;
    if (_randomMode) {
      final random = Random();
      for (var tries = 0; tries < 8 && next == _index; tries++) {
        next = random.nextInt(widget.images.length);
      }
    }
    _advancing = true;
    if (_zoomed) {
      setState(() => _zoomed = false);
      _zoomEpoch++;
    }
    _controller.animateToPage(
      next,
      duration: const Duration(milliseconds: 320),
      curve: Curves.easeOut,
    );
  }

  Future<void> _toggleFavorite(RemoteImage image) async {
    final notifier = ref.read(favoritesProvider.notifier);
    final wasFav = notifier.contains(image);
    await notifier.toggle(image);
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(wasFav ? '已取消收藏' : '已收藏')),
    );
  }

  @override
  Widget build(BuildContext context) {
    final settings = ref.watch(settingsProvider).valueOrNull;
    if (settings == null || widget.images.isEmpty) {
      return const Scaffold(body: Center(child: Text('没有可预览的图片')));
    }
    final image = _current;
    final favorites = ref.watch(favoritesProvider).valueOrNull ?? const <String>{};
    final isFavorite = favorites.contains(image.localKey);
    final original = image.originalUrl(settings.cdnBase);

    return Scaffold(
      backgroundColor: const Color(0xFF0A0C10),
      // 上下栏改成叠加浮层，不再挤占图片区域：切换全屏时图片区域高度不变、不会跳一下
      body: ValueListenableBuilder<double>(
        valueListenable: _dragOffset,
        builder: (context, dy, child) {
          // 下滑时整块内容（图片 + 上下栏）一起位移并轻微缩小，跟手反馈更明确；
          // 拖过 200 之后加阻尼，避免一直钉在 200 不动
          final visual = dy <= 200 ? dy : 200 + (dy - 200) * 0.2;
          final progress = (dy / 420).clamp(0.0, 1.0).toDouble();
          return Transform.translate(
            offset: Offset(0, visual),
            child: Transform.scale(
              scale: 1 - progress * 0.08,
              child: child,
            ),
          );
        },
        child: Stack(
          fit: StackFit.expand,
          children: [
            GestureDetector(
              behavior: HitTestBehavior.translucent,
              // 放大时直接不注册垂直拖动手势，避免和 InteractiveViewer 的平移抢手势
              onVerticalDragStart: _zoomed
                  ? null
                  : (_) {
                      _dragAnim.stop();
                      _dismissing = false;
                      _onUserTouch();
                    },
              onVerticalDragUpdate: _zoomed
                  ? null
                  : (details) {
                      // 只往下跟手，向上拖不产生位移
                      _dragOffset.value =
                          max(0.0, _dragOffset.value + details.delta.dy);
                    },
              onVerticalDragEnd: _zoomed
                  ? null
                  : (details) {
                      final dy = _dragOffset.value;
                      final velocity = details.primaryVelocity ?? 0;
                      if (dy > 120 || velocity > 700) {
                        _dismissByDrag();
                      } else {
                        _settleDragBack();
                      }
                    },
              child: PageView.builder(
                controller: _controller,
                // 让相邻页提前 build，连翻时更跟手
                allowImplicitScrolling: true,
                physics: _zoomed
                    ? const NeverScrollableScrollPhysics()
                    : const PageScrollPhysics(),
                itemCount: widget.images.length,
                onPageChanged: (i) {
                  final manual = !_advancing;
                  _advancing = false;
                  setState(() {
                    _index = i;
                    _zoomed = false;
                    _zoomEpoch++;
                  });
                  _afterPageChanged(i);
                  if (manual && _slideshow) _stopSlideshow();
                },
                itemBuilder: (context, i) {
                  final item = widget.images[i];
                  return _ZoomableImage(
                    image: item,
                    settings: settings,
                    resetToken: _zoomEpoch,
                    // 只有当前页挂 Hero，保证同一条路由里 tag 不重复
                    heroTag: i == _index ? viewerHeroTagFor(item) : null,
                    onTap: _handleTap,
                    onLongPress: () => _showQuickActions(settings, item),
                    onInteractionStart: _onUserTouch,
                    // 放大后拖到图片左右边缘继续拖，就翻到相邻图片
                    onEdgeSwipe: (dir) {
                      final next = _index + dir;
                      if (next < 0 || next >= widget.images.length) return;
                      if (!_controller.hasClients) return;
                      _controller.animateToPage(
                        next,
                        duration: const Duration(milliseconds: 280),
                        curve: Curves.easeOut,
                      );
                    },
                    onZoomChanged: (zoomed) {
                      if (i == _index && zoomed != _zoomed) {
                        setState(() => _zoomed = zoomed);
                      }
                    },
                  );
                },
              ),
            ),
            // 顶部栏（返回 / 序号 / 收藏 / 幻灯片 / 更多）
            Positioned(
              top: 0,
              left: 0,
              right: 0,
              child: _ChromeVisibility(
                visible: !_fullScreen,
                fromTop: true,
                child: _buildTopBar(settings, image, isFavorite),
              ),
            ),
            // 底部信息栏：默认折叠成两行摘要，点开才显示路径/按钮/手势提示
            Positioned(
              left: 0,
              right: 0,
              bottom: 0,
              child: _ChromeVisibility(
                visible: !_fullScreen,
                fromTop: false,
                child: _buildBottomBar(settings, image, original),
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// 顶部栏：用叠加浮层实现，避免 AppBar 显隐时改变图片区域高度
  Widget _buildTopBar(AppSettings settings, RemoteImage image, bool isFavorite) {
    return DecoratedBox(
      decoration: const BoxDecoration(
        // 顶部渐变压暗，浅色图片上也看得清图标
        gradient: LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [Color(0xCC000000), Colors.transparent],
        ),
      ),
      child: SafeArea(
        bottom: false,
        child: SizedBox(
          height: 52,
          child: Row(
            children: [
              IconButton(
                tooltip: '返回',
                color: Colors.white,
                onPressed: () => Navigator.of(context).maybePop(),
                icon: const Icon(Icons.arrow_back_rounded),
              ),
              Expanded(
                child: Text(
                  '${_index + 1} / ${widget.images.length}',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(color: Colors.white, fontSize: 15),
                ),
              ),
              IconButton(
                tooltip: isFavorite ? '取消收藏' : '收藏',
                onPressed: () => _toggleFavorite(image),
                icon: Icon(
                  isFavorite ? Icons.favorite_rounded : Icons.favorite_border_rounded,
                  color: isFavorite ? Colors.redAccent : Colors.white,
                ),
              ),
              IconButton(
                tooltip: _slideshow ? '停止幻灯片' : '幻灯片',
                onPressed: _showSlideshowSheet,
                icon: Icon(
                  _slideshow ? Icons.stop_circle_outlined : Icons.slideshow_rounded,
                  color: Colors.white,
                ),
              ),
              // 复制链接、图片信息收进「更多」，窄屏上顶栏不再挤占标题
              PopupMenuButton<String>(
                tooltip: '更多操作',
                iconColor: Colors.white,
                onSelected: (v) {
                  if (_busy) return;
                  switch (v) {
                    case 'copyLink':
                      showLinkSheet(context, settings, [image]);
                      break;
                    case 'info':
                      _showInfo(settings, image);
                      break;
                    case 'fullscreen':
                      _toggleFullScreen();
                      break;
                    case 'copy':
                      _copyOriginal(image.originalUrl(settings.cdnBase));
                      break;
                    case 'open':
                      _openOriginal(image.originalUrl(settings.cdnBase));
                      break;
                    case 'save':
                      _saveToGallery(settings);
                      break;
                    case 'shareImage':
                      _shareImage(settings);
                      break;
                    case 'shareLink':
                      _shareLink(settings);
                      break;
                    case 'wallpaper':
                      _setWallpaper(settings, lockScreen: false);
                      break;
                    case 'wallpaperLock':
                      _setWallpaper(settings, lockScreen: true);
                      break;
                    case 'similar':
                      _findSimilar();
                      break;
                    case 'rotate90':
                      _rotateCurrent(settings, 90);
                      break;
                    case 'rotate180':
                      _rotateCurrent(settings, 180);
                      break;
                    case 'rotate270':
                      _rotateCurrent(settings, -90);
                      break;
                    case 'move':
                      _moveCurrent(settings);
                      break;
                    case 'trash':
                      _trashCurrent(settings);
                      break;
                  }
                },
                itemBuilder: (context) => [
                  const PopupMenuItem(value: 'copyLink', child: Text('复制链接')),
                  const PopupMenuItem(value: 'info', child: Text('图片信息')),
                  const PopupMenuDivider(),
                  const PopupMenuItem(value: 'fullscreen', child: Text('全屏查看')),
                  const PopupMenuItem(value: 'copy', child: Text('复制原图链接')),
                  const PopupMenuItem(value: 'open', child: Text('用浏览器打开原图')),
                  const PopupMenuItem(value: 'save', child: Text('保存到相册')),
                  const PopupMenuItem(value: 'shareImage', child: Text('分享图片')),
                  const PopupMenuItem(value: 'shareLink', child: Text('分享链接')),
                  const PopupMenuItem(value: 'wallpaper', child: Text('设为壁纸')),
                  const PopupMenuItem(value: 'wallpaperLock', child: Text('设为锁屏壁纸')),
                  const PopupMenuItem(value: 'similar', child: Text('找相似图片')),
                  const PopupMenuDivider(),
                  const PopupMenuItem(value: 'rotate90', child: Text('顺时针旋转 90°')),
                  const PopupMenuItem(value: 'rotate180', child: Text('旋转 180°')),
                  const PopupMenuItem(value: 'rotate270', child: Text('逆时针旋转 90°')),
                  const PopupMenuDivider(),
                  const PopupMenuItem(value: 'move', child: Text('移动分类')),
                  const PopupMenuItem(value: 'trash', child: Text('移入回收站')),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// 底部信息栏：折叠时只显示文件名 + 尺寸/体积；点一下或点箭头展开详情
  Widget _buildBottomBar(AppSettings settings, RemoteImage image, String original) {
    return DecoratedBox(
      decoration: const BoxDecoration(
        // 底部渐变压暗，文字在图片上也可读
        gradient: LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [Colors.transparent, Color(0xE60A0C10)],
        ),
      ),
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 18, 8, 8),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Expanded(
                    child: GestureDetector(
                      behavior: HitTestBehavior.opaque,
                      onTap: () => setState(() => _infoExpanded = !_infoExpanded),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            image.name,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                                color: Colors.white, fontWeight: FontWeight.w600),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            '${image.dimensions.isEmpty ? '' : '${image.dimensions} · '}${fmtBytes(image.size)}',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(color: Colors.white60, fontSize: 12),
                          ),
                        ],
                      ),
                    ),
                  ),
                  IconButton(
                    tooltip: _infoExpanded ? '收起详情' : '展开详情',
                    color: Colors.white70,
                    onPressed: () => setState(() => _infoExpanded = !_infoExpanded),
                    icon: Icon(_infoExpanded
                        ? Icons.expand_more_rounded
                        : Icons.expand_less_rounded),
                  ),
                ],
              ),
              AnimatedSize(
                duration: const Duration(milliseconds: 180),
                curve: Curves.easeOut,
                alignment: Alignment.topCenter,
                child: _infoExpanded
                    ? Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          const SizedBox(height: 2),
                          Text(image.rel,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(color: Colors.white38, fontSize: 11)),
                          const SizedBox(height: 8),
                          Row(
                            children: [
                              OutlinedButton.icon(
                                onPressed: () => showLinkSheet(context, settings, [image]),
                                icon: const Icon(Icons.copy_rounded, size: 16),
                                label: const Text('复制链接'),
                                style: OutlinedButton.styleFrom(
                                  foregroundColor: Colors.white,
                                  side: const BorderSide(color: Colors.white24),
                                ),
                              ),
                              const SizedBox(width: 8),
                              OutlinedButton.icon(
                                onPressed: () => _openOriginal(original),
                                icon: const Icon(Icons.download_rounded, size: 16),
                                label: const Text('打开原图'),
                                style: OutlinedButton.styleFrom(
                                  foregroundColor: Colors.white,
                                  side: const BorderSide(color: Colors.white24),
                                ),
                              ),
                            ],
                          ),
                          const SizedBox(height: 6),
                          const Text(
                            '单击切换全屏 · 双指缩放 · 双击放大 / 还原 · 左右滑动切换 · 下滑关闭',
                            style: TextStyle(fontSize: 10.5, color: Colors.white38),
                          ),
                        ],
                      )
                    : const SizedBox(width: double.infinity),
              ),
            ],
          ),
        ),
      ),
    );
  }

  void _openOriginal(String url) {
    launchUrl(Uri.parse(url), mode: LaunchMode.externalApplication);
  }

  void _showInfo(AppSettings settings, RemoteImage image) {
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (context) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(18, 0, 18, 18),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(image.name,
                  style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
              const SizedBox(height: 12),
              _row('路径', image.rel),
              _row('分类', kCategoryNames[image.category] ?? image.category),
              _row('分辨率', image.dimensions),
              _row('体积', fmtBytes(image.size)),
              _row('格式', image.format.toUpperCase()),
              _row('内容 hash', image.hash.isEmpty ? '—' : image.hash),
              if (image.pending) _row('状态', '等待 CDN 清单同步'),
              _urlRow('缩略图', image.thumbUrl(settings.cdnBase)),
              _urlRow('高清预览', image.largeUrl(settings.cdnBase)),
              _urlRow('原图', image.originalUrl(settings.cdnBase)),
            ],
          ),
        ),
      ),
    );
  }

  /// 长按画面呼出的快捷操作：只放最常用的保存 / 分享 / 壁纸，其余仍在「更多」菜单里
  Future<void> _showQuickActions(AppSettings settings, RemoteImage image) async {
    _onUserTouch();
    HapticFeedback.mediumImpact();
    final action = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (context) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 0, 18, 6),
              child: Row(
                children: [
                  const Icon(Icons.touch_app_rounded, size: 18, color: Colors.grey),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      image.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontWeight: FontWeight.w600),
                    ),
                  ),
                ],
              ),
            ),
            ListTile(
              leading: const Icon(Icons.download_rounded),
              title: const Text('保存到相册'),
              onTap: () => Navigator.pop(context, 'save'),
            ),
            ListTile(
              leading: const Icon(Icons.share_rounded),
              title: const Text('分享图片'),
              onTap: () => Navigator.pop(context, 'shareImage'),
            ),
            ListTile(
              leading: const Icon(Icons.wallpaper_rounded),
              title: const Text('设为壁纸'),
              onTap: () => Navigator.pop(context, 'wallpaper'),
            ),
            ListTile(
              leading: const Icon(Icons.lock_outline_rounded),
              title: const Text('设为锁屏壁纸'),
              onTap: () => Navigator.pop(context, 'wallpaperLock'),
            ),
            const SizedBox(height: 4),
          ],
        ),
      ),
    );
    if (!mounted || action == null) return;
    switch (action) {
      case 'save':
        await _saveToGallery(settings);
        break;
      case 'shareImage':
        await _shareImage(settings);
        break;
      case 'wallpaper':
        await _setWallpaper(settings, lockScreen: false);
        break;
      case 'wallpaperLock':
        await _setWallpaper(settings, lockScreen: true);
        break;
    }
  }

  void _copyOriginal(String url) {
    Clipboard.setData(ClipboardData(text: url));
    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(content: Text('已复制原图链接')),
    );
  }

  String _mimeOf(String ext) {
    switch (ext.toLowerCase()) {
      case 'png':
        return 'image/png';
      case 'webp':
        return 'image/webp';
      case 'gif':
        return 'image/gif';
      case 'avif':
        return 'image/avif';
      case 'heic':
      case 'heif':
        return 'image/heic';
      case 'bmp':
        return 'image/bmp';
      default:
        return 'image/jpeg';
    }
  }

  Future<File?> _downloadOriginal(AppSettings settings, RemoteImage image,
      {String prefix = 'image'}) async {
    final bytes = await ref.read(cdnApiProvider).fetchBytes(
          image.originalUrl(settings.cdnBase),
          timeout: const Duration(seconds: 120),
        );
    final dir = await getTemporaryDirectory();
    final ext = image.format.isEmpty ? 'jpg' : image.format;
    final file = File(
      '${dir.path}${Platform.pathSeparator}$prefix-${DateTime.now().millisecondsSinceEpoch}.$ext',
    );
    await file.writeAsBytes(bytes, flush: true);
    return file;
  }

  Future<void> _saveToGallery(AppSettings settings) async {
    if (_busy) return;
    final image = _current;
    setState(() => _busy = true);
    final messenger = ScaffoldMessenger.of(context);
    messenger.showSnackBar(
      const SnackBar(content: Text('正在下载原图…'), duration: Duration(seconds: 2)),
    );
    try {
      final permission = await PhotoManager.requestPermissionExtend(
        requestOption: const PermissionRequestOption(
          androidPermission: AndroidPermission(
            type: RequestType.image,
            mediaLocation: false,
          ),
        ),
      );
      if (!permission.hasAccess) {
        throw Exception('没有相册权限，请到系统设置授权');
      }
      final bytes = await ref.read(cdnApiProvider).fetchBytes(
            image.originalUrl(settings.cdnBase),
            timeout: const Duration(seconds: 90),
          );
      final ext = image.format.isEmpty ? 'jpg' : image.format;
      final name = image.name.toLowerCase().endsWith('.$ext')
          ? image.name
          : '${image.name}.$ext';
      await PhotoManager.editor.saveImage(
        bytes,
        filename: name,
        title: image.name,
      );
      if (!mounted) return;
      messenger.showSnackBar(const SnackBar(content: Text('已保存到手机相册')));
    } catch (e) {
      if (!mounted) return;
      messenger.showSnackBar(SnackBar(content: Text('保存失败：$e')));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _shareImage(AppSettings settings) async {
    if (_busy) return;
    setState(() => _busy = true);
    final messenger = ScaffoldMessenger.of(context);
    messenger.showSnackBar(
      const SnackBar(content: Text('正在准备分享…'), duration: Duration(seconds: 2)),
    );
    try {
      final image = _current;
      final file = await _downloadOriginal(settings, image, prefix: 'share');
      if (file == null) throw Exception('下载失败');
      final ok = await NativeBridge.shareImage(
        file.path,
        mime: _mimeOf(image.format),
      );
      if (!mounted) return;
      if (!ok) messenger.showSnackBar(const SnackBar(content: Text('分享失败')));
    } catch (e) {
      if (!mounted) return;
      messenger.showSnackBar(SnackBar(content: Text('分享失败：$e')));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _shareLink(AppSettings settings) async {
    final image = _current;
    final url = linkFor(
      rel: image.rel,
      owner: settings.owner,
      repo: settings.repo,
      branch: settings.branch,
      cdnBase: settings.cdnBase,
      imageRoot: settings.imageRoot,
      type: 'jsdelivr',
    );
    final ok = await NativeBridge.shareText(url);
    if (!mounted) return;
    if (!ok) {
      Clipboard.setData(ClipboardData(text: url));
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('系统分享不可用，已复制链接')),
      );
    }
  }

  Future<void> _setWallpaper(AppSettings settings, {required bool lockScreen}) async {
    if (_busy) return;
    setState(() => _busy = true);
    final messenger = ScaffoldMessenger.of(context);
    messenger.showSnackBar(
      const SnackBar(content: Text('正在下载原图…'), duration: Duration(seconds: 2)),
    );
    File? file;
    try {
      final downloaded =
          await _downloadOriginal(settings, _current, prefix: 'wallpaper');
      if (downloaded == null) throw Exception('下载失败');
      file = downloaded;
      final ok = await NativeBridge.setWallpaper(
        downloaded.path,
        lockScreen: lockScreen,
      );
      if (!mounted) return;
      messenger.showSnackBar(SnackBar(
        content: Text(ok
            ? (lockScreen ? '已设为锁屏壁纸' : '已设为壁纸')
            : '设置失败，请确认系统允许设置壁纸'),
      ));
    } catch (e) {
      if (!mounted) return;
      messenger.showSnackBar(SnackBar(content: Text('设置壁纸失败：$e')));
    } finally {
      if (file != null) {
        try {
          await file.delete();
        } catch (_) {}
      }
      if (mounted) setState(() => _busy = false);
    }
  }

  void _findSimilar() {
    final image = _current;
    Navigator.of(context).push(MaterialPageRoute(
      builder: (_) => SimilarPage(target: image, images: widget.images),
    ));
  }

  Future<void> _rotateCurrent(AppSettings settings, int angle) async {
    if (_busy) return;
    if (!settings.hasToken) {
      _toast('旋转需要 GitHub Token，请先在设置中填写');
      ref.read(tabIndexProvider.notifier).state = 3;
      return;
    }
    final image = _current;
    final label = angle == 180
        ? '180°'
        : angle > 0
            ? '顺时针 90°'
            : '逆时针 90°';
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text('旋转「${image.name}」$label'),
        content: const Text(
          '旋转会重新编码并剥离 EXIF。方向变化时会自动归类并重新编号，旧链接可能失效。\n'
          '动图、AVIF、镜像 EXIF 暂不支持。',
          style: TextStyle(fontSize: 12.5),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('旋转')),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    setState(() => _busy = true);
    final messenger = ScaffoldMessenger.of(context);
    final navigator = Navigator.of(context);
    try {
      final service = RotateService(
        settings: settings,
        github: ref.read(githubApiProvider),
        fingerprints: ref.read(fingerprintStoreProvider),
      );
      final result = await service.rotate(image, angle);
      final next = RemoteImage(
        rel: result.newRel,
        size: result.size,
        width: result.width,
        height: result.height,
        thumb: 'https://raw.githubusercontent.com/'
            '${settings.owner}/${settings.repo}/${settings.branch}/'
            '${settings.imageRoot}/${result.newRel}'
            '?v=${DateTime.now().millisecondsSinceEpoch}',
        large: 'https://raw.githubusercontent.com/'
            '${settings.owner}/${settings.repo}/${settings.branch}/'
            '${settings.imageRoot}/${result.newRel}'
            '?v=${DateTime.now().millisecondsSinceEpoch}',
        hash: result.contentHash,
        pending: true,
        pendingFromRel: image.rel,
        repoPathOverride: '${settings.imageRoot}/${result.newRel}',
      );
      final oldKey = image.localKey;
      if (result.moved) {
        ref.read(libraryProvider.notifier).removeOptimistic([image.rel]);
      }
      ref.read(libraryProvider.notifier).replaceOptimistic(next);
      if (oldKey != result.contentHash) {
        ref.read(favoritesProvider.notifier).migrate(
              oldKey,
              result.contentHash,
              rel: image.rel,
            );
        ref.read(recentProvider.notifier).migrate(
              oldKey,
              result.contentHash,
              rel: image.rel,
            );
      }
      if (!mounted) return;
      navigator.pop();
      messenger.showSnackBar(SnackBar(
        content: Text(
          '已旋转${result.moved ? '并归到 ${kCategoryNames[result.category] ?? result.category}' : ''}'
          '${result.notice.isEmpty ? '' : ' · ${result.notice}'}；CDN 缩略图稍后更新',
        ),
      ));
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      messenger.showSnackBar(SnackBar(content: Text('旋转失败：$e')));
    }
  }

  void _toast(String text) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  Future<void> _trashCurrent(AppSettings settings) async {
    if (_busy) return;
    final image = _current;
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('移入回收站'),
        content: Text('将「${image.name}」移到远程回收站？可随时恢复。'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('移入')),
        ],
      ),
    );
    if (ok != true) return;
    if (!mounted) return;
    setState(() => _busy = true);
    final messenger = ScaffoldMessenger.of(context);
    final navigator = Navigator.of(context);
    try {
      final service = ManageService(settings: settings, github: ref.read(githubApiProvider));
      await service.trashImages([image]);
      ref.read(libraryProvider.notifier).removeOptimistic([image.rel]);
      if (!mounted) return;
      navigator.pop();
      messenger.showSnackBar(const SnackBar(content: Text('已移入远程回收站')));
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      messenger.showSnackBar(SnackBar(content: Text('操作失败：$e')));
    }
  }

  Future<void> _moveCurrent(AppSettings settings) async {
    if (_busy) return;
    final image = _current;
    var category = image.category == 'heng' ? 'shu' : 'heng';
    final themeCtrl = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialog) => AlertDialog(
          title: Text('移动「${image.name}」'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              DropdownButtonFormField<String>(
                initialValue: category,
                decoration: const InputDecoration(labelText: '目标分类'),
                items: ['heng', 'shu', 'avatar', 'emoticon', 'temporary']
                    .map((c) => DropdownMenuItem(
                          value: c,
                          child: Text(kCategoryNames[c] ?? c),
                        ))
                    .toList(),
                onChanged: (v) => setDialog(() => category = v ?? category),
              ),
              if (category == 'emoticon') ...[
                const SizedBox(height: 10),
                TextField(
                  controller: themeCtrl,
                  decoration: const InputDecoration(labelText: '表情包主题'),
                ),
              ],
              const SizedBox(height: 10),
              const Text('移动后会重新编号，旧链接会失效。',
                  style: TextStyle(fontSize: 12, color: Colors.grey)),
            ],
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
            FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('移动')),
          ],
        ),
      ),
    );
    if (ok != true) {
      themeCtrl.dispose();
      return;
    }
    if (!mounted) return;
    setState(() => _busy = true);
    final messenger = ScaffoldMessenger.of(context);
    final navigator = Navigator.of(context);
    try {
      final service = ManageService(settings: settings, github: ref.read(githubApiProvider));
      final result = await service.moveImages([image], category, theme: themeCtrl.text);
      themeCtrl.dispose();
      final newRel = result.mapping[image.rel] ?? image.rel;
      if (newRel != image.rel) {
        final raw = 'https://raw.githubusercontent.com/'
            '${settings.owner}/${settings.repo}/${settings.branch}/${settings.imageRoot}/$newRel';
        ref.read(libraryProvider.notifier).removeOptimistic([image.rel]);
        ref.read(libraryProvider.notifier).addOptimistic([
          RemoteImage(
            rel: newRel,
            size: image.size,
            width: image.width,
            height: image.height,
            thumb: raw,
            large: raw,
            hash: image.hash,
            pending: true,
            pendingFromRel: image.rel,
            repoPathOverride: '${settings.imageRoot}/$newRel',
          ),
        ]);
      }
      if (!mounted) return;
      navigator.pop();
      messenger.showSnackBar(SnackBar(content: Text('已移动到 ${kCategoryNames[category] ?? category}')));
    } catch (e) {
      themeCtrl.dispose();
      if (!mounted) return;
      setState(() => _busy = false);
      messenger.showSnackBar(SnackBar(content: Text('移动失败：$e')));
    }
  }

  Widget _urlRow(String label, String value) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 2),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SizedBox(width: 64, child: Text(label, style: const TextStyle(color: Colors.grey))),
            Expanded(
              child: SelectableText(value,
                  style: const TextStyle(fontSize: 11.5),
                  maxLines: 2),
            ),
            IconButton(
              visualDensity: VisualDensity.compact,
              tooltip: '复制$label链接',
              onPressed: () async {
                final messenger = ScaffoldMessenger.of(context);
                await Clipboard.setData(ClipboardData(text: value));
                messenger.showSnackBar(SnackBar(content: Text('已复制$label链接')));
              },
              icon: const Icon(Icons.copy_rounded, size: 16),
            ),
          ],
        ),
      );

  Widget _row(String label, String value) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 3),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SizedBox(width: 64, child: Text(label, style: const TextStyle(color: Colors.grey))),
            Expanded(child: SelectableText(value, style: const TextStyle(fontSize: 12.5))),
          ],
        ),
      );
}

/// 缩放时锁住 PageView，避免放大后横向拖动被当成翻页；双击在 1:1 与放大之间动画切换。
class _ZoomableImage extends StatefulWidget {
  const _ZoomableImage({
    required this.image,
    required this.settings,
    required this.resetToken,
    required this.onZoomChanged,
    this.onTap,
    this.onLongPress,
    this.heroTag,
    this.onInteractionStart,
    this.onEdgeSwipe,
  });
  final RemoteImage image;
  final AppSettings settings;
  final int resetToken;
  final ValueChanged<bool> onZoomChanged;
  final VoidCallback? onTap;

  /// 长按画面：呼出保存/分享/壁纸快捷操作
  final VoidCallback? onLongPress;

  /// 当前页的 Hero tag；非当前页传 null，避免同一路由里出现多个同名 Hero
  final String? heroTag;

  /// 手指开始操作（拖动/缩放）时回调，用于让幻灯片立即停下
  final VoidCallback? onInteractionStart;

  /// 放大状态下拖到左右边缘继续拖时回调：-1 上一张、+1 下一张
  final ValueChanged<int>? onEdgeSwipe;

  @override
  State<_ZoomableImage> createState() => _ZoomableImageState();
}

class _ZoomableImageState extends State<_ZoomableImage>
    with SingleTickerProviderStateMixin {
  final _controller = TransformationController();
  late final AnimationController _anim;
  Matrix4Tween? _matrixTween;
  bool _zoomed = false;
  Offset? _doubleTapPosition;

  /// 边缘拖拽累积量与"已触发"标记：一次手势最多翻一张
  double _edgeDx = 0;
  bool _edgeFired = false;

  @override
  void initState() {
    super.initState();
    _anim = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 220),
    )..addListener(() {
        // 用缓动曲线插值矩阵，每帧只写控制器，不触发整页重建
        final tween = _matrixTween;
        if (tween == null) return;
        _controller.value = tween.transform(Curves.easeOutCubic.transform(_anim.value));
      });
  }

  @override
  void didUpdateWidget(covariant _ZoomableImage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.resetToken != widget.resetToken) _reset();
  }

  @override
  void dispose() {
    _anim.dispose();
    _controller.dispose();
    super.dispose();
  }

  /// 统一切换放大状态：先改本地状态，再通知父级
  void _setZoomed(bool value) {
    if (_zoomed == value) return;
    setState(() => _zoomed = value);
    widget.onZoomChanged(value);
  }

  void _notifyZoom() {
    _setZoomed(_controller.value.getMaxScaleOnAxis() > 1.01);
  }

  void _stopMatrixAnim() {
    if (_anim.isAnimating) _anim.stop();
    _matrixTween = null;
  }

  void _reset() {
    _stopMatrixAnim();
    _controller.value = Matrix4.identity();
    _setZoomed(false);
  }

  /// 带缓动的矩阵变换：双击放大 / 复位不再瞬间跳变
  void _animateMatrixTo(Matrix4 target) {
    _anim.stop();
    _matrixTween = Matrix4Tween(
      begin: _controller.value.clone(),
      end: target,
    );
    _anim.forward(from: 0);
  }

  void _handleDoubleTap() {
    if (_zoomed || _controller.value.getMaxScaleOnAxis() > 1.01) {
      _animateMatrixTo(Matrix4.identity());
      _setZoomed(false);
      HapticFeedback.selectionClick();
      return;
    }
    final point = _doubleTapPosition ?? Offset.zero;
    const scale = 2.5;
    final matrix = Matrix4.identity()
      ..setEntry(0, 0, scale)
      ..setEntry(1, 1, scale)
      ..setEntry(0, 3, -point.dx * (scale - 1))
      ..setEntry(1, 3, -point.dy * (scale - 1));
    _animateMatrixTo(matrix);
    _setZoomed(true);
    HapticFeedback.mediumImpact();
  }

  /// 放大到可以左右平移后，拖到图片最左/最右边界继续往外拖 → 通知父级翻页
  void _checkEdgeSwipe(ScaleUpdateDetails details) {
    if (_edgeFired) return;
    final scale = _controller.value.getMaxScaleOnAxis();
    if (scale <= 1.01) return;
    final width = context.size?.width ?? 0;
    if (width <= 0) return;
    // 可平移范围太小（几乎没放大）时不触发，避免误翻
    if (width * (scale - 1) < 48) return;
    final tx = _controller.value.getTranslation().x;
    final rightLimit = width * (1 - scale);
    final dx = details.focalPointDelta.dx;
    if (dx.abs() < 0.5) return;
    final atLeft = tx >= -1.5;
    final atRight = tx <= rightLimit + 1.5;
    final wantsPrev = atLeft && dx > 0; // 向右拖 → 上一张
    final wantsNext = atRight && dx < 0; // 向左拖 → 下一张
    if (!wantsPrev && !wantsNext) {
      _edgeDx = 0;
      return;
    }
    _edgeDx += dx;
    if (_edgeDx.abs() >= 64) {
      final dir = _edgeDx > 0 ? -1 : 1;
      _edgeDx = 0;
      _edgeFired = true; // 一次手势只翻一张
      widget.onEdgeSwipe?.call(dir);
    }
  }

  @override
  Widget build(BuildContext context) {
    final imageWidget = _LightboxImage(image: widget.image, settings: widget.settings);
    return GestureDetector(
      onTap: widget.onTap,
      onLongPress: widget.onLongPress,
      onDoubleTapDown: (details) => _doubleTapPosition = details.localPosition,
      onDoubleTap: _handleDoubleTap,
      child: InteractiveViewer(
        transformationController: _controller,
        minScale: 1,
        maxScale: 5,
        // 放大过程中 onInteractionUpdate 就会把 _zoomed 置 true，
        // 修掉了旧版"双指放大后不松手继续拖，拖不动"的问题
        panEnabled: _zoomed,
        onInteractionStart: (_) {
          _stopMatrixAnim();
          widget.onInteractionStart?.call();
        },
        onInteractionUpdate: (details) {
          _notifyZoom();
          _checkEdgeSwipe(details);
        },
        onInteractionEnd: (_) {
          _notifyZoom();
          _edgeDx = 0;
          _edgeFired = false;
        },
        child: Center(
          // 当前页用 Hero 与图库缩略图衔接；非当前页直接显示
          child: widget.heroTag == null
              ? imageWidget
              : Hero(
                  tag: widget.heroTag!,
                  // 飞行过程中统一用缩略图，避免目标端 large 还没加载完时出现空白
                  flightShuttleBuilder: (
                    flightContext,
                    animation,
                    direction,
                    fromContext,
                    toContext,
                  ) {
                    return Image(
                      image: CachedNetworkImageProvider(
                        widget.image.thumbUrl(widget.settings.cdnBase),
                        cacheManager: ltyImageCacheManager,
                      ),
                      fit: BoxFit.cover,
                    );
                  },
                  child: imageWidget,
                ),
        ),
      ),
    );
  }
}

/// 灯箱取图策略与画廊一致：先出缩略图，再在后台换 large；原图只用于打开/下载。
class _LightboxImage extends StatelessWidget {
  const _LightboxImage({required this.image, required this.settings});
  final RemoteImage image;
  final AppSettings settings;

  @override
  Widget build(BuildContext context) {
    final thumb = image.thumbUrl(settings.cdnBase);
    final hd = image.largeUrl(settings.cdnBase);
    final original = image.originalUrl(settings.cdnBase);
    // 与 _precacheAround 的预取尺寸保持一致，命中同一份内存缓存
    final decodeWidth = _lightboxDecodeWidth(context);
    if (thumb == hd) {
      return CachedNetworkImage(
        imageUrl: hd,
        cacheManager: ltyImageCacheManager,
        fit: BoxFit.contain,
        memCacheWidth: decodeWidth,
        placeholder: (_, _) => const SizedBox(
          width: 28,
          height: 28,
          child: CircularProgressIndicator(strokeWidth: 2.4, color: Colors.white70),
        ),
        errorWidget: (_, _, _) => _error(original),
      );
    }
    return Stack(
      alignment: Alignment.center,
      children: [
        CachedNetworkImage(
          imageUrl: thumb,
          cacheManager: ltyImageCacheManager,
          fit: BoxFit.contain,
          errorWidget: (_, _, _) => _error(original),
        ),
        CachedNetworkImage(
          imageUrl: hd,
          cacheManager: ltyImageCacheManager,
          fit: BoxFit.contain,
          memCacheWidth: decodeWidth,
          fadeInDuration: const Duration(milliseconds: 220),
          placeholder: (_, _) => Align(
            alignment: Alignment.bottomRight,
            child: Container(
              margin: const EdgeInsets.all(12),
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
              decoration: BoxDecoration(
                color: Colors.black54,
                borderRadius: BorderRadius.circular(6),
              ),
              child: const Text(
                '高清加载中…',
                style: TextStyle(fontSize: 10.5, color: Colors.white70),
              ),
            ),
          ),
          // large 失败时保留缩略图，不整屏报错
          errorWidget: (_, _, _) => const SizedBox.shrink(),
        ),
      ],
    );
  }

  Widget _error(String original) => Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          const Icon(Icons.broken_image_outlined, color: Colors.white38, size: 46),
          const SizedBox(height: 8),
          TextButton(
            onPressed: () async {
              final uri = Uri.parse(original);
              await launchUrl(uri, mode: LaunchMode.externalApplication);
            },
            child: const Text('用浏览器打开原图'),
          ),
        ],
      );
}

/// 灯箱上下栏的显示/隐藏：用滑动 + 淡出代替直接增删组件。
/// 这样切换全屏时图片区域高度不变（不会"弹一下"），过渡也更柔和。
class _ChromeVisibility extends StatelessWidget {
  const _ChromeVisibility({
    required this.visible,
    required this.fromTop,
    required this.child,
  });

  final bool visible;
  final bool fromTop;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    return IgnorePointer(
      // 隐藏时也别拦截触摸，否则点到看不见的栏会误触
      ignoring: !visible,
      child: AnimatedSlide(
        offset: visible ? Offset.zero : Offset(0, fromTop ? -1 : 1),
        duration: const Duration(milliseconds: 200),
        curve: Curves.easeOutCubic,
        child: AnimatedOpacity(
          opacity: visible ? 1 : 0,
          duration: const Duration(milliseconds: 160),
          child: child,
        ),
      ),
    );
  }
}
