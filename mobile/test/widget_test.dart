import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:lty_manager/core/paths.dart';
import 'package:lty_manager/core/settings.dart';
import 'package:lty_manager/ui/theme.dart';

void main() {
  testWidgets('浅色/深色主题可构建', (tester) async {
    await tester.pumpWidget(MaterialApp(
      theme: buildLtyTheme(Brightness.light),
      darkTheme: buildLtyTheme(Brightness.dark),
      home: const Scaffold(body: Text('洛佬の美图')),
    ));
    expect(find.text('洛佬の美图'), findsOneWidget);
  });

  test('分类与路径推导', () {
    expect(categoryOf('wallpapers&illustration/heng/0001.jpg'), 'heng');
    expect(categoryOf('wallpapers&illustration/shu/0001.jpg'), 'shu');
    expect(categoryOf('wallpapers&illustration/avatar/0001.jpg'), 'avatar');
    expect(categoryOf('wallpapers&illustration/横图/0001.jpg'), 'heng');
    expect(categoryOf('other/0001.jpg'), 'other');
    expect(categoryOf('emoticon/流光/001.gif'), 'emoticon');
    expect(themeOf('emoticon/流光/001.gif'), '流光');
    expect(themeOf('表情包/辟浪/001.gif'), '辟浪');
    expect(classifyBySize(1920, 1080), 'heng');
    expect(classifyBySize(1080, 1920), 'shu');
    expect(classifyBySize(512, 512), 'avatar');
    expect(nextNumber(['0001.jpg', '0007.png']), 8);
  });

  test('默认不携带图床信息，图片目录可配置', () {
    const s = AppSettings();
    expect(s.isConfigured, isFalse);
    expect(s.owner, isEmpty);
    expect(s.repo, isEmpty);
    expect(s.cdnBase, isEmpty);
    expect(s.imageRoot, isEmpty);
    expect(s.effectiveManifestUrl, isEmpty);
    expect(s.themeMode, 'system');
    expect(AppSettings.fromJson(const {}).owner, isEmpty);
    expect(AppSettings.fromJson(const {'themeMode': 'dark'}).themeMode, 'dark');

    const rel = 'wallpapers&illustration/heng/0001.jpg';
    expect(repoPathOf(rel, imageRoot: 'pics'), 'pics/$rel');
    expect(relOfRepoPath('pics/$rel', imageRoot: 'pics'), rel);
  });
}
