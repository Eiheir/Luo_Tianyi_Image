import 'dart:async';

import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/format.dart';
import '../core/paths.dart';
import '../core/settings.dart';
import '../data/manage_service.dart';
import '../data/manifest.dart';
import '../providers.dart';
import 'dedup_page.dart';
import 'link_sheet.dart';
import 'trash_page.dart';
import 'viewer_page.dart';

class LibraryPage extends ConsumerStatefulWidget {
  const LibraryPage({super.key});

  @override
  ConsumerState<LibraryPage> createState() => _LibraryPageState();
}

class _LibraryPageState extends ConsumerState<LibraryPage> {
  final _searchCtrl = TextEditingController();
  String _category = 'all';
  String _theme = '';
  String _sort = 'num';
  bool _selectionMode = false;
  final Set<String> _selected = {};
  bool _busy = false;

  @override
  void dispose() {
    _searchCtrl.dispose();
    super.dispose();
  }

  static const _order = {
    'heng': 0,
    'shu': 1,
    'avatar': 2,
    'emoticon': 3,
    'temporary': 4,
    'other': 5,
  };

  int _numOf(String name) {
    final m = RegExp(r'\d+').firstMatch(name);
    return m == null ? 1 << 30 : (int.tryParse(m.group(0)!) ?? 1 << 30);
  }

  List<RemoteImage> _filtered(List<RemoteImage> all) {
    final kw = _searchCtrl.text.trim().toLowerCase();
    final list = all.where((i) {
      if (_category != 'all' && i.category != _category) return false;
      if (_category == 'emoticon' && _theme.isNotEmpty && (i.theme.isEmpty ? '默认' : i.theme) != _theme) return false;
      if (kw.isEmpty) return true;
      return i.rel.toLowerCase().contains(kw) || i.name.toLowerCase().contains(kw);
    }).toList();
    switch (_sort) {
      case 'size':
        list.sort((a, b) => b.size.compareTo(a.size));
        break;
      case 'name':
        list.sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
        break;
      default:
        list.sort((a, b) {
          final ca = _order[a.category] ?? 9;
          final cb = _order[b.category] ?? 9;
          if (ca != cb) return ca.compareTo(cb);
          final da = a.dir.compareTo(b.dir);
          if (da != 0) return da;
          final na = _numOf(a.name);
          final nb = _numOf(b.name);
          if (na != nb) return na.compareTo(nb);
          return a.name.compareTo(b.name);
        });
    }
    return list;
  }

  Map<String, int> _counts(List<RemoteImage> all) {
    final map = <String, int>{'all': all.length};
    for (final i in all) {
      map[i.category] = (map[i.category] ?? 0) + 1;
    }
    return map;
  }

  Map<String, int> _themeCounts(List<RemoteImage> all) {
    final map = <String, int>{};
    for (final i in all.where((i) => i.category == 'emoticon')) {
      final theme = i.theme.isEmpty ? '默认' : i.theme;
      map[theme] = (map[theme] ?? 0) + 1;
    }
    return map;
  }

  List<RemoteImage> get _selectedImages {
    final all = ref.read(libraryImagesProvider);
    return all.where((i) => _selected.contains(i.rel)).toList();
  }

  Future<void> _refresh() async {
    await ref.read(libraryProvider.notifier).refresh();
    final err = ref.read(libraryProvider).error;
    if (err != null && mounted) _toast('刷新失败：$err');
  }

  void _toast(String text) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  void _toggleSelect(String rel) {
    setState(() {
      _selectionMode = true;
      if (!_selected.add(rel)) _selected.remove(rel);
    });
  }

  void _clearSelection() {
    setState(() {
      _selected.clear();
      _selectionMode = false;
    });
  }

