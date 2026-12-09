import 'dart:io';
import 'dart:typed_data';

import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';

class UrlImportItem {
  const UrlImportItem({
    required this.file,
    required this.name,
    required this.size,
    required this.url,
  });

  final File file;
  final String name;
  final int size;
  final String url;
}

class UrlImportBatch {
  const UrlImportBatch({required this.items, required this.errors});
  final List<UrlImportItem> items;
  final List<String> errors;
}

final RegExp _urlPattern = RegExp(
  r'https?://[A-Za-z0-9\-._~:/?#\[\]@!$&()*+,;=%]+',
  caseSensitive: false,
);

List<String> extractUrls(String text) {
  final out = <String>[];
  final seen = <String>{};
  for (final match in _urlPattern.allMatches(text)) {
    var url = match.group(0)?.trim() ?? '';
    while (url.isNotEmpty &&
        '),.;!?，。；）】}>"\'‘’“”'.contains(url[url.length - 1])) {
      url = url.substring(0, url.length - 1);
    }
    if (url.isEmpty) continue;
    if (!seen.add(url)) continue;
    out.add(url);
  }
  return out;
}

String _extFromMime(String mime) {
  final m = mime.toLowerCase().split(';').first.trim();
  switch (m) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
    case 'image/avif':
      return 'avif';
    case 'image/heic':
    case 'image/heif':
      return 'heic';
    case 'image/bmp':
      return 'bmp';
    default:
      return '';
  }
}

String _extFromBytes(Uint8List bytes) {
  if (bytes.length >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF) {
    return 'jpg';
  }
  if (bytes.length >= 8 &&
      bytes[0] == 0x89 &&
      bytes[1] == 0x50 &&
      bytes[2] == 0x4E &&
      bytes[3] == 0x47) {
    return 'png';
  }
  if (bytes.length >= 6 && bytes[0] == 0x47 && bytes[1] == 0x49 && bytes[2] == 0x46) {
    return 'gif';
  }
  if (bytes.length >= 12 &&
      bytes[0] == 0x52 &&
      bytes[1] == 0x49 &&
      bytes[2] == 0x46 &&
      bytes[3] == 0x46 &&
      bytes[8] == 0x57 &&
      bytes[9] == 0x45 &&
      bytes[10] == 0x42 &&
      bytes[11] == 0x50) {
    return 'webp';
  }
  if (bytes.length >= 2 && bytes[0] == 0x42 && bytes[1] == 0x4D) return 'bmp';
  return '';
}

String _safeName(String raw) {
  final cleaned = raw.replaceAll(RegExp(r'[\\/:*?"<>|]'), '_').trim();
  return cleaned.isEmpty ? 'image' : cleaned;
}

Future<UrlImportBatch> downloadUrls(
  List<String> urls, {
  void Function(int done, int total, String label)? onProgress,
  bool Function()? isCancelled,
}) async {
  final items = <UrlImportItem>[];
  final errors = <String>[];
  final dir = await getTemporaryDirectory();
  final importDir = Directory('${dir.path}${Platform.pathSeparator}lty_import');
  if (!await importDir.exists()) await importDir.create(recursive: true);
  final client = http.Client();
  try {
    for (var i = 0; i < urls.length; i++) {
      if (isCancelled?.call() ?? false) break;
      final url = urls[i];
      onProgress?.call(i, urls.length, '下载第 ${i + 1}/${urls.length} 个链接');
      try {
        final uri = Uri.tryParse(url);
        if (uri == null || !(uri.scheme == 'http' || uri.scheme == 'https')) {
          throw Exception('不是有效的 http(s) 链接');
        }
        final res = await client.get(
          uri,
          headers: const {
            'Accept': 'image/*,*/*;q=0.8',
            'User-Agent': 'LTY-Manager-Android',
          },
        ).timeout(const Duration(seconds: 60));
        if (res.statusCode != 200) {
          throw Exception('HTTP ${res.statusCode}');
        }
        final bytes = res.bodyBytes;
        if (bytes.length > 60 * 1024 * 1024) {
          throw Exception('超过 60 MB');
        }
        final mime = res.headers['content-type'] ?? '';
        var ext = _extFromMime(mime);
        if (ext.isEmpty) {
          final pathExt = uri.path.split('.').length > 1
              ? uri.path.split('.').last.toLowerCase()
              : '';
          if (const {
            'jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'heic', 'bmp'
          }.contains(pathExt)) {
            ext = pathExt == 'jpeg' ? 'jpg' : pathExt;
          }
        }
        if (ext.isEmpty) ext = _extFromBytes(bytes);
        if (ext.isEmpty) {
          throw Exception('不是可识别的图片格式');
        }
        var base = uri.pathSegments.isEmpty ? '' : uri.pathSegments.last;
        base = _safeName(Uri.decodeComponent(base));
        if (base.isEmpty) base = 'url-${i + 1}';
        if (!base.toLowerCase().endsWith('.$ext')) base = '$base.$ext';
        final file = File(
          '${importDir.path}${Platform.pathSeparator}'
          '${DateTime.now().millisecondsSinceEpoch}-${i + 1}-$base',
        );
        await file.writeAsBytes(bytes, flush: true);
        items.add(UrlImportItem(
          file: file,
          name: base,
          size: bytes.length,
          url: url,
        ));
      } catch (e) {
        errors.add('$url：$e');
      }
    }
  } finally {
    client.close();
  }
  onProgress?.call(urls.length, urls.length, '导入完成');
  return UrlImportBatch(items: items, errors: errors);
}
