import 'dart:io';
import 'dart:typed_data';

import '../core/paths.dart';
import '../core/settings.dart';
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
}

class UploadService {
  UploadService({required this.settings, required this.github});
  final AppSettings settings;
  final GithubApi github;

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
        existingBySha.putIfAbsent(e.sha, () => relOfRepoPath(e.path, imageRoot: settings.imageRoot));
      }
    }

    final results = <UploadResult>[];
    final newFiles = <String, Uint8List>{};
    final plannedRels = <String>[];
    final batchShaSeen = <String, String>{};

    for (var i = 0; i < files.length; i++) {
      if (isCancelled?.call() ?? false) {
        onProgress?.call(i, total, '已取消');
        break;
      }
      final file = files[i];
      onProgress?.call(i, total, '处理 ${file.path.split(Platform.pathSeparator).last}');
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
          ));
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

        batchShaSeen[prepared.originalBlobSha] = repoPath.substring(rootPrefix.length);
        batchShaSeen[prepared.blobSha] = repoPath.substring(rootPrefix.length);
        occupied.add(repoPath);
        newFiles[repoPath] = prepared.bytes;
        plannedRels.add(repoPath.substring(rootPrefix.length));
        results.add(UploadResult(
          sourceName: prepared.sourceName,
          sourcePath: file.path,
          status: UploadStatus.ok,
          rel: repoPath.substring(rootPrefix.length),
          note: prepared.notice,
          size: prepared.size,
          width: prepared.width,
          height: prepared.height,
          ext: prepared.ext,
        ));
      } catch (e) {
        results.add(UploadResult(
          sourceName: file.path.split(Platform.pathSeparator).last,
          sourcePath: file.path,
          status: UploadStatus.failed,
          note: '$e',
        ));
      }
      onProgress?.call(i + 1, total, '已处理 ${i + 1}/$total');
    }

    final planned = results.where((r) => r.status == UploadStatus.ok).toList();
    if (newFiles.isEmpty) return results;
    if (isCancelled?.call() ?? false) {
      for (var i = 0; i < results.length; i++) {
        final r = results[i];
        if (r.status == UploadStatus.ok) {
          results[i] = UploadResult(
            sourceName: r.sourceName,
            sourcePath: r.sourcePath,
            status: UploadStatus.failed,
            rel: r.rel,
            note: '已取消，未提交',
            size: r.size,
            width: r.width,
            height: r.height,
            ext: r.ext,
          );
        }
      }
      onProgress?.call(total, total, '已取消（未提交）');
      return results;
    }

    onProgress?.call(total, total, '提交到 GitHub…');
    final summary = 'Android 上传 ${newFiles.length} 张'
        '${results.where((r) => r.status == UploadStatus.skipped).isNotEmpty ? '，跳过 ${results.where((r) => r.status == UploadStatus.skipped).length} 张重复' : ''}';
    final message = options.message.trim().isEmpty
        ? summary
        : '$summary\n\n${options.message.trim()}';
    try {
      await github.commitChanges(message: message, newFiles: newFiles);
    } catch (e) {
      for (var i = 0; i < results.length; i++) {
        final r = results[i];
        if (r.status == UploadStatus.ok) {
          results[i] = UploadResult(
            sourceName: r.sourceName,
            sourcePath: r.sourcePath,
            status: UploadStatus.failed,
            rel: r.rel,
            note: '提交失败：$e',
            size: r.size,
            width: r.width,
            height: r.height,
            ext: r.ext,
          );
        }
      }
      return results;
    }
    onProgress?.call(total, total, '完成：${planned.length} 张已提交');
    return results;
  }
}
