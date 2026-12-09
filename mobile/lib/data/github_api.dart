import 'dart:convert';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;

import '../core/settings.dart';

class GithubException implements Exception {
  GithubException(this.message, {this.status});
  final String message;
  final int? status;
  @override
  String toString() => message;
}

class GitRef {
  const GitRef(this.sha, this.branch);
  final String sha;
  final String branch;
}

class GitTreeEntry {
  const GitTreeEntry({
    required this.path,
    required this.mode,
    required this.type,
    required this.sha,
    required this.size,
  });
  final String path;
  final String mode;
  final String type;
  final String sha;
  final int size;
}

class GitTree {
  const GitTree(this.sha, this.entries, this.truncated);
  final String sha;
  final List<GitTreeEntry> entries;
  final bool truncated;
  Map<String, GitTreeEntry> get byPath => {for (final e in entries) e.path: e};
}

class GithubCommitInfo {
  const GithubCommitInfo({
    required this.sha,
    required this.message,
    required this.author,
    required this.date,
  });
  final String sha;
  final String message;
  final String author;
  final DateTime date;
}

class GithubWriteResult {
  const GithubWriteResult({
    required this.commitSha,
    required this.changed,
    required this.message,
  });
  final String commitSha;
  final int changed;
  final String message;
}

class GithubApi {
  GithubApi({required AppSettings settings, http.Client? client})
      : _settings = settings,
        _client = client ?? http.Client();

  final AppSettings _settings;
  final http.Client _client;

  static const _apiBase = 'https://api.github.com';

  String get _repoBase => '$_apiBase/repos/${_settings.owner}/${_settings.repo}';

  Map<String, String> get _headers {
    if (!_settings.hasToken) {
      throw GithubException('请先在设置中填写 GitHub Token');
    }
    return {
      'Authorization': 'Bearer ${_settings.token}',
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'LTY-Manager-Android',
    };
  }

  Future<Map<String, dynamic>> _request(
    String method,
    String url, {
    Map<String, dynamic>? body,
    int okMin = 200,
    int okMax = 299,
  }) async {
    late http.Response res;
    try {
      final uri = Uri.parse(url);
      final encoded = body == null ? null : jsonEncode(body);
      final future = switch (method) {
        'GET' => _client.get(uri, headers: _headers),
        'POST' => _client.post(uri, headers: _headers, body: encoded),
        'PATCH' => _client.patch(uri, headers: _headers, body: encoded),
        'DELETE' => _client.delete(uri, headers: _headers),
        _ => throw GithubException('不支持的请求方法 $method'),
      };
      res = await future.timeout(const Duration(seconds: 90));
    } on GithubException {
      rethrow;
    } catch (e) {
      throw GithubException('网络请求失败：$e');
    }
    Map<String, dynamic>? json;
    if (res.bodyBytes.isNotEmpty) {
      try {
        final decoded = jsonDecode(utf8.decode(res.bodyBytes));
        if (decoded is Map<String, dynamic>) json = decoded;
      } catch (_) {}
    }
    if (res.statusCode < okMin || res.statusCode > okMax) {
      final msg = (json?['message'] as String?) ?? 'HTTP ${res.statusCode}';
      String extra = '';
      if (res.statusCode == 401) extra = '（Token 无效或已过期）';
      if (res.statusCode == 403) extra = '（权限不足或 API 限额）';
      if (res.statusCode == 404) extra = '（仓库/分支/路径不存在，或 Token 无权限）';
      if (res.statusCode == 409 || res.statusCode == 422) extra = '（分支已被其他提交更新，请重试）';
      throw GithubException(msg + extra, status: res.statusCode);
    }
    return json ?? <String, dynamic>{};
  }

  Future<Map<String, dynamic>> repoInfo() async {
    return _request('GET', _repoBase);
  }

  Future<GitRef> getBranchHead() async {
    final branch = _settings.branch;
    final json = await _request('GET', '$_repoBase/git/ref/heads/${Uri.encodeComponent(branch)}');
    final obj = json['object'];
    if (obj is! Map || obj['sha'] is! String) {
      throw GithubException('无法读取分支 $branch 的最新提交');
    }
    return GitRef(obj['sha'] as String, branch);
  }

  Future<GitTree> getTree(String commitSha) async {
    final json = await _request('GET', '$_repoBase/git/trees/$commitSha?recursive=1');
    final tree = json['tree'];
    final entries = <GitTreeEntry>[];
    if (tree is List) {
      for (final item in tree) {
        if (item is! Map) continue;
        final path = item['path'] as String? ?? '';
        if (path.isEmpty) continue;
        entries.add(GitTreeEntry(
          path: path,
          mode: item['mode'] as String? ?? '100644',
          type: item['type'] as String? ?? 'blob',
          sha: item['sha'] as String? ?? '',
          size: (item['size'] as num?)?.toInt() ?? 0,
        ));
      }
    }
    return GitTree(
      json['sha'] as String? ?? commitSha,
      entries,
      json['truncated'] == true,
    );
  }

  Future<String> createBlob(Uint8List bytes) async {
    final json = await _request('POST', '$_repoBase/git/blobs', body: {
      'content': base64Encode(bytes),
      'encoding': 'base64',
    });
    final sha = json['sha'] as String?;
    if (sha == null || sha.isEmpty) throw GithubException('创建 blob 失败');
    return sha;
  }

  Future<String> createTree({
    required String baseTree,
    required List<Map<String, dynamic>> entries,
  }) async {
    final json = await _request('POST', '$_repoBase/git/trees', body: {
      'base_tree': baseTree,
      'tree': entries,
    });
    final sha = json['sha'] as String?;
    if (sha == null || sha.isEmpty) throw GithubException('创建 tree 失败');
    return sha;
  }

