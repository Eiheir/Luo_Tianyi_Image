import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/format.dart';
import '../core/image_cache_manager.dart';
import '../core/settings.dart';
import '../data/manage_service.dart';
import '../data/manifest.dart';
import '../providers.dart';

class TrashPage extends ConsumerStatefulWidget {
  const TrashPage({super.key});

  @override
  ConsumerState<TrashPage> createState() => _TrashPageState();
}

class _TrashPageState extends ConsumerState<TrashPage> {
  List<TrashEntry> _entries = [];
  final Set<String> _selected = {};
  bool _loading = true;
  bool _busy = false;
  String? _error;

  List<TrashEntry> get _selectedEntries =>
      _entries.where((e) => _selected.contains(e.trashPath)).toList();

  void _toggle(TrashEntry entry) {
    setState(() {
      if (!_selected.add(entry.trashPath)) _selected.remove(entry.trashPath);
    });
  }

  void _selectAll() {
    setState(() {
      _selected
        ..clear()
        ..addAll(_entries.map((e) => e.trashPath));
    });
  }

  void _clearSelected() {
    setState(_selected.clear);
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _load());
  }

  ManageService? _service() {
    final settings = ref.read(settingsProvider).valueOrNull;
    if (settings == null) return null;
    return ManageService(settings: settings, github: ref.read(githubApiProvider));
  }

  Future<void> _load() async {
    final service = _service();
    if (service == null) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final rows = await service.listTrash();
      if (!mounted) return;
      setState(() {
        _entries = rows;
        _selected.clear();
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = '$e';
        _loading = false;
      });
    }
  }

  Map<String, List<TrashEntry>> get _batches {
    final map = <String, List<TrashEntry>>{};
    for (final e in _entries) {
      map.putIfAbsent(e.batchId, () => []).add(e);
    }
    return map;
  }

  Future<void> _restore(List<TrashEntry> entries) async {
    if (entries.isEmpty || _busy) return;
    final service = _service();
    final settings = ref.read(settingsProvider).valueOrNull;
    if (service == null || settings == null) return;
    final ok = await _confirm(
      '恢复 ${entries.length} 张',
      '把所选图片移回原路径；路径被占用时会自动改号。',
      '恢复',
    );
    if (!ok) return;
    setState(() => _busy = true);
    try {
      final rels = await service.restore(entries);
      final images = <RemoteImage>[];
      for (var i = 0; i < rels.length; i++) {
        final rel = rels[i];
        final raw = 'https://raw.githubusercontent.com/'
            '${settings.owner}/${settings.repo}/${settings.branch}/${settings.imageRoot}/$rel';
        images.add(RemoteImage(
          rel: rel,
          size: i < entries.length ? entries[i].size : 0,
          width: 0,
          height: 0,
          thumb: raw,
          large: raw,
          hash: 'pending-cdn',
          repoPathOverride: '${settings.imageRoot}/$rel',
        ));
      }
      ref.read(libraryProvider.notifier).addOptimistic(images);
      if (!mounted) return;
      setState(() {
        final keys = entries.map((e) => e.trashPath).toSet();
        _entries = _entries.where((e) => !keys.contains(e.trashPath)).toList();
        _selected.removeWhere(keys.contains);
        _busy = false;
      });
      _toast('已恢复 ${entries.length} 张');
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      _toast('恢复失败：$e');
    }
  }

  Future<void> _purge(List<TrashEntry> entries) async {
    if (entries.isEmpty || _busy) return;
    final service = _service();
    if (service == null) return;
    final ok = await _confirm(
      '彻底删除 ${entries.length} 项',
      '此操作不可恢复，图片会从远程仓库 .lty-trash/ 中删除。',
      '彻底删除',
    );
    if (!ok) return;
    setState(() => _busy = true);
    try {
      await service.purge(entries);
      if (!mounted) return;
      setState(() {
        final keys = entries.map((e) => e.trashPath).toSet();
        _entries = _entries.where((e) => !keys.contains(e.trashPath)).toList();
        _selected.removeWhere(keys.contains);
        _busy = false;
      });
      _toast('已彻底删除 ${entries.length} 项');
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      _toast('删除失败：$e');
    }
  }

  Future<bool> _confirm(String title, String content, String okText) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(title),
        content: Text(content),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(context, true), child: Text(okText)),
        ],
      ),
    );
    return ok == true;
  }

  void _toast(String text) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  String _batchLabel(String batchId) {
    if (batchId.length < 8) return batchId;
    final d = batchId.substring(0, 8);
    final time = batchId.length >= 15 ? batchId.substring(9, 15) : '';
    final year = d.substring(0, 4);
    final month = d.substring(4, 6);
    final day = d.substring(6, 8);
    return time.isEmpty ? '$year-$month-$day' : '$year-$month-$day $time';
  }

  @override
  Widget build(BuildContext context) {
    final settings = ref.watch(settingsProvider).valueOrNull;
    return Scaffold(
      appBar: AppBar(
        title: const Text('远程回收站'),
        actions: [
          IconButton(
            onPressed: _loading ? null : _load,
            tooltip: '刷新',
            icon: const Icon(Icons.refresh_rounded),
          ),
        ],
      ),
      body: settings == null
          ? const Center(child: CircularProgressIndicator())
          : _loading
              ? const Center(child: CircularProgressIndicator())
              : _error != null
                  ? Center(
                      child: Padding(
                        padding: const EdgeInsets.all(24),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            const Icon(Icons.cloud_off_rounded, size: 44, color: Colors.orange),
                            const SizedBox(height: 10),
                            Text(_error!, textAlign: TextAlign.center),
                            const SizedBox(height: 14),
                            FilledButton(onPressed: _load, child: const Text('重试')),
                          ],
                        ),
                      ),
                    )
                  : _entries.isEmpty
                      ? const Center(child: Text('远程回收站是空的'))
                      : ListView(
                          padding: const EdgeInsets.all(12),
                          children: [
                            for (final entry in _batches.entries)
                              _BatchCard(
                                batchId: entry.key,
                                label: _batchLabel(entry.key),
                                entries: entry.value,
                                settings: settings,
                                busy: _busy,
                                selected: _selected,
                                onToggle: _toggle,
                                onRestore: (items) => _restore(items),
                                onPurge: (items) => _purge(items),
                              ),
                          ],
                        ),
      bottomNavigationBar: _selected.isEmpty
          ? null
          : SafeArea(
              child: Material(
                elevation: 8,
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                  child: Row(
                    children: [
                      Text('已选 ${_selected.length}',
                          style: const TextStyle(fontWeight: FontWeight.w600)),
                      const Spacer(),
                      IconButton(
                        tooltip: _selected.length == _entries.length ? '取消全选' : '全选',
                        onPressed: _busy
                            ? null
                            : (_selected.length == _entries.length
                                ? _clearSelected
                                : _selectAll),
                        icon: Icon(_selected.length == _entries.length
                            ? Icons.deselect_rounded
                            : Icons.select_all_rounded),
                      ),
                      TextButton.icon(
                        onPressed: _busy ? null : () => _restore(_selectedEntries),
                        icon: const Icon(Icons.restore_rounded, size: 18),
                        label: const Text('恢复'),
                      ),
                      IconButton(
                        tooltip: '彻底删除所选',
                        onPressed: _busy ? null : () => _purge(_selectedEntries),
                        icon: const Icon(Icons.delete_forever_rounded,
                            color: Colors.redAccent),
                      ),
                    ],
                  ),
                ),
              ),
            ),
    );
  }
}

