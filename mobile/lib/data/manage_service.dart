import '../core/paths.dart';
import '../core/settings.dart';
import 'github_api.dart';
import 'manifest.dart';

const _trashRoot = '.lty-trash';

class MoveResult {
  const MoveResult(this.mapping, this.commitSha);
  final Map<String, String> mapping; // oldRel -> newRel
  final String commitSha;
}

class TrashEntry {
  const TrashEntry({
    required this.batchId,
    required this.rel,
    required this.trashPath,
    required this.sha,
    required this.size,
  });
  final String batchId;
  final String rel;
  final String trashPath;
  final String sha;
  final int size;
}

class ManageService {
  ManageService({required this.settings, required this.github});
  final AppSettings settings;
  final GithubApi github;

  String _repo(String rel) => '${settings.imageRoot}/$rel';

  Future<MoveResult> moveImages(
    List<RemoteImage> images,
    String category, {
    String theme = '',
  }) async {
    if (images.isEmpty) throw Exception('没有选中图片');
    final head = await github.getBranchHead();
    final tree = await github.getTree(head.sha);
    if (tree.truncated) throw Exception('仓库文件过多，无法批量移动');
    final byPath = tree.byPath;
    final targetDir = dirForCategory(category, theme: theme);
    final prefix = '${settings.imageRoot}/$targetDir/';
    final names = byPath.values
        .where((e) => e.path.startsWith(prefix) && e.type == 'blob')
        .map((e) => e.path.substring(prefix.length))
        .where((n) => !n.contains('/'))
        .toList();
    var next = nextNumber(names);
    final occupied = byPath.keys.toSet();
    final reuse = <String, String>{};
    final deletes = <String>[];
    final mapping = <String, String>{};
    final pad = paddingFor(category);
    for (final img in images) {
      if (dirOf(img.rel) == targetDir) {
        mapping[img.rel] = img.rel;
        continue;
      }
      final oldPath = img.repoPath;
      final entry = byPath[oldPath];
      if (entry == null) throw Exception('找不到 ${img.rel} 的最新 blob，请刷新后重试');
      String newRel;
      String newPath;
      do {
        newRel = '$targetDir/${numberedName(next, img.format, pad: pad)}';
        newPath = _repo(newRel);
        next++;
      } while (occupied.contains(newPath));
      if (newPath == oldPath) {
        mapping[img.rel] = newRel;
        continue;
      }
      occupied.add(newPath);
      reuse[newPath] = entry.sha;
      deletes.add(oldPath);
      mapping[img.rel] = newRel;
    }
    if (reuse.isEmpty && deletes.isEmpty) {
      return MoveResult(mapping, head.sha);
    }
    final commit = await github.commitChanges(
      message: 'Android 移动 ${images.length} 张到 $targetDir',
      reuseBlobs: reuse,
      deletes: deletes,
    );
    return MoveResult(mapping, commit.commitSha);
  }

  Future<String> trashImages(List<RemoteImage> images) async {
    if (images.isEmpty) throw Exception('没有选中图片');
    final head = await github.getBranchHead();
    final tree = await github.getTree(head.sha);
    if (tree.truncated) throw Exception('仓库文件过多，无法批量删除');
    final byPath = tree.byPath;
    final now = DateTime.now();
    String p(int n) => n.toString().padLeft(2, '0');
    final batchId = '${now.year}${p(now.month)}${p(now.day)}-'
        '${p(now.hour)}${p(now.minute)}${p(now.second)}';
    final reuse = <String, String>{};
    final deletes = <String>[];
    final missing = <String>[];
    for (final img in images) {
      final oldPath = img.repoPath;
      final entry = byPath[oldPath];
      if (entry == null) {
        missing.add(img.rel);
        continue;
      }
      final trashPath = '$_trashRoot/$batchId/${img.rel}';
      reuse[trashPath] = entry.sha;
      deletes.add(oldPath);
    }
    if (missing.isNotEmpty) {
      throw Exception('有 ${missing.length} 张图片已不在仓库最新状态，请刷新图库后重试');
    }
    if (reuse.isEmpty) throw Exception('没有找到可删除的远程文件');
    await github.commitChanges(
      message: 'Android 移入远程回收站 ${reuse.length} 张',
      reuseBlobs: reuse,
      deletes: deletes,
    );
    return batchId;
  }

  Future<List<TrashEntry>> listTrash() async {
    final head = await github.getBranchHead();
    final tree = await github.getTree(head.sha);
    final out = <TrashEntry>[];
    for (final e in tree.entries) {
      if (!e.path.startsWith('$_trashRoot/') || e.type != 'blob') continue;
      final rest = e.path.substring('$_trashRoot/'.length);
      final slash = rest.indexOf('/');
      if (slash <= 0) continue;
      out.add(TrashEntry(
        batchId: rest.substring(0, slash),
        rel: rest.substring(slash + 1),
        trashPath: e.path,
        sha: e.sha,
        size: e.size,
      ));
    }
    out.sort((a, b) => b.batchId.compareTo(a.batchId));
    return out;
  }

  Future<List<String>> restore(List<TrashEntry> entries) async {
    if (entries.isEmpty) return const [];
    final head = await github.getBranchHead();
    final tree = await github.getTree(head.sha);
    final byPath = tree.byPath;
    final reuse = <String, String>{};
    final deletes = <String>[];
    final restored = <String>[];
    for (final e in entries) {
      var targetRel = e.rel;
      var targetPath = _repo(targetRel);
      if (byPath.containsKey(targetPath) || reuse.containsKey(targetPath)) {
        final dir = dirOf(targetRel);
        final ext = extOf(targetRel);
        final pad = paddingFor(categoryOf(targetRel));
        var n = nextNumber(byPath.values
            .where((x) => dirOf(x.path) == '${settings.imageRoot}/$dir' && x.type == 'blob')
            .map((x) => nameOf(x.path)));
        do {
          targetRel = '$dir/${numberedName(n, ext, pad: pad)}';
          targetPath = _repo(targetRel);
          n++;
        } while (byPath.containsKey(targetPath) || reuse.containsKey(targetPath));
      }
      reuse[targetPath] = e.sha;
      deletes.add(e.trashPath);
      restored.add(relOfRepoPath(targetPath, imageRoot: settings.imageRoot));
    }
    await github.commitChanges(
      message: 'Android 从远程回收站恢复 ${entries.length} 张',
      reuseBlobs: reuse,
      deletes: deletes,
    );
    return restored;
  }

  Future<int> purge(List<TrashEntry> entries) async {
    if (entries.isEmpty) return 0;
    await github.commitChanges(
      message: 'Android 清空远程回收站 ${entries.length} 项',
      deletes: entries.map((e) => e.trashPath).toList(),
    );
    return entries.length;
  }

  RemoteImage optimisticFromUpload({
    required String rel,
    required int size,
    required int width,
    required int height,
    required String rawUrl,
  }) {
    final repoPath = _repo(rel);
    return RemoteImage(
      rel: rel,
      size: size,
      width: width,
      height: height,
      thumb: rawUrl,
      large: rawUrl,
      hash: 'pending-cdn',
      repoPathOverride: repoPath,
    );
  }
}
