import 'package:flutter/foundation.dart';

import '../core/dhash.dart';
import '../core/settings.dart';
import 'cdn_api.dart';
import 'fingerprint_store.dart';
import 'manifest.dart';

class DupGroup {
  const DupGroup({required this.kind, required this.images});
  final String kind; // exact / similar
  final List<RemoteImage> images;
}

class SimilarMatch {
  const SimilarMatch({
    required this.image,
    required this.distance,
    this.exact = false,
  });

  final RemoteImage image;
  final int distance;
  final bool exact;
}

class DedupProgress {
  const DedupProgress(this.done, this.total, this.label);
  final int done;
  final int total;
  final String label;
}

class DedupService {
  DedupService({
    required this.settings,
    required this.cdn,
    FingerprintStore? fingerprints,
  }) : fingerprints = fingerprints ?? FingerprintStore();

  final AppSettings settings;
  final CdnApi cdn;
  final FingerprintStore fingerprints;

  /// 精确重复：CDN 清单的 hash 来自源文件内容，同内容图片 hash 相同
  List<DupGroup> exactGroups(List<RemoteImage> images) {
    final map = <String, List<RemoteImage>>{};
    for (final i in images) {
      if (!i.hasContentHash) continue;
      map.putIfAbsent(i.hash, () => []).add(i);
    }
    return map.values
        .where((g) => g.length > 1)
        .map((g) => DupGroup(kind: 'exact', images: g))
        .toList();
  }

  Future<List<int>?> _dhashOf(
    RemoteImage image, {
    bool persist = true,
  }) async {
    final key = image.hash.trim();
    if (key.isNotEmpty && key != 'pending-cdn') {
      final cached = await fingerprints.get(key);
      if (cached != null) return cached.dhash;
    }
    try {
      final bytes = await cdn.fetchBytes(image.thumbUrl(settings.cdnBase));
      final hash = await compute(dhashOfBytes, bytes);
      if (persist && key.isNotEmpty && key != 'pending-cdn') {
        await fingerprints.setMemory(key, hash, image.rel);
      }
      return hash;
    } catch (_) {
      return null;
    }
  }

  Future<List<DupGroup>> similarGroups(
    List<RemoteImage> images, {
    int threshold = 7,
    void Function(DedupProgress)? onProgress,
    bool Function()? isCancelled,
  }) async {
    final candidates = images.where((i) => i.thumb.isNotEmpty || i.large.isNotEmpty).toList();
    final hashes = List<List<int>?>.filled(candidates.length, null);
    var done = 0;
    var cursor = 0;
    var cancelled = false;
    const workers = 4;
    Future<void> worker() async {
      while (true) {
        if (isCancelled?.call() ?? false) {
          cancelled = true;
          return;
        }
        final idx = cursor++;
        if (idx >= candidates.length) return;
        hashes[idx] = await _dhashOf(candidates[idx]);
        done++;
        onProgress?.call(DedupProgress(done, candidates.length, '计算指纹'));
      }
    }

    await Future.wait(List.generate(workers, (_) => worker()));
    await fingerprints.flush();
    if (cancelled || (isCancelled?.call() ?? false)) return const [];

    final parent = List<int>.generate(candidates.length, (i) => i);
    int find(int x) {
      while (parent[x] != x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    }

    void union(int a, int b) {
      final ra = find(a);
      final rb = find(b);
      if (ra != rb) parent[rb] = ra;
    }

    var pairs = 0;
    var lastReport = 0;
    for (var i = 0; i < candidates.length; i++) {
      final hi = hashes[i];
      if (hi == null) continue;
      for (var j = i + 1; j < candidates.length; j++) {
        final hj = hashes[j];
        if (hj == null) continue;
        if (dhashDistance(hi, hj) <= threshold) union(i, j);
        pairs++;
        if (pairs - lastReport > 20000) {
          lastReport = pairs;
          onProgress?.call(DedupProgress(candidates.length, candidates.length, '比对 $pairs 对'));
          await Future<void>.delayed(Duration.zero);
          if (isCancelled?.call() ?? false) return const [];
        }
      }
    }

    final groups = <int, List<RemoteImage>>{};
    for (var i = 0; i < candidates.length; i++) {
      if (hashes[i] == null) continue;
      final root = find(i);
      groups.putIfAbsent(root, () => []).add(candidates[i]);
    }
    return groups.values
        .where((g) => g.length > 1)
        .map((g) => DupGroup(kind: 'similar', images: g))
        .toList()
      ..sort((a, b) => b.images.length.compareTo(a.images.length));
  }

  /// 单图找相似：默认只看同分类（表情包同主题），减少下载量。
  Future<List<SimilarMatch>> findSimilar(
    RemoteImage target,
    List<RemoteImage> pool, {
    int threshold = 7,
    bool sameCategoryOnly = true,
    void Function(DedupProgress)? onProgress,
    bool Function()? isCancelled,
  }) async {
    final targetHash = await _dhashOf(target, persist: true);
    if (targetHash == null) {
      throw CdnException('无法读取目标图片指纹');
    }
    final candidates = pool.where((i) {
      if (i.rel == target.rel) return false;
      if (i.thumb.isEmpty && i.large.isEmpty) return false;
      if (!sameCategoryOnly) return true;
      if (i.category != target.category) return false;
      if (target.category == 'emoticon' && i.theme != target.theme) return false;
      return true;
    }).toList();

    final out = <SimilarMatch>[];
    var done = 0;
    var cursor = 0;
    var cancelled = false;
    const workers = 4;

    Future<void> worker() async {
      while (true) {
        if (isCancelled?.call() ?? false) {
          cancelled = true;
          return;
        }
        final idx = cursor++;
        if (idx >= candidates.length) return;
        final image = candidates[idx];
        final hash = await _dhashOf(image);
        if (hash != null) {
          final distance = dhashDistance(targetHash, hash);
          final exact = target.hasContentHash && image.hasContentHash && image.hash == target.hash;
          if (exact || distance <= threshold) {
            out.add(SimilarMatch(
              image: image,
              distance: exact ? 0 : distance,
              exact: exact,
            ));
          }
        }
        done++;
        onProgress?.call(DedupProgress(done, candidates.length, '比对相似图片'));
      }
    }

    await Future.wait(List.generate(workers, (_) => worker()));
    await fingerprints.flush();
    if (cancelled || (isCancelled?.call() ?? false)) return const [];
    out.sort((a, b) {
      if (a.exact != b.exact) return a.exact ? -1 : 1;
      final d = a.distance.compareTo(b.distance);
      return d != 0 ? d : a.image.rel.compareTo(b.image.rel);
    });
    return out;
  }
}

RemoteImage bestOfGroup(List<RemoteImage> group) {
  RemoteImage score(RemoteImage a, RemoteImage b) {
    const priority = {'heng': 3, 'avatar': 2, 'shu': 1, 'emoticon': 1};
    final pa = priority[a.category] ?? 0;
    final pb = priority[b.category] ?? 0;
    if (pa != pb) return pa > pb ? a : b;
    final aa = a.width * a.height;
    final ab = b.width * b.height;
    if (aa != ab) return aa > ab ? a : b;
    return a.size >= b.size ? a : b;
  }

  var best = group.first;
  for (final i in group.skip(1)) {
    best = score(best, i);
  }
  return best;
}
