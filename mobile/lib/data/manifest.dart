import '../core/paths.dart';

String _joinCdn(String base, String path) {
  final b = base.trim().replaceAll(RegExp(r'/+$'), '');
  return b.isEmpty ? path : '$b/$path';
}

class RemoteImage {
  const RemoteImage({
    required this.rel,
    required this.size,
    required this.width,
    required this.height,
    this.hash = '',
    this.thumb = '',
    this.large = '',
    this.animated = false,
    this.pending = false,
    this.pendingFromRel,
    this.repoPathOverride,
  });

  /// 图库相对路径（不含配置的图片目录前缀）
  final String rel;
  final int size;
  final int width;
  final int height;
  final String hash;
  final String thumb;
  final String large;
  final bool animated;

  /// 本机乐观更新（等待 CDN manifest 重建）
  final bool pending;

  /// 乐观改名/移动前的路径，用于判断清单是否已经追上
  final String? pendingFromRel;
  final String? repoPathOverride;

  String get repoPath => repoPathOverride ?? rel;
  String get name => nameOf(rel);
  String get dir => dirOf(rel);
  String get category => categoryOf(rel);
  String get theme => themeOf(rel);
  String get format => extOf(rel);
  String get dimensions => width > 0 && height > 0 ? '$width×$height' : '';

  /// 本地收藏 / 最近浏览 / 指纹的稳定键：内容 hash 优先，改名移动不丢。
  String get localKey {
    final h = hash.trim();
    return h.isEmpty || h == 'pending-cdn' ? 'rel:$rel' : h;
  }

  bool get hasContentHash {
    final h = hash.trim();
    return h.isNotEmpty && h != 'pending-cdn';
  }

  RemoteImage copyWith({
    String? rel,
    int? size,
    int? width,
    int? height,
    String? hash,
    String? thumb,
    String? large,
    bool? animated,
    bool? pending,
    String? pendingFromRel,
    String? repoPathOverride,
  }) {
    return RemoteImage(
      rel: rel ?? this.rel,
      size: size ?? this.size,
      width: width ?? this.width,
      height: height ?? this.height,
      hash: hash ?? this.hash,
      thumb: thumb ?? this.thumb,
      large: large ?? this.large,
      animated: animated ?? this.animated,
      pending: pending ?? this.pending,
      pendingFromRel: pendingFromRel ?? this.pendingFromRel,
      repoPathOverride: repoPathOverride ?? this.repoPathOverride,
    );
  }

  String thumbUrl(String cdnBase) {
    if (thumb.startsWith('http://') || thumb.startsWith('https://')) return thumb;
    if (thumb.isEmpty) return originalUrl(cdnBase);
    return _joinCdn(cdnBase, thumb);
  }

  String largeUrl(String cdnBase) {
    if (large.startsWith('http://') || large.startsWith('https://')) return large;
    if (large.isEmpty) return originalUrl(cdnBase);
    return _joinCdn(cdnBase, large);
  }

  String originalUrl(String cdnBase) => _joinCdn(cdnBase, repoPath);

  String rawUrl(String owner, String repo, String branch) =>
      'https://raw.githubusercontent.com/$owner/$repo/$branch/$repoPath';

  factory RemoteImage.fromManifest(
    Map<String, dynamic> json, {
    required String imageRoot,
  }) {
    final path = (json['path'] as String? ?? '').trim();
    return RemoteImage(
      rel: relOfRepoPath(path, imageRoot: imageRoot),
      size: (json['size'] as num?)?.toInt() ?? 0,
      width: (json['width'] as num?)?.toInt() ?? 0,
      height: (json['height'] as num?)?.toInt() ?? 0,
      hash: json['hash'] as String? ?? '',
      thumb: json['thumb'] as String? ?? '',
      large: json['large'] as String? ?? '',
      animated: json['animated'] == true,
      repoPathOverride: path,
    );
  }

  Map<String, dynamic> toJson() => {
        'path': repoPath,
        'size': size,
        'width': width,
        'height': height,
        'hash': hash,
        'thumb': thumb,
        'large': large,
        'animated': animated,
      };
}

class RemoteManifest {
  const RemoteManifest({
    required this.generatedAt,
    required this.images,
    this.source = 'cdn',
    this.stale = false,
  });

  final DateTime generatedAt;
  final List<RemoteImage> images;
  final String source;

  /// 当前展示的是离线缓存 / 上次成功结果
  final bool stale;

  factory RemoteManifest.fromJson(
    Map<String, dynamic> json, {
    required String imageRoot,
  }) {
    final raw = json['images'];
    final images = <RemoteImage>[];
    if (raw is List) {
      for (final item in raw) {
        if (item is Map<String, dynamic>) {
          final img = RemoteImage.fromManifest(item, imageRoot: imageRoot);
          if (img.rel.isNotEmpty) images.add(img);
        }
      }
    }
    final genRaw = json['generatedAt'] as String?;
    return RemoteManifest(
      generatedAt: DateTime.tryParse(genRaw ?? '')?.toLocal() ?? DateTime.now(),
      images: images,
    );
  }

  RemoteManifest copyWith({
    List<RemoteImage>? images,
    DateTime? generatedAt,
    String? source,
    bool? stale,
  }) {
    return RemoteManifest(
      generatedAt: generatedAt ?? this.generatedAt,
      images: images ?? this.images,
      source: source ?? this.source,
      stale: stale ?? this.stale,
    );
  }
}
