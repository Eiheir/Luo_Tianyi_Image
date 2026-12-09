import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;

import '../core/settings.dart';
import 'manifest.dart';
import 'manifest_cache.dart';

class CdnException implements Exception {
  CdnException(this.message);
  final String message;
  @override
  String toString() => message;
}

class ManifestFetchResult {
  const ManifestFetchResult({
    this.manifest,
    this.etag,
    this.notModified = false,
  });

  final RemoteManifest? manifest;
  final String? etag;
  final bool notModified;
}

class CdnApi {
  CdnApi({http.Client? client, ManifestCache? cache})
      : _client = client ?? http.Client(),
        _cache = cache ?? ManifestCache();

  final http.Client _client;
  final ManifestCache _cache;

  Future<CachedManifestData?> loadCachedManifest(AppSettings settings) =>
      _cache.load(settings);

  /// 条件请求：force=false 时带上 If-None-Match；304 返回 notModified。
  Future<ManifestFetchResult> fetchManifestResult(
    AppSettings settings, {
    bool force = false,
    String? etag,
  }) async {
    final base = settings.effectiveManifestUrl;
    final url = force
        ? '$base${base.contains('?') ? '&' : '?'}t=${DateTime.now().millisecondsSinceEpoch}'
        : base;
    final headers = <String, String>{'Accept': 'application/json'};
    if (!force && etag != null && etag.trim().isNotEmpty) {
      headers['If-None-Match'] = etag.trim();
    }
    late http.Response res;
    try {
      res = await _client
          .get(Uri.parse(url), headers: headers)
          .timeout(const Duration(seconds: 30));
    } catch (e) {
      throw CdnException('无法连接图片清单：$e');
    }
    if (res.statusCode == 304) {
      return ManifestFetchResult(etag: etag, notModified: true);
    }
    if (res.statusCode != 200) {
      throw CdnException('图片清单请求失败（HTTP ${res.statusCode}）');
    }
    final bodyText = utf8.decode(res.bodyBytes);
    try {
      final body = jsonDecode(bodyText);
      if (body is! Map<String, dynamic>) throw const FormatException('manifest 不是对象');
      final manifest = RemoteManifest.fromJson(body, imageRoot: settings.imageRoot);
      final newEtag = res.headers['etag'] ?? res.headers['ETag'];
      await _cache.save(settings, bodyText, etag: newEtag);
      return ManifestFetchResult(manifest: manifest, etag: newEtag);
    } catch (e) {
      throw CdnException('图片清单格式错误：$e');
    }
  }

  /// 兼容旧调用（设置页连接测试）：默认强制刷新。
  Future<RemoteManifest> fetchManifest(
    AppSettings settings, {
    bool bustCache = true,
  }) async {
    final result = await fetchManifestResult(settings, force: bustCache);
    final manifest = result.manifest;
    if (manifest == null) throw CdnException('图片清单未更新');
    return manifest;
  }

  Future<Uint8List> fetchBytes(String url, {Duration timeout = const Duration(seconds: 60)}) async {
    late http.Response res;
    try {
      res = await _client.get(Uri.parse(url)).timeout(timeout);
    } catch (e) {
      throw CdnException('下载失败：$e');
    }
    if (res.statusCode != 200) {
      throw CdnException('下载失败（HTTP ${res.statusCode}）');
    }
    return res.bodyBytes;
  }

  String thumbUrl(RemoteImage image, AppSettings settings) => image.thumbUrl(settings.cdnBase);
  String largeUrl(RemoteImage image, AppSettings settings) => image.largeUrl(settings.cdnBase);
  String originalUrl(RemoteImage image, AppSettings settings) => image.originalUrl(settings.cdnBase);
}
