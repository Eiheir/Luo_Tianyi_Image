import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_image_compress/flutter_image_compress.dart';
import 'package:image/image.dart' as img;

import '../core/dhash.dart';
import '../core/paths.dart';
import '../core/settings.dart';
import 'fingerprint_store.dart';
import 'github_api.dart';
import 'manifest.dart';

class RotateException implements Exception {
  RotateException(this.message);
  final String message;
  @override
  String toString() => message;
}

class RotateResult {
  const RotateResult({
    required this.rel,
    required this.newRel,
    required this.moved,
    required this.category,
    required this.width,
    required this.height,
    required this.size,
    required this.contentHash,
    this.notice = '',
  });

  final String rel;
  final String newRel;
  final bool moved;
  final String category;
  final int width;
  final int height;
  final int size;
  final String contentHash;
  final String notice;
}

class RotateService {
  RotateService({
    required this.settings,
    required this.github,
    this.fingerprints,
  });

  final AppSettings settings;
  final GithubApi github;
  final FingerprintStore? fingerprints;

  static const _maxBytes = 80 * 1024 * 1024;

  bool _contains(Uint8List bytes, String needle) {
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

  bool _isAnimated(Uint8List bytes, String ext) {
    switch (ext) {
      case 'gif':
        return true;
      case 'png':
        return _contains(bytes, 'acTL');
      case 'webp':
        return _contains(bytes, 'ANIM') || _contains(bytes, 'ANMF');
      default:
        return false;
    }
  }

  int _exifDegrees(Uint8List bytes, String ext) {
    if (ext != 'jpg' && ext != 'jpeg') return 0;
    final exif = img.decodeJpgExif(bytes);
    final orientation = exif?.imageIfd.orientation ?? 1;
    if (const {2, 4, 5, 7}.contains(orientation)) {
      throw RotateException('图片带镜像 EXIF，请用桌面端旋转');
    }
    return switch (orientation) {
      3 => 180,
      6 => 90,
      8 => 270,
      _ => 0,
    };
  }

  String _outExt(String ext) {
    switch (ext) {
      case 'jpg':
      case 'jpeg':
        return ext;
      case 'png':
      case 'webp':
        return ext;
      case 'heic':
      case 'heif':
        return 'jpg';
      case 'bmp':
        return 'png';
      default:
        throw RotateException('暂不支持旋转 ${ext.toUpperCase()}，请用桌面端处理');
    }
  }

  CompressFormat _formatOf(String ext) {
    switch (ext) {
      case 'png':
        return CompressFormat.png;
      case 'webp':
        return CompressFormat.webp;
      default:
        return CompressFormat.jpeg;
    }
  }

  /// 轻量解析输出尺寸；解析失败返回 null。
  (int, int)? _sizeOf(Uint8List b) {
    // PNG
    if (b.length >= 24 &&
        b[0] == 0x89 &&
        b[1] == 0x50 &&
        b[2] == 0x4E &&
        b[3] == 0x47) {
      final w = (b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19];
      final h = (b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23];
      if (w > 0 && h > 0) return (w, h);
    }
    // JPEG SOF
    if (b.length > 4 && b[0] == 0xFF && b[1] == 0xD8) {
      var i = 2;
      while (i + 9 < b.length) {
        if (b[i] != 0xFF) {
          i++;
          continue;
        }
        final marker = b[i + 1];
        if (marker == 0xD9 || marker == 0xDA) break;
        final len = (b[i + 2] << 8) | b[i + 3];
        if (len < 2) break;
        final isSof = (marker >= 0xC0 && marker <= 0xC3) ||
            (marker >= 0xC5 && marker <= 0xC7) ||
            (marker >= 0xC9 && marker <= 0xCB) ||
            (marker >= 0xCD && marker <= 0xCF);
        if (isSof && i + 9 < b.length) {
          final h = (b[i + 5] << 8) | b[i + 6];
          final w = (b[i + 7] << 8) | b[i + 8];
          if (w > 0 && h > 0) return (w, h);
        }
        i += 2 + len;
      }
    }
    // BMP
    if (b.length >= 26 && b[0] == 0x42 && b[1] == 0x4D) {
      final w = b[18] | (b[19] << 8) | (b[20] << 16) | (b[21] << 24);
      final h = b[22] | (b[23] << 8) | (b[24] << 16) | (b[25] << 24);
      if (w > 0 && h != 0) return (w, h.abs());
    }
    // WebP（VP8X 扩展头）
    if (b.length >= 30 &&
        b[0] == 0x52 &&
        b[1] == 0x49 &&
        b[2] == 0x46 &&
        b[3] == 0x46 &&
        b[8] == 0x57 &&
        b[9] == 0x45 &&
        b[10] == 0x42 &&
        b[11] == 0x50 &&
        b[12] == 0x56 &&
        b[13] == 0x50 &&
        b[14] == 0x38 &&
        b[15] == 0x58) {
      final w = (b[24] | (b[25] << 8) | (b[26] << 16)) + 1;
      final h = (b[27] | (b[28] << 8) | (b[29] << 16)) + 1;
      if (w > 0 && h > 0) return (w, h);
    }
    return null;
  }

  bool _baseTaken(
    Map<String, GitTreeEntry> entries,
    String dirRel,
    String base, {
    String? excludeRepoPath,
  }) {
    final prefix = '${repoPathOf(dirRel, imageRoot: settings.imageRoot)}/';
    for (final entry in entries.values) {
      if (entry.type != 'blob' || !entry.path.startsWith(prefix)) continue;
      if (entry.path == excludeRepoPath) continue;
      final name = entry.path.substring(prefix.length);
      if (name.contains('/')) continue;
      final ext = extOf(name);
      if (!kImageExts.contains(ext)) continue;
      final dot = name.lastIndexOf('.');
      final stem = dot < 0 ? name : name.substring(0, dot);
      if (stem.toLowerCase() == base.toLowerCase()) return true;
    }
    return false;
  }

  Future<RotateResult> rotate(RemoteImage image, int angle) async {
    if (angle != 90 && angle != -90 && angle != 180 && angle != 270) {
      throw RotateException('旋转角度无效（仅支持 90° / 180°）');
    }
    final sourceExt = extOf(image.rel).toLowerCase();
    if (image.animated || sourceExt == 'gif') {
      throw RotateException('动图暂不支持旋转，请用桌面端处理');
    }
    if (sourceExt == 'avif') {
      throw RotateException('AVIF 暂不支持旋转，请用桌面端处理');
    }
    final outExt = _outExt(sourceExt);
    if (image.width <= 0 || image.height <= 0) {
      throw RotateException('缺少原图尺寸信息，请刷新图库后重试');
    }
    if (image.width * image.height > 24000000) {
      throw RotateException('图片超过 24 MP，手机端旋转可能内存不足，请用桌面端处理');
    }

    final entries = await github.currentEntries();
    final oldRepoPath = image.repoPath;
    final oldEntry = entries[oldRepoPath];
    if (oldEntry == null || oldEntry.type != 'blob') {
      throw RotateException('找不到 ${image.rel} 的最新文件，请刷新后重试');
    }
    final bytes = await github.getBlobBytes(oldEntry.sha);
    if (bytes.isEmpty) throw RotateException('原图内容为空');
    if (bytes.length > _maxBytes) {
      throw RotateException('原图超过 80 MB，请在桌面端旋转');
    }
    if (_isAnimated(bytes, sourceExt)) {
      throw RotateException('动图暂不支持旋转，请用桌面端处理');
    }
    final exifDeg = _exifDegrees(bytes, sourceExt);
    final total = ((exifDeg + angle) % 360 + 360) % 360;

    late Uint8List output;
    try {
      output = await FlutterImageCompress.compressWithList(
        bytes,
        minWidth: image.width,
        minHeight: image.height,
        quality: 95,
        rotate: angle,
        autoCorrectionAngle: true,
        keepExif: false,
        format: _formatOf(outExt),
      );
    } catch (e) {
      throw RotateException('旋转失败：$e');
    }
    if (output.isEmpty) throw RotateException('旋转失败：编码结果为空');

    var newW = image.width;
    var newH = image.height;
    final parsed = _sizeOf(output);
    if (parsed != null) {
      newW = parsed.$1;
      newH = parsed.$2;
    } else if (total == 90 || total == 270) {
      newW = image.height;
      newH = image.width;
    }

    final currentCat = image.category;
    var targetCat = currentCat;
    if (const {'heng', 'shu', 'avatar'}.contains(currentCat)) {
      final predicted = classifyBySize(newW, newH);
      if (predicted.isNotEmpty && predicted != currentCat) targetCat = predicted;
    }
    final moving = targetCat != currentCat;
    final currentDir = image.dir;
    final dirRel = moving ? dirForCategory(targetCat) : currentDir;
    final samePath = !moving && outExt == sourceExt;

    String newRel;
    if (samePath) {
      newRel = image.rel;
    } else {
      final fullName = nameOf(image.rel);
      final dot = fullName.lastIndexOf('.');
      final base = dot < 0 ? fullName : fullName.substring(0, dot);
      final candidateRel = '$dirRel/$base.$outExt';
      final candidateRepo = repoPathOf(candidateRel, imageRoot: settings.imageRoot);
      final taken = _baseTaken(
        entries,
        dirRel,
        base,
        excludeRepoPath: moving ? null : oldRepoPath,
      );
      if (!taken && !entries.containsKey(candidateRepo)) {
        newRel = candidateRel;
      } else {
        final prefix = '${repoPathOf(dirRel, imageRoot: settings.imageRoot)}/';
        final names = entries.values
            .where((e) => e.type == 'blob' && e.path.startsWith(prefix))
            .map((e) => e.path.substring(prefix.length))
            .where((n) => !n.contains('/'))
            .toList();
        var next = nextNumber(names);
        final pad = paddingFor(targetCat);
        String repo;
        do {
          final name = numberedName(next, outExt, pad: pad);
          newRel = '$dirRel/$name';
          repo = repoPathOf(newRel, imageRoot: settings.imageRoot);
          next++;
        } while (entries.containsKey(repo));
      }
    }

    final newRepo = repoPathOf(newRel, imageRoot: settings.imageRoot);
    final newFiles = <String, Uint8List>{newRepo: output};
    final deletes = newRepo == oldRepoPath ? const <String>[] : [oldRepoPath];
    final notes = <String>[
      if (outExt != sourceExt) '已转为 ${outExt.toUpperCase()}',
      if (moving) '已归到 ${kCategoryNames[targetCat] ?? targetCat}',
    ];
    await github.commitChanges(
      message: 'Android 旋转 ${image.name} ${angle.abs()}°'
          '${moving ? ' · 归到 ${kCategoryNames[targetCat] ?? targetCat}' : ''}',
      newFiles: newFiles,
      deletes: deletes,
    );

    final contentHash = sha1.convert(output).toString().substring(0, 8);
    final dhash = await compute(dhashOfBytes, output).catchError((_) => const [0, 0]);
    try {
      await fingerprints?.put(contentHash, dhash, newRel);
    } catch (_) {
      // 指纹缓存失败不影响已完成的旋转
    }

    return RotateResult(
      rel: image.rel,
      newRel: newRel,
      moved: newRel != image.rel,
      category: targetCat,
      width: newW,
      height: newH,
      size: output.length,
      contentHash: contentHash,
      notice: notes.join('；'),
    );
  }
}
