import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/format.dart';
import '../core/paths.dart';
import '../core/settings.dart';
import '../data/image_prepare.dart';
import '../data/manifest.dart';
import '../data/upload_service.dart';
import '../providers.dart';
import 'gallery_picker_page.dart';
import 'link_sheet.dart';
import 'viewer_page.dart';

class UploadPage extends ConsumerStatefulWidget {
  const UploadPage({super.key});

  @override
  ConsumerState<UploadPage> createState() => _UploadPageState();
}

class _PickedFile {
  const _PickedFile(this.file, this.name, this.size);
  final File file;
  final String name;
  final int size;
}

class _UploadPageState extends ConsumerState<UploadPage> {
  final List<_PickedFile> _files = [];
  final List<UploadResult> _results = [];
  final List<RemoteImage> _uploaded = [];
  final _scrollCtrl = ScrollController();
  bool _busy = false;
  bool _cancelRequested = false;
  int _done = 0;
  int _total = 0;
  String _label = '';

  String _category = 'auto';
  String _format = 'keep';
  double _quality = 92;
  bool _stripMeta = true;
  String _onDuplicate = 'skip';
  final _themeCtrl = TextEditingController();
  final _messageCtrl = TextEditingController();

  int get _totalBytes => _files.fold(0, (sum, f) => sum + f.size);
  bool get _largeBatch => _totalBytes > 80 * 1024 * 1024;

  @override
  void dispose() {
    _themeCtrl.dispose();
    _messageCtrl.dispose();
    _scrollCtrl.dispose();
    super.dispose();
  }

  Future<void> _pick() async {
    try {
      final picked = await GalleryPickerPage.open(context, maxCount: 50);
      if (!mounted || picked.isEmpty) return;
      final existing = _files.map((f) => f.file.path).toSet();
      final added = <_PickedFile>[];
      for (final p in picked) {
        if (p.file.path.isEmpty || existing.contains(p.file.path)) continue;
        existing.add(p.file.path);
        added.add(_PickedFile(p.file, p.name, p.size));
      }
      if (added.isEmpty) return;
      setState(() {
        _files.addAll(added);
        _results.clear();
        _uploaded.clear();
      });
    } catch (e) {
      if (mounted) _toast('打开相册失败：$e');
    }
  }