  Future<String> createCommit({
    required String message,
    required String tree,
    required List<String> parents,
  }) async {
    final json = await _request('POST', '$_repoBase/git/commits', body: {
      'message': message,
      'tree': tree,
      'parents': parents,
    });
    final sha = json['sha'] as String?;
    if (sha == null || sha.isEmpty) throw GithubException('创建提交失败');
    return sha;
  }

  Future<void> updateBranch(String commitSha, {bool force = false}) async {
    await _request(
      'PATCH',
      '$_repoBase/git/refs/heads/${Uri.encodeComponent(_settings.branch)}',
      body: {'sha': commitSha, 'force': force},
    );
  }

  /// 提交一批变更：upserts 为 path→bytes（新内容）或 path→sha（复用已有 blob），deletes 为删除路径。
  /// 冲突（分支被更新）时自动重试 2 次。
  /// 按 blob sha 读取原始字节（旋转/重编码时避免 raw CDN 缓存）。
  Future<Uint8List> getBlobBytes(String sha) async {
    final json = await _request(
      'GET',
      '$_repoBase/git/blobs/${Uri.encodeComponent(sha)}',
    );
    final content = json['content'] as String? ?? '';
    final encoding = json['encoding'] as String? ?? 'base64';
    if (encoding == 'base64') {
      return base64Decode(content.replaceAll(RegExp(r'\s'), ''));
    }
    return Uint8List.fromList(utf8.encode(content));
  }

  Future<GithubWriteResult> commitChanges({
    required String message,
    Map<String, Uint8List> newFiles = const {},
    Map<String, String> reuseBlobs = const {},
    List<String> deletes = const [],
  }) async {
    if (newFiles.isEmpty && reuseBlobs.isEmpty && deletes.isEmpty) {
      throw GithubException('没有需要提交的变更');
    }
    // 先创建 blob；若后续重试可复用
    final blobShas = <String, String>{};
    for (final entry in newFiles.entries) {
      blobShas[entry.key] = await createBlob(entry.value);
    }
    blobShas.addAll(reuseBlobs);

    GithubException? last;
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        final head = await getBranchHead();
        final tree = await getTree(head.sha);
        if (tree.truncated) {
          throw GithubException('仓库文件过多，GitHub tree 返回被截断，无法安全批量提交');
        }
        final entries = <Map<String, dynamic>>[];
        for (final e in blobShas.entries) {
          entries.add({
            'path': e.key,
            'mode': '100644',
            'type': 'blob',
            'sha': e.value,
          });
        }
        for (final path in deletes) {
          entries.add({
            'path': path,
            'mode': '100644',
            'type': 'blob',
            'sha': null,
          });
        }
        final newTree = await createTree(baseTree: tree.sha, entries: entries);
        final commitSha = await createCommit(
          message: message,
          tree: newTree,
          parents: [head.sha],
        );
        await updateBranch(commitSha);
        return GithubWriteResult(
          commitSha: commitSha,
          changed: entries.length,
          message: message,
        );
      } on GithubException catch (e) {
        last = e;
        if (e.status != 409 && e.status != 422) rethrow;
        await Future<void>.delayed(Duration(milliseconds: 350 * (attempt + 1)));
      }
    }
    throw last ?? GithubException('提交失败');
  }

  Future<List<GithubCommitInfo>> listCommits({int perPage = 30}) async {
    // /commits 返回数组，不能走只接受对象的 _request
    return _parseCommitList(await _rawGet(
      '$_repoBase/commits?sha=${Uri.encodeComponent(_settings.branch)}&per_page=$perPage',
    ));
  }

  Future<List<dynamic>> _rawGet(String url) async {
    late http.Response res;
    try {
      res = await _client.get(Uri.parse(url), headers: _headers).timeout(
            const Duration(seconds: 30),
          );
    } catch (e) {
      throw GithubException('网络请求失败：$e');
    }
    if (res.statusCode < 200 || res.statusCode > 299) {
      throw GithubException('读取提交历史失败（HTTP ${res.statusCode}）');
    }
    final decoded = jsonDecode(utf8.decode(res.bodyBytes));
    return decoded is List ? decoded : const [];
  }

  List<GithubCommitInfo> _parseCommitList(List<dynamic> list) {
    final out = <GithubCommitInfo>[];
    for (final item in list) {
      if (item is! Map) continue;
      final commit = item['commit'];
      if (commit is! Map) continue;
      final author = commit['author'];
      out.add(GithubCommitInfo(
        sha: item['sha'] as String? ?? '',
        message: commit['message'] as String? ?? '',
        author: author is Map ? (author['name'] as String? ?? '') : '',
        date: DateTime.tryParse((author is Map ? author['date'] as String? : null) ?? '')
                ?.toLocal() ??
            DateTime.now(),
      ));
    }
    return out;
  }

  static String gitBlobSha(Uint8List bytes) {
    final header = utf8.encode('blob ${bytes.length}\u0000');
    final digest = sha1.convert([...header, ...bytes]);
    return digest.toString();
  }

  /// 读取当前 tree 中所有 blob 的 path→sha，用于精确重复判断/路径占用检查。
  Future<Map<String, GitTreeEntry>> currentEntries() async {
    final head = await getBranchHead();
    final tree = await getTree(head.sha);
    if (tree.truncated) {
      throw GithubException('仓库文件过多，GitHub tree 返回被截断');
    }
    return tree.byPath;
  }
}
