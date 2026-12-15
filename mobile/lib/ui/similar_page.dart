import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/format.dart';
import '../core/image_cache_manager.dart';
import '../core/settings.dart';
import '../data/dedup_service.dart';
import '../data/fingerprint_store.dart';
import '../data/manifest.dart';
import '../providers.dart';
import 'viewer_page.dart';

class SimilarPage extends ConsumerStatefulWidget {
  const SimilarPage({
    super.key,
    required this.target,
    required this.images,
  });

  final RemoteImage target;
  final List<RemoteImage> images;

  @override
  ConsumerState<SimilarPage> createState() => _SimilarPageState();
}

class _SimilarPageState extends ConsumerState<SimilarPage> {
  bool _sameCategoryOnly = true;
  bool _loading = false;
  bool _cancelled = false;
  String _label = '';
  int _done = 0;
  int _total = 0;
  String? _error;
  List<SimilarMatch> _matches = const [];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _run());
  }

  @override
  void dispose() {
    _cancelled = true;
    super.dispose();
  }

  Future<void> _run() async {
    if (_loading) return;
    final settings = ref.read(settingsProvider).valueOrNull;
    if (settings == null) return;
    setState(() {
      _loading = true;
      _error = null;
      _matches = const [];
      _done = 0;
      _total = 0;
      _label = '准备指纹…';
    });
    try {
      final service = DedupService(
        settings: settings,
        cdn: ref.read(cdnApiProvider),
        fingerprints: ref.read(fingerprintStoreProvider),
      );
      final matches = await service.findSimilar(
        widget.target,
        widget.images,
        sameCategoryOnly: _sameCategoryOnly,
        isCancelled: () => _cancelled,
        onProgress: (p) {
          if (!mounted) return;
          setState(() {
            _done = p.done;
            _total = p.total;
            _label = p.label;
          });
        },
      );
      if (!mounted || _cancelled) return;
      setState(() {
        _matches = matches;
        _loading = false;
        _label = matches.isEmpty ? '没有找到相似图片' : '找到 ${matches.length} 张';
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = '$e';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final settings = ref.watch(settingsProvider).valueOrNull;
    return Scaffold(
      appBar: AppBar(
        title: const Text('找相似'),
        actions: [
          IconButton(
            tooltip: '重新扫描',
            onPressed: _loading ? null : _run,
            icon: const Icon(Icons.refresh_rounded),
          ),
        ],
      ),
      body: settings == null
          ? const Center(child: CircularProgressIndicator())
          : Column(
              children: [
                _TargetCard(
                  target: widget.target,
                  settings: settings,
                  sameCategoryOnly: _sameCategoryOnly,
                  onScopeChanged: (v) {
                    if (_loading) return;
                    setState(() => _sameCategoryOnly = v);
                    _run();
                  },
                ),
                if (_loading)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(18, 4, 18, 8),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        LinearProgressIndicator(
                          value: _total == 0 ? null : _done / _total,
                        ),
                        const SizedBox(height: 5),
                        Text(
                          '$_label${_total == 0 ? '' : '（$_done/$_total）'}',
                          style: const TextStyle(fontSize: 12, color: Colors.grey),
                        ),
                      ],
                    ),
                  )
                else if (_error != null)
                  Padding(
                    padding: const EdgeInsets.all(18),
                    child: Text('扫描失败：$_error',
                        style: const TextStyle(color: Colors.redAccent)),
                  ),
                Expanded(
                  child: _matches.isEmpty
                      ? Center(
                          child: Text(
                            _loading ? '正在计算指纹…' : '没有找到相似图片',
                            style: const TextStyle(color: Colors.grey),
                          ),
                        )
                      : GridView.builder(
                          padding: const EdgeInsets.fromLTRB(12, 4, 12, 16),
                          gridDelegate:
                              const SliverGridDelegateWithFixedCrossAxisCount(
                            crossAxisCount: 3,
                            mainAxisSpacing: 8,
                            crossAxisSpacing: 8,
                            childAspectRatio: 0.72,
                          ),
                          itemCount: _matches.length,
                          itemBuilder: (context, index) {
                            final match = _matches[index];
                            return _MatchCard(
                              match: match,
                              settings: settings,
                              onTap: () {
                                final list = _matches.map((m) => m.image).toList();
                                Navigator.of(context).push(MaterialPageRoute(
                                  builder: (_) => ViewerPage(
                                    images: list,
                                    initialIndex: index,
                                  ),
                                ));
                              },
                            );
                          },
                        ),
                ),
              ],
            ),
    );
  }
}