  Future<void> _start() async {
    final settings = ref.read(settingsProvider).valueOrNull;
    if (settings == null) return;
    if (!settings.hasToken) {
      _toast('请先在设置中填写 GitHub Token');
      ref.read(tabIndexProvider.notifier).state = 3;
      return;
    }
    if (_files.isEmpty) return;
    setState(() {
      _busy = true;
      _cancelRequested = false;
      _done = 0;
      _total = _files.length;
      _label = '准备上传…';
      _results.clear();
      _uploaded.clear();
    });
    ref.read(uploadTaskProvider.notifier).state = UploadTask(
      done: 0,
      total: _files.length,
      label: '准备上传…',
    );
    try {
      final service = UploadService(
        settings: settings,
        github: ref.read(githubApiProvider),
      );
      final options = UploadOptions(
        category: _category,
        theme: _themeCtrl.text,
        format: _format,
        quality: _quality.round(),
        stripMeta: _stripMeta,
        onDuplicate: _onDuplicate,
        message: _messageCtrl.text,
      );
      final results = await service.uploadFiles(
        _files.map((f) => f.file).toList(),
        options,
        isCancelled: () => _cancelRequested,
        onProgress: (done, total, label) {
          if (!mounted) return;
          setState(() {
            _done = done;
            _total = total;
            _label = label;
          });
          ref.read(uploadTaskProvider.notifier).state = UploadTask(
            done: done,
            total: total,
            label: label,
          );
        },
      );
      final uploaded = <RemoteImage>[];
      for (final r in results) {
        if (r.status != UploadStatus.ok || r.rel.isEmpty) continue;
        final raw = 'https://raw.githubusercontent.com/'
            '${settings.owner}/${settings.repo}/${settings.branch}/${settings.imageRoot}/${r.rel}';
        uploaded.add(RemoteImage(
          rel: r.rel,
          size: r.size,
          width: r.width,
          height: r.height,
          thumb: raw,
          large: raw,
          hash: 'pending-cdn',
          repoPathOverride: '${settings.imageRoot}/${r.rel}',
        ));
      }
      ref.read(libraryProvider.notifier).addOptimistic(uploaded);
      if (!mounted) return;
      final donePaths = results
          .where((r) => r.status != UploadStatus.failed && r.sourcePath.isNotEmpty)
          .map((r) => r.sourcePath)
          .toSet();
      final okCount = results.where((r) => r.status == UploadStatus.ok).length;
      final skippedCount = results.where((r) => r.status == UploadStatus.skipped).length;
      final failedCount = results.where((r) => r.status == UploadStatus.failed).length;
      final cancelled = _cancelRequested;
      setState(() {
        _busy = false;
        _cancelRequested = false;
        // 成功和跳过的移出队列；失败与未处理项保留，方便重试。
        _files.removeWhere((f) => donePaths.contains(f.file.path));
        _results.clear();
        _results.addAll(results);
        _uploaded.clear();
        _uploaded.addAll(uploaded);
        _label = cancelled
            ? '已取消：成功 $okCount · 跳过 $skippedCount'
            : '上传完成：成功 $okCount · 跳过 $skippedCount · 失败 $failedCount';
      });
      ref.read(uploadTaskProvider.notifier).state = null;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || !_scrollCtrl.hasClients) return;
        _scrollCtrl.animateTo(
          _scrollCtrl.position.maxScrollExtent,
          duration: const Duration(milliseconds: 260),
          curve: Curves.easeOut,
        );
      });
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      ref.read(uploadTaskProvider.notifier).state = null;
      _toast('上传失败：$e');
    }
  }

  void _toast(String text) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  void _openResult(UploadResult result, AppSettings settings) {
    RemoteImage? found;
    for (final image in _uploaded) {
      if (image.rel == result.rel) {
        found = image;
        break;
      }
    }
    if (found == null) {
      for (final image in ref.read(libraryImagesProvider)) {
        if (image.rel == result.rel) {
          found = image;
          break;
        }
      }
    }
    if (found != null) {
      Navigator.of(context).push(MaterialPageRoute(
        builder: (_) => ViewerPage(images: [found!], initialIndex: 0),
      ));
      return;
    }
    if (result.sourcePath.isNotEmpty && File(result.sourcePath).existsSync()) {
      showDialog<void>(
        context: context,
        builder: (context) => Dialog(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Flexible(
                child: InteractiveViewer(
                  child: Image.file(File(result.sourcePath), fit: BoxFit.contain),
                ),
              ),
              Padding(
                padding: const EdgeInsets.all(10),
                child: Text(result.sourceName, style: const TextStyle(fontSize: 12)),
              ),
            ],
          ),
        ),
      );
    }
  }

  Future<void> _copyResult(UploadResult result, AppSettings settings) async {
    if (result.rel.isEmpty) return;
    final base = settings.cdnBase.trim().replaceAll(RegExp(r'/+$'), '');
    final url = '$base/${settings.imageRoot}/${result.rel}';
    await Clipboard.setData(ClipboardData(text: url));
    if (mounted) _toast('已复制原图链接');
  }

  Widget _queueTrailing(int index) {
    if (!_busy) {
      return IconButton(
        onPressed: () => setState(() => _files.removeAt(index)),
        icon: const Icon(Icons.close_rounded, size: 18),
      );
    }
    if (_label.contains('提交')) {
      return const Icon(Icons.cloud_upload_outlined, size: 18, color: Colors.grey);
    }
    if (index < _done) {
      return const Icon(Icons.check_circle_rounded, size: 18, color: Colors.green);
    }
    if (index == _done) {
      return const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2));
    }
    return const Icon(Icons.schedule_rounded, size: 18, color: Colors.grey);
  }

  @override
  Widget build(BuildContext context) {
    final settings = ref.watch(settingsProvider).valueOrNull;
    final scheme = Theme.of(context).colorScheme;
    final themes = <String, int>{};
    for (final image in ref.watch(libraryImagesProvider)) {
      if (image.category != 'emoticon') continue;
      final theme = image.theme.isEmpty ? '默认' : image.theme;
      themes[theme] = (themes[theme] ?? 0) + 1;
    }
    final themeEntries = themes.entries.toList()
      ..sort((a, b) => b.value.compareTo(a.value));
    final okCount = _results.where((r) => r.status == UploadStatus.ok).length;
    final skippedCount = _results.where((r) => r.status == UploadStatus.skipped).length;
    final failedCount = _results.where((r) => r.status == UploadStatus.failed).length;
    final qualityEnabled = !_busy && (_format != 'keep' || _stripMeta);
    final active = ref.watch(tabIndexProvider) == 1;
    return PopScope(
      canPop: !active,
      onPopInvokedWithResult: (didPop, _) {
        if (didPop || !active) return;
        if (_busy) {
          _toast('上传进行中，可先点「取消上传」');
        } else {
          ref.read(tabIndexProvider.notifier).state = 0;
        }
      },
      child: Scaffold(
        appBar: AppBar(title: const Text('上传')),
        body: settings == null
            ? const Center(child: CircularProgressIndicator())
            : ListView(
                controller: _scrollCtrl,
                keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
                padding: const EdgeInsets.fromLTRB(14, 10, 14, 24),
                children: [
                  if (!settings.hasToken)
                    Card(
                      color: scheme.errorContainer,
                      child: ListTile(
                        leading: const Icon(Icons.key_off_rounded),
                        title: const Text('尚未配置 GitHub Token'),
                        subtitle: const Text('上传/移动/删除需要 Token；浏览和复制链接不需要。'),
                        trailing: TextButton(
                          onPressed: () => ref.read(tabIndexProvider.notifier).state = 3,
                          child: const Text('去设置'),
                        ),
                      ),
                    ),
                  Card(
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            children: [
                              const Expanded(
                                child: Text('待上传文件',
                                    style: TextStyle(fontWeight: FontWeight.w600)),
                              ),
                              Text(
                                  _files.isEmpty
                                      ? '0 个'
                                      : '${_files.length} 个 · ${fmtBytes(_totalBytes)}',
                                  style: const TextStyle(fontSize: 12, color: Colors.grey)),
                            ],
                          ),
                          const SizedBox(height: 8),
                          if (_files.isEmpty)
                            const Padding(
                              padding: EdgeInsets.symmetric(vertical: 14),
                              child: Text('从手机相册选择图片；只上传到远程，不建立本地图库。',
                                  style: TextStyle(fontSize: 12.5, color: Colors.grey)),
                            )
                          else ...[
                            if (_largeBatch)
                              Padding(
                                padding: const EdgeInsets.only(bottom: 6),
                                child: Text(
                                  '总大小 ${fmtBytes(_totalBytes)}，GitHub 提交可能超时，建议分批上传。',
                                  style: TextStyle(fontSize: 11.5, color: scheme.error),
                                ),
                              ),
                            ReorderableListView.builder(
                              shrinkWrap: true,
                              physics: const NeverScrollableScrollPhysics(),
                              buildDefaultDragHandles: false,
                              itemCount: _files.length,
                              onReorder: (oldIndex, newIndex) {
                                setState(() {
                                  if (newIndex > oldIndex) newIndex -= 1;
                                  final item = _files.removeAt(oldIndex);
                                  _files.insert(newIndex, item);
                                });
                              },
                              itemBuilder: (context, i) => ListTile(
                                key: ValueKey(_files[i].file.path),
                                dense: true,
                                contentPadding: EdgeInsets.zero,
                                leading: _LocalThumb(file: _files[i].file),
                                title: Text(_files[i].name,
                                    maxLines: 1, overflow: TextOverflow.ellipsis),
                                subtitle: Text(
                                  '${fmtBytes(_files[i].size)}'
                                  '${extOf(_files[i].name).isEmpty ? '' : ' · ${extOf(_files[i].name).toUpperCase()}'}',
                                  style: const TextStyle(fontSize: 11.5),
                                ),
                                trailing: _busy
                                    ? _queueTrailing(i)
                                    : Row(
                                        mainAxisSize: MainAxisSize.min,
                                        children: [
                                          IconButton(
                                            tooltip: '移除',
                                            onPressed: () =>
                                                setState(() => _files.removeAt(i)),
                                            icon: const Icon(Icons.close_rounded, size: 18),
                                          ),
                                          ReorderableDragStartListener(
                                            index: i,
                                            child: const Padding(
                                              padding: EdgeInsets.only(right: 4),
                                              child: Icon(Icons.drag_handle_rounded,
                                                  size: 20, color: Colors.grey),
                                            ),
                                          ),
                                        ],
                                      ),
                              ),
                            ),
                          ],
                          const SizedBox(height: 6),
                          Row(
                            children: [
                              FilledButton.tonalIcon(
                                onPressed: _busy ? null : _pick,
                                icon: const Icon(Icons.add_photo_alternate_outlined),
                                label: const Text('从相册选择'),
                              ),
                              const Spacer(),
                              if (_files.isNotEmpty)
                                TextButton(
                                  onPressed: _busy ? null : () => setState(() => _files.clear()),
                                  child: const Text('清空'),
                                ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(height: 10),
                  Card(
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          const Text('上传选项', style: TextStyle(fontWeight: FontWeight.w600)),
                          const SizedBox(height: 10),
                          DropdownButtonFormField<String>(
                            initialValue: _category,
                            decoration: const InputDecoration(labelText: '分类方式'),
                            items: [
                              const DropdownMenuItem(
                                value: 'auto',
                                child: Text('自动分类（按宽高比）'),
                              ),
                              for (final c in const [
                                'heng',
                                'shu',
                                'avatar',
                                'emoticon',
                                'temporary'
                              ])
                                DropdownMenuItem(
                                  value: c,
                                  child: Text(kCategoryNames[c] ?? c),
                                ),
                            ],
                            onChanged: _busy ? null : (v) => setState(() => _category = v ?? 'auto'),
                          ),
                          const SizedBox(height: 6),
                          Text(
                            _category == 'auto'
                                ? '按每张图的宽高比归入横图 / 竖图 / 方形；尺寸读取失败时归入临时。'
                                : '目标目录：${settings.imageRoot}/${dirForCategory(_category, theme: _themeCtrl.text)}/，编号按现有最大值续排。',
                            style: const TextStyle(fontSize: 11.5, color: Colors.grey),
                          ),
                          if (_category == 'emoticon') ...[
                            const SizedBox(height: 10),
                            TextField(
                              controller: _themeCtrl,
                              enabled: !_busy,
                              onChanged: (_) => setState(() {}),
                              decoration: const InputDecoration(
                                labelText: '表情包主题（留空归入「默认」）',
                                hintText: '例如：辟浪',
                              ),
                            ),
                            if (themeEntries.isNotEmpty) ...[
                              const SizedBox(height: 6),
                              Wrap(
                                spacing: 6,
                                runSpacing: 4,
                                children: [
                                  ChoiceChip(
                                    label: const Text('默认'),
                                    selected: _themeCtrl.text.trim().isEmpty,
                                    onSelected: _busy
                                        ? null
                                        : (_) => setState(() => _themeCtrl.text = ''),
                                  ),
                                  for (final entry in themeEntries.take(8))
                                    ChoiceChip(
                                      label: Text('${entry.key} ${entry.value}'),
                                      selected: _themeCtrl.text.trim() == entry.key,
                                      onSelected: _busy
                                          ? null
                                          : (_) => setState(
                                              () => _themeCtrl.text = entry.key),
                                    ),
                                ],
                              ),
                            ],
                          ],
                          const SizedBox(height: 10),
                          DropdownButtonFormField<String>(
                            initialValue: _format,
                            decoration: const InputDecoration(labelText: '格式转换'),
                            items: const [
                              DropdownMenuItem(value: 'keep', child: Text('保留原格式')),
                              DropdownMenuItem(value: 'jpg', child: Text('统一转 JPG')),
                              DropdownMenuItem(value: 'png', child: Text('统一转 PNG')),
                              DropdownMenuItem(value: 'webp', child: Text('统一转 WebP')),
                            ],
                            onChanged: _busy ? null : (v) => setState(() => _format = v ?? 'keep'),
                          ),
                          const SizedBox(height: 6),
                          Row(
                            children: [
                              Text('压缩质量',
                                  style: TextStyle(
                                      fontSize: 12.5,
                                      color: qualityEnabled ? null : Colors.grey)),
                              const SizedBox(width: 8),
                              Text('${_quality.round()}',
                                  style: TextStyle(
                                      fontWeight: FontWeight.w600,
                                      color: qualityEnabled ? null : Colors.grey)),
                            ],
                          ),
                          Slider(
                            value: _quality,
                            min: 30,
                            max: 100,
                            divisions: 70,
                            label: '${_quality.round()}',
                            onChanged: qualityEnabled
                                ? (v) => setState(() => _quality = v)
                                : null,
                          ),
                          if (!qualityEnabled)
                            const Padding(
                              padding: EdgeInsets.only(bottom: 4),
                              child: Text(
                                '保留原格式且不剥离元信息时不会重编码，质量设置不生效。',
                                style: TextStyle(fontSize: 11, color: Colors.grey),
                              ),
                            ),
                          SwitchListTile(
                            contentPadding: EdgeInsets.zero,
                            value: _stripMeta,
                            onChanged: _busy ? null : (v) => setState(() => _stripMeta = v),
                            title: const Text('剥离拍摄信息', style: TextStyle(fontSize: 13)),
                            subtitle: const Text('保护隐私，保留方向校正', style: TextStyle(fontSize: 11)),
                          ),
                          const SizedBox(height: 4),
                          DropdownButtonFormField<String>(
                            initialValue: _onDuplicate,
                            decoration: const InputDecoration(labelText: '完全重复时'),
                            items: const [
                              DropdownMenuItem(value: 'skip', child: Text('跳过（推荐）')),
                              DropdownMenuItem(value: 'keep', child: Text('仍然保留')),
                            ],
                            onChanged: _busy ? null : (v) => setState(() => _onDuplicate = v ?? 'skip'),
                          ),
                          const SizedBox(height: 10),
                          TextField(
                            controller: _messageCtrl,
                            enabled: !_busy,
                            maxLength: 120,
                            decoration: const InputDecoration(
                              labelText: '提交说明（可选）',
                              hintText: '例如：新增 12 月壁纸',
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(height: 12),
                  if (_busy) ...[
                    LinearProgressIndicator(
                      value: _total == 0 ? null : _done / _total,
                    ),
                    const SizedBox(height: 6),
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            '$_label${_total == 0 ? '' : '（$_done/$_total）'}',
                            style: const TextStyle(fontSize: 12, color: Colors.grey),
                          ),
                        ),
                        if (!_label.contains('提交'))
                          TextButton(
                            onPressed: _cancelRequested
                                ? null
                                : () {
                                    setState(() => _cancelRequested = true);
                                    ref.read(uploadTaskProvider.notifier).state = UploadTask(
                                      done: _done,
                                      total: _total,
                                      label: '正在取消…',
                                    );
                                  },
                            child: Text(_cancelRequested ? '取消中…' : '取消上传'),
                          ),
                      ],
                    ),
                    const SizedBox(height: 8),
                  ],
                  FilledButton.icon(
                    onPressed: _busy || _files.isEmpty || !settings.hasToken ? null : _start,
                    icon: _busy
                        ? const SizedBox(
                            width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                        : const Icon(Icons.cloud_upload_rounded),
                    label: Text(_busy
                        ? (_cancelRequested ? '正在取消…' : '上传中…')
                        : _files.isEmpty
                            ? '请选择图片'
                            : '开始上传（${_files.length} 张 · ${fmtBytes(_totalBytes)}）'),
                  ),
                  if (_results.isNotEmpty) ...[
                    const SizedBox(height: 16),
                    Card(
                      child: Padding(
                        padding: const EdgeInsets.all(12),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(
                              children: [
                                const Text('上传结果',
                                    style: TextStyle(fontWeight: FontWeight.w600)),
                                const Spacer(),
                                if (_uploaded.isNotEmpty)
                                  TextButton.icon(
                                    onPressed: () => showLinkSheet(context, settings, _uploaded),
                                    icon: const Icon(Icons.link_rounded, size: 17),
                                    label: const Text('复制已上传链接'),
                                  ),
                              ],
                            ),
                            Text(
                              '成功 $okCount · 跳过 $skippedCount · 失败 $failedCount',
                              style: const TextStyle(fontSize: 12.5, color: Colors.grey),
                            ),
                            if (failedCount > 0 && _files.isNotEmpty && !_busy) ...[
                              const SizedBox(height: 6),
                              OutlinedButton.icon(
                                onPressed: _start,
                                icon: const Icon(Icons.refresh_rounded, size: 17),
                                label: Text('重试失败项（${_files.length}）'),
                              ),
                            ],
                            const SizedBox(height: 6),
                            for (final r in _results)
                              _ResultRow(
                                result: r,
                                onTap: () => _openResult(r, settings),
                                onCopy:
                                    r.rel.isEmpty ? null : () => _copyResult(r, settings),
                              ),
                          ],
                        ),
                      ),
                    ),
                  ],
                ],
              ),
      ),
    );
  }
}