  Future<void> _moveSelected(AppSettings settings) async {
    final images = _selectedImages;
    if (images.isEmpty) return;
    var category = images.map((i) => i.category).toSet().contains('heng') ? 'shu' : 'heng';
    final themeCtrl = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialog) => AlertDialog(
          title: Text('移动 ${images.length} 张图片'),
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
                const SizedBox(height: 12),
                TextField(
                  controller: themeCtrl,
                  decoration: const InputDecoration(labelText: '表情包主题'),
                ),
              ],
              const SizedBox(height: 12),
              const Text(
                '目标目录按最大编号续排；移动后旧链接会失效。',
                style: TextStyle(fontSize: 12, color: Colors.grey),
              ),
            ],
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
            FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('移动')),
          ],
        ),
      ),
    );
    if (ok != true) return;
    setState(() => _busy = true);
    try {
      final github = ref.read(githubApiProvider);
      final service = ManageService(settings: settings, github: github);
      final result = await service.moveImages(images, category, theme: themeCtrl.text);
      final notifier = ref.read(libraryProvider.notifier);
      notifier.removeOptimistic(images.map((e) => e.rel));
      final moved = <RemoteImage>[];
      for (final old in images) {
        final newRel = result.mapping[old.rel] ?? old.rel;
        if (newRel == old.rel) {
          moved.add(old);
          continue;
        }
        final raw = 'https://raw.githubusercontent.com/'
            '${settings.owner}/${settings.repo}/${settings.branch}/${settings.imageRoot}/$newRel';
        moved.add(RemoteImage(
          rel: newRel,
          size: old.size,
          width: old.width,
          height: old.height,
          thumb: raw,
          large: raw,
          hash: 'pending-cdn',
          repoPathOverride: '${settings.imageRoot}/$newRel',
        ));
      }
      notifier.addOptimistic(moved);
      if (mounted) {
        _clearSelection();
        _toast('已移动 ${moved.length} 张到 ${kCategoryNames[category] ?? category}');
      }
    } catch (e) {
      if (mounted) _toast('移动失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _trashSelected(AppSettings settings) async {
    final images = _selectedImages;
    if (images.isEmpty) return;
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('移入远程回收站'),
        content: Text('将 ${images.length} 张图片移到仓库 .lty-trash/，可随时恢复。'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('移入')),
        ],
      ),
    );
    if (ok != true) return;
    setState(() => _busy = true);
    try {
      final github = ref.read(githubApiProvider);
      final service = ManageService(settings: settings, github: github);
      final batch = await service.trashImages(images);
      ref.read(libraryProvider.notifier).removeOptimistic(images.map((e) => e.rel));
      if (mounted) {
        _clearSelection();
        _toast('已移入远程回收站（批次 $batch）');
      }
    } catch (e) {
      if (mounted) _toast('删除失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final settingsAsync = ref.watch(settingsProvider);
    final libAsync = ref.watch(libraryProvider);
    final settings = settingsAsync.valueOrNull;
    final all = libAsync.valueOrNull?.images ?? const <RemoteImage>[];
    final filtered = _filtered(all);
    final counts = _counts(all);
    final width = MediaQuery.of(context).size.width;
    final cross = width >= 900 ? 4 : (width >= 620 ? 3 : 2);

    return Scaffold(
      appBar: AppBar(
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text('洛佬の美图'),
            Text(
              libAsync.valueOrNull == null
                  ? '远程图库'
                  : '远程 · ${all.length} 张${libAsync.valueOrNull!.source == 'optimistic' ? ' · 待清单同步' : ''}',
              style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w400, color: Colors.grey),
            ),
          ],
        ),
        actions: [
          IconButton(
            tooltip: '选择模式',
            onPressed: () => setState(() => _selectionMode = !_selectionMode),
            icon: Icon(_selectionMode ? Icons.check_box_rounded : Icons.check_box_outline_blank_rounded),
          ),
          PopupMenuButton<String>(
            tooltip: '更多',
            onSelected: (v) {
              if (v == 'dedup' && all.isNotEmpty) {
                Navigator.of(context).push(MaterialPageRoute(
                  builder: (_) => DedupPage(images: all),
                ));
              } else if (v == 'trash' && settings != null) {
                Navigator.of(context).push(MaterialPageRoute(
                  builder: (_) => const TrashPage(),
                ));
              }
            },
            itemBuilder: (context) => const [
              PopupMenuItem(value: 'dedup', child: Text('查重扫描')),
              PopupMenuItem(value: 'trash', child: Text('远程回收站')),
            ],
          ),
          IconButton(
            tooltip: '刷新',
            onPressed: libAsync.isLoading ? null : _refresh,
            icon: const Icon(Icons.refresh_rounded),
          ),
          IconButton(
            tooltip: '上传',
            onPressed: () => ref.read(tabIndexProvider.notifier).state = 1,
            icon: const Icon(Icons.cloud_upload_outlined),
          ),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 8, 14, 0),
            child: TextField(
              controller: _searchCtrl,
              decoration: InputDecoration(
                hintText: '搜索文件名或目录…',
                prefixIcon: const Icon(Icons.search_rounded, size: 20),
                suffixIcon: _searchCtrl.text.isEmpty
                    ? null
                    : IconButton(
                        onPressed: () => setState(() {
                          _searchCtrl.clear();
                          _selected.clear();
                        }),
                        icon: const Icon(Icons.close_rounded, size: 18),
                      ),
              ),
              onChanged: (_) => setState(() => _selected.clear()),
            ),
          ),
          SizedBox(
            height: 46,
            child: ListView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.fromLTRB(14, 8, 14, 0),
              children: [
                for (final c in ['all', 'heng', 'shu', 'avatar', 'emoticon', 'temporary'])
                  if (c == 'all' || (counts[c] ?? 0) > 0)
                    Padding(
                      padding: const EdgeInsets.only(right: 6),
                      child: ChoiceChip(
                        label: Text('${kCategoryNames[c]} ${counts[c] ?? 0}'),
                        selected: _category == c,
                        onSelected: (_) => setState(() {
                          _category = c;
                          _theme = '';
                          _selected.clear();
                        }),
                      ),
                    ),
              ],
            ),
          ),
          if (_category == 'emoticon')
            SizedBox(
              height: 38,
              child: ListView(
                scrollDirection: Axis.horizontal,
                padding: const EdgeInsets.fromLTRB(22, 4, 14, 0),
                children: [
                  Padding(
                    padding: const EdgeInsets.only(right: 6),
                    child: ChoiceChip(
                      label: Text('全部主题 ${counts['emoticon'] ?? 0}'),
                      selected: _theme.isEmpty,
                      onSelected: (_) => setState(() {
                        _theme = '';
                        _selected.clear();
                      }),
                    ),
                  ),
                  for (final e in (_themeCounts(all).entries.toList()
                    ..sort((a, b) => b.value.compareTo(a.value))))
                    Padding(
                      padding: const EdgeInsets.only(right: 6),
                      child: ChoiceChip(
                        label: Text('${e.key} ${e.value}'),
                        selected: _theme == e.key,
                        onSelected: (_) => setState(() {
                          _theme = e.key;
                          _selected.clear();
                        }),
                      ),
                    ),
                ],
              ),
            ),
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 6, 14, 4),
            child: Row(
              children: [
                Text('${filtered.length} 张${_category == 'emoticon' && _theme.isNotEmpty ? ' · $_theme' : ''}',
                    style: const TextStyle(fontSize: 12.5, color: Colors.grey)),
                const Spacer(),
                DropdownButton<String>(
                  value: _sort,
                  underline: const SizedBox.shrink(),
                  style: TextStyle(fontSize: 12.5, color: Theme.of(context).colorScheme.onSurface),
                  items: const [
                    DropdownMenuItem(value: 'num', child: Text('目录 / 序号')),
                    DropdownMenuItem(value: 'size', child: Text('体积降序')),
                    DropdownMenuItem(value: 'name', child: Text('文件名')),
                  ],
                  onChanged: (v) => setState(() => _sort = v ?? 'num'),
                ),
              ],
            ),
          ),
          if (_selected.isNotEmpty)
            _SelectionBar(
              count: _selected.length,
              busy: _busy,
              onClear: _clearSelection,
              onSelectAll: () => setState(() {
                _selected
                  ..clear()
                  ..addAll(filtered.map((e) => e.rel));
              }),
              onCopy: settings == null
                  ? null
                  : () => showLinkSheet(context, settings, _selectedImages),
              onMove: settings == null || _busy ? null : () => _moveSelected(settings),
              onTrash: settings == null || _busy ? null : () => _trashSelected(settings),
            ),
          Expanded(child: _buildBody(libAsync, settings, filtered, cross)),
        ],
      ),
    );
  }

  Widget _buildBody(AsyncValue<RemoteManifest> libAsync, AppSettings? settings,
      List<RemoteImage> filtered, int cross) {
    if (libAsync.isLoading && !libAsync.hasValue) {
      return const Center(child: CircularProgressIndicator());
    }
    if (libAsync.hasError && !libAsync.hasValue) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(Icons.cloud_off_rounded, size: 46, color: Colors.orange),
              const SizedBox(height: 12),
              const Text('远程清单加载失败'),
              const SizedBox(height: 6),
              Text('${libAsync.error}', style: const TextStyle(fontSize: 12, color: Colors.grey)),
              const SizedBox(height: 15),
              FilledButton(onPressed: _refresh, child: const Text('重试')),
            ],
          ),
        ),
      );
    }
    if (filtered.isEmpty) {
      return const Center(child: Text('没有符合条件的图片'));
    }
    if (settings == null) return const Center(child: CircularProgressIndicator());
    return RefreshIndicator(
      onRefresh: _refresh,
      child: GridView.builder(
        padding: const EdgeInsets.fromLTRB(12, 4, 12, 18),
        gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
          crossAxisCount: cross,
          mainAxisSpacing: 10,
          crossAxisSpacing: 10,
          childAspectRatio: 0.74,
        ),
        itemCount: filtered.length,
        itemBuilder: (context, index) {
          final image = filtered[index];
          final selected = _selected.contains(image.rel);
          return _ImageCard(
            key: ValueKey(image.rel),
            image: image,
            settings: settings,
            selected: selected,
            selectionMode: _selectionMode,
            onTap: () {
              if (_selectionMode || _selected.isNotEmpty) {
                _toggleSelect(image.rel);
              } else {
                Navigator.of(context).push(MaterialPageRoute(
                  builder: (_) => ViewerPage(images: filtered, initialIndex: index),
                ));
              }
            },
            onLongPress: () => _toggleSelect(image.rel),
            onCheck: () => _toggleSelect(image.rel),
          );
        },
      ),
    );
  }
}