class _TargetCard extends StatelessWidget {
  const _TargetCard({
    required this.target,
    required this.settings,
    required this.sameCategoryOnly,
    required this.onScopeChanged,
  });

  final RemoteImage target;
  final AppSettings settings;
  final bool sameCategoryOnly;
  final ValueChanged<bool> onScopeChanged;

  @override
  Widget build(BuildContext context) {
    return Card(
      margin: const EdgeInsets.fromLTRB(12, 10, 12, 6),
      child: Padding(
        padding: const EdgeInsets.all(10),
        child: Row(
          children: [
            ClipRRect(
              borderRadius: BorderRadius.circular(8),
              child: CachedNetworkImage(
                imageUrl: target.thumbUrl(settings.cdnBase),
                cacheManager: ltyImageCacheManager,
                width: 56,
                height: 56,
                fit: BoxFit.cover,
                errorWidget: (_, _, _) => Container(
                  width: 56,
                  height: 56,
                  color: Theme.of(context).colorScheme.surfaceContainerHighest,
                  child: const Icon(Icons.broken_image_outlined, size: 20),
                ),
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(target.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontWeight: FontWeight.w600)),
                  const SizedBox(height: 2),
                  Text(
                    '${target.dimensions}${target.size > 0 ? ' · ${fmtBytes(target.size)}' : ''}',
                    style: const TextStyle(fontSize: 11.5, color: Colors.grey),
                  ),
                ],
              ),
            ),
            Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Switch(
                  value: sameCategoryOnly,
                  onChanged: onScopeChanged,
                ),
                Text(
                  sameCategoryOnly ? '仅同分类' : '全库',
                  style: const TextStyle(fontSize: 10.5, color: Colors.grey),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _MatchCard extends StatelessWidget {
  const _MatchCard({
    required this.match,
    required this.settings,
    required this.onTap,
  });

  final SimilarMatch match;
  final AppSettings settings;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final image = match.image;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(10),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Expanded(
            child: ClipRRect(
              borderRadius: BorderRadius.circular(9),
              child: Stack(
                fit: StackFit.expand,
                children: [
                  CachedNetworkImage(
                    imageUrl: image.thumbUrl(settings.cdnBase),
                    cacheManager: ltyImageCacheManager,
                    fit: BoxFit.cover,
                    errorWidget: (_, _, _) => Container(
                      color: Theme.of(context).colorScheme.surfaceContainerHighest,
                      child: const Icon(Icons.broken_image_outlined, color: Colors.grey),
                    ),
                  ),
                  Positioned(
                    left: 5,
                    top: 5,
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                      decoration: BoxDecoration(
                        color: match.exact ? Colors.redAccent : Colors.black54,
                        borderRadius: BorderRadius.circular(5),
                      ),
                      child: Text(
                        match.exact ? '完全相同' : '距离 ${match.distance}',
                        style: const TextStyle(fontSize: 9.5, color: Colors.white),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 3),
          Text(
            image.name,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w600),
          ),
          Text(
            '${image.dimensions}${image.size > 0 ? ' · ${fmtBytes(image.size)}' : ''}',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontSize: 10, color: Colors.grey),
          ),
        ],
      ),
    );
  }
}
