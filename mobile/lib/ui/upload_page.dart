import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/format.dart';
import '../core/paths.dart';
import '../core/settings.dart';
import '../data/fingerprint_store.dart';
import '../data/image_prepare.dart';
import '../data/manifest.dart';
import '../data/upload_prefs.dart';
import '../data/upload_service.dart';
import '../data/url_import.dart';
import '../platform/native_bridge.dart';
import '../providers.dart';
import 'gallery_picker_page.dart';
import 'link_sheet.dart';
import 'viewer_page.dart';

/// 本地原图预览的解码宽度：按屏幕物理宽度的 1.5 倍取值（下限 1080、上限 2400）。
/// 原因：手机原图常见 6000×8000，若按原尺寸解码单张就占约 190 MB，低端机必闪退；
/// 限制到屏幕量级后放大看细节仍够用，InteractiveViewer 负责缩放。
int _previewDecodeWidth(MediaQueryData media) {
  final physical = media.size.width * media.devicePixelRatio;
  return (physical * 1.5).clamp(1080, 2400).round();
}

class UploadPage extends ConsumerStatefulWidget {
  const UploadPage({super.key});

  @override
  ConsumerState<UploadPage> createState() => _UploadPageState();
}

class _PickedFile {
  const _PickedFile(this.file, this.name, this.size, {this.temporary = false});
  final File file;
  final String name;
  final int size;
  final bool temporary;
}

class _UploadPageState extends ConsumerState<UploadPage> {
  final List<_PickedFile> _files = [];
  final List<UploadResult> _results = [];
  final List<RemoteImage> _uploaded = [];
  final _scrollCtrl = ScrollController();
  final _prefsStore = UploadPrefsStore();
  bool _busy = false;
  bool _cancelRequested = false;
  int _done = 0;
  int _total = 0;
  String _label = '';

  bool _importing = false;
  int _importDone = 0;
  int _importTotal = 0;
  String _importLabel = '';
  bool _notifAsked = false;
  Timer? _prefsTimer;

  String _category = 'auto';
  String _format = 'keep';
  double _quality = 92;
  bool _stripMeta = true;
  String _onDuplicate = 'skip';
  bool _quickMode = true;
  bool _autoCopy = false;
  final _themeCtrl = TextEditingController();
  final _messageCtrl = TextEditingController();

  int get _totalBytes => _files.fold(0, (sum, f) => sum + f.size);
  bool get _largeBatch => _totalBytes > 80 * 1024 * 1024;

  // 表情包主题统计的缓存：build 里原来每次都遍历整个图库（1600+ 张），
  // 而上传时每张图至少触发两次 setState，等于每张图都要重算一遍。
  // 只要图库列表对象没变（identical）就直接复用上次的结果。
  List<RemoteImage>? _themeSource;
  List<MapEntry<String, int>>? _themeEntries;

  List<MapEntry<String, int>> _themeEntriesMemo(List<RemoteImage> images) {
    if (identical(images, _themeSource) && _themeEntries != null) {
      return _themeEntries!;
    }
    final themes = <String, int>{};
    for (final image in images) {
      if (image.category != 'emoticon') continue;
      final theme = image.theme.isEmpty ? '默认' : image.theme;
      themes[theme] = (themes[theme] ?? 0) + 1;
    }
    final entries = themes.entries.toList()
      ..sort((a, b) => b.value.compareTo(a.value));
    _themeSource = images;
    _themeEntries = entries;
    return entries;
  }

