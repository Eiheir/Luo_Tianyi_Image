import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;

import '../core/settings.dart';
import 'manifest.dart';

class CdnException implements Exception {
  CdnException(this.message);
  final String message;
  @override
  String toString() => message;
}

class CdnApi {
  CdnApi({http.Client? client}) : _client = client ?? http.Client();
  final http.Client _client;

  Future<RemoteManifest> fetchManifest(AppSettings settings, {bool bustCache = true}) async {
    final base = settings.effectiveManifestUrl;
    final url = bustCache
        ? '$base${base.contains('?') ? '&' : '?'}t=${DateTime.now().millisecondsSinceEpoch}'
        : base;
    late http.Response res;
    try {
      res = await _client
          .get(Uri.parse(url), headers: const {'Accept': 'application/json'})
          .timeout(const Duration(seconds: 30));
    } catch (e) {
      throw CdnException('无法连接图片清单：$e');
    }
    if (res.statusCode != 200) {
      throw CdnException('图片清单请求失败（HTTP ${res.statusCode}）');
    }
    try {
      final body = jsonDecode(utf8.decode(res.bodyBytes));
      if (body is! Map<String, dynamic>) throw const FormatException('manifest 不是对象');
      return RemoteManifest.fromJson(body, imageRoot: settings.imageRoot);
    } catch (e) {
      throw CdnException('图片清单格式错误：$e');
    }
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
