import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

const kAppVersion = '1.0.7';

// 特供构建：通过 --dart-define 注入默认配置；普通构建不启用。
const bool kSeedConfig = bool.fromEnvironment('LTY_SEED_CONFIG');
const String kSeedOwner = String.fromEnvironment('LTY_SEED_OWNER');
const String kSeedRepo = String.fromEnvironment('LTY_SEED_REPO');
const String kSeedBranch = String.fromEnvironment('LTY_SEED_BRANCH');
const String kSeedCdnBase = String.fromEnvironment('LTY_SEED_CDN');
const String kSeedManifestUrl = String.fromEnvironment('LTY_SEED_MANIFEST');
const String kSeedImageRoot = String.fromEnvironment('LTY_SEED_IMAGE_ROOT');

class AppSettings {
  const AppSettings({
    this.owner = '',
    this.repo = '',
    this.branch = '',
    this.cdnBase = '',
    this.manifestUrl = '',
    this.imageRoot = '',
    this.token = '',
    this.themeMode = 'system',
  });

  final String owner;
  final String repo;
  final String branch;
  final String cdnBase;
  final String manifestUrl;
  final String imageRoot;
  final String token;
  final String themeMode; // system / light / dark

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
    String? themeMode,
  }) {
    return AppSettings(
      owner: owner ?? this.owner,
      repo: repo ?? this.repo,
      branch: branch ?? this.branch,
      cdnBase: cdnBase ?? this.cdnBase,
      manifestUrl: manifestUrl ?? this.manifestUrl,
      imageRoot: imageRoot ?? this.imageRoot,
      token: token ?? this.token,
      themeMode: themeMode ?? this.themeMode,
    );
  }

  Map<String, dynamic> toJson() => {
        'owner': owner,
        'repo': repo,
        'branch': branch,
        'cdnBase': cdnBase,
        'manifestUrl': manifestUrl,
        'imageRoot': imageRoot,
        'themeMode': themeMode,
      };

  factory AppSettings.fromJson(Map<String, dynamic> json) => AppSettings(
        owner: (json['owner'] as String? ?? '').trim(),
        repo: (json['repo'] as String? ?? '').trim(),
        branch: (json['branch'] as String? ?? '').trim(),
        cdnBase: (json['cdnBase'] as String? ?? '').trim(),
        manifestUrl: (json['manifestUrl'] as String? ?? '').trim(),
        imageRoot: (json['imageRoot'] as String? ?? '').trim(),
        themeMode: switch (json['themeMode'] as String?) {
          'light' => 'light',
          'dark' => 'dark',
          _ => 'system',
        },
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
    AppSettings s = const AppSettings();
    final raw = prefs.getString(_prefsKey);
    if (raw != null && raw.isNotEmpty) {
      try {
        s = AppSettings.fromJson(jsonDecode(raw) as Map<String, dynamic>);
      } catch (_) {}
    } else {
      // 1.0.1 及更早版本把配置存在 v1；升级时迁移而不是删除。
      final legacy = prefs.getString(_legacyPrefsKey);
      if (legacy != null && legacy.isNotEmpty) {
        try {
          s = AppSettings.fromJson(jsonDecode(legacy) as Map<String, dynamic>);
          await prefs.setString(_prefsKey, jsonEncode(s.toJson()));
          await prefs.remove(_legacyPrefsKey);
        } catch (_) {}
      }
    }
    if (kSeedConfig && !s.isConfigured) {
      s = AppSettings(
        owner: kSeedOwner,
        repo: kSeedRepo,
        branch: kSeedBranch,
        cdnBase: kSeedCdnBase,
        manifestUrl: kSeedManifestUrl,
        imageRoot: kSeedImageRoot,
      );
      await prefs.setString(_prefsKey, jsonEncode(s.toJson()));
      await prefs.remove(_legacyPrefsKey);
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
    await prefs.remove(_legacyPrefsKey);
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
