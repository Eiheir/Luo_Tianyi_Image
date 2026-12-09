import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/services.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:photo_manager/photo_manager.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/format.dart';
import '../core/paths.dart';
import '../core/settings.dart';
import '../data/cdn_api.dart';
import '../data/manage_service.dart';
import '../data/manifest.dart';
import '../providers.dart';
import 'link_sheet.dart';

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

  @override
  void initState() {
    super.initState();
    _index = widget.initialIndex.clamp(0, widget.images.length - 1);
    _controller = PageController(initialPage: _index);
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  RemoteImage get _current => widget.images[_index];

  @override
  Widget build(BuildContext context) {
    final settings = ref.watch(settingsProvider).valueOrNull;
    if (settings == null || widget.images.isEmpty) {
      return const Scaffold(body: Center(child: Text('没有可预览的图片')));
    }
    final image = _current;
    final original = image.originalUrl(settings.cdnBase);
    return Scaffold(
      backgroundColor: const Color(0xFF0A0C10),
      appBar: AppBar(
        backgroundColor: const Color(0xFF0A0C10),
        foregroundColor: Colors.white,
        title: Text('${_index + 1} / ${widget.images.length}',
            style: const TextStyle(fontSize: 15)),
        actions: [
          IconButton(
            tooltip: '复制链接',
            onPressed: () => showLinkSheet(context, settings, [image]),
            icon: const Icon(Icons.link_rounded),
          ),
          IconButton(
            tooltip: '打开原图',
            onPressed: () async {
              final uri = Uri.parse(original);
              await launchUrl(uri, mode: LaunchMode.externalApplication);
            },
            icon: const Icon(Icons.open_in_new_rounded),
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
                case 'copy':
                  _copyOriginal(original);
                  break;
                case 'save':
                  _saveToGallery(settings);
                  break;
                case 'move':
                  _moveCurrent(settings);
                  break;
                case 'trash':
                  _trashCurrent(settings);
                  break;
              }
            },
            itemBuilder: (context) => const [
              PopupMenuItem(value: 'copy', child: Text('复制原图链接')),
              PopupMenuItem(value: 'save', child: Text('保存到相册')),
              PopupMenuItem(value: 'move', child: Text('移动分类')),
              PopupMenuItem(value: 'trash', child: Text('移入回收站')),
            ],
          ),
        ],
      ),
      body: Column(
        children: [
          Expanded(
            child: PageView.builder(
              controller: _controller,
              physics: _zoomed
                  ? const NeverScrollableScrollPhysics()
                  : const PageScrollPhysics(),
              itemCount: widget.images.length,
              onPageChanged: (i) => setState(() {
                _index = i;
                _zoomed = false;
                _zoomEpoch++;
              }),
              itemBuilder: (context, i) {
                final item = widget.images[i];
                return _ZoomableImage(
                  image: item,
                  settings: settings,
                  resetToken: _zoomEpoch,
                  onZoomChanged: (zoomed) {
                    if (i == _index && zoomed != _zoomed) {
                      setState(() => _zoomed = zoomed);
                    }
                  },
                );
              },
            ),
          ),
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
                          style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w600),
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
                        onPressed: () async {
                          final uri = Uri.parse(original);
                          await launchUrl(uri, mode: LaunchMode.externalApplication);
                        },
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
                    '双指缩放 · 双击放大 / 还原 · 左右滑动切换',
                    style: TextStyle(fontSize: 10.5, color: Colors.white38),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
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
              Text(image.name, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
              const SizedBox(height: 12),
              _row('路径', image.rel),
              _row('分类', kCategoryNames[image.category] ?? image.category),
              _row('分辨率', image.dimensions),
              _row('体积', fmtBytes(image.size)),
              _row('格式', image.format.toUpperCase()),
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
      final bytes = await CdnApi().fetchBytes(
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
            hash: 'pending-cdn',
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
            SizedBox(width: 56, child: Text(label, style: const TextStyle(color: Colors.grey))),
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
            SizedBox(width: 56, child: Text(label, style: const TextStyle(color: Colors.grey))),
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
  });
  final RemoteImage image;
  final AppSettings settings;
  final int resetToken;
  final ValueChanged<bool> onZoomChanged;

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
    _zoomed = zoomed;
    widget.onZoomChanged(zoomed);
  }

  void _reset() {
    _controller.value = Matrix4.identity();
    if (_zoomed) {
      _zoomed = false;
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
      onDoubleTapDown: (details) => _doubleTapPosition = details.localPosition,
      onDoubleTap: _handleDoubleTap,
      child: InteractiveViewer(
        transformationController: _controller,
        minScale: 1,
        maxScale: 5,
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
