import '../core/paths.dart';
import '../core/settings.dart';
import 'github_api.dart';

class ArrangeException implements Exception {
  ArrangeException(this.message);
  final String message;
  @override
  String toString() => message;
}

class RenamePlan {
  const RenamePlan({
    required this.dirRel,
    required this.total,
    required this.alreadyInPlace,
    required this.mapping,
    this.duplicateNumbers = false,
  });

  final String dirRel;
  final int total;
  final int alreadyInPlace;

  /// 旧 rel -> 新 rel（只包含真正改名的文件）
  final Map<String, String> mapping;
  final bool duplicateNumbers;

  int get renumbered => mapping.length;
  int get filled => mapping.length;
  int get unchanged => total - mapping.length;
  bool get hasChanges => mapping.isNotEmpty;
}

class DirPlanResult {
  const DirPlanResult({required this.dirRel, this.plan, this.error});
  final String dirRel;
  final RenamePlan? plan;
  final String? error;
}

class RenumberAllResult {
  const RenumberAllResult({
    required this.completed,
    required this.mapping,
    this.failedDir,
    this.error,
  });

  final List<RenamePlan> completed;
  final Map<String, String> mapping;
  final String? failedDir;
  final String? error;

  bool get ok => error == null;
  int get totalRenamed => mapping.length;
}

class DirImage {
  const DirImage({
    required this.rel,
    required this.name,
    required this.size,
    required this.sha,
    required this.number,
    required this.ext,
  });

  final String rel;
  final String name;
  final int size;
  final String sha;
  final int number;
  final String ext;
}

final RegExp _numberedPattern = RegExp(r'^(\d+)\.([A-Za-z0-9]+)$');

bool _isNumberedImage(String name) {
  final m = _numberedPattern.firstMatch(name);
  if (m == null) return false;
  return kImageExts.contains((m.group(2) ?? '').toLowerCase());
}

int? _numberOf(String name) {
  final m = _numberedPattern.firstMatch(name);
  return m == null ? null : int.tryParse(m.group(1)!);
}

String _extOfName(String name) {
  final m = _numberedPattern.firstMatch(name);
  return (m?.group(2) ?? '').toLowerCase();
}

class _DirEntry {
  const _DirEntry(this.rel, this.name, this.no, this.ext);
  final String rel;
  final String name;
  final int no;
  final String ext;
}

List<_DirEntry> _numberedEntries(
  String dirRel,
  Map<String, GitTreeEntry> byPath,
  String imageRoot,
) {
  final dirPrefix = repoPathOf(dirRel, imageRoot: imageRoot);
  final prefix = '$dirPrefix/';
  final out = <_DirEntry>[];
  for (final entry in byPath.values) {
    if (entry.type != 'blob') continue;
    if (!entry.path.startsWith(prefix)) continue;
    final name = entry.path.substring(prefix.length);
    if (name.contains('/')) continue;
    if (!_isNumberedImage(name)) continue;
    final no = _numberOf(name);
    if (no == null) continue;
    out.add(_DirEntry('$dirRel/$name', name, no, _extOfName(name)));
  }
  out.sort((a, b) {
    final byNo = a.no.compareTo(b.no);
    return byNo != 0 ? byNo : a.name.compareTo(b.name);
  });
  return out;
}

/// 网页端 renumberDirectory 的最小改动算法：
/// 1..N 内唯一编号保持原名；其余按编号降序填最小空位。
RenamePlan computeRenumberPlan({
  required String dirRel,
  required Map<String, GitTreeEntry> byPath,
  required String imageRoot,
}) {
  final numbered = _numberedEntries(dirRel, byPath, imageRoot);
  final total = numbered.length;
  if (total == 0) {
    return RenamePlan(
      dirRel: dirRel,
      total: 0,
      alreadyInPlace: 0,
      mapping: const {},
    );
  }
  final pad = paddingFor(categoryOf('$dirRel/0001.jpg'));
  final occupied = <int>{};
  var inPlace = 0;
  final surplus = <_DirEntry>[];
  for (final item in numbered) {
    if (item.no >= 1 && item.no <= total && !occupied.contains(item.no)) {
      occupied.add(item.no);
      inPlace++;
    } else {
      surplus.add(item);
    }
  }
  final gaps = <int>[];
  for (var n = 1; n <= total; n++) {
    if (!occupied.contains(n)) gaps.add(n);
  }
  surplus.sort((a, b) {
    final byNo = b.no.compareTo(a.no);
    return byNo != 0 ? byNo : b.name.compareTo(a.name);
  });

  final mapping = <String, String>{};
  for (var i = 0; i < gaps.length && i < surplus.length; i++) {
    final src = surplus[i];
    final targetName = numberedName(gaps[i], src.ext, pad: pad);
    final targetRel = '$dirRel/$targetName';
    final targetRepo = repoPathOf(targetRel, imageRoot: imageRoot);
    if (byPath.containsKey(targetRepo)) {
      throw ArrangeException('目标文件名已被占用：$targetName，未做任何修改');
    }
    mapping[src.rel] = targetRel;
  }
  return RenamePlan(
    dirRel: dirRel,
    total: total,
    alreadyInPlace: inPlace,
    mapping: mapping,
  );
}

