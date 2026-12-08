import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/services.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/format.dart';
import '../core/paths.dart';
import '../core/settings.dart';
import '../data/manifest.dart';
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
        ],
      ),
      body: Column(
        children: [
          Expanded(
            child: PageView.builder(
              controller: _controller,
              itemCount: widget.images.length,
              onPageChanged: (i) => setState(() => _index = i),
              itemBuilder: (context, i) {
                final item = widget.images[i];
                return InteractiveViewer(
                  minScale: 1,
                  maxScale: 5,
                  child: Center(
                    child: _LightboxImage(image: item, settings: settings),
                  ),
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
          placeholder: (_, _) => const SizedBox.shrink(),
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
