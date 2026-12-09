import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'core/settings.dart';
import 'data/cdn_api.dart';
import 'data/github_api.dart';
import 'data/manifest.dart';
import 'data/manifest_cache.dart';

final tabIndexProvider = StateProvider<int>((ref) => 0);

/// 系统分享进来的图片路径 / 文本里的链接，等待上传页消费
class IncomingShare {
  const IncomingShare({this.imagePaths = const [], this.urls = const []});
  final List<String> imagePaths;
  final List<String> urls;

  bool get isEmpty => imagePaths.isEmpty && urls.isEmpty;
  int get count => imagePaths.length + urls.length;
}

final incomingShareProvider = StateProvider<IncomingShare?>((ref) => null);

class LibraryFilter {
  const LibraryFilter({
    this.category = 'all',
    this.theme = '',
    this.format = '',
    this.minSize = 0,
    this.minWidth = 0,
  });

  final String category;
  final String theme;
  final String format;
  final int minSize;
  final int minWidth;

  bool get isActive =>
      category != 'all' ||
      theme.isNotEmpty ||
      format.isNotEmpty ||
      minSize > 0 ||
      minWidth > 0;

  LibraryFilter copyWith({
    String? category,
    String? theme,
    String? format,
    int? minSize,
    int? minWidth,
  }) =>
      LibraryFilter(
        category: category ?? this.category,
        theme: theme ?? this.theme,
        format: format ?? this.format,
        minSize: minSize ?? this.minSize,
        minWidth: minWidth ?? this.minWidth,
      );
}

final libraryFilterProvider =
    StateProvider<LibraryFilter>((ref) => const LibraryFilter());

class UploadTask {
  const UploadTask({
    required this.done,
    required this.total,
    required this.label,
    this.busy = true,
  });
  final int done;
  final int total;
  final String label;
  final bool busy;
}

final uploadTaskProvider = StateProvider<UploadTask?>((ref) => null);

final cdnApiProvider = Provider((ref) => CdnApi());

final githubApiProvider = Provider((ref) {
  final settings = ref.watch(settingsProvider).valueOrNull;
  if (settings == null) throw StateError('设置尚未加载');
  return GithubApi(settings: settings);
});

class LibraryNotifier extends AsyncNotifier<RemoteManifest> {
  String _etag = '';

  @override
  Future<RemoteManifest> build() async {
    final settings = await ref.watch(settingsProvider.future);
    final cdn = ref.watch(cdnApiProvider);
    _etag = '';
    CachedManifestData? cached;
    try {
      cached = await cdn.loadCachedManifest(settings);
    } catch (_) {}
    if (cached != null) {
      _etag = cached.etag;
      return cached.manifest.copyWith(stale: true);
    }
    final result = await cdn.fetchManifestResult(settings);
    _etag = result.etag ?? '';
    final manifest = result.manifest;
    if (manifest == null) throw CdnException('图片清单为空');
    return manifest;
  }

  Future<void> refresh({bool silent = false, bool force = false}) async {
    final previous = state.valueOrNull;
    state = previous == null
        ? const AsyncValue.loading()
        : AsyncValue.data(previous);
    final settings = await ref.read(settingsProvider.future);
    final cdn = ref.read(cdnApiProvider);
    try {
      final result = await cdn.fetchManifestResult(
        settings,
        force: force,
        etag: _etag,
      );
      if (result.notModified) {
        if (previous != null) {
          state = AsyncValue.data(previous.copyWith(stale: false));
        }
        return;
      }
      final fresh = result.manifest!;
      _etag = result.etag ?? _etag;
      final images = previous == null
          ? fresh.images
          : _mergePending(fresh, previous.images);
      state = AsyncValue.data(fresh.copyWith(
        images: images,
        source: images.length == fresh.images.length ? fresh.source : 'optimistic',
        stale: false,
      ));
    } catch (e, st) {
      if (previous != null) {
        state = AsyncValue.data(previous.copyWith(stale: true));
      } else {
        state = AsyncValue.error(e, st);
      }
    }
  }

  /// 本机写操作完成后保留 pending 条目，直到 CDN manifest 真正追上：
  /// - 同 rel 且 hash 一致：清单已重建，丢弃 pending；
  /// - 同 rel 但 hash 不同：旋转/换图后清单还是旧字节，保留 pending；
  /// - rel 不存在但 hash 出现在别的 rel：已移动，丢弃；
  /// - 其余（新上传/改名尚未进清单）：保留。
  List<RemoteImage> _mergePending(
    RemoteManifest fresh,
    List<RemoteImage> previous,
  ) {
    final pending = previous.where((i) => i.pending).toList();
    if (pending.isEmpty) return fresh.images;
    final freshByRel = <String, RemoteImage>{
      for (final i in fresh.images) i.rel: i,
    };
    final freshHashes = <String>{
      for (final i in fresh.images)
        if (i.hasContentHash) i.hash,
    };
    final keep = <RemoteImage>[];
    for (final p in pending) {
      final same = freshByRel[p.rel];
      if (same != null) {
        // 清单已经有这个路径：旧式 pending-cdn 直接让位；内容 hash 一致则已追上。
        if (!p.hasContentHash || same.hash == p.hash) continue;
        keep.add(p);
        continue;
      }
      if (p.hasContentHash) {
        final fromRel = p.pendingFromRel;
        // 改名/移动后的清单还没重建：旧路径仍在，且 hash 未变
        if (fromRel != null &&
            freshByRel[fromRel]?.hash == p.hash &&
            p.hash.isNotEmpty) {
          keep.add(p);
          continue;
        }
        // 清单已经重建：hash 出现在新路径上，旧 pending 可以丢弃
        if (freshHashes.contains(p.hash)) continue;
      }
      keep.add(p);
    }
    if (keep.isEmpty) return fresh.images;
    final map = <String, RemoteImage>{
      for (final i in fresh.images) i.rel: i,
    };
    for (final k in keep) {
      map[k.rel] = k;
    }
    return map.values.toList();
  }

  /// 上传/移动/删除成功后，用已知元数据乐观更新，避免等待 CDN 清单重建
  void addOptimistic(List<RemoteImage> images) {
    final current = state.valueOrNull;
    if (current == null) return;
    final map = <String, RemoteImage>{
      for (final i in current.images) i.rel: i,
    };
    for (final i in images) {
      map[i.rel] = i.pending ? i : i.copyWith(pending: true);
    }
    state = AsyncValue.data(current.copyWith(
      images: map.values.toList(),
      generatedAt: DateTime.now(),
      source: 'optimistic',
    ));
  }

  /// 同一路径的内容更新（旋转）用替换而不是新增
  void replaceOptimistic(RemoteImage image) {
    addOptimistic([image]);
  }

  void removeOptimistic(Iterable<String> rels) {
    final current = state.valueOrNull;
    if (current == null) return;
    final remove = rels.toSet();
    state = AsyncValue.data(current.copyWith(
      images: current.images.where((i) => !remove.contains(i.rel)).toList(),
      generatedAt: DateTime.now(),
      source: 'optimistic',
    ));
  }
}

final libraryProvider =
    AsyncNotifierProvider<LibraryNotifier, RemoteManifest>(LibraryNotifier.new);

/// 当前已加载的图片（未加载完成时为空）
final libraryImagesProvider = Provider<List<RemoteImage>>((ref) {
  return ref.watch(libraryProvider).valueOrNull?.images ?? const [];
});
