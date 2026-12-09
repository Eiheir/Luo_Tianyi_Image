import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/settings.dart';
import '../data/url_import.dart';
import '../platform/native_bridge.dart';
import '../providers.dart';
import 'library_page.dart';
import 'settings_page.dart';
import 'stats_page.dart';
import 'upload_page.dart';

class AppShell extends ConsumerStatefulWidget {
  const AppShell({super.key});

  @override
  ConsumerState<AppShell> createState() => _AppShellState();
}

class _AppShellState extends ConsumerState<AppShell> {
  StreamSubscription<List<SharedIncoming>>? _shareSub;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _initShares();
    });
  }

  @override
  void dispose() {
    _shareSub?.cancel();
    super.dispose();
  }

  Future<void> _initShares() async {
    _shareSub = NativeBridge.incomingShares().listen(
      _handleIncoming,
      onError: (_) {},
    );
    final initial = await NativeBridge.consumeInitialShare();
    _handleIncoming(initial);
  }

  void _handleIncoming(List<SharedIncoming> items) {
    if (items.isEmpty || !mounted) return;
    final paths = <String>[];
    final urls = <String>[];
    for (final item in items) {
      final path = item.path;
      if (path != null && path.trim().isNotEmpty) paths.add(path);
      final text = item.text;
      if (text != null && text.trim().isNotEmpty) {
        urls.addAll(extractUrls(text));
      }
    }
    if (paths.isEmpty && urls.isEmpty) return;
    ref.read(incomingShareProvider.notifier).state = IncomingShare(
      imagePaths: paths,
      urls: urls,
    );
    ref.read(tabIndexProvider.notifier).state = 1;
  }

  @override
  Widget build(BuildContext context) {
    final settings = ref.watch(settingsProvider);
    if (settings.isLoading) {
      return const Scaffold(
        body: Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(Icons.image_rounded, size: 44, color: Color(0xFF66CCFF)),
              SizedBox(height: 14),
              Text('洛佬の美图'),
              SizedBox(height: 18),
              SizedBox(width: 26, height: 26, child: CircularProgressIndicator(strokeWidth: 2.5)),
            ],
          ),
        ),
      );
    }
    if (settings.hasError) {
      return Scaffold(
        body: Center(
          child: Padding(
            padding: const EdgeInsets.all(28),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                const Icon(Icons.error_outline_rounded, size: 42, color: Colors.orange),
                const SizedBox(height: 12),
                const Text('读取本地设置失败'),
                const SizedBox(height: 6),
                Text('${settings.error}', style: const TextStyle(fontSize: 12)),
                const SizedBox(height: 16),
                FilledButton(
                  onPressed: () => ref.read(settingsProvider.notifier).reload(),
                  child: const Text('重试'),
                ),
              ],
            ),
          ),
        ),
      );
    }

    final current = settings.valueOrNull;
    if (current == null) return const SizedBox.shrink();
    if (!current.isConfigured) return const SettingsPage(standalone: true);

    final index = ref.watch(tabIndexProvider);
    final task = ref.watch(uploadTaskProvider);
    return Scaffold(
      body: IndexedStack(
        index: index,
        children: const [
          LibraryPage(),
          UploadPage(),
          StatsPage(),
          SettingsPage(),
        ],
      ),
      bottomNavigationBar: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (task?.busy == true)
            LinearProgressIndicator(
              value: task!.total == 0 ? null : task.done / task.total,
              minHeight: 2,
            ),
          NavigationBar(
            selectedIndex: index,
            onDestinationSelected: (v) => ref.read(tabIndexProvider.notifier).state = v,
            destinations: [
              const NavigationDestination(
                icon: Icon(Icons.photo_library_outlined),
                selectedIcon: Icon(Icons.photo_library_rounded),
                label: '图库',
              ),
              NavigationDestination(
                icon: Badge(
                  isLabelVisible: task?.busy == true,
                  child: const Icon(Icons.cloud_upload_outlined),
                ),
                selectedIcon: Badge(
                  isLabelVisible: task?.busy == true,
                  child: const Icon(Icons.cloud_upload_rounded),
                ),
                label: '上传',
              ),
              const NavigationDestination(
                icon: Icon(Icons.insights_outlined),
                selectedIcon: Icon(Icons.insights_rounded),
                label: '统计',
              ),
              const NavigationDestination(
                icon: Icon(Icons.settings_outlined),
                selectedIcon: Icon(Icons.settings_rounded),
                label: '设置',
              ),
            ],
          ),
        ],
      ),
    );
  }
}
