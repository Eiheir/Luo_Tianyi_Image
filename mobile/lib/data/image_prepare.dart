import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_image_compress/flutter_image_compress.dart';
import 'package:image/image.dart' as img;

import '../core/dhash.dart';
import '../core/paths.dart';

class UploadOptions {
  const UploadOptions({
    this.category = 'auto',
    this.theme = '',
    this.format = 'keep',
    this.quality = 92,
    this.stripMeta = true,
    this.onDuplicate = 'skip',
    this.message = '',
  });

  final String category; // auto/heng/shu/avatar/emoticon/temporary
  final String theme;
  final String format; // keep/jpg/png/webp
  final int quality;
  final bool stripMeta;
  final String onDuplicate; // skip/keep
  final String message;
}

class PreparedImage {
  PreparedImage({
    required this.sourceName,
    required this.bytes,
    required this.originalBytes,
    required this.ext,
    required this.width,
    required this.height,
    required this.animated,
    required this.dhash,
    this.notice = '',
  });

  final String sourceName;
  final Uint8List bytes;
  final Uint8List originalBytes;
  final String ext;
  final int width;
  final int height;
  final bool animated;
  final String notice;

  /// 9×8 dHash（两个 32 位半区），用于相似提醒
  final List<int> dhash;

  int get size => bytes.length;
  late final String originalBlobSha = _blobSha(originalBytes);
  late final String blobSha = _blobSha(bytes);

  /// 与 CDN manifest 的 hash 字段一致：内容 sha1 前 8 位
  late final String contentHash = sha1.convert(bytes).toString().substring(0, 8);
}

String _blobSha(Uint8List bytes) {
  // Git blob sha1 = sha1("blob <len>\\0" + bytes)
  final header = Uint8List.fromList('blob ${bytes.length}\u0000'.codeUnits);
  final all = Uint8List(header.length + bytes.length)
    ..setAll(0, header)
    ..setAll(header.length, bytes);
  return sha1.convert(all).toString();
}

/// 顶层函数，供 compute isolate 使用。
/// 一次解码同时返回宽、高和 dHash，避免为查重再解码一遍。
List<int> _decodeInfo(Uint8List bytes) {
  final image = img.decodeImage(bytes);
  if (image == null) return const [0, 0, 0, 0];
  final hash = dhashOfImage(image);
  return [image.width, image.height, hash[0], hash[1]];
}

Future<List<int>> _info(Uint8List bytes) async {
  try {
    return await compute(_decodeInfo, bytes);
  } catch (_) {
    return const [0, 0, 0, 0];
  }
}

bool _containsAscii(Uint8List bytes, String needle) {
  final code = needle.codeUnits;
  outer:
  for (var i = 0; i <= bytes.length - code.length; i++) {
    for (var j = 0; j < code.length; j++) {
      if (bytes[i + j] != code[j]) continue outer;
    }
    return true;
  }
  return false;
}

/// GIF、APNG、动态 WebP 都按动图处理，避免压缩后丢帧。
bool _isAnimated(Uint8List bytes, String ext) {
  switch (ext) {
    case 'gif':
      return true;
    case 'png':
      return _containsAscii(bytes, 'acTL');
    case 'webp':
      return _containsAscii(bytes, 'ANIM') || _containsAscii(bytes, 'ANMF');
    default:
      return false;
  }
}

Future<PreparedImage> prepareImage(File file, UploadOptions options) async {
  final original = await file.readAsBytes();
  if (original.length > 60 * 1024 * 1024) {
    throw Exception('文件超过 60 MB（${(original.length / 1024 / 1024).toStringAsFixed(1)} MB）');
  }
  const publishable = {'jpg', 'jpeg', 'png', 'gif', 'webp', 'avif'};
  final sourceExt = extOf(file.path);
  final animated = _isAnimated(original, sourceExt);
  var targetExt = options.format == 'keep' ? sourceExt : options.format;
  if (targetExt == 'jpeg') targetExt = 'jpg';
  if (animated) targetExt = sourceExt;
  if (!publishable.contains(targetExt)) targetExt = 'jpg';

  var bytes = original;
  var notice = '';
  final origInfo = await _info(original);
  final origDims = [origInfo[0], origInfo[1]];
  final needsConvert = targetExt != sourceExt || options.stripMeta || sourceExt == 'heic' || sourceExt == 'heif';
  if (needsConvert && !animated) {
    final compressFormat = switch (targetExt) {
      'png' => CompressFormat.png,
      'webp' => CompressFormat.webp,
      _ => CompressFormat.jpeg,
    };
    try {
      final out = await FlutterImageCompress.compressWithList(
        original,
        minWidth: origDims[0] > 0 ? origDims[0] : 1,
        minHeight: origDims[1] > 0 ? origDims[1] : 1,
        quality: options.quality,
        format: compressFormat,
        keepExif: !options.stripMeta,
        autoCorrectionAngle: true,
      );
      if (out.isNotEmpty) {
        bytes = Uint8List.fromList(out);
      } else {
        if (!publishable.contains(sourceExt)) {
          throw Exception('无法转换 ${sourceExt.toUpperCase()}，请先转成 JPG/PNG/WebP');
        }
        notice = '压缩未返回数据，已保留原文件';
        targetExt = sourceExt;
      }
    } catch (e) {
      if (!publishable.contains(sourceExt)) {
        throw Exception('无法转换 ${sourceExt.toUpperCase()}，请先转成 JPG/PNG/WebP');
      }
      notice = '压缩失败，已保留原文件：$e';
      targetExt = sourceExt;
    }
  } else if (animated) {
    if (options.format != 'keep') {
      notice = '动图保留原始 ${sourceExt.toUpperCase()}（转换会丢失动画）';
    } else if (options.stripMeta) {
      notice = '动图保留原文件（剥离元数据需要重编码，会丢帧）';
    }
    targetExt = sourceExt;
  }
  // 未重编码时复用第一次解码结果，避免大图重复解码
  final info = identical(bytes, original) ? origInfo : await _info(bytes);
  final rawDims = info[0] > 0 ? info : origInfo;
  return PreparedImage(
    sourceName: file.path.split(Platform.pathSeparator).last,
    bytes: bytes,
    originalBytes: original,
    ext: targetExt,
    width: rawDims[0],
    height: rawDims[1],
    animated: animated,
    dhash: [rawDims[2], rawDims[3]],
    notice: notice,
  );
}