class _ImageCard extends StatelessWidget {
  const _ImageCard({
    super.key,
    required this.image,
    required this.settings,
    required this.selected,
    required this.selectionMode,
    required this.onTap,
    required this.onLongPress,
    required this.onCheck,
  });

  final RemoteImage image;
  final AppSettings settings;
  final bool selected;
  final bool selectionMode;
  final VoidCallback onTap;
  final VoidCallback onLongPress;
  final VoidCallback onCheck;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Material(
      color: Theme.of(context).cardTheme.color,
      borderRadius: BorderRadius.circular(12),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: onTap,
        onLongPress: onLongPress,
        child: Container(
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: selected ? scheme.primary : scheme.outlineVariant.withValues(alpha: 0.6),
              width: selected ? 2 : 1,
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(
                child: Stack(
                  fit: StackFit.expand,
                  children: [
                    _GalleryThumb(image: image, settings: settings, width: 360),
                    if (selectionMode || selected)
                      Positioned(
                        top: 6,
                        left: 6,
                        child: GestureDetector(
                          onTap: onCheck,
                          child: Container(
                            width: 26,
                            height: 26,
                            decoration: BoxDecoration(
                              shape: BoxShape.circle,
                              color: selected ? scheme.primary : Colors.black38,
                              border: Border.all(color: Colors.white, width: 1.5),
                            ),
                            child: Icon(
                              Icons.check_rounded,
                              size: 17,
                              color: selected ? scheme.onPrimary : Colors.transparent,
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(8, 6, 8, 7),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      image.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      '${kCategoryNames[image.category] ?? image.category}'
                      '${image.dimensions.isEmpty ? '' : ' · ${image.dimensions}'}'
                      ' · ${fmtBytes(image.size)}',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 10.5, color: Colors.grey),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 画廊缩略图：只使用清单缩略图；失败后退避重连（1.2s/3s/7s），
/// 大图不回退原图，避免一张卡片拖进十几 MB。
class _GalleryThumb extends StatefulWidget {
  const _GalleryThumb({required this.image, required this.settings, required this.width});
  final RemoteImage image;
  final AppSettings settings;
  final double width;

  @override
  State<_GalleryThumb> createState() => _GalleryThumbState();
}

class _GalleryThumbState extends State<_GalleryThumb> {
  int _retry = 0;
  bool _failed = false;
  bool _loaded = false;
  Timer? _timer;
  Timer? _watchdog;

  String get _baseUrl {
    final thumb = widget.image.thumb;
    if (thumb.startsWith('http://') || thumb.startsWith('https://')) return thumb;
    if (thumb.isNotEmpty) return '${widget.settings.cdnBase}/$thumb';
    if (widget.image.size > 0 && widget.image.size <= 512 * 1024) {
      return widget.image.originalUrl(widget.settings.cdnBase);
    }
    return '';
  }

  @override
  void initState() {
    super.initState();
    _armWatchdog();
  }

  @override
  void didUpdateWidget(covariant _GalleryThumb oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.image.rel != widget.image.rel) {
      _timer?.cancel();
      _watchdog?.cancel();
      _retry = 0;
      _failed = false;
      _loaded = false;
      _armWatchdog();
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    _watchdog?.cancel();
    super.dispose();
  }

  void _armWatchdog() {
    _watchdog?.cancel();
    if (_failed || _baseUrl.isEmpty) return;
    _watchdog = Timer(const Duration(seconds: 15), () {
      if (mounted && !_loaded) _scheduleRetry();
    });
  }

  void _scheduleRetry() {
    _watchdog?.cancel();
    if (_timer != null || _failed) return;
    if (_retry >= 3) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && !_failed) setState(() => _failed = true);
      });
      return;
    }
    const delays = [1200, 3000, 7000];
    _timer = Timer(Duration(milliseconds: delays[_retry.clamp(0, 2)]), () {
      _timer = null;
      if (!mounted) return;
      _loaded = false;
      setState(() => _retry++);
      _armWatchdog();
    });
  }

  void _manualRetry() {
    _timer?.cancel();
    _watchdog?.cancel();
    _timer = null;
    _loaded = false;
    setState(() {
      _retry = 0;
      _failed = false;
    });
    _armWatchdog();
  }

  Widget _skeleton({bool retrying = false}) {
    return Container(
      color: Theme.of(context).colorScheme.surfaceContainerHighest,
      alignment: Alignment.center,
      child: retrying
          ? Text('正在重连 ${_retry + 1}/3',
              style: const TextStyle(fontSize: 10.5, color: Colors.grey))
          : Icon(Icons.image_outlined, size: 26, color: Colors.black.withValues(alpha: 0.12)),
    );
  }

  Widget _failure(String text) {
    final canRetry = _baseUrl.isNotEmpty;
    return Container(
      color: Theme.of(context).colorScheme.surfaceContainerHighest,
      alignment: Alignment.center,
      padding: const EdgeInsets.all(6),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          const Icon(Icons.broken_image_outlined, size: 22, color: Colors.black26),
          const SizedBox(height: 3),
          Text(text,
              style: const TextStyle(fontSize: 10, color: Colors.grey),
              textAlign: TextAlign.center),
          if (canRetry)
            TextButton(
              onPressed: _manualRetry,
              style: TextButton.styleFrom(
                minimumSize: const Size(0, 26),
                padding: const EdgeInsets.symmetric(horizontal: 6),
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
              child: const Text('重新加载', style: TextStyle(fontSize: 10.5)),
            ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final base = _baseUrl;
    if (base.isEmpty) return _failure('暂无可用缩略图');
    final url = _retry == 0
        ? base
        : '$base${base.contains('?') ? '&' : '?'}_retry=$_retry';
    return CachedNetworkImage(
      key: ValueKey('$base|$_retry'),
      imageUrl: url,
      fit: BoxFit.cover,
      memCacheWidth: (widget.width * 2).clamp(200, 900).toInt(),
      fadeInDuration: const Duration(milliseconds: 160),
      placeholder: (_, _) => _skeleton(),
      imageBuilder: (context, imageProvider) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          _loaded = true;
          _watchdog?.cancel();
          _timer?.cancel();
          _timer = null;
        });
        return Image(image: imageProvider, fit: BoxFit.cover, width: double.infinity, height: double.infinity);
      },
      errorWidget: (_, _, _) {
        _loaded = false;
        _watchdog?.cancel();
        if (_failed || _retry >= 3) return _failure('作品暂时无法加载');
        _scheduleRetry();
        return _skeleton(retrying: true);
      },
    );
  }
}

class _SelectionBar extends StatelessWidget {
  const _SelectionBar({
    required this.count,
    required this.busy,
    required this.onClear,
    required this.onSelectAll,
    required this.onCopy,
    required this.onMove,
    required this.onTrash,
  });

  final int count;
  final bool busy;
  final VoidCallback onClear;
  final VoidCallback onSelectAll;
  final VoidCallback? onCopy;
  final VoidCallback? onMove;
  final VoidCallback? onTrash;

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.fromLTRB(12, 4, 12, 4),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      decoration: BoxDecoration(
        color: Theme.of(context).colorScheme.primaryContainer,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        children: [
          Text('已选 $count 张', style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 12.5)),
          const Spacer(),
          if (busy)
            const Padding(
              padding: EdgeInsets.only(right: 8),
              child: SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)),
            ),
          IconButton(onPressed: onSelectAll, tooltip: '全选筛选结果', icon: const Icon(Icons.done_all_rounded, size: 19)),
          IconButton(onPressed: onCopy, tooltip: '复制链接', icon: const Icon(Icons.link_rounded, size: 19)),
          IconButton(onPressed: onMove, tooltip: '移动分类', icon: const Icon(Icons.drive_file_move_outline, size: 19)),
          IconButton(onPressed: onTrash, tooltip: '移入回收站', icon: const Icon(Icons.delete_outline_rounded, size: 19)),
          IconButton(onPressed: onClear, tooltip: '取消选择', icon: const Icon(Icons.close_rounded, size: 19)),
        ],
      ),
    );
  }
}