/// 网页端 reorderDirectory：目标编号 = 目录当前编号升序集合（保留空洞）。
RenamePlan computeReorderPlan({
  required String dirRel,
  required List<String> orderedNames,
  required Map<String, GitTreeEntry> byPath,
  required String imageRoot,
}) {
  if (orderedNames.isEmpty) throw ArrangeException('排序列表为空');
  final numbered = _numberedEntries(dirRel, byPath, imageRoot);
  if (numbered.isEmpty) throw ArrangeException('目录内没有可排序的编号图片');
  final byName = <String, _DirEntry>{for (final e in numbered) e.name: e};
  final seen = <String>{};
  for (final name in orderedNames) {
    final item = byName[name];
    if (item == null || !seen.add(name)) {
      throw ArrangeException('排序列表包含无效或重复文件：$name');
    }
  }
  if (seen.length != numbered.length) {
    throw ArrangeException('排序列表必须包含目录内全部编号图片');
  }
  final numbers = numbered.map((e) => e.no).toList()..sort();
  if (numbers.toSet().length != numbers.length) {
    throw ArrangeException('目录内存在重复编号，请先使用「编号规整」填补空位');
  }
  final pad = paddingFor(categoryOf('$dirRel/0001.jpg'));
  final movingNames = <String>{};
  final pending = <(_DirEntry, int)>[];
  for (var i = 0; i < orderedNames.length; i++) {
    final src = byName[orderedNames[i]]!;
    final targetNo = numbers[i];
    if (targetNo == src.no) continue;
    movingNames.add(src.name);
    pending.add((src, targetNo));
  }
  if (pending.isEmpty) {
    return RenamePlan(
      dirRel: dirRel,
      total: numbered.length,
      alreadyInPlace: numbered.length,
      mapping: const {},
    );
  }
  final mapping = <String, String>{};
  for (final (src, targetNo) in pending) {
    final targetName = numberedName(targetNo, src.ext, pad: pad);
    final targetRel = '$dirRel/$targetName';
    final targetRepo = repoPathOf(targetRel, imageRoot: imageRoot);
    if (byPath.containsKey(targetRepo) && !movingNames.contains(targetName)) {
      throw ArrangeException('目标文件名已被占用：$targetName，未做任何修改');
    }
    mapping[src.rel] = targetRel;
  }
  return RenamePlan(
    dirRel: dirRel,
    total: numbered.length,
    alreadyInPlace: numbered.length - mapping.length,
    mapping: mapping,
  );
}

class ArrangeService {
  ArrangeService({required this.settings, required this.github});
  final AppSettings settings;
  final GithubApi github;

  Future<Map<String, GitTreeEntry>> _tree() async {
    final head = await github.getBranchHead();
    final tree = await github.getTree(head.sha);
    if (tree.truncated) {
      throw ArrangeException('仓库文件过多，GitHub tree 返回被截断，无法安全批量改名');
    }
    return tree.byPath;
  }

  Future<RenamePlan> planRenumber(String dirRel) async {
    final byPath = await _tree();
    return computeRenumberPlan(
      dirRel: dirRel,
      byPath: byPath,
      imageRoot: settings.imageRoot,
    );
  }

  Future<RenamePlan> planReorder(String dirRel, List<String> orderedNames) async {
    final byPath = await _tree();
    return computeReorderPlan(
      dirRel: dirRel,
      orderedNames: orderedNames,
      byPath: byPath,
      imageRoot: settings.imageRoot,
    );
  }

  /// 扫描所有标准目录 + 表情包主题，返回每个目录的规整计划/错误。
  Future<List<DirPlanResult>> planAll() async {
    final byPath = await _tree();
    final dirs = <String>{};
    final root = settings.imageRoot.trim().replaceAll(RegExp(r'/+$'), '');
    final prefix = root.isEmpty ? '' : '$root/';
    for (final entry in byPath.values) {
      if (entry.type != 'blob' || !entry.path.startsWith(prefix)) continue;
      final rel = relOfRepoPath(entry.path, imageRoot: settings.imageRoot);
      final name = nameOf(rel);
      if (!_isNumberedImage(name)) continue;
      final dir = dirOf(rel);
      if (dir.isEmpty) continue;
      final cat = categoryOf('$dir/$name');
      if (cat == 'other') continue;
      dirs.add(dir);
    }
    final sorted = dirs.toList()..sort((a, b) {
      final ra = _dirRank(a);
      final rb = _dirRank(b);
      return ra != rb ? ra.compareTo(rb) : a.compareTo(b);
    });
    final out = <DirPlanResult>[];
    for (final dir in sorted) {
      try {
        out.add(DirPlanResult(
          dirRel: dir,
          plan: computeRenumberPlan(
            dirRel: dir,
            byPath: byPath,
            imageRoot: settings.imageRoot,
          ),
        ));
      } catch (e) {
        out.add(DirPlanResult(dirRel: dir, error: '$e'));
      }
    }
    return out;
  }