class _BatchCard extends StatelessWidget {
  const _BatchCard({
    required this.batchId,
    required this.label,
    required this.entries,
    required this.settings,
    required this.busy,
    required this.selected,
    required this.onToggle,
    required this.onRestore,
    required this.onPurge,
  });

  final String batchId;
  final String label;
  final List<TrashEntry> entries;
  final AppSettings settings;
  final bool busy;
  final Set<String> selected;
  final ValueChanged<TrashEntry> onToggle;
  final void Function(List<TrashEntry>) onRestore;
  final void Function(List<TrashEntry>) onPurge;

  @override
  Widget build(BuildContext context) {
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.all(10),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text('批次 $label · ${entries.length} 项',
                      style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13)),
                ),
                TextButton(
                  onPressed: busy ? null : () => onRestore(entries),
                  child: const Text('整批恢复'),
                ),
                TextButton(
                  onPressed: busy ? null : () => onPurge(entries),
                  child: const Text('清空本批', style: TextStyle(color: Colors.redAccent)),
                ),
              ],
            ),
            const Divider(height: 8),
            for (final e in entries)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 5),
                child: Row(
                  children: [
                    Checkbox(
                      value: selected.contains(e.trashPath),
                      onChanged: busy ? null : (_) => onToggle(e),
                    ),
                    ClipRRect(
                      borderRadius: BorderRadius.circular(6),
                      child: CachedNetworkImage(
                        imageUrl:
                            'https://raw.githubusercontent.com/${settings.owner}/${settings.repo}/${settings.branch}/${e.trashPath}',
                        cacheManager: ltyImageCacheManager,
                        width: 60,
                        height: 46,
                        fit: BoxFit.cover,
                        memCacheWidth: 140,
                        errorWidget: (_, _, _) => const SizedBox(
                          width: 60,
                          height: 46,
                          child: Icon(Icons.broken_image_outlined, size: 20),
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(e.rel,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(fontSize: 12.5)),
                          Text(fmtBytes(e.size),
                              style: const TextStyle(fontSize: 11, color: Colors.grey)),
                        ],
                      ),
                    ),
                    IconButton(
                      tooltip: '恢复',
                      onPressed: busy ? null : () => onRestore([e]),
                      icon: const Icon(Icons.restore_rounded, size: 19),
                    ),
                    IconButton(
                      tooltip: '彻底删除',
                      onPressed: busy ? null : () => onPurge([e]),
                      icon: const Icon(Icons.delete_forever_rounded, size: 19, color: Colors.redAccent),
                    ),
                  ],
                ),
              ),
          ],
        ),
      ),
    );
  }
}
