import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

class UploadPrefs {
  const UploadPrefs({
    this.category = 'auto',
    this.theme = '',
    this.format = 'keep',
    this.quality = 92,
    this.stripMeta = true,
    this.onDuplicate = 'skip',
    this.quickMode = true,
    this.autoCopy = false,
  });

  final String category;
  final String theme;
  final String format;
  final int quality;
  final bool stripMeta;
  final String onDuplicate;
  final bool quickMode;
  final bool autoCopy;

  UploadPrefs copyWith({
    String? category,
    String? theme,
    String? format,
    int? quality,
    bool? stripMeta,
    String? onDuplicate,
    bool? quickMode,
    bool? autoCopy,
  }) =>
      UploadPrefs(
        category: category ?? this.category,
        theme: theme ?? this.theme,
        format: format ?? this.format,
        quality: quality ?? this.quality,
        stripMeta: stripMeta ?? this.stripMeta,
        onDuplicate: onDuplicate ?? this.onDuplicate,
        quickMode: quickMode ?? this.quickMode,
        autoCopy: autoCopy ?? this.autoCopy,
      );

  Map<String, dynamic> toJson() => {
        'category': category,
        'theme': theme,
        'format': format,
        'quality': quality,
        'stripMeta': stripMeta,
        'onDuplicate': onDuplicate,
        'quickMode': quickMode,
        'autoCopy': autoCopy,
      };

  factory UploadPrefs.fromJson(Map<String, dynamic> json) => UploadPrefs(
        category: (json['category'] as String? ?? 'auto'),
        theme: (json['theme'] as String? ?? ''),
        format: (json['format'] as String? ?? 'keep'),
        quality: ((json['quality'] as num?)?.toInt() ?? 92).clamp(30, 100),
        stripMeta: json['stripMeta'] as bool? ?? true,
        onDuplicate: (json['onDuplicate'] as String? ?? 'skip'),
        quickMode: json['quickMode'] as bool? ?? true,
        autoCopy: json['autoCopy'] as bool? ?? false,
      );
}

class UploadPrefsStore {
  static const _key = 'lty.upload.prefs.v1';
  static const linkRouteKey = 'lty.link.route';
  static const linkFormatKey = 'lty.link.format';

  Future<UploadPrefs> load() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_key);
    if (raw == null || raw.isEmpty) return const UploadPrefs();
    try {
      final decoded = jsonDecode(raw);
      if (decoded is Map<String, dynamic>) return UploadPrefs.fromJson(decoded);
    } catch (_) {}
    return const UploadPrefs();
  }

  Future<void> save(UploadPrefs value) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_key, jsonEncode(value.toJson()));
  }

  Future<String> loadLinkRoute() async {
    final prefs = await SharedPreferences.getInstance();
    final value = (prefs.getString(linkRouteKey) ?? 'jsdelivr').trim();
    return value.isEmpty ? 'jsdelivr' : value;
  }

  Future<void> saveLinkRoute(String route) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(linkRouteKey, route);
  }

  Future<String> loadLinkFormat() async {
    final prefs = await SharedPreferences.getInstance();
    final value = (prefs.getString(linkFormatKey) ?? 'txt').trim();
    return value.isEmpty ? 'txt' : value;
  }

  Future<void> saveLinkFormat(String format) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(linkFormatKey, format);
  }
}