  @override
  void initState() {
    super.initState();
    _loadPrefs();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _consumeIncoming();
    });
  }

  @override
  void dispose() {
    _prefsTimer?.cancel();
    _themeCtrl.dispose();
    _messageCtrl.dispose();
    _scrollCtrl.dispose();
    super.dispose();
  }

  Future<void> _loadPrefs() async {
    final p = await _prefsStore.load();
    if (!mounted) return;
    setState(() {
      _category = p.category;
      _format = p.format;
      _quality = p.quality.toDouble();
      _stripMeta = p.stripMeta;
      _onDuplicate = p.onDuplicate;
      _quickMode = p.quickMode;
      _autoCopy = p.autoCopy;
      _themeCtrl.text = p.theme;
    });
  }

  Future<void> _savePrefs() async {
    final p = UploadPrefs(
      category: _category,
      theme: _themeCtrl.text,
      format: _format,
      quality: _quality.round(),
      stripMeta: _stripMeta,
      onDuplicate: _onDuplicate,
      quickMode: _quickMode,
      autoCopy: _autoCopy,
    );
    await _prefsStore.save(p);
  }

  void _schedulePrefsSave() {
    _prefsTimer?.cancel();
    _prefsTimer = Timer(const Duration(milliseconds: 400), () {
      unawaited(_savePrefs());
    });
  }

  void _updateOptions(VoidCallback fn) {
    setState(fn);
    _schedulePrefsSave();
  }

  String get _quickSummary {
    final cat = _category == 'auto'
        ? '自动分类'
        : (kCategoryNames[_category] ?? _category);
    final fmt = _format == 'keep'
        ? '保留原格式'
        : '转 ${_format.toUpperCase()}';
    final meta = _stripMeta ? '剥离拍摄信息' : '保留拍摄信息';
    final dup = _onDuplicate == 'skip' ? '重复跳过' : '重复保留';
    return '$cat · $fmt · $meta · $dup';
  }

  // ---------------- 队列 ----------------

  void _addPicked(List<_PickedFile> added) {
    if (added.isEmpty) return;
    setState(() {
      _files.addAll(added);
      _results.clear();
      _uploaded.clear();
    });
  }

  Future<void> _pick() async {
    if (_busy || _importing) return;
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
      _addPicked(added);
    } catch (e) {
      if (mounted) _toast('打开相册失败：$e');
    }
  }

  void _addImagePaths(List<String> paths) {
    final existing = _files.map((f) => f.file.path).toSet();
    final added = <_PickedFile>[];
    for (final path in paths) {
      if (path.isEmpty || existing.contains(path)) continue;
      final file = File(path);
      if (!file.existsSync()) continue;
      existing.add(path);
      final name = path.split(Platform.pathSeparator).last;
      added.add(_PickedFile(
        file,
        name,
        file.lengthSync(),
        temporary: true,
      ));
    }
    _addPicked(added);
    if (added.isNotEmpty) _toast('已加入 ${added.length} 张分享图片，确认后上传');
  }

  Future<void> _removeAt(int index) async {
    final item = _files[index];
    setState(() => _files.removeAt(index));
    await _deleteTemporary(item);
  }

  Future<void> _clearQueue() async {
    final items = List<_PickedFile>.of(_files);
    setState(() => _files.clear());
    for (final item in items) {
      await _deleteTemporary(item);
    }
  }

  Future<void> _deleteTemporary(_PickedFile item) async {
    if (!item.temporary) return;
    try {
      await item.file.delete();
    } catch (_) {}
  }

  void _consumeIncoming() {
    final incoming = ref.read(incomingShareProvider);
    if (incoming == null || incoming.isEmpty) return;
    ref.read(incomingShareProvider.notifier).state = null;
    _addImagePaths(incoming.imagePaths);
    if (incoming.urls.isNotEmpty) {
      unawaited(_importUrls(incoming.urls));
    }
  }

  // ---------------- URL 导入 ----------------

  Future<void> _showUrlDialog() async {
    if (_busy || _importing) return;
    final ctrl = TextEditingController();
    final text = await showDialog<String>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialog) => AlertDialog(
          title: const Text('从链接导入'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(
                controller: ctrl,
                autofocus: true,
                minLines: 3,
                maxLines: 6,
                decoration: const InputDecoration(
                  hintText: '每行一个图片链接，或直接粘贴整段文本',
                  border: OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: 6),
              Align(
                alignment: Alignment.centerLeft,
                child: TextButton.icon(
                  onPressed: () async {
                    final data = await Clipboard.getData(Clipboard.kTextPlain);
                    final value = data?.text ?? '';
                    if (value.isEmpty) return;
                    ctrl.text = value;
                    setDialog(() {});
                  },
                  icon: const Icon(Icons.paste_rounded, size: 17),
                  label: const Text('从剪贴板粘贴'),
                ),
              ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(context, ctrl.text),
              child: const Text('导入'),
            ),
          ],
        ),
      ),
    );
    ctrl.dispose();
    if (text == null || text.trim().isEmpty) return;
    final urls = extractUrls(text);
    if (urls.isEmpty) {
      _toast('没有识别到 http(s) 图片链接');
      return;
    }
    await _importUrls(urls);
  }

  Future<void> _importUrls(List<String> urls) async {
    if (urls.isEmpty || _importing || _busy) return;
    final unique = <String>[];
    final seen = <String>{};
    for (final u in urls) {
      if (seen.add(u)) unique.add(u);
    }
    setState(() {
      _importing = true;
      _importDone = 0;
      _importTotal = unique.length;
      _importLabel = '准备下载…';
    });
    try {
      final batch = await downloadUrls(
        unique,
        onProgress: (done, total, label) {
          if (!mounted) return;
          setState(() {
            _importDone = done;
            _importTotal = total;
            _importLabel = label;
          });
        },
      );
      if (!mounted) return;
      final added = <_PickedFile>[];
      for (final item in batch.items) {
        added.add(_PickedFile(
          item.file,
          item.name,
          item.size,
          temporary: true,
        ));
      }
      _addPicked(added);
      if (batch.errors.isNotEmpty) {
        await _showImportErrors(batch.errors);
      } else if (added.isNotEmpty) {
        _toast('已加入 ${added.length} 张链接图片');
      }
    } catch (e) {
      if (mounted) _toast('导入失败：$e');
    } finally {
      if (mounted) {
        setState(() {
          _importing = false;
          _importLabel = '';
        });
      }
    }
  }

  Future<void> _showImportErrors(List<String> errors) async {
    await showDialog<void>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text('有 ${errors.length} 个链接导入失败'),
        content: SizedBox(
          width: double.maxFinite,
          child: ListView(
            shrinkWrap: true,
            children: [
              for (final e in errors.take(8))
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 3),
                  child: Text(e, style: const TextStyle(fontSize: 12)),
                ),
              if (errors.length > 8)
                Text('…还有 ${errors.length - 8} 个',
                    style: const TextStyle(fontSize: 12, color: Colors.grey)),
            ],
          ),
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

  // ---------------- 上传 ----------------

  Future<void> _runUpload(List<_PickedFile> batch) async {
    final settings = ref.read(settingsProvider).valueOrNull;
    if (settings == null) return;
    if (!settings.hasToken) {
      _toast('请先在设置中填写 GitHub Token');
      ref.read(tabIndexProvider.notifier).state = 3;
      return;
    }
    if (batch.isEmpty || _busy || _importing) return;
    _prefsTimer?.cancel();
    unawaited(_savePrefs());
    setState(() {
      _busy = true;
      _cancelRequested = false;
      _done = 0;
      _total = batch.length;
      _label = '准备上传…';
    });
    ref.read(uploadTaskProvider.notifier).state = UploadTask(
      done: 0,
      total: batch.length,
      label: '准备上传…',
    );
    if (!_notifAsked) {
      _notifAsked = true;
      unawaited(NativeBridge.requestNotificationPermission());
    }
    unawaited(NativeBridge.setKeepScreenOn(true));
    unawaited(NativeBridge.setCpuWakeLock(true));
    unawaited(NativeBridge.notify(
      title: '开始上传',
      body: '${batch.length} 张图片',
    ));

    try {
      final service = UploadService(
        settings: settings,
        github: ref.read(githubApiProvider),
        fingerprints: ref.read(fingerprintStoreProvider),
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
        batch.map((f) => f.file).toList(),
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
          hash: r.contentHash.isEmpty ? 'pending-cdn' : r.contentHash,
          pending: true,
          repoPathOverride: '${settings.imageRoot}/${r.rel}',
        ));
      }
      if (uploaded.isNotEmpty) {
        ref.read(libraryProvider.notifier).addOptimistic(uploaded);
      }

      final batchPaths = batch.map((f) => f.file.path).toSet();
      final donePaths = results
          .where((r) => r.status != UploadStatus.failed && r.sourcePath.isNotEmpty)
          .map((r) => r.sourcePath)
          .toSet();
      final okCount = results.where((r) => r.status == UploadStatus.ok).length;
      final skippedCount = results.where((r) => r.status == UploadStatus.skipped).length;
      final failedCount = results.where((r) => r.status == UploadStatus.failed).length;

      if (!mounted) return;
      final cancelled = _cancelRequested;
      setState(() {
        _busy = false;
        _cancelRequested = false;
        _files.removeWhere((f) => donePaths.contains(f.file.path));
        _results.removeWhere((r) => batchPaths.contains(r.sourcePath));
        _results.addAll(results);
        final map = <String, RemoteImage>{
          for (final i in _uploaded) i.rel: i,
        };
        for (final i in uploaded) {
          map[i.rel] = i;
        }
        _uploaded
          ..clear()
          ..addAll(map.values);
        _label = cancelled
            ? '已取消：成功 $okCount · 跳过 $skippedCount'
            : '上传完成：成功 $okCount · 跳过 $skippedCount · 失败 $failedCount';
      });
      // 删除已经处理完的临时文件
      for (final item in batch) {
        if (donePaths.contains(item.file.path)) {
          await _deleteTemporary(item);
        }
      }
      if (_autoCopy && uploaded.isNotEmpty) {
        await _copyLinkFor(uploaded.first, settings);
      }
      if (!mounted) return;
      _scrollToBottom();
      unawaited(NativeBridge.notify(
        title: cancelled ? '上传已取消' : '上传完成',
        body: '成功 $okCount · 跳过 $skippedCount · 失败 $failedCount',
      ));
    } catch (e) {
      if (!mounted) return;
      setState(() => _busy = false);
      _toast('上传失败：$e');
      unawaited(NativeBridge.notify(title: '上传失败', body: '$e'));
    } finally {
      if (mounted) {
        ref.read(uploadTaskProvider.notifier).state = null;
        setState(() => _cancelRequested = false);
      }
      unawaited(NativeBridge.setKeepScreenOn(false));
      unawaited(NativeBridge.setCpuWakeLock(false));
    }
  }

  void _scrollToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scrollCtrl.hasClients) return;
      _scrollCtrl.animateTo(
        _scrollCtrl.position.maxScrollExtent,
        duration: const Duration(milliseconds: 260),
        curve: Curves.easeOut,
      );
    });
  }

  Future<void> _retryOne(UploadResult result) async {
    for (final item in _files) {
      if (item.file.path == result.sourcePath) {
        await _runUpload([item]);
        return;
      }
    }
    _toast('源文件已不在队列，请重新选择');
  }

  Future<void> _copyResult(UploadResult result, AppSettings settings) async {
    if (result.rel.isEmpty) return;
    final route = await _prefsStore.loadLinkRoute();
    final url = linkFor(
      rel: result.rel,
      owner: settings.owner,
      repo: settings.repo,
      branch: settings.branch,
      cdnBase: settings.cdnBase,
      imageRoot: settings.imageRoot,
      type: route,
    );
    await Clipboard.setData(ClipboardData(text: url));
    if (mounted) _toast('已复制原图链接');
  }

  Future<void> _copyLinkFor(RemoteImage image, AppSettings settings) async {
    final route = await _prefsStore.loadLinkRoute();
    final url = linkFor(
      rel: image.rel,
      owner: settings.owner,
      repo: settings.repo,
      branch: settings.branch,
      cdnBase: settings.cdnBase,
      imageRoot: settings.imageRoot,
      type: route,
    );
    await Clipboard.setData(ClipboardData(text: url));
    if (mounted) _toast('已复制第一张图片链接');
  }

  void _previewQueue(int index) {
    final files = List<_PickedFile>.of(_files);
    if (files.isEmpty) return;
    final controller = PageController(
      initialPage: index.clamp(0, files.length - 1),
    );
    var current = index.clamp(0, files.length - 1);
    // 弹窗内预览的是手机相册里的原图（常见 6000×8000 / 几十 MB），
    // 直接用 Image.file 会按原尺寸解码（6000×8000×4 ≈ 190 MB）导致低端机闪退，
    // 因此这里统一按屏幕物理宽度限制解码尺寸；缩放仍由 InteractiveViewer 负责。
    final decodeWidth = _previewDecodeWidth(MediaQuery.of(context));
    showDialog<void>(
      context: context,
      builder: (context) => Dialog(
        backgroundColor: Colors.black,
        insetPadding: const EdgeInsets.all(8),
        child: StatefulBuilder(
          builder: (context, setDialog) => Stack(
            children: [
              SizedBox(
                height: MediaQuery.of(context).size.height * 0.82,
                child: PageView.builder(
                  controller: controller,
                  onPageChanged: (v) => setDialog(() => current = v),
                  itemCount: files.length,
                  itemBuilder: (context, i) => InteractiveViewer(
                    minScale: 1,
                    maxScale: 5,
                    child: Center(
                      child: Image.file(
                        files[i].file,
                        fit: BoxFit.contain,
                        cacheWidth: decodeWidth,
                        filterQuality: FilterQuality.medium,
                      ),
                    ),
                  ),
                ),
              ),
              Positioned(
                top: 4,
                right: 4,
                child: IconButton(
                  color: Colors.white,
                  onPressed: () => Navigator.pop(context),
                  icon: const Icon(Icons.close_rounded),
                ),
              ),
              Positioned(
                left: 0,
                right: 0,
                bottom: 8,
                child: Text(
                  '${current + 1} / ${files.length} · ${files[current].name}',
                  textAlign: TextAlign.center,
                  style: const TextStyle(color: Colors.white, fontSize: 12),
                ),
              ),
            ],
          ),
        ),
      ),
    ).whenComplete(controller.dispose);
  }

  Future<void> _openResult(UploadResult result, AppSettings settings) async {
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
      // 与队列预览一致：本地原图按屏幕物理宽度限制解码，避免整张原图进内存
      final decodeWidth = _previewDecodeWidth(MediaQuery.of(context));
      showDialog<void>(
        context: context,
        builder: (context) => Dialog(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Flexible(
                child: InteractiveViewer(
                  child: Image.file(
                    File(result.sourcePath),
                    fit: BoxFit.contain,
                    cacheWidth: decodeWidth,
                    filterQuality: FilterQuality.medium,
                  ),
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

  void _toast(String text) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  Widget _queueTrailing(int index) {
    if (!_busy) {
      return IconButton(
        onPressed: () => _removeAt(index),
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
    ref.listen<IncomingShare?>(incomingShareProvider, (_, next) {
      if (next == null || next.isEmpty) return;
      Future.microtask(() {
        if (mounted) _consumeIncoming();
      });
    });
    final themeEntries = _themeEntriesMemo(ref.watch(libraryImagesProvider));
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
                              child: Text('从手机相册选择，或从链接/系统分享导入；只上传到远程，不建立本地图库。',
                                  style: TextStyle(fontSize: 12.5, color: Colors.grey)),
                            )
                          else ...[
                            if (_largeBatch)
                              Padding(
                                padding: const EdgeInsets.only(bottom: 6),
                                child: Text(
                                  '总大小 ${fmtBytes(_totalBytes)}，会分 ${(_totalBytes / (40 * 1024 * 1024)).ceil()} 批提交。',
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
                                leading: GestureDetector(
                                  onTap: _busy ? null : () => _previewQueue(i),
                                  child: _LocalThumb(file: _files[i].file),
                                ),
                                title: Text(_files[i].name,
                                    maxLines: 1, overflow: TextOverflow.ellipsis),
                                subtitle: Text(
                                  '${fmtBytes(_files[i].size)}'
                                  '${extOf(_files[i].name).isEmpty ? '' : ' · ${extOf(_files[i].name).toUpperCase()}'}'
                                  '${_files[i].temporary ? ' · 导入' : ''}',
                                  style: const TextStyle(fontSize: 11.5),
                                ),
                                trailing: _busy
                                    ? _queueTrailing(i)
                                    : Row(
                                        mainAxisSize: MainAxisSize.min,
                                        children: [
                                          IconButton(
                                            tooltip: '移除',
                                            onPressed: () => _removeAt(i),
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
                          if (_importing) ...[
                            const SizedBox(height: 8),
                            LinearProgressIndicator(
                              value: _importTotal == 0
                                  ? null
                                  : _importDone / _importTotal,
                            ),
                            const SizedBox(height: 4),
                            Text(
                              '$_importLabel${_importTotal == 0 ? '' : '（$_importDone/$_importTotal）'}',
                              style: const TextStyle(fontSize: 11.5, color: Colors.grey),
                            ),
                          ],
                          const SizedBox(height: 6),
                          Wrap(
                            spacing: 8,
                            runSpacing: 4,
                            children: [
                              FilledButton.tonalIcon(
                                onPressed: _busy || _importing ? null : _pick,
                                icon: const Icon(Icons.add_photo_alternate_outlined),
                                label: const Text('从相册选择'),
                              ),
                              OutlinedButton.icon(
                                onPressed: _busy || _importing ? null : _showUrlDialog,
                                icon: const Icon(Icons.link_rounded),
                                label: const Text('从链接导入'),
                              ),
                              if (_files.isNotEmpty)
                                TextButton(
                                  onPressed:
                                      _busy ? null : () => unawaited(_clearQueue()),
                                  child: const Text('清空'),
                                ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(height: 8),
                  Card(
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            children: [
                              const Expanded(
                                child: Text('上传选项',
                                    style: TextStyle(fontWeight: FontWeight.w600)),
                              ),
                              Switch(
                                value: _quickMode,
                                onChanged: _busy
                                    ? null
                                    : (v) => _updateOptions(() => _quickMode = v),
                              ),
                              const Text('快速模式',
                                  style: TextStyle(fontSize: 12, color: Colors.grey)),
                            ],
                          ),
                          if (_quickMode) ...[
                            const SizedBox(height: 2),
                            Text(_quickSummary,
                                style: const TextStyle(fontSize: 12.5)),
                            const SizedBox(height: 6),
                            Text(
                              '快速模式使用自动分类、当前格式与隐私选项；需要固定目录或表情包主题时展开。',
                              style: TextStyle(fontSize: 11, color: scheme.outline),
                            ),
                            SwitchListTile(
                              contentPadding: EdgeInsets.zero,
                              value: _autoCopy,
                              onChanged: _busy
                                  ? null
                                  : (v) => _updateOptions(() => _autoCopy = v),
                              title: const Text('上传后自动复制第一张链接',
                                  style: TextStyle(fontSize: 13)),
                              subtitle: const Text('使用链接面板里最近一次选择的线路',
                                  style: TextStyle(fontSize: 11)),
                            ),
                            const SizedBox(height: 4),
                            TextButton.icon(
                              onPressed: _busy
                                  ? null
                                  : () => _updateOptions(() => _quickMode = false),
                              icon: const Icon(Icons.tune_rounded, size: 17),
                              label: const Text('调整选项'),
                            ),
                          ] else ...[
                            DropdownButtonFormField<String>(
                              key: ValueKey('cat-$_category'),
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
                              onChanged: _busy
                                  ? null
                                  : (v) => _updateOptions(
                                      () => _category = v ?? 'auto'),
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
                                onChanged: (_) {
                                  setState(() {});
                                  _schedulePrefsSave();
                                },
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
                                          : (_) => _updateOptions(
                                              () => _themeCtrl.text = ''),
                                    ),
                                    for (final entry in themeEntries.take(8))
                                      ChoiceChip(
                                        label: Text('${entry.key} ${entry.value}'),
                                        selected:
                                            _themeCtrl.text.trim() == entry.key,
                                        onSelected: _busy
                                            ? null
                                            : (_) => _updateOptions(
                                                () => _themeCtrl.text = entry.key),
                                      ),
                                  ],
                                ),
                              ],
                            ],
                            const SizedBox(height: 10),
                            DropdownButtonFormField<String>(
                              key: ValueKey('fmt-$_format'),
                              initialValue: _format,
                              decoration: const InputDecoration(labelText: '格式转换'),
                              items: const [
                                DropdownMenuItem(value: 'keep', child: Text('保留原格式')),
                                DropdownMenuItem(value: 'jpg', child: Text('统一转 JPG')),
                                DropdownMenuItem(value: 'png', child: Text('统一转 PNG')),
                                DropdownMenuItem(value: 'webp', child: Text('统一转 WebP')),
                              ],
                              onChanged: _busy
                                  ? null
                                  : (v) => _updateOptions(
                                      () => _format = v ?? 'keep'),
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
                                  ? (v) => _updateOptions(() => _quality = v)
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
                              onChanged: _busy
                                  ? null
                                  : (v) => _updateOptions(() => _stripMeta = v),
                              title: const Text('剥离拍摄信息',
                                  style: TextStyle(fontSize: 13)),
                              subtitle: const Text('保护隐私，保留方向校正',
                                  style: TextStyle(fontSize: 11)),
                            ),
                            const SizedBox(height: 4),
                            DropdownButtonFormField<String>(
                              key: ValueKey('dup-$_onDuplicate'),
                              initialValue: _onDuplicate,
                              decoration: const InputDecoration(labelText: '完全重复时'),
                              items: const [
                                DropdownMenuItem(value: 'skip', child: Text('跳过（推荐）')),
                                DropdownMenuItem(value: 'keep', child: Text('仍然保留')),
                              ],
                              onChanged: _busy
                                  ? null
                                  : (v) => _updateOptions(
                                      () => _onDuplicate = v ?? 'skip'),
                            ),
                            SwitchListTile(
                              contentPadding: EdgeInsets.zero,
                              value: _autoCopy,
                              onChanged: _busy
                                  ? null
                                  : (v) => _updateOptions(() => _autoCopy = v),
                              title: const Text('上传后自动复制第一张链接',
                                  style: TextStyle(fontSize: 13)),
                              subtitle: const Text('使用链接面板里最近一次选择的线路',
                                  style: TextStyle(fontSize: 11)),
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
                                    ref.read(uploadTaskProvider.notifier).state =
                                        UploadTask(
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
                    onPressed: _busy || _importing || _files.isEmpty || !settings.hasToken
                        ? null
                        : () => _runUpload(List<_PickedFile>.of(_files)),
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
                                onPressed: () => _runUpload(List<_PickedFile>.of(_files)),
                                icon: const Icon(Icons.refresh_rounded, size: 17),
                                label: Text('重试队列中的文件（${_files.length}）'),
                              ),
                            ],
                            const SizedBox(height: 6),
                            for (final r in _results)
                              _ResultRow(
                                result: r,
                                onTap: () => _openResult(r, settings),
                                onCopy:
                                    r.rel.isEmpty ? null : () => _copyResult(r, settings),
                                onRetry: r.status == UploadStatus.failed && !_busy
                                    ? () => _retryOne(r)
                                    : null,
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
  const _ResultRow({
    required this.result,
    this.onTap,
    this.onCopy,
    this.onRetry,
  });
  final UploadResult result;
  final VoidCallback? onTap;
  final VoidCallback? onCopy;
  final VoidCallback? onRetry;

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
            if (onRetry != null)
              IconButton(
                tooltip: '重试这张',
                visualDensity: VisualDensity.compact,
                onPressed: onRetry,
                icon: const Icon(Icons.refresh_rounded, size: 17),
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
