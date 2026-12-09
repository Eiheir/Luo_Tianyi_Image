import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

class FingerprintEntry {
  const FingerprintEntry({required this.dhash, required this.rel});

  final List<int> dhash;
  final String rel;

  List<Object> toJson() => [dhash[0], dhash[1], rel];

  static FingerprintEntry? fromJson(Object? raw) {
    if (raw is! List || raw.length < 2) return null;
    final hi = (raw[0] as num?)?.toInt();
    final lo = (raw[1] as num?)?.toInt();
    if (hi == null || lo == null) return null;
    return FingerprintEntry(
      dhash: [hi & 0xFFFFFFFF, lo & 0xFFFFFFFF],
      rel: raw.length > 2 ? (raw[2] as String? ?? '') : '',
    );
  }
}

/// 按 manifest 内容 hash 持久化 dHash，避免每次查重/找相似都重新下载缩略图。
class FingerprintStore {
  static const _key = 'lty.fingerprints.v1';

  Map<String, FingerprintEntry>? _cache;
  Future<Map<String, FingerprintEntry>>? _loadFuture;
  Future<void> _writeChain = Future.value();

  Future<Map<String, FingerprintEntry>> _load() {
    return _loadFuture ??= () async {
      final prefs = await SharedPreferences.getInstance();
      final raw = prefs.getString(_key);
      final map = <String, FingerprintEntry>{};
      if (raw != null && raw.isNotEmpty) {
        try {
          final decoded = jsonDecode(raw);
          if (decoded is Map<String, dynamic>) {
            for (final entry in decoded.entries) {
              final value = FingerprintEntry.fromJson(entry.value);
              if (value != null) map[entry.key] = value;
            }
          }
        } catch (_) {}
      }
      _cache = map;
      return map;
    }();
  }

  Future<FingerprintEntry?> get(String key) async {
    if (key.isEmpty || key == 'pending-cdn') return null;
    final map = await _load();
    return map[key];
  }

  /// 只更新内存，扫描结束再调用 [flush]，避免每张图都重写整个 JSON。
  Future<void> setMemory(String key, List<int> dhash, String rel) async {
    if (key.isEmpty || key == 'pending-cdn' || dhash.length < 2) return;
    final map = await _load();
    map[key] = FingerprintEntry(dhash: dhash, rel: rel);
  }

  Future<void> put(String key, List<int> dhash, String rel) async {
    await setMemory(key, dhash, rel);
    await _persist();
  }

  Future<void> putAll(Map<String, FingerprintEntry> entries) async {
    if (entries.isEmpty) return;
    final map = await _load();
    map.addAll(entries);
    await _persist();
  }

  Future<void> flush() => _persist();

  Future<int> count() async => (await _load()).length;

  Future<Map<String, FingerprintEntry>> all() async =>
      Map<String, FingerprintEntry>.from(await _load());

  Future<void> clear() async {
    final map = await _load();
    map.clear();
    await _persist();
  }

  Future<void> _persist() {
    _writeChain = _writeChain.then((_) async {
      final map = _cache ?? <String, FingerprintEntry>{};
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(
        _key,
        jsonEncode(map.map((k, v) => MapEntry(k, v.toJson()))),
      );
    });
    return _writeChain;
  }
}

final fingerprintStoreProvider = Provider((ref) => FingerprintStore());
