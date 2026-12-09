import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'core/settings.dart';
import 'data/cdn_api.dart';
import 'data/github_api.dart';
import 'data/manifest.dart';

final tabIndexProvider = StateProvider<int>((ref) => 0);

class LibraryFilter {
  const LibraryFilter({this.category = 'all', this.theme = '', this.format = ''});
  final String category;
  final String theme;
  final String format;

  bool get isActive => category != 'all' || theme.isNotEmpty || format.isNotEmpty;

  LibraryFilter copyWith({String? category, String? theme, String? format}) => LibraryFilter(
        category: category ?? this.category,
        theme: theme ?? this.theme,
        format: format ?? this.format,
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
  @override
  Future<RemoteManifest> build() async {
    final settings = await ref.watch(settingsProvider.future);
    final cdn = ref.watch(cdnApiProvider);
    return cdn.fetchManifest(settings);
  }

  Future<void> refresh() async {
    final previous = state.valueOrNull;
    state = previous == null
        ? const AsyncValue.loading()
        : AsyncValue.data(previous);
    final settings = await ref.read(settingsProvider.future);
    final cdn = ref.read(cdnApiProvider);
    final result = await AsyncValue.guard(() => cdn.fetchManifest(settings));
    if (result.hasValue && previous != null) {
      final pending = previous.images
          .where((i) => i.hash == 'pending-cdn' || i.thumb.startsWith('http'))
          .where((i) => !result.value!.images.any((x) => x.rel == i.rel))
          .toList();
      if (pending.isNotEmpty) {
        state = AsyncValue.data(result.value!.copyWith(
          images: [...result.value!.images, ...pending],
          source: 'optimistic',
        ));
        return;
      }
    }
    state = result;
  }

  /// 上传/移动/删除成功后，用已知元数据乐观更新，避免等待 CDN 清单重建
  void addOptimistic(List<RemoteImage> images) {
    final current = state.valueOrNull;
    if (current == null) return;
    final map = <String, RemoteImage>{for (final i in current.images) i.rel: i};
    for (final i in images) {
      map[i.rel] = i;
    }
    state = AsyncValue.data(current.copyWith(
      images: map.values.toList(),
      generatedAt: DateTime.now(),
      source: 'optimistic',
    ));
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