class _LocalThumb extends StatelessWidget {
  const _LocalThumb({required this.file});
  final File file;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return ClipRRect(
      borderRadius: BorderRadius.circular(6),
      child: SizedBox(
        width: 46,
        height: 46,
        child: Image.file(
          file,
          fit: BoxFit.cover,
          cacheWidth: 140,
          errorBuilder: (_, _, _) => ColoredBox(
            color: scheme.surfaceContainerHighest,
            child: Icon(Icons.image_outlined, size: 20, color: scheme.onSurfaceVariant),
          ),
        ),
      ),
    );
  }
}

class _ResultThumb extends StatelessWidget {
  const _ResultThumb({required this.result});
  final UploadResult result;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final color = switch (result.status) {
      UploadStatus.ok => Colors.green,
      UploadStatus.skipped => Colors.orange,
      UploadStatus.failed => Colors.redAccent,
    };
    final icon = switch (result.status) {
      UploadStatus.ok => Icons.check_rounded,
      UploadStatus.skipped => Icons.skip_next_rounded,
      UploadStatus.failed => Icons.close_rounded,
    };
    final placeholder = ColoredBox(
      color: scheme.surfaceContainerHighest,
      child: Icon(Icons.image_outlined, size: 18, color: scheme.onSurfaceVariant),
    );
    return SizedBox(
      width: 42,
      height: 42,
      child: Stack(
        clipBehavior: Clip.none,
        children: [
          Positioned.fill(
            child: ClipRRect(
              borderRadius: BorderRadius.circular(6),
              child: result.sourcePath.isEmpty
                  ? placeholder
                  : Image.file(
                      File(result.sourcePath),
                      fit: BoxFit.cover,
                      cacheWidth: 120,
                      errorBuilder: (_, _, _) => placeholder,
                    ),
            ),
          ),
          Positioned(
            right: -3,
            bottom: -3,
            child: Container(
              width: 16,
              height: 16,
              decoration: BoxDecoration(
                color: color,
                shape: BoxShape.circle,
                border: Border.all(color: scheme.surface, width: 1.5),
              ),
              child: Icon(icon, size: 10, color: Colors.white),
            ),
          ),
        ],
      ),
    );
  }
}

