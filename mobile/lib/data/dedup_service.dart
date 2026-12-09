import 'package:flutter/foundation.dart';
import 'package:image/image.dart' as img;

import '../core/settings.dart';
import 'cdn_api.dart';
import 'manifest.dart';

class DupGroup {
  const DupGroup({required this.kind, required this.images});
  final String kind; // exact / similar
  final List<RemoteImage> images;
}

class DedupProgress {
  const DedupProgress(this.done, this.total, this.label);
  final int done;
  final int total;
  final String label;
}

List<int> _dhashBytes(Uint8List bytes) {
  final image = img.decodeImage(bytes);
  if (image == null) return const [0, 0];
  final small = img.copyResize(
    image,
    width: 9,
    height: 8,
    interpolation: img.Interpolation.average,
  );
  var hi = 0;
  var lo = 0;
  var bit = 0;
  for (var y = 0; y < 8; y++) {
    for (var x = 0; x < 8; x++) {
      final a = small.getPixel(x, y).luminance;
      final b = small.getPixel(x + 1, y).luminance;
      final one = a > b ? 1 : 0;
      if (bit < 32) {
        hi = (hi << 1) | one;
      } else {
        lo = (lo << 1) | one;
      }
      bit++;
    }
  }
  return [hi & 0xFFFFFFFF, lo & 0xFFFFFFFF];
}

int _pop32(int v) {
  var x = v & 0xFFFFFFFF;
  x = x - ((x >> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >> 2) & 0x33333333);
  x = (x + (x >> 4)) & 0x0F0F0F0F;
  return (x * 0x01010101) & 0xFFFFFFFF;
}

int _distance(List<int> a, List<int> b) => _pop32(a[0] ^ b[0]) + _pop32(a[1] ^ b[1]);

class DedupService {
  DedupService({required this.settings, required this.cdn});
  final AppSettings settings;
  final CdnApi cdn;

  /// 精确重复：CDN 清单的 hash 来自源文件内容，同内容图片 hash 相同
  List<DupGroup> exactGroups(List<RemoteImage> images) {
    final map = <String, List<RemoteImage>>{};
    for (final i in images) {
      if (i.hash.isEmpty || i.hash == 'pending-cdn') continue;
      map.putIfAbsent(i.hash, () => []).add(i);
    }
    return map.values
        .where((g) => g.length > 1)
        .map((g) => DupGroup(kind: 'exact', images: g))
        .toList();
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
        final image = candidates[idx];
        try {
          final bytes = await cdn.fetchBytes(image.thumbUrl(settings.cdnBase));
          hashes[idx] = await compute(_dhashBytes, bytes);
        } catch (_) {
          hashes[idx] = null;
        }
        done++;
        onProgress?.call(DedupProgress(done, candidates.length, '计算指纹'));
      }
    }

    await Future.wait(List.generate(workers, (_) => worker()));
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
        if (_distance(hi, hj) <= threshold) union(i, j);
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
