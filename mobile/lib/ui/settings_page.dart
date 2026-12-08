import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/format.dart';
import '../core/settings.dart';
import '../data/cdn_api.dart';
import '../data/github_api.dart';

class SettingsPage extends ConsumerStatefulWidget {
  const SettingsPage({super.key});

  @override
  ConsumerState<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends ConsumerState<SettingsPage> {
  final _owner = TextEditingController();
  final _repo = TextEditingController();
  final _branch = TextEditingController();
  final _cdn = TextEditingController();
  final _manifest = TextEditingController();
  final _imageRoot = TextEditingController();
  final _token = TextEditingController();
  bool _filled = false;
  bool _obscure = true;
  bool _testing = false;
  bool _saving = false;

  @override
  void dispose() {
    for (final c in [_owner, _repo, _branch, _cdn, _manifest, _imageRoot, _token]) {
      c.dispose();
    }
    super.dispose();
  }

  AppSettings _formSettings() => AppSettings(
        owner: _owner.text.trim(),
        repo: _repo.text.trim(),
        branch: _branch.text.trim(),
        cdnBase: _cdn.text.trim(),
        manifestUrl: _manifest.text.trim(),
        imageRoot: _imageRoot.text.trim(),
        token: _token.text.trim(),
      );

  String? _validationError(AppSettings s) {
    final missing = <String>[];
    if (s.owner.isEmpty) missing.add('仓库 owner');
    if (s.repo.isEmpty) missing.add('仓库名');
    if (s.branch.isEmpty) missing.add('分支');
    if (s.imageRoot.isEmpty) missing.add('图片目录');
    if (s.cdnBase.isEmpty && s.manifestUrl.isEmpty) {
      missing.add('CDN 基础地址或 Manifest URL');
    }
    return missing.isEmpty ? null : '请先填写：${missing.join('、')}';
  }

  Future<void> _save() async {
    final settings = _formSettings();
    final error = _validationError(settings);
    if (error != null) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(error)));
      return;
    }
    setState(() => _saving = true);
    try {
      await ref.read(settingsProvider.notifier).save(settings);
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('设置已保存，正在重新加载远程图库')),
      );
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('保存失败：$e')));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _test() async {
    final settings = _formSettings();
    final error = _validationError(settings);
    if (error != null) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(error)));
      return;
    }
    setState(() => _testing = true);
    try {
      final manifest = await CdnApi().fetchManifest(settings);
      String gitInfo = '未填写 Token，跳过 GitHub 权限测试';
      if (settings.hasToken) {
        final repo = await GithubApi(settings: settings).repoInfo();
        final full = repo['full_name'] as String? ?? settings.repoFullName;
        final perms = repo['permissions'];
        final push = perms is Map ? perms['push'] == true : false;
        gitInfo = '$full · ${push ? '有写入权限' : '只读权限（上传/移动会失败）'}';
      }
      if (!mounted) return;
      await showDialog<void>(
        context: context,
        builder: (context) => AlertDialog(
          title: const Text('连接测试通过'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text('清单：${manifest.images.length} 张'),
              const SizedBox(height: 4),
              Text('生成时间：${fmtDateTime(manifest.generatedAt)}'),
              const SizedBox(height: 8),
              Text('GitHub：$gitInfo'),
            ],
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context), child: const Text('关闭')),
          ],
        ),
      );
    } catch (e) {
      if (!mounted) return;
      showDialog<void>(
        context: context,
        builder: (context) => AlertDialog(
          title: const Text('连接测试失败'),
          content: Text('$e'),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context), child: const Text('关闭')),
          ],
        ),
      );
    } finally {
      if (mounted) setState(() => _testing = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final settingsAsync = ref.watch(settingsProvider);
    final settings = settingsAsync.valueOrNull;
    if (settingsAsync.isLoading && settings == null) {
      return const Scaffold(body: Center(child: CircularProgressIndicator()));
    }
    if (settings != null && !_filled) {
      _filled = true;
      _owner.text = settings.owner;
      _repo.text = settings.repo;
      _branch.text = settings.branch;
      _cdn.text = settings.cdnBase;
      _manifest.text = settings.manifestUrl;
      _imageRoot.text = settings.imageRoot;
      _token.text = settings.token;
    }
    return Scaffold(
      appBar: AppBar(title: const Text('设置')),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(14, 10, 14, 28),
        children: [
          if (settings != null && !settings.isConfigured) ...[
            Card(
              color: Theme.of(context).colorScheme.primaryContainer,
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '首次使用：配置你的图床',
                      style: TextStyle(
                        fontWeight: FontWeight.w600,
                        color: Theme.of(context).colorScheme.onPrimaryContainer,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      '应用不预置任何仓库或 CDN。填写仓库、图片目录和访问地址后，才能加载远程图库。',
                      style: TextStyle(
                        fontSize: 11.5,
                        color: Theme.of(context).colorScheme.onPrimaryContainer,
                      ),
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 10),
          ],
          Card(
            child: Padding(
              padding: const EdgeInsets.all(14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text('远程图库', style: TextStyle(fontWeight: FontWeight.w600)),
                  const SizedBox(height: 4),
                  const Text(
                    'Android 端不读取本地图库：列表/缩略图来自 CDN manifest，写操作直接提交到 GitHub。',
                    style: TextStyle(fontSize: 11.5, color: Colors.grey),
                  ),
                  const SizedBox(height: 12),
                  Row(
                    children: [
                      Expanded(child: _field(_owner, '仓库 owner')),
                      const SizedBox(width: 8),
                      Expanded(child: _field(_repo, '仓库名')),
                    ],
                  ),
                  const SizedBox(height: 10),
                  Row(
                    children: [
                      Expanded(child: _field(_branch, '分支')),
                      const SizedBox(width: 8),
                      Expanded(child: _field(_imageRoot, '图片目录')),
                    ],
                  ),
                  const SizedBox(height: 10),
                  _field(_cdn, 'CDN 基础地址', hint: 'https://你的图床域名'),
                  const SizedBox(height: 10),
                  _field(_manifest, 'Manifest URL（可选，留空用 CDN/manifest.json）'),
                ],
              ),
            ),
          ),
          const SizedBox(height: 10),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text('GitHub 写入', style: TextStyle(fontWeight: FontWeight.w600)),
                  const SizedBox(height: 4),
                  const Text(
                    '需要 Fine-grained Token，仓库 Contents 权限设为 Read and write。Token 只保存在 Android 安全存储中。',
                    style: TextStyle(fontSize: 11.5, color: Colors.grey),
                  ),
                  const SizedBox(height: 10),
                  TextField(
                    controller: _token,
                    obscureText: _obscure,
                    autocorrect: false,
                    enableSuggestions: false,
                    decoration: InputDecoration(
                      labelText: 'Personal Access Token',
                      hintText: 'github_pat_…',
                      suffixIcon: IconButton(
                        onPressed: () => setState(() => _obscure = !_obscure),
                        icon: Icon(_obscure ? Icons.visibility_rounded : Icons.visibility_off_rounded),
                      ),
                    ),
                  ),
                  const SizedBox(height: 6),
                  Row(
                    children: [
                      TextButton.icon(
                        onPressed: () => launchUrl(
                          Uri.parse('https://github.com/settings/tokens?type=beta'),
                          mode: LaunchMode.externalApplication,
                        ),
                        icon: const Icon(Icons.open_in_new_rounded, size: 16),
                        label: const Text('创建 Token'),
                      ),
                      const Spacer(),
                      if (_token.text.isNotEmpty)
                        TextButton(
                          onPressed: () => setState(() => _token.clear()),
                          child: const Text('清除'),
                        ),
                    ],
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 14),
          Row(
            children: [
              Expanded(
                child: OutlinedButton.icon(
                  onPressed: _testing ? null : _test,
                  icon: _testing
                      ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                      : const Icon(Icons.wifi_tethering_rounded),
                  label: Text(_testing ? '测试中…' : '测试连接'),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: FilledButton.icon(
                  onPressed: _saving ? null : _save,
                  icon: _saving
                      ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                      : const Icon(Icons.save_rounded),
                  label: Text(_saving ? '保存中…' : '保存设置'),
                ),
              ),
            ],
          ),
          const SizedBox(height: 16),
          const Text(
            '版本 1.0.0 · Android 远程版\n'
            '浏览与复制链接不需要 Token；上传、移动、删除、恢复会直接产生 GitHub 提交。',
            textAlign: TextAlign.center,
            style: TextStyle(fontSize: 11, color: Colors.grey),
          ),
        ],
      ),
    );
  }

  Widget _field(TextEditingController controller, String label, {String? hint}) {
    return TextField(
      controller: controller,
      decoration: InputDecoration(labelText: label, hintText: hint),
    );
  }
}
