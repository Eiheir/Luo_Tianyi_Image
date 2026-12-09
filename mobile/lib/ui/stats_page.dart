import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/format.dart';
import '../core/paths.dart';
import '../core/settings.dart';
import '../data/github_api.dart';
import '../data/manifest.dart';
import '../providers.dart';

final _commitsProvider = FutureProvider.autoDispose<List<GithubCommitInfo>>((ref) async {
  final settings = ref.watch(settingsProvider).valueOrNull;
  if (settings == null || !settings.hasToken) return const [];
  return GithubApi(settings: settings).listCommits(perPage: 12);
});

class StatsPage extends ConsumerWidget {
  const StatsPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final lib = ref.watch(libraryProvider);
    final settings = ref.watch(settingsProvider).valueOrNull;
    final manifest = lib.valueOrNull;
    final active = ref.watch(tabIndexProvider) == 2;
    return PopScope(
      canPop: !active,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && active) ref.read(tabIndexProvider.notifier).state = 0;
      },
      child: Scaffold(
      appBar: AppBar(
        title: const Text('统计'),
        actions: [
          IconButton(
            tooltip: '刷新',
            onPressed: () {
              ref.read(libraryProvider.notifier).refresh();
              ref.invalidate(_commitsProvider);
            },
            icon: const Icon(Icons.refresh_rounded),
          ),
        ],
      ),
      body: lib.isLoading && manifest == null
          ? const Center(child: CircularProgressIndicator())
          : lib.hasError && manifest == null
              ? Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Icon(Icons.cloud_off_rounded, size: 44, color: Colors.orange),
                      const SizedBox(height: 10),
                      Text('${lib.error}'),
                      const SizedBox(height: 12),
                      FilledButton(
                        onPressed: () => ref.read(libraryProvider.notifier).refresh(),
                        child: const Text('重试'),
                      ),
                    ],
                  ),
                )
              : _StatsBody(manifest: manifest!, settings: settings),
      ),
    );
  }
}

class _StatsBody extends ConsumerWidget {
  const _StatsBody({required this.manifest, required this.settings});
  final RemoteManifest manifest;
  final AppSettings? settings;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final images = manifest.images;
    final totalSize = images.fold<int>(0, (s, i) => s + i.size);
    final byCategory = <String, List<RemoteImage>>{};
    final byFormat = <String, List<RemoteImage>>{};
    for (final i in images) {
      byCategory.putIfAbsent(i.category, () => []).add(i);
      byFormat.putIfAbsent(i.format, () => []).add(i);
    }
    final cats = byCategory.entries.toList()
      ..sort((a, b) => b.value.length.compareTo(a.value.length));
    final formats = byFormat.entries.toList()
      ..sort((a, b) => b.value.length.compareTo(a.value.length));
    final maxCat = cats.isEmpty ? 1 : cats.first.value.length;
    final maxFmt = formats.isEmpty ? 1 : formats.first.value.length;
    final commits = ref.watch(_commitsProvider);
    final hasToken = settings?.hasToken ?? false;

    void jump(LibraryFilter filter) {
      ref.read(libraryFilterProvider.notifier).state = filter;
      ref.read(tabIndexProvider.notifier).state = 0;
    }

