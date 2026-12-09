import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:lty_manager/core/settings.dart';
import 'package:lty_manager/data/manifest_cache.dart';

void main() {
  late Directory temp;
  late ManifestCache cache;
  const settings = AppSettings(
    owner: 'o',
    repo: 'r',
    branch: 'main',
    manifestUrl: 'https://example.com/manifest.json',
    imageRoot: 'LTYpicture',
  );

  setUp(() async {
    temp = await Directory.systemTemp.createTemp('lty-cache-test');
    cache = ManifestCache(directory: temp);
  });

  tearDown(() async {
    if (await temp.exists()) await temp.delete(recursive: true);
  });

  test('保存后可以按同一配置读回', () async {
    const body = '''
{"generatedAt":"2026-12-10T00:00:00.000Z","images":[
  {"path":"LTYpicture/wallpapers&illustration/heng/0001.jpg","size":123,
   "width":1920,"height":1080,"hash":"abcd1234","thumb":"thumbs/heng/0001-abcd1234.webp"}
]}
''';
    await cache.save(settings, body, etag: '"etag-1"');
    final loaded = await cache.load(settings);
    expect(loaded, isNotNull);
    expect(loaded!.etag, '"etag-1"');
    expect(loaded.manifest.images.length, 1);
    final image = loaded.manifest.images.first;
    expect(image.rel, 'wallpapers&illustration/heng/0001.jpg');
    expect(image.hash, 'abcd1234');
    expect(image.width, 1920);
    expect(image.height, 1080);
  });

  test('不同 manifest URL 或图片目录互不串缓存', () async {
    await cache.save(settings, '{"images":[]}', etag: 'a');
    const other = AppSettings(
      owner: 'o',
      repo: 'r',
      branch: 'main',
      manifestUrl: 'https://example.com/other.json',
      imageRoot: 'LTYpicture',
    );
    expect(await cache.load(other), isNull);
  });

  test('损坏内容返回 null 而不是抛异常', () async {
    await cache.save(settings, 'this is not json');
    expect(await cache.load(settings), isNull);
  });
}
