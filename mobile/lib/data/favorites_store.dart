import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'manifest.dart';

class FavoritesStore {
  static const _key = 'lty.favorites.v1';

  Future<Set<String>> load() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_key);
    if (raw == null || raw.isEmpty) return <String>{};
    try {
      final list = jsonDecode(raw);
      if (list is List) {
        return list.whereType<String>().where((e) => e.isNotEmpty).toSet();
      }
    } catch (_) {}
    return <String>{};
  }

  Future<void> save(Set<String> keys) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_key, jsonEncode(keys.toList()..sort()));
  }
}

class FavoritesNotifier extends AsyncNotifier<Set<String>> {
  @override
  Future<Set<String>> build() => ref.watch(favoritesStoreProvider).load();

  Set<String> get _current => state.valueOrNull ?? <String>{};

  bool contains(RemoteImage image) => _current.contains(image.localKey);

  Future<void> toggle(RemoteImage image) async {
    final key = image.localKey;
    final next = Set<String>.from(_current);
    if (!next.add(key)) next.remove(key);
    state = AsyncValue.data(next);
    try {
      await ref.read(favoritesStoreProvider).save(next);
    } catch (_) {}
  }

  Future<void> migrate(String from, String to, {String? rel}) async {
    if (from == to) return;
    final next = Set<String>.from(_current);
    if (next.remove(from)) next.add(to);
    if (rel != null) {
      // 旧版本可能用 rel: 前缀作键，一并迁移
      if (next.remove('rel:$rel')) next.add(to);
    }
    if (next.length == _current.length &&
        next.difference(_current).isEmpty &&
        _current.difference(next).isEmpty) {
      return;
    }
    state = AsyncValue.data(next);
    try {
      await ref.read(favoritesStoreProvider).save(next);
    } catch (_) {}
  }

  Future<void> clear() async {
    state = const AsyncValue.data(<String>{});
    try {
      await ref.read(favoritesStoreProvider).save(<String>{});
    } catch (_) {}
  }
}

final favoritesStoreProvider = Provider((ref) => FavoritesStore());
final favoritesProvider =
    AsyncNotifierProvider<FavoritesNotifier, Set<String>>(FavoritesNotifier.new);
