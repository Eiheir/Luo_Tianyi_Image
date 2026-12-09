import 'dart:io';
import 'dart:typed_data';

import '../core/dhash.dart';
import '../core/paths.dart';
import '../core/settings.dart';
import 'fingerprint_store.dart';
import 'github_api.dart';
import 'image_prepare.dart';

enum UploadStatus { ok, skipped, failed }

class UploadResult {
  const UploadResult({
    required this.sourceName,
    this.sourcePath = '',
    required this.status,
    this.rel = '',
    this.note = '',
    this.size = 0,
    this.width = 0,
    this.height = 0,
    this.ext = '',
    this.contentHash = '',
  });

  final String sourceName;
  final String sourcePath;
  final UploadStatus status;
  final String rel;
  final String note;
  final int size;
  final int width;
  final int height;
  final String ext;

  /// 最终字节的内容 sha1 前 8 位，用于乐观条目的稳定键
  final String contentHash;
}

class UploadService {
  UploadService({
    required this.settings,
    required this.github,
    this.fingerprints,
  });

  final AppSettings settings;
  final GithubApi github;
  final FingerprintStore? fingerprints;

  static const _maxChunkFiles = 8;
  static const _maxChunkBytes = 40 * 1024 * 1024;

  Future<List<UploadResult>> uploadFiles(
    List<File> files,
    UploadOptions options, {
    void Function(int done, int total, String label)? onProgress,
    bool Function()? isCancelled,
  }) async {
    final total = files.length;
    final entries = await github.currentEntries();
    final occupied = <String>{};
    final existingBySha = <String, String>{};
    final rootPrefix = '${settings.imageRoot}/';
    final nextByDir = <String, int>{};
    for (final e in entries.values) {
      if (e.type != 'blob') continue;
      occupied.add(e.path);
      if (e.sha.isNotEmpty && e.path.startsWith(rootPrefix)) {
        existingBySha.putIfAbsent(
          e.sha,
          () => relOfRepoPath(e.path, imageRoot: settings.imageRoot),
        );
      }
    }

    final results = <UploadResult>[];
    var done = 0;
    var newFiles = <String, Uint8List>{};
    var chunkResults = <UploadResult>[];
    final chunkPrepared = <String, PreparedImage>{};
    var chunkBytes = 0;
    var chunkIndex = 0;
    final committed = <String>{};
    final batchShaSeen = <String, String>{};
    final batchNear = <MapEntry<String, List<int>>>[];
    String? fatalError;

    Future<String?> flushChunk() async {
      if (newFiles.isEmpty) return null;
      chunkIndex++;
      onProgress?.call(done, total, '提交第 $chunkIndex 批…');
      final skipped = results
          .where((r) => r.status == UploadStatus.skipped)
          .length;
      final summary = 'Android 上传 ${newFiles.length} 张'
          '${chunkIndex > 1 ? '（第 $chunkIndex 批）' : ''}'
          '${chunkIndex == 1 && skipped > 0 ? '，跳过 $skipped 张重复' : ''}';
      final message = chunkIndex == 1 && options.message.trim().isNotEmpty
          ? '$summary\n\n${options.message.trim()}'
          : summary;
      try {
        await github.commitChanges(message: message, newFiles: newFiles);
      } catch (e) {
        final failedNote = '提交失败：$e';
        for (var i = 0; i < results.length; i++) {
          final r = results[i];
          if (r.status == UploadStatus.ok && !committed.contains(r.rel)) {
            results[i] = _failedFrom(r, failedNote);
          }
        }
        return failedNote;
      }
      final prints = <String, FingerprintEntry>{};
      for (final entry in chunkPrepared.entries) {
        committed.add(entry.key);
        existingBySha.putIfAbsent(entry.value.originalBlobSha, () => entry.key);
        existingBySha.putIfAbsent(entry.value.blobSha, () => entry.key);
        prints[entry.value.contentHash] =
            FingerprintEntry(dhash: entry.value.dhash, rel: entry.key);
      }
      try {
        await fingerprints?.putAll(prints);
      } catch (_) {
        // 指纹缓存失败不影响已经提交的上传
      }
      newFiles = <String, Uint8List>{};
      chunkResults = <UploadResult>[];
      chunkPrepared.clear();
      chunkBytes = 0;
      return null;
    }

    for (var i = 0; i < files.length; i++) {
      if (isCancelled?.call() ?? false) {
        onProgress?.call(done, total, '已取消');
        break;
      }
      final file = files[i];
      onProgress?.call(done, total, '处理 ${file.path.split(Platform.pathSeparator).last}');
      try {
        final prepared = await prepareImage(file, options);
        final autoCategory = classifyBySize(prepared.width, prepared.height);
        final category = options.category == 'auto'
            ? (autoCategory.isEmpty ? 'temporary' : autoCategory)
            : options.category;
        final dir = dirForCategory(category, theme: options.theme);
        final prefix = '$rootPrefix$dir/';

        final dupRel = existingBySha[prepared.originalBlobSha] ??
            existingBySha[prepared.blobSha] ??
            batchShaSeen[prepared.originalBlobSha] ??
            batchShaSeen[prepared.blobSha];
        if (options.onDuplicate == 'skip' && dupRel != null) {
          results.add(UploadResult(
            sourceName: prepared.sourceName,
            sourcePath: file.path,
            status: UploadStatus.skipped,
            rel: dupRel,
            note: '库内已有相同图片（$dupRel）',
            size: prepared.size,
            width: prepared.width,
            height: prepared.height,
            ext: prepared.ext,
            contentHash: prepared.contentHash,
          ));
          done++;
          onProgress?.call(done, total, '已处理 $done/$total');
          continue;
        }

        final existingNames = entries.values
            .where((e) => e.path.startsWith(prefix))
            .map((e) => e.path.substring(prefix.length))
            .where((n) => !n.contains('/'));
        var next = nextByDir[dir] ?? nextNumber(existingNames);
        final pad = paddingFor(category);
        String name;
        String repoPath;
        do {
          name = numberedName(next, prepared.ext, pad: pad);
          repoPath = '$prefix$name';
          next++;
        } while (occupied.contains(repoPath));
        nextByDir[dir] = next;

        final rel = repoPath.substring(rootPrefix.length);
        final near = await _nearDuplicate(prepared, batchNear);
        final notes = <String>[
          if (prepared.notice.isNotEmpty) prepared.notice,
          if (near != null) '可能与 $near 相似',
        ];
        final result = UploadResult(
          sourceName: prepared.sourceName,
          sourcePath: file.path,
          status: UploadStatus.ok,
          rel: rel,
          note: notes.join('；'),
          size: prepared.size,
          width: prepared.width,
          height: prepared.height,
          ext: prepared.ext,
          contentHash: prepared.contentHash,
        );
        results.add(result);
        chunkResults.add(result);
        chunkPrepared[rel] = prepared;
        newFiles[repoPath] = prepared.bytes;
        chunkBytes += prepared.size;
        batchShaSeen[prepared.originalBlobSha] = rel;
        batchShaSeen[prepared.blobSha] = rel;
        batchNear.add(MapEntry(rel, prepared.dhash));
        occupied.add(repoPath);
        done++;
        onProgress?.call(done, total, '已处理 $done/$total');

        if (chunkResults.length >= _maxChunkFiles ||
            chunkBytes >= _maxChunkBytes) {
          fatalError = await flushChunk();
          if (fatalError != null) break;
        }
      } catch (e) {
        results.add(UploadResult(
          sourceName: file.path.split(Platform.pathSeparator).last,
          sourcePath: file.path,
          status: UploadStatus.failed,
          note: '$e',
        ));
        done++;
        onProgress?.call(done, total, '已处理 $done/$total');
      }
    }

    if (fatalError != null) {
      onProgress?.call(done, total, '提交失败，剩余未处理');
      return results;
    }
    if (isCancelled?.call() ?? false) {
      for (var i = 0; i < results.length; i++) {
        final r = results[i];
        if (r.status == UploadStatus.ok && !committed.contains(r.rel)) {
          results[i] = _failedFrom(r, '已取消，未提交');
        }
      }
      onProgress?.call(total, total, '已取消（已提交的保留）');
      return results;
    }
    final tailError = await flushChunk();
    if (tailError != null) {
      onProgress?.call(done, total, '提交失败，剩余未处理');
      return results;
    }

    final ok = results.where((r) => r.status == UploadStatus.ok).length;
    final skipped = results.where((r) => r.status == UploadStatus.skipped).length;
    final failed = results.where((r) => r.status == UploadStatus.failed).length;
    onProgress?.call(total, total, '完成：成功 $ok · 跳过 $skipped · 失败 $failed');
    return results;
  }

  UploadResult _failedFrom(UploadResult r, String note) => UploadResult(
        sourceName: r.sourceName,
        sourcePath: r.sourcePath,
        status: UploadStatus.failed,
        rel: r.rel,
        note: note,
        size: r.size,
        width: r.width,
        height: r.height,
        ext: r.ext,
        contentHash: r.contentHash,
      );

  /// 只与已有指纹缓存/本批次比较，不为了提醒去下载全库缩略图。
  Future<String?> _nearDuplicate(
    PreparedImage prepared,
    List<MapEntry<String, List<int>>> batch,
  ) async {
    final store = fingerprints;
    if (store == null) return null;
    var best = 8;
    String? bestRel;
    final entries = await store.all();
    for (final entry in entries.entries) {
      if (entry.key == prepared.contentHash) continue;
      final distance = dhashDistance(prepared.dhash, entry.value.dhash);
      if (distance < best) {
        best = distance;
        bestRel = entry.value.rel;
      }
    }
    for (final item in batch) {
      final distance = dhashDistance(prepared.dhash, item.value);
      if (distance < best) {
        best = distance;
        bestRel = item.key;
      }
    }
    if (bestRel == null || best > 7) return null;
    return bestRel;
  }
}
