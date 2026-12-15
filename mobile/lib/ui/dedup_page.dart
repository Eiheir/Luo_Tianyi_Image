import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/format.dart';
import '../core/image_cache_manager.dart';
import '../core/settings.dart';
import '../data/dedup_service.dart';
import '../data/fingerprint_store.dart';
import '../data/manage_service.dart';
import '../data/manifest.dart';
import '../providers.dart';
import 'viewer_page.dart';

class DedupPage extends ConsumerStatefulWidget {
  const DedupPage({super.key, required this.images});
  final List<RemoteImage> images;

  @override
  ConsumerState<DedupPage> createState() => _DedupPageState();
}

class _DedupPageState extends ConsumerState<DedupPage> {
  List<DupGroup> _groups = [];
  final Map<String, String> _keepers = {};
  bool _loading = false;
  bool _similar = false;
  bool _busy = false;
  bool _cancelRequested = false;
  String _label = '';
  int _done = 0;
  int _total = 0;
  bool _started = false;

  String _groupKey(DupGroup group) => group.images.first.rel;

  String _keepRel(DupGroup group) =>
      _keepers[_groupKey(group)] ?? bestOfGroup(group.images).rel;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _runExact();
    });
  }

  DedupService _service() {
    final settings = ref.read(settingsProvider).valueOrNull!;
    return DedupService(
      settings: settings,
      cdn: ref.read(cdnApiProvider),
      fingerprints: ref.read(fingerprintStoreProvider),
    );
  }

  void _runExact() {
    setState(() {
      _loading = true;
      _similar = false;
      _groups = [];
      _label = '按清单 hash 检测完全重复';
    });
    try {
      final groups = _service().exactGroups(widget.images);
      setState(() {
        _groups = groups;
        _loading = false;
        _started = true;
      });
    } catch (e) {
      setState(() => _loading = false);
      _toast('检测失败：$e');
    }
  }

  Future<void> _runSimilar() async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('扫描相似图片'),
        content: Text(
          '需要下载 ${widget.images.where((i) => i.thumb.isNotEmpty || i.large.isNotEmpty).length} 张 CDN 缩略图来计算指纹，'
          '首次可能较慢。不会保存到本地图库，仅临时使用。',
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('开始扫描')),
        ],
      ),
    );
    if (ok != true) return;
    setState(() {
      _loading = true;
      _similar = true;
      _cancelRequested = false;
      _groups = [];
      _done = 0;
      _total = widget.images.length;
      _label = '准备扫描…';
      _started = true;
    });
    try {
      final service = _service();
      final groups = await service.similarGroups(
        widget.images,
        isCancelled: () => _cancelRequested,
        onProgress: (p) {
          if (!mounted) return;
          setState(() {
            _done = p.done;
            _total = p.total == 0 ? 1 : p.total;
            _label = p.label;
          });
        },
      );
      if (!mounted) return;
      final cancelled = _cancelRequested;
      setState(() {
        _cancelRequested = false;
        _groups = groups;
        _loading = false;
        _label = cancelled ? '已取消' : '相似扫描完成';
      });
    } catch (e) {
      if (!mounted) return;
      setState(() => _loading = false);
      _toast('扫描失败：$e');
    }
  }

  Future<void> _deleteOthers(DupGroup group) async {
    if (_busy) return;
    final settings = ref.read(settingsProvider).valueOrNull;
    if (settings == null) return;
    final keep = group.images.firstWhere(
      (i) => i.rel == _keepRel(group),
      orElse: () => bestOfGroup(group.images),
    );
    final trash = group.images.where((i) => i.rel != keep.rel).toList();
    if (trash.isEmpty) return;
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('保留最佳图片'),
        content: Text('保留 ${keep.name}，其余 ${trash.length} 张移入远程回收站？'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('清理')),
        ],
      ),
    );
    if (ok != true) return;
    setState(() => _busy = true);
    try {
      final service = ManageService(
        settings: settings,
        github: ref.read(githubApiProvider),
      );
      final batch = await service.trashImages(trash);
      ref.read(libraryProvider.notifier).removeOptimistic(trash.map((e) => e.rel));
      if (!mounted) return;
      setState(() {
        _groups = _groups.where((g) => g != group).toList();
        _busy = false;
      });
      _toast('已移入远程回收站（批次 $batch）');
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      _toast('清理失败：$e');
    }
  }

  void _toast(String text) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  @override
  Widget build(BuildContext context) {
    final settings = ref.watch(settingsProvider).valueOrNull;
    final progress = _total == 0 ? null : _done / _total;
    return Scaffold(
      appBar: AppBar(
        title: const Text('查重扫描'),
        actions: [
          if (_loading && _similar)
            IconButton(
              tooltip: '取消扫描',
              onPressed: _cancelRequested
                  ? null
                  : () => setState(() => _cancelRequested = true),
              icon: const Icon(Icons.stop_circle_outlined),
            )
          else ...[
            IconButton(
              tooltip: '完全重复',
              onPressed: _loading ? null : _runExact,
              icon: const Icon(Icons.fingerprint_rounded),
            ),
            IconButton(
              tooltip: '相似图片',
              onPressed: _loading ? null : _runSimilar,
              icon: const Icon(Icons.blur_on_rounded),
            ),
          ],
        ],
      ),
      body: Column(
        children: [
          if (_loading) ...[
            LinearProgressIndicator(value: progress),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
              child: Row(
                children: [
                  Text(_label, style: const TextStyle(fontSize: 12)),
                  const Spacer(),
                  if (_total > 0) Text('$_done / $_total', style: const TextStyle(fontSize: 12, color: Colors.grey)),
                ],
              ),
            ),
          ],
          Expanded(
            child: !_started
                ? const Center(child: CircularProgressIndicator())
                : _groups.isEmpty
                    ? Center(
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(
                              _label == '已取消'
                                  ? Icons.cancel_outlined
                                  : Icons.task_alt_rounded,
                              size: 44,
                              color: _label == '已取消' ? Colors.grey : Colors.green,
                            ),
                            const SizedBox(height: 10),
                            Text(_loading
                                ? '扫描中…'
                                : _label == '已取消'
                                    ? '扫描已取消'
                                    : '没有发现${_similar ? '相似' : '完全重复'}图片'),
                          ],
                        ),
                      )
                    : ListView.builder(
                        padding: const EdgeInsets.all(12),
                        itemCount: _groups.length,
                        itemBuilder: (context, index) {
                          final group = _groups[index];
                          return _GroupCard(
                            group: group,
                            index: index,
                            settings: settings,
                            busy: _busy,
                            keepRel: _keepRel(group),
                            onKeep: (rel) => setState(() => _keepers[_groupKey(group)] = rel),
                            onDeleteOthers: () => _deleteOthers(group),
                          );
                        },
                      ),
          ),
        ],
      ),
    );
  }
}

