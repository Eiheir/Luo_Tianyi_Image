import 'dart:async';
import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'manifest.dart';

class RecentEntry {
  const RecentEntry({
    required this.key,
    required this.rel,
    required this.viewedAt,
  });

  final String key;
  final String rel;
  final DateTime viewedAt;

  Map<String, dynamic> toJson() => {
        'key': key,
        'rel': rel,
        'at': viewedAt.toIso8601String(),
      };

  static RecentEntry? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final key = (raw['key'] as String? ?? '').trim();
    final rel = (raw['rel'] as String? ?? '').trim();
    if (key.isEmpty && rel.isEmpty) return null;
    return RecentEntry(
      key: key.isEmpty ? 'rel:$rel' : key,
      rel: rel,
      viewedAt: DateTime.tryParse(raw['at'] as String? ?? '') ?? DateTime.now(),
    );
  }
}

class RecentStore {
  static const _key = 'lty.recent.v1';
  static const maxEntries = 100;

  Future<List<RecentEntry>> load() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_key);
    if (raw == null || raw.isEmpty) return const [];
    try {
      final list = jsonDecode(raw);
      if (list is! List) return const [];
      return list
          .map(RecentEntry.fromJson)
          .whereType<RecentEntry>()
          .take(maxEntries)
          .toList();
    } catch (_) {
      return const [];
    }
  }

  Future<void> save(List<RecentEntry> entries) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(
      _key,
      jsonEncode(entries.take(maxEntries).map((e) => e.toJson()).toList()),
    );
  }
}

class RecentNotifier extends AsyncNotifier<List<RecentEntry>> {
  Timer? _saveTimer;

  @override
  Future<List<RecentEntry>> build() => ref.watch(recentStoreProvider).load();

  List<RecentEntry> get current => state.valueOrNull ?? const [];

  /// 合并短时间内的多次记录：看图时每翻一页都会 record，
  /// 原来每次都把最多 100 条记录整份写进 SharedPreferences，快速连翻会堆积很多次磁盘写。
  void _scheduleSave() {
    _saveTimer?.cancel();
    _saveTimer = Timer(const Duration(milliseconds: 900), () {
      _saveTimer = null;
      unawaited(ref.read(recentStoreProvider).save(current).catchError((_) {}));
    });
  }

  Future<void> record(RemoteImage image) async {
    final now = DateTime.now();
    final key = image.localKey;
    final next = <RecentEntry>[
      RecentEntry(key: key, rel: image.rel, viewedAt: now),
      ...current.where((e) => e.key != key),
    ].take(RecentStore.maxEntries).toList();
    state = AsyncValue.data(next);
    _scheduleSave();
  }

  Future<void> migrate(String from, String to, {String? rel}) async {
    if (from == to) return;
    var changed = false;
    final next = current.map((e) {
      if (e.key == from || (rel != null && e.rel == rel)) {
        changed = true;
        return RecentEntry(key: to, rel: rel ?? e.rel, viewedAt: e.viewedAt);
      }
      return e;
    }).toList();
    if (!changed) return;
    _saveTimer?.cancel();
    _saveTimer = null;
    state = AsyncValue.data(next);
    try {
      await ref.read(recentStoreProvider).save(next);
    } catch (_) {}
  }

  Future<void> clear() async {
    _saveTimer?.cancel();
    _saveTimer = null;
    state = const AsyncValue.data(<RecentEntry>[]);
    try {
      await ref.read(recentStoreProvider).save(const []);
    } catch (_) {}
  }
}

final recentStoreProvider = Provider((ref) => RecentStore());
final recentProvider =
    AsyncNotifierProvider<RecentNotifier, List<RecentEntry>>(RecentNotifier.new);
