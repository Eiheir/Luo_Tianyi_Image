import 'package:flutter/services.dart';

class SharedIncoming {
  const SharedIncoming({
    this.path,
    this.text,
    this.name = '',
    this.size = 0,
    this.mime = '',
  });

  final String? path;
  final String? text;
  final String name;
  final int size;
  final String mime;

  bool get hasImage => (path ?? '').trim().isNotEmpty;
  bool get hasText => (text ?? '').trim().isNotEmpty;

  static SharedIncoming? fromMap(Object? raw) {
    if (raw is! Map) return null;
    final path = (raw['path'] as String? ?? '').trim();
    final text = (raw['text'] as String? ?? '').trim();
    if (path.isEmpty && text.isEmpty) return null;
    return SharedIncoming(
      path: path.isEmpty ? null : path,
      text: text.isEmpty ? null : text,
      name: (raw['name'] as String? ?? '').trim(),
      size: (raw['size'] as num?)?.toInt() ?? 0,
      mime: (raw['mime'] as String? ?? '').trim(),
    );
  }
}

/// 与 MainActivity 的原生桥：分享接收、壁纸、分享出去、通知、防休眠。
/// 非 Android 平台/插件缺失时全部静默降级。
class NativeBridge {
  static const MethodChannel _channel = MethodChannel('lty/native');
  static const EventChannel _shareEvents = EventChannel('lty/incoming_share');

  static Future<T?> _invoke<T>(String method, [Object? arguments]) async {
    try {
      return await _channel.invokeMethod<T>(method, arguments);
    } on MissingPluginException {
      return null;
    } catch (_) {
      return null;
    }
  }

  static Future<bool> setKeepScreenOn(bool on) async =>
      await _invoke<bool>('setKeepScreenOn', on) ?? false;

  static Future<bool> setCpuWakeLock(bool on) async =>
      await _invoke<bool>('setCpuWakeLock', on) ?? false;

  static Future<bool> setWallpaper(String path, {bool lockScreen = false}) async =>
      await _invoke<bool>('setWallpaper', {
        'path': path,
        'lockScreen': lockScreen,
      }) ??
      false;

  static Future<bool> shareImage(String path, {String mime = 'image/jpeg'}) async =>
      await _invoke<bool>('shareImage', {'path': path, 'mime': mime}) ?? false;

  static Future<bool> shareText(String text) async =>
      await _invoke<bool>('shareText', text) ?? false;

  static Future<void> notify({
    int id = 1001,
    required String title,
    String body = '',
  }) async {
    await _invoke<void>('notify', {'id': id, 'title': title, 'body': body});
  }

  static Future<void> requestNotificationPermission() async {
    await _invoke<void>('requestNotificationPermission');
  }

  static Future<List<SharedIncoming>> consumeInitialShare() async {
    try {
      final raw = await _invoke<List<Object?>>('consumeInitialShare');
      return _parseList(raw);
    } catch (_) {
      return const [];
    }
  }

  static Stream<List<SharedIncoming>> incomingShares() {
    try {
      return _shareEvents.receiveBroadcastStream().map(_parseList);
    } on MissingPluginException {
      return const Stream.empty();
    } catch (_) {
      return const Stream.empty();
    }
  }

  static List<SharedIncoming> _parseList(Object? raw) {
    if (raw is! List) return const [];
    return raw.map(SharedIncoming.fromMap).whereType<SharedIncoming>().toList();
  }
}
