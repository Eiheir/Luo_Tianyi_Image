import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

class AppSettings {
  const AppSettings({
    this.owner = '',
    this.repo = '',
    this.branch = '',
    this.cdnBase = '',
    this.manifestUrl = '',
    this.imageRoot = '',
    this.token = '',
  });

  final String owner;
  final String repo;
  final String branch;
  final String cdnBase;
  final String manifestUrl;
  final String imageRoot;
  final String token;

  bool get hasToken => token.trim().isNotEmpty;
  String get repoFullName => '$owner/$repo';
  bool get isConfigured =>
      owner.trim().isNotEmpty &&
      repo.trim().isNotEmpty &&
      branch.trim().isNotEmpty &&
      imageRoot.trim().isNotEmpty &&
      (manifestUrl.trim().isNotEmpty || cdnBase.trim().isNotEmpty);
  String get effectiveManifestUrl {
    final manifest = manifestUrl.trim();
    if (manifest.isNotEmpty) return manifest;
    final cdn = cdnBase.trim().replaceAll(RegExp(r'/+$'), '');
    return cdn.isEmpty ? '' : '$cdn/manifest.json';
  }

  AppSettings copyWith({
    String? owner,
    String? repo,
    String? branch,
    String? cdnBase,
    String? manifestUrl,
    String? imageRoot,
    String? token,
  }) {
    return AppSettings(
      owner: owner ?? this.owner,
      repo: repo ?? this.repo,
      branch: branch ?? this.branch,
      cdnBase: cdnBase ?? this.cdnBase,
      manifestUrl: manifestUrl ?? this.manifestUrl,
      imageRoot: imageRoot ?? this.imageRoot,
      token: token ?? this.token,
    );
  }

  Map<String, dynamic> toJson() => {
        'owner': owner,
        'repo': repo,
        'branch': branch,
        'cdnBase': cdnBase,
        'manifestUrl': manifestUrl,
        'imageRoot': imageRoot,
      };

  factory AppSettings.fromJson(Map<String, dynamic> json) => AppSettings(
        owner: (json['owner'] as String? ?? '').trim(),
        repo: (json['repo'] as String? ?? '').trim(),
        branch: (json['branch'] as String? ?? '').trim(),
        cdnBase: (json['cdnBase'] as String? ?? '').trim(),
        manifestUrl: (json['manifestUrl'] as String? ?? '').trim(),
        imageRoot: (json['imageRoot'] as String? ?? '').trim(),
      );
}

class SettingsRepository {
  SettingsRepository({FlutterSecureStorage? secure})
      : _secure = secure ?? const FlutterSecureStorage();

  static const _prefsKey = 'lty.settings.v2';
  static const _legacyPrefsKey = 'lty.settings.v1';
  static const _tokenKey = 'lty.github.token';
  final FlutterSecureStorage _secure;

  Future<AppSettings> load() async {
    final prefs = await SharedPreferences.getInstance();
    // 旧版本内置过仓库/CDN 与 Token；升级时一次性清掉，避免继续携带旧图床信息。
    if (prefs.containsKey(_legacyPrefsKey)) {
      await prefs.remove(_legacyPrefsKey);
      try {
        await _secure.delete(key: _tokenKey);
      } catch (_) {}
    }
    AppSettings s = const AppSettings();
    final raw = prefs.getString(_prefsKey);
    if (raw != null && raw.isNotEmpty) {
      try {
        s = AppSettings.fromJson(jsonDecode(raw) as Map<String, dynamic>);
      } catch (_) {}
    }
    String token = '';
    try {
      token = await _secure.read(key: _tokenKey) ?? '';
    } catch (_) {}
    return s.copyWith(token: token);
  }

  Future<void> save(AppSettings settings) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_prefsKey, jsonEncode(settings.toJson()));
    try {
      if (settings.token.trim().isEmpty) {
        await _secure.delete(key: _tokenKey);
      } else {
        await _secure.write(key: _tokenKey, value: settings.token.trim());
      }
    } catch (_) {
      // 安全存储不可用时仍保留其他设置，Token 只在本次运行内有效
    }
  }
}

final settingsRepositoryProvider = Provider((ref) => SettingsRepository());

class SettingsNotifier extends AsyncNotifier<AppSettings> {
  @override
  Future<AppSettings> build() => ref.watch(settingsRepositoryProvider).load();

  Future<void> reload() async {
    ref.invalidateSelf();
    await future;
  }

  Future<void> save(AppSettings next) async {
    await ref.read(settingsRepositoryProvider).save(next);
    state = AsyncValue.data(next);
  }
}

final settingsProvider =
    AsyncNotifierProvider<SettingsNotifier, AppSettings>(SettingsNotifier.new);
