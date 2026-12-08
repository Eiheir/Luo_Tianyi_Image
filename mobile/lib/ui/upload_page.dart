import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/format.dart';
import '../core/settings.dart';
import '../data/image_prepare.dart';
import '../data/manifest.dart';
import '../data/upload_service.dart';
import '../providers.dart';
import 'link_sheet.dart';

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
  bool _busy = false;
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

  @override
  void dispose() {
    _themeCtrl.dispose();
    _messageCtrl.dispose();
    super.dispose();
  }

  Future<void> _pick() async {
    final files = await FilePicker.pickFiles(
      type: FileType.custom,
      allowedExtensions: const ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif', 'heic', 'heif'],
    );
    if (files.isEmpty) return;
    final existing = _files.map((f) => f.file.path).toSet();
    final added = <_PickedFile>[];
    for (final f in files) {
      final path = f.path;
      if (path == null || existing.contains(path)) continue;
      existing.add(path);
      added.add(_PickedFile(File(path), f.name, f.lengthSync() ?? 0));
    }
    if (added.isEmpty) return;
    setState(() {
      _files.addAll(added);
      _results.clear();
      _uploaded.clear();
    });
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
      _done = 0;
      _total = _files.length;
      _label = '准备上传…';
      _results.clear();
      _uploaded.clear();
    });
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
        onProgress: (done, total, label) {
          if (!mounted) return;
          setState(() {
            _done = done;
            _total = total;
            _label = label;
          });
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
      final failedNames = results
          .where((r) => r.status == UploadStatus.failed)
          .map((r) => r.sourceName)
          .toSet();
      setState(() {
        _busy = false;
        if (failedNames.isEmpty) {
          _files.clear();
        } else {
          _files.removeWhere((f) => failedNames.contains(f.name));
        }
        _results.clear();
        _results.addAll(results);
        _uploaded.clear();
        _uploaded.addAll(uploaded);
        _label = '上传完成';
      });
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      _toast('上传失败：$e');
    }
  }

  void _toast(String text) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  @override
  Widget build(BuildContext context) {
    final settings = ref.watch(settingsProvider).valueOrNull;
    final scheme = Theme.of(context).colorScheme;
    return PopScope(
      canPop: !_busy,
      child: Scaffold(
        appBar: AppBar(title: const Text('上传')),
        body: settings == null
            ? const Center(child: CircularProgressIndicator())
            : ListView(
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
                              Text('${_files.length} 个',
                                  style: const TextStyle(fontSize: 12, color: Colors.grey)),
                            ],
                          ),
                          const SizedBox(height: 8),
                          if (_files.isEmpty)
                            const Padding(
                              padding: EdgeInsets.symmetric(vertical: 14),
                              child: Text('从手机相册或文件选择图片；只上传到远程，不建立本地图库。',
                                  style: TextStyle(fontSize: 12.5, color: Colors.grey)),
                            )
                          else
                            ..._files.map((f) => ListTile(
                                  dense: true,
                                  contentPadding: EdgeInsets.zero,
                                  leading: const Icon(Icons.image_outlined),
                                  title: Text(f.name, maxLines: 1, overflow: TextOverflow.ellipsis),
                                  subtitle: Text(fmtBytes(f.size)),
                                  trailing: _busy
                                      ? null
                                      : IconButton(
                                          onPressed: () => setState(() => _files.remove(f)),
                                          icon: const Icon(Icons.close_rounded, size: 18),
                                        ),
                                )),
                          const SizedBox(height: 6),
                          Row(
                            children: [
                              FilledButton.tonalIcon(
                                onPressed: _busy ? null : _pick,
                                icon: const Icon(Icons.add_photo_alternate_outlined),
                                label: const Text('选择图片'),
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
                            items: const [
                              DropdownMenuItem(value: 'auto', child: Text('自动（按宽高比）')),
                              DropdownMenuItem(value: 'heng', child: Text('横图 heng')),
                              DropdownMenuItem(value: 'shu', child: Text('竖图 shu')),
                              DropdownMenuItem(value: 'avatar', child: Text('方形 avatar')),
                              DropdownMenuItem(value: 'emoticon', child: Text('表情包 emoticon')),
                              DropdownMenuItem(value: 'temporary', child: Text('临时 temporary')),
                            ],
                            onChanged: _busy ? null : (v) => setState(() => _category = v ?? 'auto'),
                          ),
                          if (_category == 'emoticon') ...[
                            const SizedBox(height: 10),
                            TextField(
                              controller: _themeCtrl,
                              enabled: !_busy,
                              decoration: const InputDecoration(
                                labelText: '表情包主题（留空归入「默认」）',
                                hintText: '例如：辟浪',
                              ),
                            ),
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
                              const Text('压缩质量', style: TextStyle(fontSize: 12.5)),
                              const SizedBox(width: 8),
                              Text('${_quality.round()}', style: const TextStyle(fontWeight: FontWeight.w600)),
                            ],
                          ),
                          Slider(
                            value: _quality,
                            min: 30,
                            max: 100,
                            divisions: 70,
                            label: '${_quality.round()}',
                            onChanged: _busy ? null : (v) => setState(() => _quality = v),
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
                    Text('$_label${_total == 0 ? '' : '（$_done/$_total）'}',
                        style: const TextStyle(fontSize: 12, color: Colors.grey)),
                    const SizedBox(height: 8),
                  ],
                  FilledButton.icon(
                    onPressed: _busy || _files.isEmpty || !settings.hasToken ? null : _start,
                    icon: _busy
                        ? const SizedBox(
                            width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                        : const Icon(Icons.cloud_upload_rounded),
                    label: Text(_busy ? '上传中…' : '开始上传（${_files.length}）'),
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
                            const SizedBox(height: 6),
                            for (final r in _results)
                              Padding(
                                padding: const EdgeInsets.symmetric(vertical: 4),
                                child: Row(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Icon(
                                      switch (r.status) {
                                        UploadStatus.ok => Icons.check_circle_rounded,
                                        UploadStatus.skipped => Icons.skip_next_rounded,
                                        UploadStatus.failed => Icons.error_rounded,
                                      },
                                      size: 18,
                                      color: switch (r.status) {
                                        UploadStatus.ok => Colors.green,
                                        UploadStatus.skipped => Colors.orange,
                                        UploadStatus.failed => Colors.redAccent,
                                      },
                                    ),
                                    const SizedBox(width: 8),
                                    Expanded(
                                      child: Column(
                                        crossAxisAlignment: CrossAxisAlignment.start,
                                        children: [
                                          Text(r.rel.isEmpty ? r.sourceName : r.rel,
                                              style: const TextStyle(fontSize: 12.5)),
                                          if (r.note.isNotEmpty)
                                            Text(r.note,
                                                style: const TextStyle(fontSize: 11, color: Colors.grey)),
                                        ],
                                      ),
                                    ),
                                  ],
                                ),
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
