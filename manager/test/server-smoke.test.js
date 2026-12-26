'use strict';
/**
 * 服务端集成冒烟测试（隔离临时图库 + 临时 manager 副本）
 * ---------------------------------------------------------------
 * 复制 core/public/server.js 到临时目录，图库与本地数据全部落在临时目录，
 * 不触碰真实仓库；外部请求（SauceNAO / 远程 URL）通过预置缓存或拒绝内网来规避。
 *
 * 覆盖本轮新增接口：
 *  - /api/similar/query（multipart 本地图片反查，含跨表情包主题）
 *  - /api/similar/query-url（拒绝内网地址）
 *  - /api/provenance/batch/{start,status,apply}（命中缓存，不发外部请求）
 *  - /api/undo/{convert,rotate,rename-theme}（转换/旋转/主题改名撤销）
 */

const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');

const SRC_ROOT = path.resolve(__dirname, '..');

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function patternPng(sharp, width, height, seed) {
  const raw = Buffer.alloc(width * height * 3);
  let i = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      raw[i++] = (x * 7 + seed * 40) % 256;
      raw[i++] = (y * 5 + seed * 70) % 256;
      raw[i++] = ((x + y) * 3 + seed * 90) % 256;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

async function startTempServer() {
  const sharp = require('sharp');
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lti-server-smoke-'));
  const managerDir = path.join(root, 'manager');
  const galleryDir = path.join(root, 'LTYpicture');
  await fsp.mkdir(managerDir, { recursive: true });
  await fsp.mkdir(galleryDir, { recursive: true });

  // 复制运行所需源码（不含缓存/临时/测试数据）
  await fsp.cp(path.join(SRC_ROOT, 'core'), path.join(managerDir, 'core'), { recursive: true });
  await fsp.cp(path.join(SRC_ROOT, 'public'), path.join(managerDir, 'public'), { recursive: true });
  await fsp.copyFile(path.join(SRC_ROOT, 'server.js'), path.join(managerDir, 'server.js'));
  await fsp.symlink(
    path.join(SRC_ROOT, 'node_modules'),
    path.join(managerDir, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );

  // 构造最小图库：两张不同横图 + 两张字节相同但分属不同主题的表情包
  const p1 = await patternPng(sharp, 200, 100, 1);
  const p2 = await patternPng(sharp, 200, 100, 2);
  const p3 = await patternPng(sharp, 100, 100, 3);
  const files = {
    'wallpapers&illustration/heng/0001.png': p1,
    'wallpapers&illustration/heng/0002.png': p2,
    'emoticon/主题A/001.png': p3,
    'emoticon/主题B/001.png': p3
  };
  for (const [rel, buf] of Object.entries(files)) {
    const abs = path.join(galleryDir, ...rel.split('/'));
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, buf);
  }

  const port = await freePort();
  await fsp.writeFile(path.join(managerDir, 'config.json'), JSON.stringify({
    port,
    host: '127.0.0.1',
    repoRoot: '..',
    imageRoot: 'LTYpicture',
    repo: { owner: 'TestOwner', name: 'TestGallery', branch: 'main' },
    git: { enabled: false },
    linkFormat: 'jsdelivr'
  }, null, 2), 'utf8');

  let logText = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: managerDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env }
  });
  child.stdout.on('data', (d) => { logText += d.toString(); });
  child.stderr.on('data', (d) => { logText += d.toString(); });
  let exited = false;
  child.on('exit', () => { exited = true; });

  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 120; i++) {
    if (exited) break;
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) { ready = true; break; }
    } catch (e) { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready) {
    try { child.kill(); } catch (e) { /* 忽略 */ }
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
    throw new Error(`临时服务启动失败：\n${logText}`);
  }

  async function stop() {
    try { child.kill(); } catch (e) { /* 忽略 */ }
    await new Promise((r) => {
      if (exited) return r();
      const timer = setTimeout(r, 3000);
      child.once('exit', () => { clearTimeout(timer); r(); });
    });
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  }

  return { root, managerDir, galleryDir, port, base, child, stop, files, p1, p2, p3, log: () => logText };
}

