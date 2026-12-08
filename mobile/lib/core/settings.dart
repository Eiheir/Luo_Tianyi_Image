import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

const kDefaultOwner = 'Eiheir';
const kDefaultRepo = 'Luo_Tianyi_Image';
const kDefaultBranch = 'main';
const kDefaultCdnBase = 'https://img.xinchengp.cn';

class AppSettings {
  const AppSettings({
    this.owner = kDefaultOwner,
    this.repo = kDefaultRepo,
    this.branch = kDefaultBranch,
    this.cdnBase = kDefaultCdnBase,
    this.manifestUrl = '',
    this.imageRoot = 'LTYpicture',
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
  String get effectiveManifestUrl =>
      manifestUrl.trim().isNotEmpty ? manifestUrl.trim() : '${cdnBase.trim()}/manifest.json';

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
        owner: (json['owner'] as String?)?.trim().isNotEmpty == true
            ? json['owner'] as String
            : kDefaultOwner,
        repo: (json['repo'] as String?)?.trim().isNotEmpty == true
            ? json['repo'] as String
            : kDefaultRepo,
        branch: (json['branch'] as String?)?.trim().isNotEmpty == true
            ? json['branch'] as String
            : kDefaultBranch,
        cdnBase: (json['cdnBase'] as String?)?.trim().isNotEmpty == true
            ? json['cdnBase'] as String
            : kDefaultCdnBase,
        manifestUrl: json['manifestUrl'] as String? ?? '',
        imageRoot: (json['imageRoot'] as String?)?.trim().isNotEmpty == true
            ? json['imageRoot'] as String
            : 'LTYpicture',
      );
}

class SettingsRepository {
  SettingsRepository({FlutterSecureStorage? secure})
      : _secure = secure ?? const FlutterSecureStorage();

  static const _prefsKey = 'lty.settings.v1';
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
