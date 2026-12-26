'use strict';
/**
 * 单元测试：本轮新增功能的核心模块
 *  - 搜索语法辅助函数不在 Node 环境测试（前端函数），由服务端冒烟与浏览器验证
 *  - reverseSearch：SauceNAO 结果解析 / applyCandidate 只填空且备注去重
 *  - undoBackup：备份会话写入、retain、读取与清理
 *  - rotateImages：backupOriginal 回调拿到旋转前原始字节
 *  - dedup.compareAgainstLibrary：ignoreScope 允许跨主题/分类反查
 */

const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { DEFAULTS } = require('../core/config');
const reverseSearch = require('../core/reverseSearch');
const metadata = require('../core/metadata');
const undoBackup = require('../core/undoBackup');
const dedup = require('../core/dedup');
const rotate = require('../core/rotate');

const SAMPLE_HTML = `
<table class="resulttable">
  <div class="resultsimilarityinfo">91.23%</div>
  <div class="resulttitle">Title: 测试作品</div>
  <div class="resultcontentcolumn">
    Creator: 测试画师<br>
    Pixiv ID: 12345678<br>
    Characters: luo tianyi
  </div>
  <strong>Source:</strong> <a href="https://www.pixiv.net/artworks/12345678">pixiv</a>
</table>
<table class="resulttable">
  <div class="resultsimilarityinfo">80.00%</div>
  <div class="resultcontentcolumn">Creator: 另一位画师</div>
</table>
`;

test('reverseSearch：解析 SauceNAO 结果并按相似度排序', () => {
  const list = reverseSearch.parseSauceHtml(SAMPLE_HTML);
  assert.strictEqual(list.length, 2);
  assert.strictEqual(list[0].similarity, 91.23);
  assert.strictEqual(list[0].creator, '测试画师');
  assert.strictEqual(list[0].sourceUrl, 'https://www.pixiv.net/artworks/12345678');
  assert.strictEqual(list[0].title, '测试作品');
  assert.strictEqual(list[0].characters, 'luo tianyi');
  assert.strictEqual(list[0].sourceLabel, 'pixiv.net');
  assert.strictEqual(list[1].similarity, 80);
  assert.strictEqual(reverseSearch.platformOf(list[0].sourceUrl), 'Pixiv');
});

