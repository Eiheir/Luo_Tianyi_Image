import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/format.dart';
import '../core/image_cache_manager.dart';
import '../core/paths.dart';
import '../core/settings.dart';
import '../data/arrange_service.dart';
import '../data/manifest.dart';
import '../providers.dart';

enum ArrangeMode { renumber, reorder }

class ArrangePage extends ConsumerStatefulWidget {
  const ArrangePage.renumber({super.key, this.currentDir})
      : mode = ArrangeMode.renumber,
        dirRel = null;

  const ArrangePage.reorder({super.key, this.dirRel})
      : mode = ArrangeMode.reorder,
        currentDir = null;

  final ArrangeMode mode;
  final String? currentDir;
  final String? dirRel;

  @override
  ConsumerState<ArrangePage> createState() => _ArrangePageState();
}

class _ArrangePageState extends ConsumerState<ArrangePage> {
  bool _loading = false;
  bool _busy = false;
  String _label = '';
  int _progressDone = 0;
  int _progressTotal = 0;

  // renumber
  bool _allDirs = false;
  List<DirPlanResult> _plans = const [];
  String? _planError;

  // reorder
  String? _dir;
  List<DirImage> _items = const [];
  bool _duplicateNumbers = false;
  String? _dirError;

  @override
  void initState() {
    super.initState();
    _allDirs = widget.currentDir == null;
    _dir = widget.dirRel;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      if (widget.mode == ArrangeMode.renumber) {
        _loadPlans();
      } else if (_dir != null) {
        _loadDir(_dir!);
      }
    });
  }

  AppSettings? get _settings => ref.read(settingsProvider).valueOrNull;

  ArrangeService? get _service {
    final settings = _settings;
    if (settings == null) return null;
    return ArrangeService(
      settings: settings,
      github: ref.read(githubApiProvider),
    );
  }

  Future<void> _loadPlans() async {
    if (!mounted) return;
    final service = _service;
    if (service == null || _loading) return;
    setState(() {
      _loading = true;
      _planError = null;
    });
    try {
      if (_allDirs || widget.currentDir == null) {
        final results = await service.planAll();
        if (!mounted) return;
        setState(() {
          _plans = results;
          _loading = false;
        });
      } else {
        final plan = await service.planRenumber(widget.currentDir!);
        if (!mounted) return;
        setState(() {
          _plans = [DirPlanResult(dirRel: widget.currentDir!, plan: plan)];
          _loading = false;
        });
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _planError = '$e';
      });
    }
  }

  int get _plannedRenames => _plans.fold<int>(
        0,
        (sum, r) => sum + (r.plan?.renumbered ?? 0),
      );

  int get _plannedDirs =>
      _plans.where((r) => r.plan?.hasChanges == true).length;

  int get _plannedErrors => _plans.where((r) => r.error != null).length;

  Future<void> _runRenumber() async {
    if (_busy || _loading) return;
    final service = _service;
    final settings = _settings;
    if (service == null || settings == null) return;
    if (_plannedErrors > 0) {
      _toast('有目录存在冲突，请先处理');
      return;
    }
    if (_plannedRenames == 0) {
      _toast('编号已连续，无需规整');
      return;
    }
    final ok = await _confirm(
      title: '编号规整',
      content: _allDirs
          ? '将规整 $_plannedDirs 个目录、重命名 $_plannedRenames 张图片。\n'
              '只改需要填补空位的文件，其余保持原名；旧链接可能失效。'
          : '用末尾编号回填「${widget.currentDir}」的空位？\n'
              '只改需要填补空位的文件，其余保持原名；旧链接可能失效。',
      okText: '开始规整',
    );
    if (ok != true) return;
    if (!mounted) return;

    setState(() {
      _busy = true;
      _label = '准备规整…';
      _progressDone = 0;
      _progressTotal = 0;
    });
    final messenger = ScaffoldMessenger.of(context);
    try {
      if (_allDirs) {
        final result = await service.renumberAll(
          onProgress: (done, total, label) {
            if (!mounted) return;
            setState(() {
              _progressDone = done;
              _progressTotal = total;
              _label = label;
            });
          },
        );
        if (!mounted) return;
        _applyOptimistic(result.mapping, settings);
        setState(() {
          _progressDone = _progressTotal;
          _label = '规整完成';
          _busy = false;
        });
        if (result.ok) {
          messenger.showSnackBar(SnackBar(
            content: Text(
              '规整完成：${result.completed.length} 个目录，重命名 ${result.totalRenamed} 张',
            ),
          ));
        } else if (mounted) {
          await _showPartial(
            completed: result.completed.length,
            renamed: result.totalRenamed,
            failedDir: result.failedDir,
            error: result.error,
          );
        }
        if (mounted) await _loadPlans();
      } else {
        final plan = _plans.isEmpty ? null : _plans.first.plan;
        if (plan == null || !plan.hasChanges) return;
        setState(() {
          _progressDone = 0;
          _progressTotal = plan.renumbered;
          _label = '提交改名…';
        });
        await service.applyMapping(
          plan.mapping,
          message:
              'Android 编号规整 ${plan.dirRel}：重命名 ${plan.mapping.length} 张',
        );
        if (!mounted) return;
        _applyOptimistic(plan.mapping, settings);
        setState(() {
          _progressDone = _progressTotal;
          _label = '规整完成';
          _busy = false;
        });
        messenger.showSnackBar(SnackBar(
          content: Text('规整完成：重命名 ${plan.renumbered} 张，保持 ${plan.unchanged} 张'),
        ));
        await _loadPlans();
      }
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      messenger.showSnackBar(SnackBar(content: Text('规整失败：$e')));
    }
  }

  Future<void> _showPartial({
    required int completed,
    required int renamed,
    String? failedDir,
    String? error,
  }) async {
    await showDialog<void>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('规整中断'),
        content: Text(
          '已完成 $completed 个目录，重命名 $renamed 张。\n'
          '${failedDir == null ? '' : '失败目录：$failedDir\n'}'
          '${error ?? ''}',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('知道了'),
          ),
        ],
      ),
    );
  }

  // ---------------- 手动排序 ----------------

  Future<void> _loadDir(String dir) async {
    if (!mounted) return;
    final service = _service;
    if (service == null || _loading) return;
    setState(() {
      _loading = true;
      _dirError = null;
      _dir = dir;
    });
    try {
      final items = await service.directoryImages(dir);
      final seen = <int>{};
      var duplicate = false;
      for (final item in items) {
        if (!seen.add(item.number)) duplicate = true;
      }
      if (!mounted) return;
      setState(() {
        _items = items;
        _duplicateNumbers = duplicate;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _dirError = '$e';
        _items = const [];
      });
    }
  }

  List<String> get _dirChoices {
    final dirs = <String>{};
    for (final image in ref.read(libraryImagesProvider)) {
      final dir = dirOf(image.rel);
      if (dir.isEmpty) continue;
      if (categoryOf(image.rel) == 'other') continue;
      dirs.add(dir);
    }
    final list = dirs.toList()..sort((a, b) {
      final ra = _rank(a);
      final rb = _rank(b);
      return ra != rb ? ra.compareTo(rb) : a.compareTo(b);
    });
    return list;
  }

  int _rank(String dir) => switch (categoryOf('$dir/0001.jpg')) {
        'heng' => 0,
        'shu' => 1,
        'avatar' => 2,
        'emoticon' => 3,
        'temporary' => 4,
        _ => 9,
      };

  int get _movedCount {
    if (_items.isEmpty) return 0;
    final numbers = _items.map((e) => e.number).toList()..sort();
    var moved = 0;
    for (var i = 0; i < _items.length; i++) {
      if (_items[i].number != numbers[i]) moved++;
    }
    return moved;
  }

  Future<void> _pickDir() async {
    final choices = _dirChoices;
    if (choices.isEmpty) {
      _toast('图库里没有可排序的目录');
      return;
    }
    final chosen = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (context) => SafeArea(
        child: ListView(
          shrinkWrap: true,
          children: [
            const Padding(
              padding: EdgeInsets.fromLTRB(18, 0, 18, 8),
              child: Text('选择目录',
                  style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
            ),
            for (final dir in choices)
              ListTile(
                title: Text(dir),
                trailing: Text(
                  '${ref.read(libraryImagesProvider).where((i) => dirOf(i.rel) == dir).length} 张',
                  style: const TextStyle(fontSize: 12, color: Colors.grey),
                ),
                onTap: () => Navigator.pop(context, dir),
              ),
          ],
        ),
      ),
    );
    if (chosen != null && mounted) {
      await _loadDir(chosen);
    }
  }

  Future<void> _saveOrder() async {
    if (_busy || _loading) return;
    final dir = _dir;
    final settings = _settings;
    final service = _service;
    if (dir == null || settings == null || service == null) return;
    if (_duplicateNumbers) {
      _toast('目录内存在重复编号，请先使用「编号规整」');
      return;
    }
    if (_movedCount == 0) {
      _toast('顺序没有变化');
      return;
    }
    final ok = await _confirm(
      title: '保存图片顺序',
      content: '保存「$dir」的新顺序？\n'
          '将重命名 $_movedCount 张图片，旧链接会变化；其余 ${_items.length - _movedCount} 张保持原名。',
      okText: '保存顺序',
    );
    if (ok != true) return;
    if (!mounted) return;
    setState(() {
      _busy = true;
      _label = '提交排序…';
    });
    final messenger = ScaffoldMessenger.of(context);
    try {
      final plan = await service.planReorder(
        dir,
        _items.map((e) => e.name).toList(),
      );
      if (!plan.hasChanges) {
        setState(() => _busy = false);
        _toast('顺序没有变化');
        return;
      }
      await service.applyMapping(
        plan.mapping,
        message: 'Android 排序 $dir：重命名 ${plan.mapping.length} 张',
      );
      if (!mounted) return;
      _applyOptimistic(plan.mapping, settings);
      setState(() => _busy = false);
      messenger.showSnackBar(SnackBar(
        content: Text('顺序已保存：重命名 ${plan.renumbered} 张'),
      ));
      Navigator.of(context).pop();
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      messenger.showSnackBar(SnackBar(content: Text('保存失败：$e')));
    }
  }

  // ---------------- 公共 ----------------

  void _applyOptimistic(Map<String, String> mapping, AppSettings settings) {
    if (mapping.isEmpty) return;
    final byRel = <String, RemoteImage>{
      for (final i in ref.read(libraryImagesProvider)) i.rel: i,
    };
    final next = <RemoteImage>[];
    for (final entry in mapping.entries) {
      final old = byRel[entry.key];
      if (old == null) continue;
      final raw = 'https://raw.githubusercontent.com/'
          '${settings.owner}/${settings.repo}/${settings.branch}/${settings.imageRoot}/${entry.value}';
      next.add(RemoteImage(
        rel: entry.value,
        size: old.size,
        width: old.width,
        height: old.height,
        thumb: raw,
        large: raw,
        hash: old.hash,
        pending: true,
        pendingFromRel: old.rel,
        repoPathOverride: '${settings.imageRoot}/${entry.value}',
      ));
    }
    ref.read(libraryProvider.notifier).removeOptimistic(mapping.keys);
    if (next.isNotEmpty) {
      ref.read(libraryProvider.notifier).addOptimistic(next);
    }
  }

  Future<bool?> _confirm({
    required String title,
    required String content,
    required String okText,
  }) {
    return showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(title),
        content: Text(content),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: Text(okText),
          ),
        ],
      ),
    );
  }

  void _toast(String text) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  Widget _progressCard() {
    if (!_busy) return const SizedBox.shrink();
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            LinearProgressIndicator(
              value: _progressTotal == 0
                  ? null
                  : (_progressDone / _progressTotal).clamp(0.0, 1.0),
            ),
            const SizedBox(height: 6),
            Text(
              '$_label${_progressTotal == 0 ? '' : '（$_progressDone/$_progressTotal）'}',
              style: const TextStyle(fontSize: 12, color: Colors.grey),
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    if (widget.mode == ArrangeMode.renumber) return _buildRenumber();
    return _buildReorder();
  }

  Widget _buildRenumber() {
    final settings = _settings;
    final canRun = settings != null &&
        !_busy &&
        !_loading &&
        _plannedErrors == 0 &&
        _plannedRenames > 0;
    return Scaffold(
      appBar: AppBar(
        title: const Text('编号规整'),
        actions: [
          IconButton(
            tooltip: '刷新计划',
            onPressed: _busy || _loading ? null : _loadPlans,
            icon: const Icon(Icons.refresh_rounded),
          ),
        ],
      ),
      body: settings == null
          ? const Center(child: CircularProgressIndicator())
          : ListView(
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 24),
              children: [
                Card(
                  child: Column(
                    children: [
                      SwitchListTile(
                        value: _allDirs,
                        onChanged: _busy
                            ? null
                            : (v) {
                                setState(() => _allDirs = v);
                                _loadPlans();
                              },
                        title: const Text('全部目录'),
                        subtitle: const Text(
                          '按 横 → 竖 → 方 → 表情包 顺序逐目录执行；失败会停止，已完成的目录不回滚。',
                          style: TextStyle(fontSize: 11.5),
                        ),
                      ),
                      if (widget.currentDir != null && !_allDirs)
                        ListTile(
                          dense: true,
                          leading: const Icon(Icons.folder_outlined),
                          title: Text(widget.currentDir!),
                        ),
                    ],
                  ),
                ),
                const SizedBox(height: 8),
                if (_loading)
                  const Padding(
                    padding: EdgeInsets.symmetric(vertical: 26),
                    child: Center(child: CircularProgressIndicator()),
                  )
                else if (_planError != null)
                  Card(
                    color: Theme.of(context).colorScheme.errorContainer,
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: Text('读取计划失败：$_planError'),
                    ),
                  )
                else ...[
                  Card(
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            _plannedRenames == 0
                                ? '所有目录编号已连续，无需规整'
                                : '将规整 $_plannedDirs 个目录，重命名 $_plannedRenames 张图片',
                            style: const TextStyle(
                                fontSize: 13, fontWeight: FontWeight.w600),
                          ),
                          const SizedBox(height: 4),
                          Text(
                            '只把末尾编号回填到空位；编号已被唯一占用的文件保持原名。目标被非编号文件占用时会中止该目录。',
                            style: TextStyle(
                              fontSize: 11.5,
                              color: Theme.of(context).colorScheme.outline,
                            ),
                          ),
                          if (_plannedErrors > 0)
                            Padding(
                              padding: const EdgeInsets.only(top: 6),
                              child: Text(
                                '有 $_plannedErrors 个目录存在冲突，请先处理后再执行。',
                                style: TextStyle(
                                  fontSize: 11.5,
                                  color: Theme.of(context).colorScheme.error,
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(height: 8),
                  Card(
                    child: Column(
                      children: [
                        for (final result in _plans)
                          ListTile(
                            dense: true,
                            leading: Icon(
                              result.error != null
                                  ? Icons.error_outline_rounded
                                  : result.plan?.hasChanges == true
                                      ? Icons.drive_file_rename_outline_rounded
                                      : Icons.check_circle_outline_rounded,
                              color: result.error != null
                                  ? Colors.redAccent
                                  : result.plan?.hasChanges == true
                                      ? null
                                      : Colors.green,
                            ),
                            title: Text(result.dirRel,
                                style: const TextStyle(fontSize: 12.5)),
                            subtitle: result.error != null
                                ? Text(result.error!,
                                    style: const TextStyle(
                                        fontSize: 11, color: Colors.redAccent))
                                : Text(
                                    '共 ${result.plan?.total ?? 0} 张 · 改名 ${result.plan?.renumbered ?? 0} · 保持 ${result.plan?.unchanged ?? 0}',
                                    style: const TextStyle(fontSize: 11),
                                  ),
                          ),
                      ],
                    ),
                  ),
                ],
                const SizedBox(height: 12),
                _progressCard(),
                const SizedBox(height: 8),
                FilledButton.icon(
                  onPressed: canRun ? _runRenumber : null,
                  icon: const Icon(Icons.playlist_add_check_rounded),
                  label: Text(_busy
                      ? '正在规整…'
                      : _plannedRenames == 0
                          ? '无需规整'
                          : '开始规整（$_plannedRenames 张）'),
                ),
              ],
            ),
    );
  }

  Widget _buildReorder() {
    final settings = _settings;
    final byRel = <String, RemoteImage>{
      for (final i in ref.watch(libraryImagesProvider)) i.rel: i,
    };
    final canSave = settings != null &&
        !_busy &&
        !_loading &&
        _dir != null &&
        !_duplicateNumbers &&
        _movedCount > 0;
    return Scaffold(
      appBar: AppBar(
        title: Text(_dir == null ? '手动排序' : '手动排序 · ${nameOf(_dir!)}'),
        actions: [
          IconButton(
            tooltip: '切换目录',
            onPressed: _busy ? null : _pickDir,
            icon: const Icon(Icons.folder_open_rounded),
          ),
          IconButton(
            tooltip: '刷新',
            onPressed: _busy || _loading || _dir == null
                ? null
                : () => _loadDir(_dir!),
            icon: const Icon(Icons.refresh_rounded),
          ),
        ],
      ),
      body: settings == null
          ? const Center(child: CircularProgressIndicator())
          : _dir == null
              ? _buildDirPicker()
              : _loading
                  ? const Center(child: CircularProgressIndicator())
                  : ListView(
                      padding: const EdgeInsets.fromLTRB(12, 10, 12, 24),
                      children: [
                        if (_dirError != null)
                          Card(
                            color: Theme.of(context).colorScheme.errorContainer,
                            child: Padding(
                              padding: const EdgeInsets.all(12),
                              child: Text('加载失败：$_dirError'),
                            ),
                          ),
                        Card(
                          child: Padding(
                            padding: const EdgeInsets.all(12),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  _duplicateNumbers
                                      ? '目录内存在重复编号，请先使用「编号规整」'
                                      : '共 ${_items.length} 张；保存后将重命名 $_movedCount 张，其余 ${_items.length - _movedCount} 张保持原名。',
                                  style: TextStyle(
                                    fontSize: 12.5,
                                    fontWeight: FontWeight.w600,
                                    color: _duplicateNumbers
                                        ? Theme.of(context).colorScheme.error
                                        : null,
                                  ),
                                ),
                                const SizedBox(height: 4),
                                Text(
                                  '拖动右侧把手调整顺序；目标编号沿用目录现有编号集合（不主动填补空洞）。',
                                  style: TextStyle(
                                    fontSize: 11.5,
                                    color: Theme.of(context).colorScheme.outline,
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                        const SizedBox(height: 8),
                        if (_items.isEmpty && _dirError == null)
                          const Padding(
                            padding: EdgeInsets.symmetric(vertical: 30),
                            child: Center(
                              child: Text('目录内没有可排序的编号图片',
                                  style: TextStyle(color: Colors.grey)),
                            ),
                          )
                        else
                          ReorderableListView.builder(
                            shrinkWrap: true,
                            physics: const NeverScrollableScrollPhysics(),
                            buildDefaultDragHandles: false,
                            itemCount: _items.length,
                            onReorder: (oldIndex, newIndex) {
                              setState(() {
                                if (newIndex > oldIndex) newIndex -= 1;
                                final item = _items.removeAt(oldIndex);
                                _items.insert(newIndex, item);
                              });
                            },
                            itemBuilder: (context, index) {
                              final item = _items[index];
                              final manifest = byRel[item.rel];
                              final raw = 'https://raw.githubusercontent.com/'
                                  '${settings.owner}/${settings.repo}/${settings.branch}/${settings.imageRoot}/${item.rel}';
                              final thumb = manifest?.thumbUrl(settings.cdnBase) ?? raw;
                              return ListTile(
                                key: ValueKey(item.rel),
                                dense: true,
                                contentPadding: EdgeInsets.zero,
                                leading: ClipRRect(
                                  borderRadius: BorderRadius.circular(6),
                                  child: CachedNetworkImage(
                                    imageUrl: thumb,
                                    cacheManager: ltyImageCacheManager,
                                    width: 46,
                                    height: 46,
                                    fit: BoxFit.cover,
                                    errorWidget: (_, _, _) => Container(
                                      width: 46,
                                      height: 46,
                                      color: Theme.of(context)
                                          .colorScheme
                                          .surfaceContainerHighest,
                                      child: const Icon(Icons.broken_image_outlined,
                                          size: 18),
                                    ),
                                  ),
                                ),
                                title: Text(item.name,
                                    style: const TextStyle(fontSize: 12.5)),
                                subtitle: Text(
                                  '序号 ${item.number} · ${fmtBytes(item.size)}'
                                  '${manifest == null || manifest.dimensions.isEmpty ? '' : ' · ${manifest.dimensions}'}',
                                  style: const TextStyle(fontSize: 11),
                                ),
                                trailing: ReorderableDragStartListener(
                                  index: index,
                                  child: const Padding(
                                    padding: EdgeInsets.only(left: 6),
                                    child: Icon(Icons.drag_handle_rounded,
                                        color: Colors.grey),
                                  ),
                                ),
                              );
                            },
                          ),
                        const SizedBox(height: 12),
                        _progressCard(),
                        const SizedBox(height: 8),
                        FilledButton.icon(
                          onPressed: canSave ? _saveOrder : null,
                          icon: const Icon(Icons.save_rounded),
                          label: Text(_busy
                              ? '正在保存…'
                              : _duplicateNumbers
                                  ? '请先规整编号'
                                  : _movedCount == 0
                                      ? '顺序未变化'
                                      : '保存顺序（重命名 $_movedCount 张）'),
                        ),
                      ],
                    ),
    );
  }

  Widget _buildDirPicker() {
    final choices = _dirChoices;
    return ListView(
      padding: const EdgeInsets.fromLTRB(14, 10, 14, 24),
      children: [
        const Padding(
          padding: EdgeInsets.fromLTRB(4, 6, 4, 10),
          child: Text('选择一个目录后拖拽排序',
              style: TextStyle(fontSize: 13, color: Colors.grey)),
        ),
        if (choices.isEmpty)
          const Padding(
            padding: EdgeInsets.symmetric(vertical: 40),
            child: Center(
              child: Text('图库里没有可排序的目录',
                  style: TextStyle(color: Colors.grey)),
            ),
          )
        else
          Card(
            child: Column(
              children: [
                for (final dir in choices)
                  ListTile(
                    leading: const Icon(Icons.folder_outlined),
                    title: Text(dir),
                    trailing: const Icon(Icons.chevron_right_rounded),
                    onTap: () => _loadDir(dir),
                  ),
              ],
            ),
          ),
      ],
    );
  }
}
