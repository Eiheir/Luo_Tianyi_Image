import 'dart:async';
import 'dart:math';

import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../core/format.dart';
import '../core/image_cache_manager.dart';
import '../core/paths.dart';
import '../core/settings.dart';
import '../data/favorites_store.dart';
import '../data/manage_service.dart';
import '../data/manifest.dart';
import '../data/recent_store.dart';
import '../providers.dart';
import 'arrange_page.dart';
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
  static const _pCategory = 'lty.filter.category';
  static const _pTheme = 'lty.filter.theme';
  static const _pFormat = 'lty.filter.format';
  static const _pMinSize = 'lty.filter.minSize';
  static const _pMinWidth = 'lty.filter.minWidth';
  static const _pSort = 'lty.filter.sort';
  static const _pColumns = 'lty.grid.columns';

  final _searchCtrl = TextEditingController();
  final _gridCtrl = ScrollController();
  String _sort = 'numAsc';
  int _gridColumns = 3;
  bool _selectionMode = false;
  bool _favoritesOnly = false;
  final Set<String> _selected = {};
  bool _busy = false;
  bool _autoRefreshing = false;
  DateTime? _lastStaleRefresh;

  @override
  void initState() {
    super.initState();
    _restorePrefs();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _scheduleStaleRefresh();
    });
  }

  void _scheduleStaleRefresh() {
    if (!mounted || _autoRefreshing) return;
    final manifest = ref.read(libraryProvider).valueOrNull;
    if (manifest == null || !manifest.stale) return;
    final now = DateTime.now();
    if (_lastStaleRefresh != null &&
        now.difference(_lastStaleRefresh!) < const Duration(seconds: 30)) {
      return;
    }
    _lastStaleRefresh = now;
    _autoRefreshing = true;
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      if (!mounted) {
        _autoRefreshing = false;
        return;
      }
      await ref.read(libraryProvider.notifier).refresh(silent: true);
      _autoRefreshing = false;
    });
  }

  @override
  void dispose() {
    _searchCtrl.dispose();
    _gridCtrl.dispose();
    super.dispose();
  }

  Future<void> _restorePrefs() async {
    final prefs = await SharedPreferences.getInstance();
    if (!mounted) return;
    final filter = LibraryFilter(
      category: prefs.getString(_pCategory) ?? 'all',
      theme: prefs.getString(_pTheme) ?? '',
      format: prefs.getString(_pFormat) ?? '',
      minSize: prefs.getInt(_pMinSize) ?? 0,
      minWidth: prefs.getInt(_pMinWidth) ?? 0,
    );
    ref.read(libraryFilterProvider.notifier).state = filter;
    var sort = prefs.getString(_pSort) ?? 'numAsc';
    sort = switch (sort) {
      'num' => 'numAsc',
      'size' => 'sizeDesc',
      'name' => 'numAsc',
      'nameAsc' => 'numAsc',
      'nameDesc' => 'numAsc',
      _ => sort,
    };
    setState(() {
      _sort = sort;
      _gridColumns = (prefs.getInt(_pColumns) ?? 3).clamp(2, 4);
    });
  }

  Future<void> _persistFilter(LibraryFilter filter) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_pCategory, filter.category);
    await prefs.setString(_pTheme, filter.theme);
    await prefs.setString(_pFormat, filter.format);
    await prefs.setInt(_pMinSize, filter.minSize);
    await prefs.setInt(_pMinWidth, filter.minWidth);
  }

  void _scrollToTop() {
    if (_gridCtrl.hasClients) _gridCtrl.jumpTo(0);
  }

  void _setFilter(LibraryFilter next) {
    ref.read(libraryFilterProvider.notifier).state = next;
    setState(() => _selected.clear());
    _scrollToTop();
  }

  void _setSort(String next) {
    setState(() => _sort = next);
    _scrollToTop();
    unawaited(SharedPreferences.getInstance()
        .then((prefs) => prefs.setString(_pSort, next)));
  }

  void _setGridColumns(int columns) {
    setState(() => _gridColumns = columns.clamp(2, 4));
    _scrollToTop();
    unawaited(SharedPreferences.getInstance()
        .then((prefs) => prefs.setInt(_pColumns, columns.clamp(2, 4))));
  }

  static const _sortShort = {
    'numAsc': '序号 ↑',
    'numDesc': '序号 ↓',
    'sizeDesc': '体积 ↓',
    'sizeAsc': '体积 ↑',
    'pixelsDesc': '分辨率 ↓',
    'pixelsAsc': '分辨率 ↑',
    'format': '格式',
  };

  Future<void> _showSortSheet() async {
    const options = <(String, String, String)>[
      ('numAsc', '序号升序', '按分类 / 目录 / 编号从小到大'),
      ('numDesc', '序号降序', '按分类 / 目录 / 编号从大到小'),
      ('sizeDesc', '体积降序', '大文件优先'),
      ('sizeAsc', '体积升序', '小文件优先'),
      ('pixelsDesc', '分辨率降序', '像素面积大的优先'),
      ('pixelsAsc', '分辨率升序', '像素面积小的优先'),
      ('format', '按格式分组', 'JPG / PNG / WebP 等格式分组'),
    ];
    final selected = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (context) => SafeArea(
        child: ListView(
          shrinkWrap: true,
          padding: const EdgeInsets.only(bottom: 10),
          children: [
            const Padding(
              padding: EdgeInsets.fromLTRB(18, 0, 18, 8),
              child: Text('排序方式',
                  style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
            ),
            for (final (value, title, subtitle) in options)
              ListTile(
                title: Text(title),
                subtitle: Text(subtitle,
                    style: const TextStyle(fontSize: 11.5, color: Colors.grey)),
                trailing: _sort == value
                    ? Icon(Icons.check_rounded,
                        color: Theme.of(context).colorScheme.primary)
                    : null,
                onTap: () => Navigator.pop(context, value),
              ),
          ],
        ),
      ),
    );
    if (selected != null && mounted) _setSort(selected);
  }

  Future<void> _showAdvancedFilters(LibraryFilter filter) async {
    var minSize = filter.minSize;
    var minWidth = filter.minWidth;
    final result = await showModalBottomSheet<LibraryFilter>(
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
                const Text('筛选',
                    style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
                const SizedBox(height: 14),
                const Text('最小体积', style: TextStyle(fontSize: 12, color: Colors.grey)),
                const SizedBox(height: 6),
                Wrap(
                  spacing: 6,
                  children: [
                    for (final (label, value) in const [
                      ('全部', 0),
                      ('≥ 1 MB', 1024 * 1024),
                      ('≥ 5 MB', 5 * 1024 * 1024),
                      ('≥ 10 MB', 10 * 1024 * 1024),
                    ])
                      ChoiceChip(
                        label: Text(label),
                        selected: minSize == value,
                        onSelected: (_) => setSheet(() => minSize = value),
                      ),
                  ],
                ),
                const SizedBox(height: 14),
                const Text('最小宽度', style: TextStyle(fontSize: 12, color: Colors.grey)),
                const SizedBox(height: 6),
                Wrap(
                  spacing: 6,
                  children: [
                    for (final (label, value) in const [
                      ('全部', 0),
                      ('≥ 1920 px', 1920),
                      ('≥ 2560 px', 2560),
                      ('≥ 3840 px', 3840),
                    ])
                      ChoiceChip(
                        label: Text(label),
                        selected: minWidth == value,
                        onSelected: (_) => setSheet(() => minWidth = value),
                      ),
                  ],
                ),
                const SizedBox(height: 16),
                Row(
                  children: [
                    TextButton(
                      onPressed: () => setSheet(() {
                        minSize = 0;
                        minWidth = 0;
                      }),
                      child: const Text('重置'),
                    ),
                    const Spacer(),
                    FilledButton(
                      onPressed: () => Navigator.pop(
                        context,
                        filter.copyWith(minSize: minSize, minWidth: minWidth),
                      ),
                      child: const Text('应用'),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
    if (result != null && mounted) _setFilter(result);
  }

  static const _order = {
    'heng': 0,
    'shu': 1,
    'avatar': 2,
    'emoticon': 3,
    'temporary': 4,
    'other': 5,
  };

  // 排序/规整会调用上万次，正则必须是静态实例；
  // 旧写法在比较函数里 new RegExp，每次比较都重新编译，1600+ 张时排序一次可能上百毫秒。
  static final RegExp _digitPattern = RegExp(r'\d+');

  int _numOf(String name) {
    final m = _digitPattern.firstMatch(name);
    return m == null ? 1 << 30 : (int.tryParse(m.group(0)!) ?? 1 << 30);
  }

  int _compareDefault(RemoteImage a, RemoteImage b) {
    final ca = _order[a.category] ?? 9;
    final cb = _order[b.category] ?? 9;
    if (ca != cb) return ca.compareTo(cb);
    final da = a.dir.compareTo(b.dir);
    if (da != 0) return da;
    final na = _numOf(a.name);
    final nb = _numOf(b.name);
    if (na != nb) return na.compareTo(nb);
    return a.name.compareTo(b.name);
  }

  List<RemoteImage> _filtered(
    List<RemoteImage> all,
    LibraryFilter filter,
    Set<String> favorites,
  ) {
    final kw = _searchCtrl.text.trim().toLowerCase();
    final list = all.where((i) {
      if (filter.category != 'all' && i.category != filter.category) return false;
      if (filter.category == 'emoticon' &&
          filter.theme.isNotEmpty &&
          (i.theme.isEmpty ? '默认' : i.theme) != filter.theme) {
        return false;
      }
      if (filter.format.isNotEmpty && i.format != filter.format) return false;
      if (filter.minSize > 0 && i.size < filter.minSize) return false;
      if (filter.minWidth > 0 && i.width < filter.minWidth) return false;
      if (_favoritesOnly && !favorites.contains(i.localKey)) return false;
      if (kw.isEmpty) return true;
      return i.rel.toLowerCase().contains(kw) || i.name.toLowerCase().contains(kw);
    }).toList();
    switch (_sort) {
      case 'sizeDesc':
        list.sort((a, b) => b.size.compareTo(a.size));
        break;
      case 'sizeAsc':
        list.sort((a, b) => a.size.compareTo(b.size));
        break;
      case 'pixelsDesc':
        list.sort((a, b) => (b.width * b.height).compareTo(a.width * a.height));
        break;
      case 'pixelsAsc':
        list.sort((a, b) => (a.width * a.height).compareTo(b.width * b.height));
        break;
      case 'format':
        list.sort((a, b) {
          final f = a.format.compareTo(b.format);
          return f != 0 ? f : _compareDefault(a, b);
        });
        break;
      case 'numDesc':
        list.sort(_compareDefault);
        return list.reversed.toList();
      default:
        list.sort(_compareDefault);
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

  // ---------- 派生数据缓存 ----------
  // build 里每次都会对 1600+ 张图做过滤/排序/统计；选择模式下每点一张卡片就会 setState 一次，
  // 旧写法每次都要重新过滤 + 排序（比较函数里还会新建 RegExp）+ 统计，点选时明显掉帧。
  // 这里按「输入有没有变」缓存派生结果：输入没变就直接复用上一次的 list/map。
  List<RemoteImage>? _memoSource;
  List<RemoteImage>? _memoFiltered;
  LibraryFilter? _memoFilter;
  String? _memoSort;
  String? _memoQuery;
  bool? _memoFavOnly;
  Set<String>? _memoFavorites;
  List<RemoteImage>? _memoStatsSource;
  Map<String, int>? _memoCounts;
  Map<String, int>? _memoThemeCounts;
  List<String>? _memoFormats;

  bool _sameFilter(LibraryFilter a, LibraryFilter b) =>
      a.category == b.category &&
      a.theme == b.theme &&
      a.format == b.format &&
      a.minSize == b.minSize &&
      a.minWidth == b.minWidth;

  /// 带缓存的筛选 + 排序结果
  List<RemoteImage> _filteredMemo(
    List<RemoteImage> all,
    LibraryFilter filter,
    Set<String> favorites,
  ) {
    final query = _searchCtrl.text.trim().toLowerCase();
    final hit = _memoFiltered != null &&
        identical(all, _memoSource) &&
        _memoFilter != null &&
        _sameFilter(filter, _memoFilter!) &&
        _memoSort == _sort &&
        _memoQuery == query &&
        _memoFavOnly == _favoritesOnly &&
        identical(favorites, _memoFavorites);
    if (hit) return _memoFiltered!;
    final list = _filtered(all, filter, favorites);
    _memoSource = all;
    _memoFiltered = list;
    _memoFilter = filter;
    _memoSort = _sort;
    _memoQuery = query;
    _memoFavOnly = _favoritesOnly;
    _memoFavorites = favorites;
    return list;
  }

  /// 带缓存的分类计数 / 主题计数 / 格式列表（只依赖图库原始列表）
  void _ensureStats(List<RemoteImage> all) {
    if (identical(all, _memoStatsSource) && _memoCounts != null) return;
    _memoStatsSource = all;
    _memoCounts = _counts(all);
    _memoThemeCounts = _themeCounts(all);
    _memoFormats = all
        .map((i) => i.format)
        .where((f) => f.isNotEmpty)
        .toSet()
        .toList()
      ..sort();
  }

  List<RemoteImage> get _selectedImages {
    final all = ref.read(libraryImagesProvider);
    return all.where((i) => _selected.contains(i.rel)).toList();
  }

  Future<void> _refresh() async {
    await ref.read(libraryProvider.notifier).refresh(force: true);
    final manifest = ref.read(libraryProvider).valueOrNull;
    if (manifest?.stale == true && mounted) {
      _toast('刷新失败，仍在显示离线缓存');
    }
  }

  void _toast(String text) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  void _clearFilters() {
    _searchCtrl.clear();
    ref.read(libraryFilterProvider.notifier).state = const LibraryFilter();
    setState(() {
      _selected.clear();
      _favoritesOnly = false;
    });
    _scrollToTop();
  }

  String? _currentDir(LibraryFilter filter) {
    switch (filter.category) {
      case 'heng':
      case 'shu':
      case 'avatar':
      case 'temporary':
        return dirForCategory(filter.category);
      case 'emoticon':
        if (filter.theme.isNotEmpty) {
          return dirForCategory('emoticon', theme: filter.theme);
        }
        return null;
      default:
        return null;
    }
  }

  void _openRandom(List<RemoteImage> list) {
    if (list.isEmpty) {
      _toast('当前筛选没有图片');
      return;
    }
    final shuffled = List<RemoteImage>.of(list)..shuffle(Random());
    Navigator.of(context).push(MaterialPageRoute(
      builder: (_) => ViewerPage(images: shuffled, initialIndex: 0),
    ));
  }

  void _showRecent(List<RemoteImage> all) {
    final entries = ref.read(recentProvider).valueOrNull ?? const <RecentEntry>[];
    if (entries.isEmpty) {
      _toast('还没有浏览记录');
      return;
    }
    final settings = ref.read(settingsProvider).valueOrNull;
    if (settings == null) return;
    final byKey = <String, RemoteImage>{
      for (final i in all) i.localKey: i,
    };
    final hasMatch = entries.any((e) =>
        byKey.containsKey(e.key) || byKey.containsKey('rel:${e.rel}'));
    if (!hasMatch) {
      _toast('最近浏览的图片已不在图库');
      return;
    }
    // 用独立页面而不是底部弹窗：弹窗路由是 PopupRoute，而 Hero 只在 PageRoute 之间生效，
    // 改成页面后最近浏览列表的缩略图也能和灯箱走同一套 Hero 过渡。
    Navigator.of(context).push(MaterialPageRoute(
      builder: (_) => _RecentPage(all: all, settings: settings),
    ));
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
          hash: old.hash,
          pending: true,
          pendingFromRel: old.rel,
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
    final filter = ref.watch(libraryFilterProvider);
    final favorites =
        ref.watch(favoritesProvider).valueOrNull ?? const <String>{};
    ref.listen<LibraryFilter>(libraryFilterProvider, (_, next) {
      unawaited(_persistFilter(next));
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _scrollToTop();
      });
    });
    ref.listen<AsyncValue<RemoteManifest>>(libraryProvider, (_, next) {
      final manifest = next.valueOrNull;
      if (manifest != null && manifest.stale) _scheduleStaleRefresh();
    });
    final filtered = _filteredMemo(all, filter, favorites);
    _ensureStats(all);
    final counts = _memoCounts!;
    final formats = _memoFormats!;
    final hasFilter =
        _searchCtrl.text.trim().isNotEmpty || filter.isActive || _favoritesOnly;
    // 竖屏严格按用户设置的 2/3/4 列；横屏 / 平板（宽度 ≥ 600dp）按可用宽度自动加列，
    // 否则固定 2~4 列会把每格拉得过大，横屏时一行只能看到两三张。
    final screenWidth = MediaQuery.sizeOf(context).width;
    final baseCross = _gridColumns.clamp(2, 4);
    final cross = screenWidth >= 600
        ? (screenWidth / 120).floor().clamp(baseCross, 8).toInt()
        : baseCross;
    final active = ref.watch(tabIndexProvider) == 0;
    final selecting = _selectionMode || _selected.isNotEmpty;

    return PopScope(
      canPop: !active || !selecting,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && active && selecting) _clearSelection();
      },
      child: Scaffold(
      appBar: AppBar(
        title: _selectionMode || _selected.isNotEmpty
            ? Text('已选 ${_selected.length}')
            : Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text('洛佬の美图'),
                  Text(
                    libAsync.valueOrNull == null
                        ? '远程图库'
                        : '远程 · ${all.length} 张'
                            '${libAsync.valueOrNull!.stale ? ' · 离线缓存' : ''}'
                            '${libAsync.valueOrNull!.source == 'optimistic' ? ' · 待清单同步' : ''}',
                    style: const TextStyle(
                        fontSize: 11, fontWeight: FontWeight.w400, color: Colors.grey),
                  ),
                ],
              ),
        actions: _selectionMode || _selected.isNotEmpty
            ? [
                IconButton(
                  tooltip: '全选当前筛选',
                  onPressed: filtered.isEmpty
                      ? null
                      : () => setState(() {
                            _selectionMode = true;
                            _selected.addAll(filtered.map((e) => e.rel));
                          }),
                  icon: const Icon(Icons.select_all_rounded),
                ),
                IconButton(
                  tooltip: '退出选择',
                  onPressed: _clearSelection,
                  icon: const Icon(Icons.close_rounded),
                ),
              ]
            : [
                IconButton(
                  tooltip: '选择模式',
                  onPressed: () => setState(() => _selectionMode = true),
                  icon: const Icon(Icons.check_box_outlined),
                ),
                IconButton(
                  tooltip: _favoritesOnly ? '显示全部' : '只看收藏',
                  onPressed: () {
                    setState(() => _favoritesOnly = !_favoritesOnly);
                    _scrollToTop();
                  },
                  icon: Badge(
                    isLabelVisible: favorites.isNotEmpty,
                    label: Text('${favorites.length}'),
                    child: Icon(
                      _favoritesOnly
                          ? Icons.favorite_rounded
                          : Icons.favorite_border_rounded,
                    ),
                  ),
                ),
                PopupMenuButton<String>(
                  tooltip: '更多',
                  onSelected: (v) {
                    switch (v) {
                      case 'dedup':
                        if (all.isNotEmpty) {
                          Navigator.of(context).push(MaterialPageRoute(
                            builder: (_) => DedupPage(images: all),
                          ));
                        }
                        break;
                      case 'trash':
                        if (settings != null) {
                          Navigator.of(context).push(MaterialPageRoute(
                            builder: (_) => const TrashPage(),
                          ));
                        }
                        break;
                      case 'recent':
                        _showRecent(all);
                        break;
                      case 'random':
                        _openRandom(filtered);
                        break;
                      case 'renumber':
                        Navigator.of(context).push(MaterialPageRoute(
                          builder: (_) => ArrangePage.renumber(
                            currentDir: _currentDir(filter),
                          ),
                        ));
                        break;
                      case 'reorder':
                        Navigator.of(context).push(MaterialPageRoute(
                          builder: (_) => ArrangePage.reorder(
                            dirRel: _currentDir(filter),
                          ),
                        ));
                        break;
                    }
                  },
                  itemBuilder: (context) => const [
                    PopupMenuItem(value: 'recent', child: Text('最近浏览')),
                    PopupMenuItem(value: 'random', child: Text('随机看看')),
                    PopupMenuDivider(),
                    PopupMenuItem(value: 'renumber', child: Text('编号规整')),
                    PopupMenuItem(value: 'reorder', child: Text('手动排序')),
                    PopupMenuDivider(),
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
                        onPressed: () {
                          _searchCtrl.clear();
                          setState(() => _selected.clear());
                          _scrollToTop();
                        },
                        icon: const Icon(Icons.close_rounded, size: 18),
                      ),
              ),
              onChanged: (_) {
                setState(() => _selected.clear());
                _scrollToTop();
              },
            ),
          ),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.fromLTRB(14, 8, 14, 0),
            child: Row(
              children: [
                for (final c in [
                  'all',
                  'heng',
                  'shu',
                  'avatar',
                  'emoticon',
                  'temporary',
                  'other'
                ])
                  if (c == 'all' || (counts[c] ?? 0) > 0)
                    Padding(
                      padding: const EdgeInsets.only(right: 6),
                      child: ChoiceChip(
                        label: Text('${kCategoryNames[c]} ${counts[c] ?? 0}'),
                        selected: filter.category == c,
                        onSelected: (_) => _setFilter(filter.copyWith(category: c, theme: '')),
                      ),
                    ),
              ],
            ),
          ),
          if (filter.category == 'emoticon')
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.fromLTRB(22, 4, 14, 0),
              child: Row(
                children: [
                  Padding(
                    padding: const EdgeInsets.only(right: 6),
                    child: ChoiceChip(
                      label: Text('全部主题 ${counts['emoticon'] ?? 0}'),
                      selected: filter.theme.isEmpty,
                      onSelected: (_) => _setFilter(filter.copyWith(theme: '')),
                    ),
                  ),
                  for (final e in (_memoThemeCounts!.entries.toList()
                    ..sort((a, b) => b.value.compareTo(a.value))))
                    Padding(
                      padding: const EdgeInsets.only(right: 6),
                      child: ChoiceChip(
                        label: Text('${e.key} ${e.value}'),
                        selected: filter.theme == e.key,
                        onSelected: (_) => _setFilter(filter.copyWith(theme: e.key)),
                      ),
                    ),
                ],
              ),
            ),
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 6, 14, 4),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    '${filtered.length} 张'
                    '${filter.category == 'emoticon' && filter.theme.isNotEmpty ? ' · ${filter.theme}' : ''}'
                    '${filter.format.isNotEmpty ? ' · ${formatShort(filter.format)}' : ''}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 12.5, color: Colors.grey),
                  ),
                ),
                if (hasFilter)
                  IconButton(
                    tooltip: '清除筛选',
                    visualDensity: VisualDensity.compact,
                    onPressed: _clearFilters,
                    icon: const Icon(Icons.filter_alt_off_rounded, size: 18),
                  ),
                PopupMenuButton<int>(
                  tooltip: '每行图片数',
                  icon: const Icon(Icons.grid_view_rounded, size: 18),
                  onSelected: _setGridColumns,
                  itemBuilder: (context) => [
                    for (final n in const [2, 3, 4])
                      PopupMenuItem(
                        value: n,
                        child: Row(
                          children: [
                            Text('每行 $n 张'),
                            const Spacer(),
                            if (_gridColumns == n)
                              const Icon(Icons.check_rounded, size: 16),
                          ],
                        ),
                      ),
                  ],
                ),
                PopupMenuButton<String>(
                  tooltip: '格式筛选',
                  icon: Badge(
                    isLabelVisible: filter.format.isNotEmpty,
                    child: const Icon(Icons.filter_alt_outlined, size: 18),
                  ),
                  onSelected: (v) => _setFilter(filter.copyWith(format: v)),
                  itemBuilder: (context) => [
                    const PopupMenuItem(value: '', child: Text('全部格式')),
                    for (final f in formats)
                      PopupMenuItem(value: f, child: Text(formatShort(f))),
                  ],
                ),
                IconButton(
                  tooltip: '体积 / 宽度筛选',
                  visualDensity: VisualDensity.compact,
                  onPressed: () => _showAdvancedFilters(filter),
                  icon: Badge(
                    isLabelVisible: filter.minSize > 0 || filter.minWidth > 0,
                    child: const Icon(Icons.tune_rounded, size: 18),
                  ),
                ),
                TextButton.icon(
                  onPressed: _showSortSheet,
                  icon: const Icon(Icons.swap_vert_rounded, size: 17),
                  label: Text(_sortShort[_sort] ?? '排序'),
                  style: TextButton.styleFrom(
                    visualDensity: VisualDensity.compact,
                    padding: const EdgeInsets.symmetric(horizontal: 6),
                    minimumSize: const Size(0, 36),
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    textStyle: const TextStyle(fontSize: 12.5),
                  ),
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
      ),
    );
  }

  Widget _buildBody(AsyncValue<RemoteManifest> libAsync, AppSettings? settings,
      List<RemoteImage> filtered, int cross) {
    if (libAsync.isLoading && !libAsync.hasValue) {
      return const Center(child: CircularProgressIndicator());
    }
    if (libAsync.hasError && !libAsync.hasValue) {
      return RefreshIndicator(
        onRefresh: _refresh,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(24, 80, 24, 24),
          children: [
            const Icon(Icons.cloud_off_rounded, size: 46, color: Colors.orange),
            const SizedBox(height: 12),
            const Center(child: Text('远程清单加载失败')),
            const SizedBox(height: 6),
            Text('${libAsync.error}',
                textAlign: TextAlign.center,
                style: const TextStyle(fontSize: 12, color: Colors.grey)),
            const SizedBox(height: 15),
            Center(child: FilledButton(onPressed: _refresh, child: const Text('重试'))),
          ],
        ),
      );
    }
    if (filtered.isEmpty) {
      final filter = ref.watch(libraryFilterProvider);
      final hasFilter =
        _searchCtrl.text.trim().isNotEmpty || filter.isActive || _favoritesOnly;
      return RefreshIndicator(
        onRefresh: _refresh,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(24, 100, 24, 24),
          children: [
            Icon(
              hasFilter ? Icons.search_off_rounded : Icons.photo_library_outlined,
              size: 44,
              color: Colors.grey,
            ),
            const SizedBox(height: 10),
            Center(
              child: Text(hasFilter ? '没有符合筛选的图片' : '图库还是空的',
                  style: const TextStyle(color: Colors.grey)),
            ),
            if (hasFilter) ...[
              const SizedBox(height: 8),
              Center(
                child: TextButton.icon(
                  onPressed: _clearFilters,
                  icon: const Icon(Icons.filter_alt_off_rounded, size: 18),
                  label: const Text('清除筛选'),
                ),
              ),
            ],
          ],
        ),
      );
    }
    if (settings == null) return const Center(child: CircularProgressIndicator());
    // 卡片在网格中的实际逻辑宽度：用于按物理像素解码缩略图（扣掉左右各 6dp 边距与列间距 5dp）
    final cellWidth = (MediaQuery.sizeOf(context).width - 12 - (cross - 1) * 5) / cross;
    return RefreshIndicator(
      onRefresh: _refresh,
      child: GridView.builder(
        controller: _gridCtrl,
        keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
        padding: const EdgeInsets.fromLTRB(6, 3, 6, 14),
        gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
          crossAxisCount: cross,
          mainAxisSpacing: 5,
          crossAxisSpacing: 5,
          childAspectRatio: cross >= 4 ? 0.78 : 0.74,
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
            compact: cross >= 4,
            thumbWidth: cellWidth,
            onTap: () {
              if (_selectionMode || _selected.isNotEmpty) {
                _toggleSelect(image.rel);
              } else {
                Navigator.of(context).push(MaterialPageRoute(
                  builder: (_) => ViewerPage(images: filtered, initialIndex: index),
                ));
              }
            },
            onLongPress: () {
              HapticFeedback.mediumImpact();
              _toggleSelect(image.rel);
            },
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
    required this.compact,
    required this.thumbWidth,
    required this.onTap,
    required this.onLongPress,
    required this.onCheck,
  });

  final RemoteImage image;
  final AppSettings settings;
  final bool selected;
  final bool selectionMode;
  final bool compact;

  /// 网格单元格的逻辑宽度，传给缩略图用于计算解码像素
  final double thumbWidth;
  final VoidCallback onTap;
  final VoidCallback onLongPress;
  final VoidCallback onCheck;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final meta = '${kCategoryNames[image.category] ?? image.category}'
        '${image.dimensions.isEmpty ? '' : '，${image.dimensions}'}'
        '，${fmtBytes(image.size)}';
    return Semantics(
      button: true,
      selected: selected,
      label: '${image.name}，$meta${selected ? '，已选中' : ''}',
      child: Material(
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
                    // 与灯箱共用 Hero tag：点开时缩略图平滑放大到灯箱位置
                    Hero(
                      tag: viewerHeroTagFor(image),
                      // 来回飞行都用缩略图：目标端的灯箱组件较重，不适合直接在 overlay 里重建
                      flightShuttleBuilder: (
                        flightContext,
                        animation,
                        direction,
                        fromContext,
                        toContext,
                      ) {
                        return Image(
                          image: CachedNetworkImageProvider(
                            image.thumbUrl(settings.cdnBase),
                            cacheManager: ltyImageCacheManager,
                          ),
                          fit: BoxFit.cover,
                        );
                      },
                      child: _GalleryThumb(
                        image: image,
                        settings: settings,
                        width: thumbWidth,
                      ),
                    ),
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
                    if (compact)
                      Positioned(
                        left: 0,
                        right: 0,
                        bottom: 0,
                        child: Container(
                          padding: const EdgeInsets.fromLTRB(4, 10, 4, 3),
                          decoration: const BoxDecoration(
                            gradient: LinearGradient(
                              begin: Alignment.topCenter,
                              end: Alignment.bottomCenter,
                              colors: [Colors.transparent, Colors.black54],
                            ),
                          ),
                          child: Text(
                            image.name,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              color: Colors.white,
                              fontSize: 9.5,
                              fontWeight: FontWeight.w500,
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              if (!compact)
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
    if (thumb.isNotEmpty) return widget.image.thumbUrl(widget.settings.cdnBase);
    if (widget.image.size > 0 && widget.image.size <= 512 * 1024) {
      return widget.image.originalUrl(widget.settings.cdnBase);
    }
    return '';
  }

  @override
  void didUpdateWidget(covariant _GalleryThumb oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.image.rel != widget.image.rel) {
      _timer?.cancel();
      _watchdog?.cancel();
      _timer = null;
      _watchdog = null;
      _retry = 0;
      _failed = false;
      _loaded = false;
      // 这里不再主动挂看门狗：新图片真正进入加载（placeholder 出现）时才需要计时
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    _watchdog?.cancel();
    super.dispose();
  }

  /// 看门狗只在「确实在等图」时启动（由 placeholder 触发）。
  /// 旧实现是每个卡片一创建就挂一个 15 秒 Timer，一屏十几张、滑动几屏就积压几百个计时器，
  /// 弱网下还会连锁触发 setState 重试，造成滚动掉帧。
  void _armWatchdog() {
    if (_watchdog != null || _failed || _loaded) return;
    if (_baseUrl.isEmpty) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _loaded || _failed) return;
      _watchdog ??= Timer(const Duration(seconds: 15), () {
        _watchdog = null;
        if (mounted && !_loaded) _scheduleRetry();
      });
    });
  }

  void _scheduleRetry() {
    _watchdog?.cancel();
    _watchdog = null;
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
      // 新的 URL 会重新进入 placeholder，由 placeholder 再挂看门狗，这里不重复挂
    });
  }

  void _manualRetry() {
    _timer?.cancel();
    _watchdog?.cancel();
    _timer = null;
    _watchdog = null;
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
    // 按卡片实际物理宽度解码：原来固定按 360dp×2 = 720 px 解码，
    // 3 列手机上每格只有约 350 px 宽，等于每张缩略图多占 4 倍位图内存、解码也慢一截。
    final dpr = MediaQuery.devicePixelRatioOf(context);
    final cacheWidth = (widget.width * dpr).round().clamp(120, 1080);
    return CachedNetworkImage(
      key: ValueKey('$base|$_retry'),
      imageUrl: url,
      cacheManager: ltyImageCacheManager,
      fit: BoxFit.cover,
      memCacheWidth: cacheWidth,
      fadeInDuration: const Duration(milliseconds: 160),
      placeholder: (_, _) {
        // 真正在等图时才挂 15 秒看门狗（内部用 post-frame，不会在 build 里产生副作用）
        _armWatchdog();
        return _skeleton();
      },
      imageBuilder: (context, imageProvider) {
        if (!_loaded) {
          WidgetsBinding.instance.addPostFrameCallback((_) {
            _loaded = true;
            _watchdog?.cancel();
            _watchdog = null;
            _timer?.cancel();
            _timer = null;
          });
        }
        return Image(image: imageProvider, fit: BoxFit.cover, width: double.infinity, height: double.infinity);
      },
      errorWidget: (_, _, _) {
        _loaded = false;
        _watchdog?.cancel();
        _watchdog = null;
        if (_failed || _retry >= 3) return _failure('作品暂时无法加载');
        // 不在 build 期间直接起计时器，推迟到帧后，避免 build 阶段反复调度
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) _scheduleRetry();
        });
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
    // 小屏（320dp 机型）或一次选中上千张时，「已选 N 张 + 5 个图标按钮」会挤爆一行，
    // 所以文字用 Expanded 允许省略，按钮改为 36 的紧凑尺寸，避免 Row 溢出黄黑条。
    return Container(
      margin: const EdgeInsets.fromLTRB(12, 4, 12, 4),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      decoration: BoxDecoration(
        color: Theme.of(context).colorScheme.primaryContainer,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        children: [
          Expanded(
            child: Text(
              '已选 $count 张',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 12.5),
            ),
          ),
          if (busy)
            const Padding(
              padding: EdgeInsets.only(right: 4),
              child: SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)),
            ),
          _barButton(Icons.done_all_rounded, '全选筛选结果', onSelectAll),
          _barButton(Icons.link_rounded, '复制链接', onCopy),
          _barButton(Icons.drive_file_move_outline, '移动分类', onMove),
          _barButton(Icons.delete_outline_rounded, '移入回收站', onTrash),
          _barButton(Icons.close_rounded, '取消选择', onClear),
        ],
      ),
    );
  }

  /// 紧凑图标按钮：36dp 命中区，5 个按钮合计 180dp，窄屏下也能和文字共存
  Widget _barButton(IconData icon, String tooltip, VoidCallback? onPressed) {
    return IconButton(
      onPressed: onPressed,
      tooltip: tooltip,
      icon: Icon(icon),
      iconSize: 19,
      padding: EdgeInsets.zero,
      visualDensity: VisualDensity.compact,
      constraints: const BoxConstraints.tightFor(width: 36, height: 36),
    );
  }
}