test('reverseSearch：applyCandidate 只填空字段、重复应用不重复写备注', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lti-revsearch-test-'));
  const cfg = {
    _paths: {
      localDir: path.join(root, '.local'),
      metaFile: path.join(root, '.local', 'metadata.json')
    }
  };
  try {
    await metadata.load(cfg);
    const md5 = 'a'.repeat(32);
    const best = {
      similarity: 91.23,
      creator: '画师A',
      title: '作品标题',
      characters: 'luo tianyi',
      sourceUrl: 'https://www.pixiv.net/artworks/12345678'
    };
    const first = reverseSearch.applyCandidate(md5, 'wallpapers&illustration/heng/0001.jpg', best);
    assert.strictEqual(first.changed, true);
    const entry = metadata.brief(md5);
    assert.strictEqual(entry.author, '画师A');
    assert.strictEqual(entry.sourceUrl, best.sourceUrl);
    assert.strictEqual(entry.platform, 'Pixiv');
    assert.strictEqual(entry.title, '作品标题');
    assert.match(entry.description, /洛天依/);
    assert.match(entry.note, /SauceNAO 91\.23%/);

    // 第二次应用：字段已存在，不应产生修改，也不重复追加备注
    const second = reverseSearch.applyCandidate(md5, 'wallpapers&illustration/heng/0001.jpg', best);
    assert.strictEqual(second.changed, false);
    assert.strictEqual(metadata.brief(md5).note, entry.note);

    // 已有作者时不覆盖，只补缺失字段
    const md5b = 'b'.repeat(32);
    metadata.set(md5b, { author: '原画师', note: '原有备注' }, { lastPath: 'x.jpg' });
    const third = reverseSearch.applyCandidate(md5b, 'x.jpg', best);
    assert.strictEqual(third.changed, true);
    const b = metadata.brief(md5b);
    assert.strictEqual(b.author, '原画师', '已有作者不可被覆盖');
    assert.strictEqual(b.sourceUrl, best.sourceUrl);
    assert.match(b.note, /原有备注/);
    assert.match(b.note, /SauceNAO/);
  } finally {
    await metadata.save().catch(() => {});
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('undoBackup：保存原始字节、retain 过滤、读取与清理', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lti-undobackup-test-'));
  const cfg = { _paths: { cacheDir: path.join(root, '.cache') } };
  try {
    const session = undoBackup.createSession(cfg, 'rotate');
    await session.add('wallpapers&illustration/heng/0001.png', Buffer.from('original-one'), {
      newRel: 'wallpapers&illustration/shu/0001.png', moved: true
    });
    await session.add('wallpapers&illustration/heng/0002.png', Buffer.from('original-two'), {
      newRel: 'wallpapers&illustration/heng/0002.png', moved: false
    });
    // 剔除第二项（模拟它最终失败、原图未改）
    session.retain((entry) => entry.rel.endsWith('0001.png'));
    const id = await session.finalize({ angle: 90 });
    assert.ok(id, '有内容时应返回备份 id');

    const manifest = await undoBackup.loadManifest(cfg, id);
    assert.strictEqual(manifest.kind, 'rotate');
    assert.strictEqual(manifest.angle, 90);
    assert.strictEqual(manifest.files.length, 1);
    assert.strictEqual(manifest.files[0].rel, 'wallpapers&illustration/heng/0001.png');
    assert.strictEqual(manifest.files[0].newRel, 'wallpapers&illustration/shu/0001.png');
    const buf = await undoBackup.readFileBuffer(cfg, id, manifest.files[0].file);
    assert.strictEqual(buf.toString(), 'original-one');

    // 非法 id 必须拒绝
    await assert.rejects(() => undoBackup.loadManifest(cfg, '../evil'));
    await assert.rejects(() => undoBackup.readFileBuffer(cfg, id, '../manifest.json'));

    await undoBackup.remove(cfg, id);
    await assert.rejects(() => undoBackup.loadManifest(cfg, id));

    // 空会话 finalize 返回 null 且不留下目录
    const empty = undoBackup.createSession(cfg, 'convert');
    assert.strictEqual(await empty.finalize({}), null);
    await empty.abort();
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('rotateImages：backupOriginal 在覆盖前拿到原始字节与目标路径', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lti-rotate-backup-test-'));
  const mkCfg = () => ({
    linkFormat: 'jsdelivr',
    repo: { owner: 'Eiheir', name: 'Luo_Tianyi_Image', branch: 'main' },
    classify: { ...DEFAULTS.classify },
    naming: { padding: 4, emoticonPadding: 3, allowedExt: ['png', 'gif'] },
    _paths: { imageRoot: path.join(root, 'LTYpicture') }
  });
  try {
    const sharp = require('sharp');
    const cfg = mkCfg();
    const index = { version: 2, items: {} };
    const rel = 'wallpapers&illustration/heng/0001.png';
    const abs = path.join(cfg._paths.imageRoot, rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await sharp({ create: { width: 200, height: 100, channels: 3, background: { r: 200, g: 50, b: 50 } } })
      .png().toFile(abs);
    const originalBuf = await fsp.readFile(abs);
    dedup.setIndexItem(index, rel, {
      mtime: (await fsp.stat(abs)).mtimeMs, size: originalBuf.length, w: 200, h: 100,
      md5: dedup.md5Of(originalBuf), dhash: ''
    });

    const seen = [];
    const results = await rotate.rotateImages(cfg, index, [rel], {
      angle: 90,
      reclassify: true,
      backupOriginal: async (info) => {
        seen.push(info);
      }
    });
    assert.strictEqual(results.length, 1);
    assert.strictEqual(results[0].ok, true);
    assert.strictEqual(results[0].newRel, 'wallpapers&illustration/shu/0001.png');
    assert.strictEqual(seen.length, 1, '成功旋转应在覆盖前回调一次备份');
    assert.strictEqual(seen[0].rel, rel);
    assert.strictEqual(seen[0].newRel, 'wallpapers&illustration/shu/0001.png');
    assert.strictEqual(seen[0].moved, true);
    assert.deepStrictEqual(seen[0].buffer, originalBuf, '备份的必须是旋转前的原始字节');

    // 动图跳过：不应触发备份回调
    const gifRel = 'wallpapers&illustration/heng/0002.gif';
    const gifAbs = path.join(cfg._paths.imageRoot, gifRel);
    await sharp({ create: { width: 40, height: 20, channels: 3, background: { r: 10, g: 10, b: 10 } } })
      .gif().toFile(gifAbs);
    const gifBuf = await fsp.readFile(gifAbs);
    dedup.setIndexItem(index, gifRel, {
      mtime: (await fsp.stat(gifAbs)).mtimeMs, size: gifBuf.length, w: 40, h: 20,
      md5: dedup.md5Of(gifBuf), dhash: ''
    });
    // 单帧 GIF 在 sharp 里 pages=1，不会被判动图；这里只验证失败/越界路径不触发备份
    const seen2 = [];
    const neg = await rotate.rotateImages(cfg, index, ['../escape.png'], {
      angle: 90,
      backupOriginal: async (info) => { seen2.push(info); }
    });
    assert.strictEqual(neg[0].ok, false);
    assert.strictEqual(seen2.length, 0, '非法路径/失败项不应触发备份');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('compareAgainstLibrary：ignoreScope 允许外部查询图跨表情包主题比对', () => {
  const cfg = {
    classify: { ...DEFAULTS.classify },
    naming: { ...DEFAULTS.naming }
  };
  const md5 = 'c'.repeat(32);
  const index = {
    items: {
      'emoticon/主题A/001.gif': { md5, dhash: '0000000000000000', w: 100, h: 100, size: 10 },
      'emoticon/主题B/001.gif': { md5: 'd'.repeat(32), dhash: '0000000000000000', w: 100, h: 100, size: 10 }
    }
  };
  const item = {
    rel: 'wallpapers&illustration/heng/__query__', md5,
    dhash: '0000000000000000', w: 100, h: 100
  };
  // 没有 ignoreScope：外部伪路径非表情包，表情包文件全部被作用域过滤
  const scoped = dedup.compareAgainstLibrary(index, md5, item.dhash, 5, { cfg, item });
  assert.strictEqual(scoped.exact.length, 0);
  assert.strictEqual(scoped.similar.length, 0);
  // ignoreScope=true：跨主题命中完全重复与感知相似
  const all = dedup.compareAgainstLibrary(index, md5, item.dhash, 5, { cfg, item, ignoreScope: true });
  assert.deepStrictEqual(all.exact, ['emoticon/主题A/001.gif']);
  assert.ok(all.similar.some((s) => s.rel === 'emoticon/主题B/001.gif'));
});