  int _dirRank(String dir) {
    final cat = categoryOf('$dir/0001.jpg');
    return switch (cat) {
      'heng' => 0,
      'shu' => 1,
      'avatar' => 2,
      'emoticon' => 3,
      'temporary' => 4,
      _ => 9,
    };
  }

  Future<List<DirImage>> directoryImages(String dirRel) async {
    final byPath = await _tree();
    final dirPrefix = repoPathOf(dirRel, imageRoot: settings.imageRoot);
    final prefix = '$dirPrefix/';
    final out = <DirImage>[];
    for (final entry in byPath.values) {
      if (entry.type != 'blob' || !entry.path.startsWith(prefix)) continue;
      final name = entry.path.substring(prefix.length);
      if (name.contains('/') || !_isNumberedImage(name)) continue;
      final no = _numberOf(name);
      if (no == null) continue;
      out.add(DirImage(
        rel: '$dirRel/$name',
        name: name,
        size: entry.size,
        sha: entry.sha,
        number: no,
        ext: _extOfName(name),
      ));
    }
    out.sort((a, b) {
      final byNo = a.number.compareTo(b.number);
      return byNo != 0 ? byNo : a.name.compareTo(b.name);
    });
    return out;
  }

  Future<GithubWriteResult?> applyMapping(
    Map<String, String> mapping, {
    required String message,
  }) async {
    final clean = <String, String>{
      for (final e in mapping.entries)
        if (e.key != e.value) e.key: e.value,
    };
    if (clean.isEmpty) return null;
    final byPath = await _tree();
    final sources = <String>{
      for (final k in clean.keys) repoPathOf(k, imageRoot: settings.imageRoot),
    };
    final targets = <String>{
      for (final v in clean.values) repoPathOf(v, imageRoot: settings.imageRoot),
    };
    if (targets.length != clean.length) {
      throw ArrangeException('目标路径重复，未做任何修改');
    }
    final reuse = <String, String>{};
    for (final entry in clean.entries) {
      final oldPath = repoPathOf(entry.key, imageRoot: settings.imageRoot);
      final newPath = repoPathOf(entry.value, imageRoot: settings.imageRoot);
      final gitEntry = byPath[oldPath];
      if (gitEntry == null || gitEntry.type != 'blob') {
        throw ArrangeException('找不到 ${entry.key} 的最新文件，请刷新后重试');
      }
      reuse[newPath] = gitEntry.sha;
    }
    for (final target in targets) {
      if (byPath.containsKey(target) && !sources.contains(target)) {
        throw ArrangeException('目标文件名已被占用：$target，未做任何修改');
      }
    }
    final deletes = sources.difference(targets).toList();
    return github.commitChanges(
      message: message,
      reuseBlobs: reuse,
      deletes: deletes,
    );
  }

  /// 逐目录规整；失败停止，已完成的目录不回滚（与网页端一致）。
  Future<RenumberAllResult> renumberAll({
    void Function(int done, int total, String label)? onProgress,
  }) async {
    final results = await planAll();
    final completed = <RenamePlan>[];
    final mapping = <String, String>{};
    for (final result in results) {
      if (result.error != null) {
        return RenumberAllResult(
          completed: completed,
          mapping: mapping,
          failedDir: result.dirRel,
          error: result.error,
        );
      }
      final plan = result.plan!;
      if (!plan.hasChanges) continue;
      onProgress?.call(completed.length, results.length, '规整 ${plan.dirRel}');
      try {
        await applyMapping(
          plan.mapping,
          message: 'Android 编号规整 ${plan.dirRel}：重命名 ${plan.mapping.length} 张',
        );
        completed.add(plan);
        mapping.addAll(plan.mapping);
      } catch (e) {
        return RenumberAllResult(
          completed: completed,
          mapping: mapping,
          failedDir: plan.dirRel,
          error: '$e',
        );
      }
    }
    onProgress?.call(results.length, results.length, '规整完成');
    return RenumberAllResult(completed: completed, mapping: mapping);
  }
}
