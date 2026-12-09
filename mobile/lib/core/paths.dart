const kWallpaperDir = 'wallpapers&illustration';
const kEmoticonDir = 'emoticon';
const kTemporaryDir = '$kWallpaperDir/temporary';

const kCategoryNames = <String, String>{
  'all': '全部',
  'heng': '横图',
  'shu': '竖图',
  'avatar': '方形',
  'emoticon': '表情包',
  'temporary': '临时',
  'other': '其他',
};

const kImageExts = <String>{
  'jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif', 'heic', 'heif',
};

String extOf(String path) {
  final name = nameOf(path);
  final i = name.lastIndexOf('.');
  return i < 0 ? '' : name.substring(i + 1).toLowerCase();
}

String nameOf(String path) => path.split('/').last;

String dirOf(String rel) {
  final parts = rel.split('/');
  return parts.length <= 1 ? '' : parts.sublist(0, parts.length - 1).join('/');
}

String _normalizeRoot(String imageRoot) =>
    imageRoot.trim().replaceAll(RegExp(r'^/+|/+$'), '');

/// manifest/GitHub 里的仓库路径（图片目录/...）→ 图库相对路径
String relOfRepoPath(String repoPath, {required String imageRoot}) {
  final root = _normalizeRoot(imageRoot);
  var p = repoPath.trim().replaceFirst(RegExp(r'^/+'), '');
  if (root.isNotEmpty) {
    if (p == root) return '';
    if (p.startsWith('$root/')) p = p.substring(root.length + 1);
  }
  return p;
}

String repoPathOf(String rel, {required String imageRoot}) {
  final root = _normalizeRoot(imageRoot);
  final r = rel.trim().replaceFirst(RegExp(r'^/+'), '');
  if (root.isEmpty) return r;
  return r.isEmpty ? root : '$root/$r';
}

String categoryOf(String rel) {
  final dir = dirOf(rel).toLowerCase();
  if (dir.isEmpty) return 'other';
  final parts = dir.split('/');
  final leaf = parts.last;
  if (leaf == 'heng' || leaf == '横图') return 'heng';
  if (leaf == 'shu' || leaf == '竖图') return 'shu';
  if (leaf == 'avatar' || leaf == 'square' || leaf == '方形' || leaf == '头像') return 'avatar';
  if (leaf == 'temporary' || leaf == 'temp' || leaf == '临时') return 'temporary';
  if (parts.contains(kEmoticonDir) || parts.contains('表情包')) return 'emoticon';
  return 'other';
}

String themeOf(String rel) {
  final parts = rel.split('/');
  final index = parts.indexWhere((p) => p == kEmoticonDir || p == '表情包');
  if (index >= 0 && parts.length >= index + 3) return parts[index + 1];
  return '';
}

String dirForCategory(String category, {String theme = ''}) {
  switch (category) {
    case 'heng':
    case 'shu':
    case 'avatar':
      return '$kWallpaperDir/$category';
    case 'temporary':
      return kTemporaryDir;
    case 'emoticon':
      return '$kEmoticonDir/${sanitizeTheme(theme)}';
    default:
      return kTemporaryDir;
  }
}

String sanitizeTheme(String raw) {
  final cleaned = raw.replaceAll(RegExp(r'[\\/:*?"<>|.]'), '').trim();
  return cleaned.isEmpty ? '默认' : cleaned;
}

String classifyBySize(int width, int height, {double avatarRatioMax = 1.2}) {
  if (width <= 0 || height <= 0) return '';
  final ratio = width > height ? width / height : height / width;
  if (ratio <= avatarRatioMax) return 'avatar';
  return width > height ? 'heng' : 'shu';
}

int paddingFor(String category) => category == 'emoticon' ? 3 : 4;

String numberedName(int number, String ext, {int pad = 4}) =>
    '${number.toString().padLeft(pad, '0')}.$ext';

/// 从目录现有文件名中取下一个最大编号 +1
int nextNumber(Iterable<String> names) {
  var max = 0;
  for (final name in names) {
    final m = RegExp(r'^(\d+)\.').firstMatch(name);
    if (m == null) continue;
    final n = int.tryParse(m.group(1)!) ?? 0;
    if (n > max) max = n;
  }
  return max + 1;
}

bool isNumberedName(String name) => RegExp(r'^\d+\.\w+$').hasMatch(name);

String formatShort(String ext) {
  final e = ext.toLowerCase();
  if (e == 'jpeg') return 'JPG';
  return e.toUpperCase();
}

String linkFor({
  required String rel,
  required String owner,
  required String repo,
  required String branch,
  required String cdnBase,
  required String imageRoot,
  String type = 'jsdelivr',
}) {
  final rp = repoPathOf(rel, imageRoot: imageRoot);
  switch (type) {
    case 'raw':
      return 'https://raw.githubusercontent.com/$owner/$repo/$branch/$rp';
    case 'cdn':
      return '$cdnBase/$rp';
    case 'fastly':
      return 'https://fastly.jsdelivr.net/gh/$owner/$repo@$branch/$rp';
    case 'testingcf':
      return 'https://testingcf.jsdelivr.net/gh/$owner/$repo@$branch/$rp';
    case 'gcore':
      return 'https://gcore.jsdelivr.net/gh/$owner/$repo@$branch/$rp';
    default:
      return 'https://cdn.jsdelivr.net/gh/$owner/$repo@$branch/$rp';
  }
}

String exportLink({
  required String rel,
  required String url,
  required String name,
  String format = 'txt',
}) {
  switch (format) {
    case 'markdown':
      return '![$name]($url)';
    case 'html':
      return '<img src="$url" alt="$name" />';
    case 'bbcode':
      return '[img]$url[/img]';
    default:
      return url;
  }
}
