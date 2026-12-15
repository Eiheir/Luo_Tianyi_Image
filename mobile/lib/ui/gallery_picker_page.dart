import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:photo_manager/photo_manager.dart';

class GalleryPickedImage {
  const GalleryPickedImage({
    required this.file,
    required this.name,
    required this.size,
  });

  final File file;
  final String name;
  final int size;
}

/// 应用内图库：申请媒体权限后直接展示手机照片，多选后返回原图文件。
class GalleryPickerPage extends StatefulWidget {
  const GalleryPickerPage({super.key, this.maxCount = 50});
  final int maxCount;

  static Future<List<GalleryPickedImage>> open(
    BuildContext context, {
    int maxCount = 50,
  }) async {
    final result = await Navigator.of(context).push<List<GalleryPickedImage>>(
      MaterialPageRoute(builder: (_) => GalleryPickerPage(maxCount: maxCount)),
    );
    return result ?? const [];
  }

  @override
  State<GalleryPickerPage> createState() => _GalleryPickerPageState();
}

class _GalleryPickerPageState extends State<GalleryPickerPage> {
  final _scroll = ScrollController();
  final _assets = <AssetEntity>[];
  final _selected = <String>{};
  final _thumbFutures = <String, Future<Uint8List?>>{};

  /// 缩略图 Future 缓存上限：原来只增不减，长时间往下翻相册内存会持续上涨；
  /// 超过上限后按插入顺序淘汰最早的一批（Dart 的 Map 保持插入顺序）。
  static const _maxThumbCache = 240;
  String _pickLabel = '';
  PermissionState? _permission;
  AssetPathEntity? _album;
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasMore = true;
  bool _picking = false;
  String? _error;
  int _page = 0;

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_onScroll);
    _init();
  }

  @override
  void dispose() {
    _scroll
      ..removeListener(_onScroll)
      ..dispose();
    super.dispose();
  }

  void _onScroll() {
    if (!_scroll.hasClients) return;
    if (_scroll.position.pixels >= _scroll.position.maxScrollExtent - 600) {
      _loadMore();
    }
  }

  Future<void> _init() async {
    setState(() {
      _loading = true;
      _error = null;
      _assets.clear();
      _selected.clear();
      _thumbFutures.clear();
      _page = 0;
      _hasMore = true;
    });
    try {
      final permission = await PhotoManager.requestPermissionExtend(
        requestOption: const PermissionRequestOption(
          androidPermission: AndroidPermission(
            type: RequestType.image,
            mediaLocation: false,
          ),
        ),
      );
      if (!mounted) return;
      _permission = permission;
      if (!permission.hasAccess) {
        setState(() => _loading = false);
        return;
      }
      final paths = await PhotoManager.getAssetPathList(
        type: RequestType.image,
        onlyAll: true,
        filterOption: FilterOptionGroup(
          imageOption: const FilterOption(needTitle: true),
          orders: [
            const OrderOption(type: OrderOptionType.createDate, asc: false),
          ],
        ),
      );
      if (!mounted) return;
      if (paths.isEmpty) {
        setState(() => _loading = false);
        return;
      }
      _album = paths.first;
      await _loadMore(reset: true);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = '$e';
        _loading = false;
      });
    }
  }

  Future<void> _loadMore({bool reset = false}) async {
    if (_album == null || _loadingMore) return;
    if (!reset && !_hasMore) return;
    setState(() {
      _loadingMore = true;
      if (reset) {
        _assets.clear();
        _page = 0;
        _hasMore = true;
        _loading = true;
      }
    });
    try {
      final list = await _album!.getAssetListPaged(page: _page, size: 60);
      if (!mounted) return;
      setState(() {
        _assets.addAll(list);
        _page++;
        _hasMore = list.length == 60;
        _loading = false;
        _loadingMore = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = '$e';
        _loading = false;
        _loadingMore = false;
      });
    }
  }

  Future<Uint8List?> _thumb(AssetEntity asset) {
    final existing = _thumbFutures[asset.id];
    if (existing != null) return existing;
    final future = asset.thumbnailDataWithSize(
      const ThumbnailSize(300, 300),
      quality: 82,
    );
    _thumbFutures[asset.id] = future;
    if (_thumbFutures.length > _maxThumbCache) {
      final overflow = _thumbFutures.length - _maxThumbCache;
      for (final key in _thumbFutures.keys.take(overflow).toList()) {
        _thumbFutures.remove(key);
      }
    }
    return future;
  }

  void _toggle(AssetEntity asset) {
    if (_selected.contains(asset.id)) {
      setState(() => _selected.remove(asset.id));
      return;
    }
    if (_selected.length >= widget.maxCount) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('最多选择 ${widget.maxCount} 张')),
      );
      return;
    }
    setState(() => _selected.add(asset.id));
  }

  Future<void> _presentLimited() async {
    await PhotoManager.presentLimited(type: RequestType.image);
    if (mounted) await _init();
  }

  Future<void> _confirm() async {
    if (_selected.isEmpty || _picking) return;
    final targets = _assets.where((a) => _selected.contains(a.id)).toList();
    setState(() {
      _picking = true;
      _pickLabel = '读取原图 0/${targets.length}';
    });
    final picked = <GalleryPickedImage>[];
    try {
      // 每批 4 张并行取原图：原来逐张 await，50 张可能等几十秒且界面上看不到任何进度
      for (var i = 0; i < targets.length; i += 4) {
        final end = i + 4 > targets.length ? targets.length : i + 4;
        final chunk = targets.sublist(i, end);
        final part = await Future.wait(chunk.map((asset) async {
          try {
            final file = await asset.file;
            if (file == null) return null;
            final name = asset.title?.trim();
            return GalleryPickedImage(
              file: file,
              name: (name == null || name.isEmpty)
                  ? file.path.split(Platform.pathSeparator).last
                  : name,
              size: await file.length(),
            );
          } catch (_) {
            return null;
          }
        }));
        picked.addAll(part.whereType<GalleryPickedImage>());
        if (mounted) {
          setState(() => _pickLabel = '读取原图 ${picked.length}/${targets.length}');
        }
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('读取图片失败：$e')),
        );
      }
    }
    if (!mounted) return;
    if (picked.isEmpty) {
      setState(() {
        _picking = false;
        _pickLabel = '';
      });
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('没有读取到可用图片，请重新选择')),
      );
      return;
    }
    Navigator.of(context).pop(picked);
  }

  @override
  Widget build(BuildContext context) {
    final permission = _permission;
    final denied = permission != null && !permission.hasAccess;
    final limited = permission?.isLimited ?? false;
    return Scaffold(
      appBar: AppBar(
        title: Text(
          _selected.isEmpty ? '选择图片' : '选择图片（${_selected.length}）',
        ),
        actions: [
          if (limited)
            TextButton(
              onPressed: _picking ? null : _presentLimited,
              child: const Text('选择更多'),
            ),
        ],
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator())
          : denied
              ? _PermissionDenied(onRequest: _init)
              : _error != null
                  ? _ErrorView(message: _error!, onRetry: _init)
                  : _assets.isEmpty
                      ? Center(
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              const Icon(Icons.photo_library_outlined,
                                  size: 46, color: Colors.grey),
                              const SizedBox(height: 10),
                              Text(limited ? '当前授权范围内没有图片' : '相册里没有图片',
                                  style: const TextStyle(color: Colors.grey)),
                              if (limited) ...[
                                const SizedBox(height: 8),
                                FilledButton.tonal(
                                  onPressed: _presentLimited,
                                  child: const Text('选择更多照片'),
                                ),
                              ],
                            ],
                          ),
                        )
                      : Column(
                          children: [
                            if (limited)
                              Container(
                                width: double.infinity,
                                color: Theme.of(context).colorScheme.secondaryContainer,
                                padding: const EdgeInsets.symmetric(
                                    horizontal: 12, vertical: 8),
                                child: const Text(
                                  '当前只授权了部分照片，可点右上角「选择更多」扩大范围。',
                                  style: TextStyle(fontSize: 12),
                                ),
                              ),
                            Expanded(
                              child: GridView.builder(
                                controller: _scroll,
                                padding: const EdgeInsets.all(3),
                                gridDelegate:
                                    const SliverGridDelegateWithFixedCrossAxisCount(
                                  crossAxisCount: 3,
                                  mainAxisSpacing: 3,
                                  crossAxisSpacing: 3,
                                ),
                                itemCount: _assets.length + (_hasMore ? 1 : 0),
                                itemBuilder: (context, index) {
                                  if (index >= _assets.length) {
                                    return const Center(
                                      child: SizedBox(
                                        width: 22,
                                        height: 22,
                                        child: CircularProgressIndicator(
                                            strokeWidth: 2),
                                      ),
                                    );
                                  }
                                  final asset = _assets[index];
                                  final selected = _selected.contains(asset.id);
                                  return GestureDetector(
                                    onTap: () => _toggle(asset),
                                    child: Stack(
                                      fit: StackFit.expand,
                                      children: [
                                        ColoredBox(
                                          color: Theme.of(context)
                                              .colorScheme
                                              .surfaceContainerHighest,
                                          child: FutureBuilder<Uint8List?>(
                                            future: _thumb(asset),
                                            builder: (context, snapshot) {
                                              final data = snapshot.data;
                                              if (data == null) {
                                                return const Icon(
                                                    Icons.image_outlined,
                                                    color: Colors.grey);
                                              }
                                              return Image.memory(
                                                data,
                                                fit: BoxFit.cover,
                                                gaplessPlayback: true,
                                              );
                                            },
                                          ),
                                        ),
                                        if (selected)
                                          Container(
                                            color: Colors.black26,
                                            alignment: Alignment.center,
                                            child: Container(
                                              width: 28,
                                              height: 28,
                                              decoration: BoxDecoration(
                                                color: Theme.of(context)
                                                    .colorScheme
                                                    .primary,
                                                shape: BoxShape.circle,
                                                border: Border.all(
                                                    color: Colors.white,
                                                    width: 1.5),
                                              ),
                                              child: const Icon(Icons.check_rounded,
                                                  size: 18, color: Colors.white),
                                            ),
                                          ),
                                        if (asset.type == AssetType.image &&
                                            (asset.mimeType == 'image/gif' ||
                                                (asset.title
                                                        ?.toLowerCase()
                                                        .endsWith('.gif') ??
                                                    false)))
                                          const Positioned(
                                            left: 4,
                                            bottom: 4,
                                            child: _GifBadge(),
                                          ),
                                      ],
                                    ),
                                  );
                                },
                              ),
                            ),
                          ],
                        ),
      bottomNavigationBar: (denied || _loading)
          ? null
          : SafeArea(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(14, 8, 14, 10),
                child: Row(
                  children: [
                    Text(
                      _selected.isEmpty
                          ? '请选择图片'
                          : '已选 ${_selected.length}/${widget.maxCount}',
                      style: const TextStyle(fontSize: 12.5),
                    ),
                    const Spacer(),
                    FilledButton.icon(
                      onPressed:
                          _selected.isEmpty || _picking ? null : _confirm,
                      icon: _picking
                          ? const SizedBox(
                              width: 16,
                              height: 16,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : const Icon(Icons.check_rounded),
                      label: Text(_picking
                          ? (_pickLabel.isEmpty ? '读取原图…' : _pickLabel)
                          : '添加已选图片'),
                    ),
                  ],
                ),
              ),
            ),
    );
  }
}