class _GroupCard extends StatelessWidget {
  const _GroupCard({
    required this.group,
    required this.index,
    required this.settings,
    required this.busy,
    required this.keepRel,
    required this.onKeep,
    required this.onDeleteOthers,
  });

  final DupGroup group;
  final int index;
  final AppSettings? settings;
  final bool busy;
  final String keepRel;
  final ValueChanged<String> onKeep;
  final VoidCallback onDeleteOthers;

  @override
  Widget build(BuildContext context) {
    final keep = group.images.firstWhere(
      (i) => i.rel == keepRel,
      orElse: () => bestOfGroup(group.images),
    );
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.all(10),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Chip(
                  visualDensity: VisualDensity.compact,
                  label: Text(group.kind == 'exact' ? '完全重复' : '相似'),
                ),
                const SizedBox(width: 8),
                Text('第 ${index + 1} 组 · ${group.images.length} 张',
                    style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600)),
                const Spacer(),
                FilledButton.tonalIcon(
                  onPressed: busy ? null : onDeleteOthers,
                  icon: const Icon(Icons.auto_awesome_rounded, size: 16),
                  label: const Text('清理其余'),
                ),
              ],
            ),
            const SizedBox(height: 8),
            SizedBox(
              height: 120,
              child: ListView.separated(
                scrollDirection: Axis.horizontal,
                itemCount: group.images.length,
                separatorBuilder: (_, _) => const SizedBox(width: 8),
                itemBuilder: (context, i) {
                  final image = group.images[i];
                  final isBest = image.rel == keep.rel;
                  return GestureDetector(
                    onTap: () {
                      Navigator.of(context).push(MaterialPageRoute(
                        builder: (_) => ViewerPage(images: group.images, initialIndex: i),
                      ));
                    },
                    child: Container(
                      width: 112,
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(8),
                        border: Border.all(
                          color: isBest ? Colors.green : Colors.grey.withValues(alpha: 0.4),
                          width: isBest ? 2 : 1,
                        ),
                      ),
                      clipBehavior: Clip.antiAlias,
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Expanded(
                            child: Stack(
                              fit: StackFit.expand,
                              children: [
                                if (settings == null)
                                  const SizedBox()
                                else
                                  CachedNetworkImage(
                                    imageUrl: image.thumbUrl(settings!.cdnBase),
                                    cacheManager: ltyImageCacheManager,
                                    fit: BoxFit.cover,
                                    width: double.infinity,
                                    memCacheWidth: 220,
                                  ),
                                Positioned(
                                  top: 4,
                                  right: 4,
                                  child: GestureDetector(
                                    onTap: () => onKeep(image.rel),
                                    child: Container(
                                      width: 24,
                                      height: 24,
                                      decoration: BoxDecoration(
                                        shape: BoxShape.circle,
                                        color: isBest ? Colors.green : Colors.black45,
                                        border: Border.all(color: Colors.white, width: 1.2),
                                      ),
                                      child: Icon(
                                        isBest
                                            ? Icons.check_rounded
                                            : Icons.radio_button_unchecked_rounded,
                                        size: 15,
                                        color: Colors.white,
                                      ),
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                          Padding(
                            padding: const EdgeInsets.all(4),
                            child: Text(
                              '${isBest ? '⭐ ' : ''}${image.name}',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(fontSize: 10.5),
                            ),
                          ),
                        ],
                      ),
                    ),
                  );
                },
              ),
            ),
            const SizedBox(height: 6),
            Text(
              '点缩略图右上角可改选保留项；点图片预览。',
              style: const TextStyle(fontSize: 11, color: Colors.grey),
            ),
            const SizedBox(height: 2),
            Text(
              '当前保留：${keep.name} · ${keep.dimensions} · ${fmtBytes(keep.size)}',
              style: const TextStyle(fontSize: 11.5, color: Colors.grey),
            ),
          ],
        ),
      ),
    );
  }
}