    return ListView(
      padding: const EdgeInsets.fromLTRB(14, 10, 14, 24),
      children: [
        Row(
          children: [
            Expanded(
              child: _StatCard(label: '图片总数', value: '${images.length}', icon: Icons.photo_library_rounded),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: _StatCard(label: '占用空间', value: fmtBytes(totalSize), icon: Icons.data_usage_rounded),
            ),
          ],
        ),
        const SizedBox(height: 10),
        Row(
          children: [
            Expanded(
              child: _StatCard(label: '分类数', value: '${cats.length}', icon: Icons.category_rounded),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: _StatCard(label: '格式数', value: '${formats.length}', icon: Icons.extension_rounded),
            ),
          ],
        ),
        const SizedBox(height: 12),
        Card(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text('分类占比', style: TextStyle(fontWeight: FontWeight.w600)),
                const SizedBox(height: 10),
                for (final e in cats)
                  _BarRow(
                    label: kCategoryNames[e.key] ?? e.key,
                    count: e.value.length,
                    max: maxCat,
                    trailing: '${e.value.length} 张 · ${fmtBytes(e.value.fold<int>(0, (s, i) => s + i.size))}',
                    onTap: () => jump(LibraryFilter(category: e.key)),
                  ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 12),
        Card(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text('格式分布', style: TextStyle(fontWeight: FontWeight.w600)),
                const SizedBox(height: 10),
                for (final e in formats)
                  _BarRow(
                    label: formatShort(e.key),
                    count: e.value.length,
                    max: maxFmt,
                    trailing: '${e.value.length} 张 · ${fmtBytes(e.value.fold<int>(0, (s, i) => s + i.size))}',
                    onTap: () => jump(LibraryFilter(format: e.key)),
                  ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 12),
        Card(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text('编号使用情况', style: TextStyle(fontWeight: FontWeight.w600)),
                const SizedBox(height: 8),
                for (final e in cats)
                  _NumberRow(
                    label: kCategoryNames[e.key] ?? e.key,
                    category: e.key,
                    images: e.value,
                  ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 12),
        Card(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    const Text('最近提交', style: TextStyle(fontWeight: FontWeight.w600)),
                    const Spacer(),
                    if (!hasToken)
                      TextButton(
                        onPressed: () => ref.read(tabIndexProvider.notifier).state = 3,
                        child: const Text('配置 Token'),
                      ),
                  ],
                ),
                const SizedBox(height: 6),
                commits.when(
                  loading: () => const Padding(
                    padding: EdgeInsets.symmetric(vertical: 12),
                    child: Center(child: CircularProgressIndicator()),
                  ),
                  error: (e, _) => Text(e.toString(), style: const TextStyle(fontSize: 12, color: Colors.grey)),
                  data: (list) => list.isEmpty
                      ? const Padding(
                          padding: EdgeInsets.symmetric(vertical: 10),
                          child: Text('配置 GitHub Token 后可查看提交历史；Android 端的上传/移动/删除会直接产生提交。',
                              style: TextStyle(fontSize: 12, color: Colors.grey)),
                        )
                      : Column(
                          children: [
                            for (final c in list)
                              Padding(
                                padding: const EdgeInsets.symmetric(vertical: 5),
                                child: Row(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Expanded(
                                      child: Text(
                                        c.message.split('\n').first,
                                        maxLines: 2,
                                        overflow: TextOverflow.ellipsis,
                                        style: const TextStyle(fontSize: 12.5),
                                      ),
                                    ),
                                    const SizedBox(width: 8),
                                    Text(fmtRelative(c.date),
                                        style: const TextStyle(fontSize: 11, color: Colors.grey)),
                                  ],
                                ),
                              ),
                          ],
                        ),
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 10),
        Text(
          '远程清单生成于 ${fmtDateTime(manifest.generatedAt)}${manifest.source == 'optimistic' ? '（含本机乐观更新）' : ''}。'
          '远程清单不包含文件修改时间，因此不提供按月份的时间趋势。',
          style: const TextStyle(fontSize: 11, color: Colors.grey),
        ),
      ],
    );
  }
}

class _StatCard extends StatelessWidget {
  const _StatCard({required this.label, required this.value, required this.icon});
  final String label;
  final String value;
  final IconData icon;

  @override
  Widget build(BuildContext context) {
    return Card(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
        child: Row(
          children: [
            Icon(icon, size: 26, color: Theme.of(context).colorScheme.primary),
            const SizedBox(width: 10),
            Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(value, style: const TextStyle(fontSize: 19, fontWeight: FontWeight.w700)),
                Text(label, style: const TextStyle(fontSize: 11.5, color: Colors.grey)),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _BarRow extends StatelessWidget {
  const _BarRow({
    required this.label,
    required this.count,
    required this.max,
    this.trailing = '',
    this.onTap,
  });
  final String label;
  final int count;
  final int max;
  final String trailing;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(6),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 4),
        child: Row(
          children: [
            SizedBox(width: 64, child: Text(label, style: const TextStyle(fontSize: 12))),
            Expanded(
              child: ClipRRect(
                borderRadius: BorderRadius.circular(5),
                child: LinearProgressIndicator(
                  value: max == 0 ? 0 : count / max,
                  minHeight: 10,
                  backgroundColor: scheme.surfaceContainerHighest,
                ),
              ),
            ),
            const SizedBox(width: 8),
            SizedBox(
              width: 108,
              child: Text(trailing,
                  textAlign: TextAlign.right,
                  style: const TextStyle(fontSize: 11, color: Colors.grey)),
            ),
          ],
        ),
      ),
    );
  }
}

class _NumberRow extends StatelessWidget {
  const _NumberRow({required this.label, required this.category, required this.images});
  final String label;
  final String category;
  final List<RemoteImage> images;

  @override
  Widget build(BuildContext context) {
    var max = 0;
    for (final i in images) {
      final m = RegExp(r'^(\d+)\.').firstMatch(i.name);
      final n = int.tryParse(m?.group(1) ?? '') ?? 0;
      if (n > max) max = n;
    }
    final cap = category == 'emoticon' ? 999 : 9999;
    final usage = cap == 0 ? 0.0 : max / cap;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        children: [
          SizedBox(width: 64, child: Text(label, style: const TextStyle(fontSize: 12))),
          Expanded(
            child: ClipRRect(
              borderRadius: BorderRadius.circular(4),
              child: LinearProgressIndicator(
                value: usage.clamp(0.0, 1.0),
                minHeight: 7,
                backgroundColor: Theme.of(context).colorScheme.surfaceContainerHighest,
              ),
            ),
          ),
          const SizedBox(width: 8),
          SizedBox(
            width: 132,
            child: Text(
              '已用至 ${max.toString().padLeft(4, '0')} / $cap',
              textAlign: TextAlign.right,
              style: const TextStyle(fontSize: 11, color: Colors.grey),
            ),
          ),
        ],
      ),
    );
  }
}