/// 最近浏览列表页。
/// 用独立页面（PageRoute）而不是底部弹窗：Hero 只支持 PageRoute 之间过渡，
/// 这样从最近浏览的缩略图点进灯箱时，也能和图库网格走同一套 Hero 动画。
class _RecentPage extends ConsumerWidget {
  const _RecentPage({required this.all, required this.settings});

  final List<RemoteImage> all;
  final AppSettings settings;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final entries = ref.watch(recentProvider).valueOrNull ?? const <RecentEntry>[];
    final byKey = <String, RemoteImage>{
      for (final i in all) i.localKey: i,
    };
    final images = <RemoteImage>[];
    final times = <DateTime>[];
    final seen = <String>{};
    for (final entry in entries) {
      final image = byKey[entry.key] ?? byKey['rel:${entry.rel}'];
      if (image == null) continue;
      // 同一条目可能同时命中 hash 键和旧版 rel 键，去重后避免同一张图出现两次；
      // 同时保证 Hero tag 在同一个列表里不重复（Hero 对重复 tag 会直接断言失败）
      if (!seen.add(image.rel)) continue;
      images.add(image);
      times.add(entry.viewedAt);
    }
    return Scaffold(
      appBar: AppBar(
        title: const Text('最近浏览'),
        actions: [
          if (images.isNotEmpty)
            TextButton(
              onPressed: () {
                ref.read(recentProvider.notifier).clear();
                Navigator.of(context).maybePop();
              },
              child: const Text('清空'),
            ),
        ],
      ),
      body: images.isEmpty
          ? const Center(
              child: Text('最近浏览的图片已不在图库',
                  style: TextStyle(color: Colors.grey)),
            )
          : ListView.builder(
              itemCount: images.length,
              itemBuilder: (context, index) {
                final image = images[index];
                return ListTile(
                  leading: Hero(
                    tag: viewerHeroTagFor(image),
                    // 飞行过程用缩略图，和灯箱 / 图库网格的 Hero 保持一致
                    flightShuttleBuilder: (
                      flightContext,
                      animation,
                      direction,
                      fromContext,
                      toContext,
                    ) {
                      return Image(
                        image: CachedNetworkImageProvider(
                          image.thumbUrl(settings.cdnBase),
                          cacheManager: ltyImageCacheManager,
                        ),
                        fit: BoxFit.cover,
                      );
                    },
                    child: ClipRRect(
                      borderRadius: BorderRadius.circular(6),
                      child: CachedNetworkImage(
                        imageUrl: image.thumbUrl(settings.cdnBase),
                        cacheManager: ltyImageCacheManager,
                        width: 46,
                        height: 46,
                        fit: BoxFit.cover,
                        errorWidget: (_, _, _) => Container(
                          width: 46,
                          height: 46,
                          color: Theme.of(context).colorScheme.surfaceContainerHighest,
                          child: const Icon(Icons.broken_image_outlined, size: 18),
                        ),
                      ),
                    ),
                  ),
                  title: Text(image.name,
                      maxLines: 1, overflow: TextOverflow.ellipsis),
                  subtitle: Text(
                    '${image.rel} · ${fmtRelative(times[index])}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 11),
                  ),
                  onTap: () {
                    Navigator.of(context).push(MaterialPageRoute(
                      builder: (_) => ViewerPage(
                        images: images,
                        initialIndex: index,
                      ),
                    ));
                  },
                );
              },
            ),
    );
  }
}
