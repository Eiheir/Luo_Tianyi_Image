import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'ui/app_shell.dart';
import 'ui/theme.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const ProviderScope(child: LtyApp()));
}

class LtyApp extends StatelessWidget {
  const LtyApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: '洛佬の美图',
      debugShowCheckedModeBanner: false,
      theme: buildLtyTheme(Brightness.light),
      darkTheme: buildLtyTheme(Brightness.dark),
      themeMode: ThemeMode.system,
      home: const AppShell(),
    );
  }
}