test('服务端冒烟：反查库内 / 批量搜源缓存写回 / 转换旋转主题撤销', { timeout: 60000 }, async () => {
  const ctx = await startTempServer();
  const { base, galleryDir, managerDir, files, p1, p2, p3 } = ctx;

  async function call(pathname, opts = {}) {
    const res = await fetch(`${base}${pathname}`, opts);
    let body = null;
    try { body = await res.json(); } catch (e) { /* 非 JSON */ }
    return { status: res.status, body };
  }
  const postJson = (pathname, data) => call(pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });

  try {
    // 1) 图库加载与索引就绪
    const imgs = await call('/api/images');
    assert.strictEqual(imgs.status, 200);
    assert.strictEqual(imgs.body.ok, true);
    const rels = imgs.body.data.map((r) => r.rel).sort();
    assert.deepStrictEqual(rels, Object.keys(files).sort());

    // 2) 本地图片反查：exact 命中
    const hengRel = 'wallpapers&illustration/heng/0001.png';
    let form = new FormData();
    form.append('file', new Blob([p1], { type: 'image/png' }), 'query.png');
    form.append('threshold', '5');
    let qr = await call('/api/similar/query', { method: 'POST', body: form });
    assert.strictEqual(qr.status, 200, JSON.stringify(qr.body));
    assert.ok(qr.body.data.exact.some((x) => x.rel === hengRel), '相同字节应命中完全重复');
    assert.strictEqual(qr.body.data.target.w, 200);
    assert.strictEqual(qr.body.data.target.h, 100);

    // 3) 反查跨表情包主题：忽略目录作用域，两个主题的同一张图都命中
    form = new FormData();
    form.append('file', new Blob([p3], { type: 'image/png' }), 'emoji.png');
    form.append('threshold', '5');
    qr = await call('/api/similar/query', { method: 'POST', body: form });
    assert.strictEqual(qr.status, 200);
    const emoExact = qr.body.data.exact.map((x) => x.rel).sort();
    assert.deepStrictEqual(emoExact, ['emoticon/主题A/001.png', 'emoticon/主题B/001.png']);

    // 4) URL 反查拒绝内网地址
    const priv = await postJson('/api/similar/query-url', { url: 'http://127.0.0.1:9/x.png' });
    assert.strictEqual(priv.status, 400);
    assert.match(priv.body.error, /内网/);

    // 5) 批量以图搜源：预置缓存结果 → 不发外部请求，直接返回 cached 并可写回
    const stateFile = path.join(managerDir, '.local', 'reverse-search.json');
    await fsp.mkdir(path.dirname(stateFile), { recursive: true });
    const md5P1 = md5(p1);
    await fsp.writeFile(stateFile, JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      items: {
        [md5P1]: {
          rel: hengRel,
          searchedAt: new Date().toISOString(),
          results: [{
            similarity: 92.5,
            creator: '画师X',
            title: '测试标题',
            characters: '',
            sourceUrl: 'https://www.pixiv.net/artworks/1001',
            sourceLabel: 'pixiv.net',
            extUrls: []
          }]
        }
      }
    }, null, 2), 'utf8');

    const start = await postJson('/api/provenance/batch/start', {
      paths: [hengRel], skipCached: true, delay: 2000
    });
    assert.strictEqual(start.status, 200, JSON.stringify(start.body));
    assert.strictEqual(start.body.data.total, 1);
    assert.strictEqual(start.body.data.cached, 1);
    assert.strictEqual(start.body.data.running, false);
    assert.strictEqual(start.body.data.items[0].status, 'cached');
    assert.strictEqual(start.body.data.items[0].best.creator, '画师X');

    const status = await call('/api/provenance/batch/status');
    assert.strictEqual(status.body.data.total, 1);
    assert.strictEqual(status.body.data.running, false);

    const applied = await postJson('/api/provenance/batch/apply', {
      items: [{ rel: hengRel, index: 0 }]
    });
    assert.strictEqual(applied.status, 200, JSON.stringify(applied.body));
    assert.strictEqual(applied.body.data.updated, 1);
    const meta = await call(`/api/meta?p=${encodeURIComponent(hengRel)}`);
    const entry = meta.body.data.items[0].meta;
    assert.strictEqual(entry.author, '画师X');
    assert.strictEqual(entry.platform, 'Pixiv');
    assert.strictEqual(entry.sourceUrl, 'https://www.pixiv.net/artworks/1001');
    assert.match(entry.note, /SauceNAO 92\.50%/);

    // 重复应用不产生修改、不重复追加备注
    const appliedAgain = await postJson('/api/provenance/batch/apply', {
      items: [{ rel: hengRel, index: 0 }]
    });
    assert.strictEqual(appliedAgain.body.data.updated, 0);
    assert.strictEqual(appliedAgain.body.data.items[0].changed, false);

    // 6) 格式转换撤销（原图保留模式）：转换结果入回收站，原图不变
    const conv = await postJson('/api/convert', {
      paths: [hengRel], target: 'webp', quality: 80, replaceOriginal: false
    });
    assert.strictEqual(conv.status, 200, JSON.stringify(conv.body));
    const cr = conv.body.data.results[0];
    assert.strictEqual(cr.ok, true);
    assert.ok(cr.newRel && cr.newRel !== hengRel);
    assert.ok(await fsp.stat(path.join(galleryDir, ...cr.newRel.split('/'))));

    let hist = (await call('/api/history?limit=20')).body.data.entries;
    let convEntry = hist.find((e) => e.type === 'convert' && e.detail && e.detail.undo && e.detail.undo.kind === 'convert');
    assert.ok(convEntry, '转换历史应带撤销数据');
    const undoConv = await postJson('/api/undo/convert', { undoOf: convEntry.ts });
    assert.strictEqual(undoConv.status, 200, JSON.stringify(undoConv.body));
    assert.strictEqual(undoConv.body.data.trashed, 1);
    assert.strictEqual(undoConv.body.data.restored, 0);
    assert.strictEqual(await fsp.stat(path.join(galleryDir, ...cr.newRel.split('/'))).then(() => true, () => false), false);
    assert.deepStrictEqual(await fsp.readFile(path.join(galleryDir, ...hengRel.split('/'))), p1);
    const imgsAfter = (await call('/api/images')).body.data.map((r) => r.rel);
    assert.ok(!imgsAfter.includes(cr.newRel), '撤销后索引不应包含转换出的文件');
    hist = (await call('/api/history?limit=20')).body.data.entries;
    assert.ok(hist.find((e) => Number(e.ts) === Number(convEntry.ts)).undone, '原转换记录应标记已撤销');

    // 7) 格式转换撤销（原图入回收站模式）：恢复原图并移除转换结果
    const heng2 = 'wallpapers&illustration/heng/0002.png';
    const conv2 = await postJson('/api/convert', {
      paths: [heng2], target: 'webp', quality: 80, replaceOriginal: true
    });
    const cr2 = conv2.body.data.results[0];
    assert.strictEqual(cr2.ok, true);
    assert.strictEqual(await fsp.stat(path.join(galleryDir, ...heng2.split('/'))).then(() => true, () => false), false);
    hist = (await call('/api/history?limit=20')).body.data.entries;
    const conv2Entry = hist.find((e) => e.type === 'convert' && e.detail && e.detail.undo && e.detail.undo.replaceOriginal);
    assert.ok(conv2Entry);
    const undoConv2 = await postJson('/api/undo/convert', { undoOf: conv2Entry.ts });
    assert.strictEqual(undoConv2.status, 200, JSON.stringify(undoConv2.body));
    assert.strictEqual(undoConv2.body.data.restored, 1);
    assert.deepStrictEqual(await fsp.readFile(path.join(galleryDir, ...heng2.split('/'))), p2, '原图应恢复且字节一致');
    assert.strictEqual(await fsp.stat(path.join(galleryDir, ...cr2.newRel.split('/'))).then(() => true, () => false), false);

    // 8) 旋转撤销：恢复原始字节
    const rot = await postJson('/api/rotate', { paths: [heng2], angle: 180, reclassify: false });
    assert.strictEqual(rot.status, 200, JSON.stringify(rot.body));
    assert.strictEqual(rot.body.data.results[0].ok, true);
    const rotatedBytes = await fsp.readFile(path.join(galleryDir, ...heng2.split('/')));
    assert.notDeepStrictEqual(rotatedBytes, p2);
    hist = (await call('/api/history?limit=20')).body.data.entries;
    const rotEntry = hist.find((e) => e.type === 'rotate' && e.detail && e.detail.undo && e.detail.undo.kind === 'rotate');
    assert.ok(rotEntry, '旋转历史应带备份 id');
    const undoRot = await postJson('/api/undo/rotate', { undoOf: rotEntry.ts });
    assert.strictEqual(undoRot.status, 200, JSON.stringify(undoRot.body));
    assert.strictEqual(undoRot.body.data.restored, 1);
    assert.deepStrictEqual(await fsp.readFile(path.join(galleryDir, ...heng2.split('/'))), p2, '旋转撤销应恢复原始字节');

    // 9) 表情包主题改名撤销
    const ren = await postJson('/api/rename-theme', { from: '主题A', to: '主题C' });
    assert.strictEqual(ren.status, 200, JSON.stringify(ren.body));
    assert.ok(await fsp.stat(path.join(galleryDir, 'emoticon', '主题C', '001.png')).then(() => true, () => false));
    hist = (await call('/api/history?limit=20')).body.data.entries;
    const renEntry = hist.find((e) => e.type === 'rename-theme' && e.detail && e.detail.undo);
    assert.ok(renEntry);
    const undoRen = await postJson('/api/undo/rename-theme', { undoOf: renEntry.ts });
    assert.strictEqual(undoRen.status, 200, JSON.stringify(undoRen.body));
    assert.ok(await fsp.stat(path.join(galleryDir, 'emoticon', '主题A', '001.png')).then(() => true, () => false));
    assert.strictEqual(await fsp.stat(path.join(galleryDir, 'emoticon', '主题C')).then(() => true, () => false), false);
  } catch (e) {
    e.message = `${e.message}\n--- server log ---\n${ctx.log()}`;
    throw e;
  } finally {
    await ctx.stop();
  }
});
