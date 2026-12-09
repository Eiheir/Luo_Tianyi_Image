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

class ViewerPage extends ConsumerStatefulWidget {
  const ViewerPage({super.key, required this.images, required this.initialIndex});
  final List<RemoteImage> images;
  final int initialIndex;

  @override
  ConsumerState<ViewerPage> createState() => _ViewerPageState();
}

class _ViewerPageState extends ConsumerState<ViewerPage> {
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
  double _dragDy = 0;

  @override
  void initState() {
    super.initState();
    _index = widget.initialIndex.clamp(0, widget.images.length - 1);
    _controller = PageController(initialPage: _index);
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
    _controller.dispose();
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
    for (final delta in const [-1, 1]) {
      final i = index + delta;
      if (i < 0 || i >= widget.images.length) continue;
      final image = widget.images[i];
      // 只预取 manifest 里的 1600 宽 WebP；跳过动图、乐观条目和 absolute raw URL
      if (image.animated || image.pending) continue;
      if (image.large.trim().isEmpty || image.large.startsWith('http')) continue;
      final url = image.largeUrl(settings.cdnBase);
      if (url.isEmpty || url == image.thumbUrl(settings.cdnBase)) continue;
      precacheImage(CachedNetworkImageProvider(url), context).catchError((_) {});
    }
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
      appBar: _fullScreen
          ? null
          : AppBar(
              backgroundColor: const Color(0xFF0A0C10),
              foregroundColor: Colors.white,
              title: Text('${_index + 1} / ${widget.images.length}',
                  style: const TextStyle(fontSize: 15)),
              actions: [
                IconButton(
                  tooltip: isFavorite ? '取消收藏' : '收藏',
                  onPressed: () => _toggleFavorite(image),
                  icon: Icon(
                    isFavorite ? Icons.favorite_rounded : Icons.favorite_border_rounded,
                    color: isFavorite ? Colors.redAccent : null,
                  ),
                ),
                IconButton(
                  tooltip: _slideshow ? '停止幻灯片' : '幻灯片',
                  onPressed: _showSlideshowSheet,
                  icon: Icon(_slideshow
                      ? Icons.stop_circle_outlined
                      : Icons.slideshow_rounded),
                ),
                IconButton(
                  tooltip: '复制链接',
                  onPressed: () => showLinkSheet(context, settings, [image]),
                  icon: const Icon(Icons.link_rounded),
                ),
                IconButton(
                  tooltip: '图片信息',
                  onPressed: () => _showInfo(settings, image),
                  icon: const Icon(Icons.info_outline_rounded),
                ),
                PopupMenuButton<String>(
                  tooltip: '更多操作',
                  onSelected: (v) {
                    if (_busy) return;
                    switch (v) {
                      case 'fullscreen':
                        _toggleFullScreen();
                        break;
                      case 'copy':
                        _copyOriginal(original);
                        break;
                      case 'open':
                        _openOriginal(original);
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
      body: Stack(
        children: [
          Column(
            children: [
              Expanded(
                child: GestureDetector(
                  behavior: HitTestBehavior.translucent,
                  onVerticalDragUpdate: (details) {
                    if (_zoomed) return;
                    setState(() => _dragDy += details.delta.dy);
                  },
                  onVerticalDragEnd: (details) {
                    if (_zoomed) return;
                    final velocity = details.primaryVelocity ?? 0;
                    if (_dragDy > 120 || velocity > 700) {
                      Navigator.of(context).maybePop();
                    } else if (_dragDy < -120 || velocity < -700) {
                      _toggleFullScreen();
                      setState(() => _dragDy = 0);
                    } else {
                      setState(() => _dragDy = 0);
                    }
                  },
                  child: Transform.translate(
                    offset: Offset(0, _dragDy.clamp(0, 200).toDouble()),
                    child: PageView.builder(
                      controller: _controller,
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
                          onTap: _fullScreen ? _toggleFullScreen : null,
                          onZoomChanged: (zoomed) {
                            if (i == _index && zoomed != _zoomed) {
                              setState(() => _zoomed = zoomed);
                            }
                          },
                        );
                      },
                    ),
                  ),
                ),
              ),
              if (!_fullScreen)
                SafeArea(
                  top: false,
                  child: Container(
                    width: double.infinity,
                    padding: const EdgeInsets.fromLTRB(16, 10, 16, 12),
                    color: const Color(0xFF12151C),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Expanded(
                              child: Text(
                                image.name,
                                style: const TextStyle(
                                    color: Colors.white, fontWeight: FontWeight.w600),
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                            Text(
                              '${image.dimensions.isEmpty ? '' : '${image.dimensions} · '}${fmtBytes(image.size)}',
                              style: const TextStyle(color: Colors.white60, fontSize: 12),
                            ),
                          ],
                        ),
                        const SizedBox(height: 3),
                        Text(image.rel,
                            style: const TextStyle(color: Colors.white38, fontSize: 11),
                            overflow: TextOverflow.ellipsis),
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
                          '双指缩放 · 双击放大 / 还原 · 左右滑动切换 · 下滑关闭',
                          style: TextStyle(fontSize: 10.5, color: Colors.white38),
                        ),
                      ],
                    ),
                  ),
                ),
            ],
          ),
          if (_fullScreen)
            Positioned(
              top: MediaQuery.of(context).padding.top + 8,
              right: 8,
              child: Material(
                color: Colors.black54,
                shape: const CircleBorder(),
                child: IconButton(
                  tooltip: '退出全屏',
                  color: Colors.white,
                  onPressed: _toggleFullScreen,
                  icon: const Icon(Icons.fullscreen_exit_rounded),
                ),
              ),
            ),
        ],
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

/// 缩放时锁住 PageView，避免放大后横向拖动被当成翻页；双击恢复 1:1。
class _ZoomableImage extends StatefulWidget {
  const _ZoomableImage({
    required this.image,
    required this.settings,
    required this.resetToken,
    required this.onZoomChanged,
    this.onTap,
  });
  final RemoteImage image;
  final AppSettings settings;
  final int resetToken;
  final ValueChanged<bool> onZoomChanged;
  final VoidCallback? onTap;

  @override
  State<_ZoomableImage> createState() => _ZoomableImageState();
}

class _ZoomableImageState extends State<_ZoomableImage> {
  final _controller = TransformationController();
  bool _zoomed = false;
  Offset? _doubleTapPosition;

  @override
  void didUpdateWidget(covariant _ZoomableImage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.resetToken != widget.resetToken) _reset();
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  void _notifyZoom() {
    final zoomed = _controller.value.getMaxScaleOnAxis() > 1.01;
    if (zoomed == _zoomed) return;
    setState(() => _zoomed = zoomed);
    widget.onZoomChanged(zoomed);
  }

  void _reset() {
    _controller.value = Matrix4.identity();
    if (_zoomed) {
      setState(() => _zoomed = false);
      widget.onZoomChanged(false);
    }
  }

  void _handleDoubleTap() {
    if (_controller.value.getMaxScaleOnAxis() > 1.01) {
      _reset();
      return;
    }
    final point = _doubleTapPosition ?? Offset.zero;
    const scale = 2.5;
    final matrix = Matrix4.identity()
      ..setEntry(0, 0, scale)
      ..setEntry(1, 1, scale)
      ..setEntry(0, 3, -point.dx * (scale - 1))
      ..setEntry(1, 3, -point.dy * (scale - 1));
    _controller.value = matrix;
    _notifyZoom();
    HapticFeedback.mediumImpact();
  }

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      onTap: widget.onTap,
      onDoubleTapDown: (details) => _doubleTapPosition = details.localPosition,
      onDoubleTap: _handleDoubleTap,
      child: InteractiveViewer(
        transformationController: _controller,
        minScale: 1,
        maxScale: 5,
        panEnabled: _zoomed,
        onInteractionEnd: (_) => _notifyZoom(),
        child: Center(
          child: _LightboxImage(image: widget.image, settings: widget.settings),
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
    if (thumb == hd) {
      return CachedNetworkImage(
        imageUrl: hd,
        fit: BoxFit.contain,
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
          fit: BoxFit.contain,
          errorWidget: (_, _, _) => _error(original),
        ),
        CachedNetworkImage(
          imageUrl: hd,
          fit: BoxFit.contain,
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
