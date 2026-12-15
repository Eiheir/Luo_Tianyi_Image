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
  // Git blob sha1 = sha1("blob <len>\0" + bytes)。
  // 用分块哈希，把 header 与图片字节分别喂给摘要器：
  // 旧实现每次都要新建一个 length+header 的 Uint8List 再整体拷贝，
  // 60 MB 的图调用两次（originalBlobSha / blobSha）就白白多占 120 MB。
  final sink = _DigestSink();
  final input = sha1.startChunkedConversion(sink);
  input.add(Uint8List.fromList('blob ${bytes.length}\u0000'.codeUnits));
  input.add(bytes);
  input.close();
  return sink.value.toString();
}

/// crypto 的分块转换需要 `Sink<Digest>`，这里用一个最小实现，
/// 免去为了 AccumulatorSink 再引入 package:convert 依赖。
class _DigestSink implements Sink<Digest> {
  Digest? _value;
  Digest get value => _value!;

  @override
  void add(Digest data) => _value = data;

  @override
  void close() {}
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

/// 只读宽高：用解码器的 startDecode 解析文件头，不解码像素。
/// 给「原图马上要被重编码」的分支用——旧实现为了拿宽高把整张原图 decodeImage 一遍
/// （6000×8000 约 190 MB 位图），而那次解码的 dHash 在重编码后本来就会被丢掉。
List<int> _readSize(Uint8List bytes) {
  try {
    final decoder = img.findDecoderForData(bytes);
    final info = decoder?.startDecode(bytes);
    if (info == null || info.width <= 0 || info.height <= 0) return const [0, 0];
    return [info.width, info.height];
  } catch (_) {
    return const [0, 0];
  }
}

/// 在字节流里查找 ASCII 标记（用于识别动图）。
/// 动图标记都在文件开头附近（PNG 的 acTL 在 IHDR 之后、WebP 的 ANIM/ANMF 在 VP8X 之后），
/// 旧实现会从头到尾逐字节扫完整张图，60 MB 的文件最坏要跑 6000 万次循环、把上传首图卡住；
/// 这里只扫前 512 KB，既覆盖真实布局，也不会漏判常规动图。
bool _containsAscii(Uint8List bytes, String needle, {int maxScan = 512 * 1024}) {
  final code = needle.codeUnits;
  if (code.isEmpty) return false;
  final limit = bytes.length < maxScan ? bytes.length : maxScan;
  final last = limit - code.length;
  for (var i = 0; i <= last; i++) {
    if (bytes[i] != code[0]) continue;
    var match = true;
    for (var j = 1; j < code.length; j++) {
      if (bytes[i + j] != code[j]) {
        match = false;
        break;
      }
    }
    if (match) return true;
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
  final needsConvert =
      targetExt != sourceExt || options.stripMeta || sourceExt == 'heic' || sourceExt == 'heif';
  final willRecompress = needsConvert && !animated;
  // 原图信息：
  // - 会重编码时只需要宽高（给压缩器用），读文件头即可；
  // - 不会重编码时才完整解一次，顺便拿到宽高 + dHash。
  var origInfo = const [0, 0, 0, 0];
  var origDims = const [0, 0];
  if (willRecompress) {
    origDims = _readSize(original);
    if (origDims[0] <= 0 || origDims[1] <= 0) {
      // 文件头解析失败（少见格式或文件损坏）时退回完整解码，避免把错误尺寸传给压缩器
      origInfo = await _info(original);
      origDims = [origInfo[0], origInfo[1]];
    }
  } else {
    origInfo = await _info(original);
    origDims = [origInfo[0], origInfo[1]];
  }
  if (willRecompress) {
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
  // 压缩失败会保留原图（bytes 与 original 同一份），此时 origInfo 还是空的，需要补一次完整解码拿 dHash
  if (identical(bytes, original) && origInfo[0] <= 0) {
    origInfo = await _info(original);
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
