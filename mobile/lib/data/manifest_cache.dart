import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:path_provider/path_provider.dart';

import '../core/settings.dart';
import 'manifest.dart';

class CachedManifestData {
  const CachedManifestData({
    required this.manifest,
    required this.etag,
    required this.fetchedAt,
  });

  final RemoteManifest manifest;
  final String etag;
  final DateTime fetchedAt;
}

/// 把最后一次成功的 manifest 原始 JSON 落到应用私有目录，
/// 断网/弱网时先展示缓存，再由调用方后台刷新。
class ManifestCache {
  ManifestCache({Directory? directory}) : _directory = directory;

  final Directory? _directory;
  Directory? _resolved;

  Future<Directory> _dir() async {
    if (_resolved != null) return _resolved!;
    final base = _directory ?? await getApplicationSupportDirectory();
    final dir = Directory('${base.path}${Platform.pathSeparator}manifest_cache');
    if (!await dir.exists()) await dir.create(recursive: true);
    _resolved = dir;
    return dir;
  }

  static String _normalizeRoot(String root) =>
      root.trim().replaceAll(RegExp(r'^/+|/+$'), '');

  Future<File> _fileFor(AppSettings settings) async {
    final key = sha1
        .convert(utf8.encode(
          '${settings.effectiveManifestUrl}|${_normalizeRoot(settings.imageRoot)}',
        ))
        .toString();
    final dir = await _dir();
    return File('${dir.path}${Platform.pathSeparator}$key.json');
  }

  /// etag / 抓取时间单独存在旁边的小文件里，manifest 本体直接写原始 JSON。
  Future<File> _metaFor(AppSettings settings) async {
    final file = await _fileFor(settings);
    return File('${file.path}.meta');
  }

  Future<CachedManifestData?> load(AppSettings settings) async {
    try {
      final file = await _fileFor(settings);
      if (!await file.exists()) return null;
      final decoded = jsonDecode(await file.readAsString());
      if (decoded is! Map<String, dynamic>) return null;
      Map<String, dynamic>? body;
      String etag = '';
      DateTime fetchedAt = DateTime.now();
      if (decoded['images'] is List) {
        // 新格式：文件本身就是 manifest，只解一次
        body = decoded;
        final metaFile = await _metaFor(settings);
        if (await metaFile.exists()) {
          try {
            final meta = jsonDecode(await metaFile.readAsString());
            if (meta is Map<String, dynamic>) {
              etag = (meta['etag'] as String? ?? '').trim();
              fetchedAt =
                  DateTime.tryParse(meta['fetchedAt'] as String? ?? '') ?? fetchedAt;
            }
          } catch (_) {
            // meta 损坏就用默认值，不影响读图库
          }
        }
      } else if (decoded['body'] is String) {
        // 兼容旧版 wrapper 格式（body 是 JSON 字符串）
        final wrapperBody = decoded['body'] as String;
        if (wrapperBody.isEmpty) return null;
        final inner = jsonDecode(wrapperBody);
        if (inner is! Map<String, dynamic>) return null;
        body = inner;
        etag = (decoded['etag'] as String? ?? '').trim();
        fetchedAt = DateTime.tryParse(decoded['fetchedAt'] as String? ?? '') ?? fetchedAt;
      } else {
        return null;
      }
      return CachedManifestData(
        manifest: RemoteManifest.fromJson(body, imageRoot: settings.imageRoot),
        etag: etag,
        fetchedAt: fetchedAt,
      );
    } catch (_) {
      return null;
    }
  }

  Future<void> save(AppSettings settings, String body, {String? etag}) async {
    try {
      final file = await _fileFor(settings);
      final tmp = File('${file.path}.tmp');
      // 直接写 manifest 原始 JSON，不再套一层 wrapper：
      // 旧写法把 400KB+ 的 body 当字符串再 jsonEncode（转义复制一份），读取时还要 jsonDecode 两次。
      await tmp.writeAsString(body, flush: true);
      if (await file.exists()) await file.delete();
      await tmp.rename(file.path);
      // etag / 抓取时间放独立小文件
      final metaFile = await _metaFor(settings);
      final metaTmp = File('${metaFile.path}.tmp');
      await metaTmp.writeAsString(
        jsonEncode({
          'etag': (etag ?? '').trim(),
          'fetchedAt': DateTime.now().toIso8601String(),
        }),
        flush: true,
      );
      if (await metaFile.exists()) await metaFile.delete();
      await metaTmp.rename(metaFile.path);
    } catch (_) {
      // 缓存写入失败不影响本次网络读取
    }
  }
}