class _ResultRow extends StatelessWidget {
  const _ResultRow({required this.result, this.onTap, this.onCopy});
  final UploadResult result;
  final VoidCallback? onTap;
  final VoidCallback? onCopy;

  @override
  Widget build(BuildContext context) {
    final title = switch (result.status) {
      UploadStatus.ok => result.rel,
      UploadStatus.skipped => '跳过 · ${result.rel}',
      UploadStatus.failed => result.sourceName,
    };
    final dims = result.width > 0 && result.height > 0
        ? '${result.width}×${result.height}'
        : '';
    final meta = [
      result.sourceName,
      fmtBytes(result.size),
      if (dims.isNotEmpty) dims,
    ].where((s) => s.isNotEmpty).join(' · ');
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(8),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 4),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            _ResultThumb(result: result),
            const SizedBox(width: 9),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(title,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12.5)),
                  if (meta.isNotEmpty)
                    Text(meta,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 11, color: Colors.grey)),
                  if (result.note.isNotEmpty)
                    Text(result.note,
                        style: const TextStyle(fontSize: 11, color: Colors.grey)),
                ],
              ),
            ),
            if (onCopy != null)
              IconButton(
                tooltip: '复制原图链接',
                visualDensity: VisualDensity.compact,
                onPressed: onCopy,
                icon: const Icon(Icons.copy_rounded, size: 17),
              ),
          ],
        ),
      ),
    );
  }
}
