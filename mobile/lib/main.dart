import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'core/settings.dart';
import 'ui/app_shell.dart';
import 'ui/theme.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  // 图片位图缓存上限：Flutter 默认 1000 张 / 100 MB，安卓机上缩略图（640px 解码后约 1~2 MB/张）
  // 很快就会顶满，配合 largeHeap 容易让低内存机型被系统回收。
  // 这里收紧成 300 张 / 80 MB，超出后自动淘汰最久未用的位图，而不是让进程一直膨胀。
  final imageCache = PaintingBinding.instance.imageCache;
  imageCache.maximumSize = 300;
  imageCache.maximumSizeBytes = 80 * 1024 * 1024;
  runApp(const ProviderScope(child: LtyApp()));
}

class LtyApp extends ConsumerWidget {
  const LtyApp({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final mode = ref.watch(settingsProvider).valueOrNull?.themeMode ?? 'system';
    return MaterialApp(
      title: '洛佬の美图',
      debugShowCheckedModeBanner: false,
      theme: buildLtyTheme(Brightness.light),
      darkTheme: buildLtyTheme(Brightness.dark),
      themeMode: switch (mode) {
        'light' => ThemeMode.light,
        'dark' => ThemeMode.dark,
        _ => ThemeMode.system,
      },
      home: const AppShell(),
    );
  }
}
