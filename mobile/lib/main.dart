import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'core/settings.dart';
import 'ui/app_shell.dart';
import 'ui/theme.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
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
