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

  Future<CachedManifestData?> load(AppSettings settings) async {
    try {
      final file = await _fileFor(settings);
      if (!await file.exists()) return null;
      final wrapper = jsonDecode(await file.readAsString());
      if (wrapper is! Map<String, dynamic>) return null;
      final body = wrapper['body'];
      if (body is! String || body.isEmpty) return null;
      final decoded = jsonDecode(body);
      if (decoded is! Map<String, dynamic>) return null;
      return CachedManifestData(
        manifest: RemoteManifest.fromJson(decoded, imageRoot: settings.imageRoot),
        etag: (wrapper['etag'] as String? ?? '').trim(),
        fetchedAt: DateTime.tryParse(wrapper['fetchedAt'] as String? ?? '') ??
            DateTime.now(),
      );
    } catch (_) {
      return null;
    }
  }

  Future<void> save(AppSettings settings, String body, {String? etag}) async {
    try {
      final file = await _fileFor(settings);
      final tmp = File('${file.path}.tmp');
      final wrapper = jsonEncode({
        'etag': (etag ?? '').trim(),
        'fetchedAt': DateTime.now().toIso8601String(),
        'body': body,
      });
      await tmp.writeAsString(wrapper, flush: true);
      if (await file.exists()) await file.delete();
      await tmp.rename(file.path);
    } catch (_) {
      // 缓存写入失败不影响本次网络读取
    }
  }
}
