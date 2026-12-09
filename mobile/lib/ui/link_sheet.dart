import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../core/paths.dart';
import '../core/settings.dart';
import '../data/manifest.dart';
import '../data/upload_prefs.dart';

Future<void> showLinkSheet(
  BuildContext context,
  AppSettings settings,
  List<RemoteImage> images,
) {
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (context) => _LinkSheet(settings: settings, images: images),
  );
}

class _LinkSheet extends StatefulWidget {
  const _LinkSheet({required this.settings, required this.images});
  final AppSettings settings;
  final List<RemoteImage> images;

  @override
  State<_LinkSheet> createState() => _LinkSheetState();
}

class _LinkSheetState extends State<_LinkSheet> {
  String _format = 'txt';
  String _route = 'jsdelivr';
  final _prefs = UploadPrefsStore();

  @override
  void initState() {
    super.initState();
    _loadPrefs();
  }

  Future<void> _loadPrefs() async {
    final route = await _prefs.loadLinkRoute();
    final format = await _prefs.loadLinkFormat();
    if (!mounted) return;
    setState(() {
      _route = route;
      _format = format;
    });
  }

  String _url(RemoteImage image) => linkFor(
        rel: image.rel,
        owner: widget.settings.owner,
        repo: widget.settings.repo,
        branch: widget.settings.branch,
        cdnBase: widget.settings.cdnBase,
        imageRoot: widget.settings.imageRoot,
        type: _route,
      );

  String get _text => widget.images
      .map((i) => exportLink(rel: i.rel, url: _url(i), name: i.name, format: _format))
      .join('\n');

  @override
  Widget build(BuildContext context) {
    final preview = _text.length > 1200 ? '${_text.substring(0, 1200)}\n…' : _text;
    return SafeArea(
      child: Padding(
        padding: EdgeInsets.only(
          left: 18,
          right: 18,
          bottom: 18 + MediaQuery.of(context).viewInsets.bottom,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text('复制链接（${widget.images.length} 张）',
                style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
            const SizedBox(height: 12),
            Row(
              children: [
                Expanded(
                  child: DropdownButtonFormField<String>(
                    key: ValueKey('link-fmt-$_format'),
                    initialValue: _format,
                    decoration: const InputDecoration(labelText: '格式'),
                    items: const [
                      DropdownMenuItem(value: 'txt', child: Text('纯链接')),
                      DropdownMenuItem(value: 'markdown', child: Text('Markdown')),
                      DropdownMenuItem(value: 'html', child: Text('HTML')),
                      DropdownMenuItem(value: 'bbcode', child: Text('BBCode')),
                    ],
                    onChanged: (v) {
                      setState(() => _format = v ?? 'txt');
                      unawaited(_prefs.saveLinkFormat(_format));
                    },
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: DropdownButtonFormField<String>(
                    key: ValueKey('link-route-$_route'),
                    initialValue: _route,
                    decoration: const InputDecoration(labelText: '线路'),
                    items: const [
                      DropdownMenuItem(value: 'jsdelivr', child: Text('jsDelivr')),
                      DropdownMenuItem(value: 'cdn', child: Text('图床 CDN')),
                      DropdownMenuItem(value: 'fastly', child: Text('Fastly')),
                      DropdownMenuItem(value: 'testingcf', child: Text('Cloudflare')),
                      DropdownMenuItem(value: 'gcore', child: Text('Gcore')),
                      DropdownMenuItem(value: 'raw', child: Text('GitHub Raw')),
                    ],
                    onChanged: (v) {
                      setState(() => _route = v ?? 'jsdelivr');
                      unawaited(_prefs.saveLinkRoute(_route));
                    },
                  ),
                ),
              ],
            ),
            const SizedBox(height: 12),
            Container(
              constraints: const BoxConstraints(maxHeight: 210),
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: Theme.of(context).colorScheme.surfaceContainerHighest,
                borderRadius: BorderRadius.circular(10),
              ),
              child: SingleChildScrollView(
                child: SelectableText(preview, style: const TextStyle(fontSize: 12, height: 1.5)),
              ),
            ),
            const SizedBox(height: 14),
            FilledButton.icon(
              onPressed: () async {
                final messenger = ScaffoldMessenger.of(context);
                final navigator = Navigator.of(context);
                await Clipboard.setData(ClipboardData(text: _text));
                if (!mounted) return;
                navigator.pop();
                messenger.showSnackBar(
                  SnackBar(content: Text('已复制 ${widget.images.length} 条链接')),
                );
              },
              icon: const Icon(Icons.copy_rounded, size: 18),
              label: const Text('复制'),
            ),
          ],
        ),
      ),
    );
  }
}