class _GifBadge extends StatelessWidget {
  const _GifBadge();

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
      decoration: BoxDecoration(
        color: Colors.black54,
        borderRadius: BorderRadius.circular(4),
      ),
      child: const Text('GIF',
          style: TextStyle(
              color: Colors.white, fontSize: 9, fontWeight: FontWeight.w600)),
    );
  }
}

class _PermissionDenied extends StatelessWidget {
  const _PermissionDenied({required this.onRequest});
  final VoidCallback onRequest;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Icon(Icons.photo_library_outlined, size: 48, color: Colors.orange),
            const SizedBox(height: 12),
            const Text('需要相册访问权限'),
            const SizedBox(height: 6),
            const Text(
              '授权后才能在这里直接浏览和选择手机照片。',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 12, color: Colors.grey),
            ),
            const SizedBox(height: 16),
            FilledButton(
              onPressed: onRequest,
              child: const Text('授予权限'),
            ),
            TextButton(
              onPressed: () => PhotoManager.openSetting(),
              child: const Text('去系统设置'),
            ),
          ],
        ),
      ),
    );
  }
}

class _ErrorView extends StatelessWidget {
  const _ErrorView({required this.message, required this.onRetry});
  final String message;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Icon(Icons.error_outline_rounded, size: 44, color: Colors.orange),
            const SizedBox(height: 10),
            Text(message, textAlign: TextAlign.center),
            const SizedBox(height: 14),
            FilledButton(onPressed: onRetry, child: const Text('重试')),
          ],
        ),
      ),
    );
  }
}
