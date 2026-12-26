'use strict';
/**
 * 智能图床管理器 - 前端逻辑（原生 JS，无框架、无构建步骤）
 * ---------------------------------------------------------------
 * 模块划分：
 *  1. 基础工具 / Toast / 弹窗控制器 / 确认对话框
 *  2. 全局状态与视图切换
 *  3. 上传：拖拽 / 文件夹 / 剪贴板 / 队列 / 逐文件进度
 *  4. 图片库：目录树 / 筛选 / 分组 / 多选 / 键盘操作
 *  5. 灯箱：高清预览 / 缩放拖拽 / 下载 / 复制 / 删除
 *  6. 批量操作：复制、导出、移动、转换、回收站
 *  7. 查重 / 回收站 / 整理
 *  8. 统计 / 设置 / Git 同步 / 初始化
 */

/* ================================================================
 * 1. 基础工具
 * ================================================================ */

const $ = (id) => document.getElementById(id);

/** 统一请求封装：后端约定 {ok:true,data} / {ok:false,error}；非成功时抛中文错误。
 *  默认 5 分钟超时：服务端长时间无响应（查重/同步卡住）时不会让界面无限等待；
 *  可用 options.timeoutMs 覆盖（0 = 不超时）。
 *  说明：本工具只在本机自用，已移除访问令牌鉴权，请求不再携带任何凭据。 */
const API_TIMEOUT_MS = 5 * 60 * 1000;
async function api(url, options = {}) {
  const timeoutMs = options.timeoutMs != null ? Number(options.timeoutMs) : API_TIMEOUT_MS;
  // 自定义字段不传给 fetch（fetch 会忽略，但保持请求对象干净）
  const { timeoutMs: _timeout, ...fetchOpts } = options;
  if (timeoutMs > 0 && !fetchOpts.signal && typeof AbortSignal.timeout === 'function') {
    fetchOpts.signal = AbortSignal.timeout(timeoutMs);
  }
  let res;
  try {
    res = await fetch(url, fetchOpts);
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') throw new Error('请求超时，请稍后重试');
    throw e;
  }
  let body = null;
  try { body = await res.json(); } catch (e) { /* 非 JSON 按错误处理 */ }
  if (!res.ok || !body || body.ok !== true) {
    throw new Error((body && body.error) || `请求失败（HTTP ${res.status}）`);
  }
  return body.data;
}

/** 图标 HTML（SVG 精灵在 index.html 顶部定义） */
function icon(name, cls = '') {
  return `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

/**
 * 右上角提示。错误默认常驻，warn 7 秒，普通 4.5 秒。
 * opts: { duration, action: { label, onClick } }
 */
function toast(msg, type = 'info', opts = {}) {
  const wrap = $('toasts');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.setAttribute('role', type === 'err' ? 'alert' : 'status');

  const dismiss = () => {
    if (el.classList.contains('out')) return;
    el.classList.add('out');
    setTimeout(() => el.remove(), 190);
  };

  const text = document.createElement('div');
  text.className = 'toast-text';
  text.textContent = msg;
  el.appendChild(text);

  if (opts.action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = opts.action.label;
    btn.addEventListener('click', () => {
      dismiss();
      Promise.resolve()
        .then(opts.action.onClick)
        .catch((e) => toast(e.message, 'err'));
    });
    el.appendChild(btn);
  }

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.textContent = '×';
  close.setAttribute('aria-label', '关闭提示');
  close.addEventListener('click', dismiss);
  el.appendChild(close);

  wrap.appendChild(el);
  while (wrap.children.length > 5) wrap.firstElementChild.remove();

  // 带操作按钮的提示（如「撤销移动」）不再自动消失：旧实现 12~15 秒后按钮随提示一起消失，
  // 稍微犹豫一下或离开座位就错过唯一的撤销入口；现在改为常驻，直到点按钮或点 × 关闭。
  // 上方「最多保留 5 条」的逻辑会兜底，常驻的提示不会无限堆积。
  const duration = opts.action
    ? 0
    : opts.duration != null ? opts.duration : type === 'err' ? 0 : type === 'warn' ? 7000 : 4500;
  if (duration > 0) setTimeout(dismiss, duration);
  return el;
}

/* ---------------- 全局异常兜底 ----------------
 * 全站没有 try/catch 的异步回调一旦抛错，以前只会静默留在控制台，
 * 用户看到的现象是「点了没反应」；这里统一转成一条错误提示，并对重复错误做 3 秒去重，
 * 避免同一个异常在循环里刷屏。 */
let lastGlobalErr = '';
let lastGlobalErrAt = 0;
function reportGlobalError(msg) {
  const text = String(msg || '未知错误');
  const now = Date.now();
  if (text === lastGlobalErr && now - lastGlobalErrAt < 3000) return;
  lastGlobalErr = text;
  lastGlobalErrAt = now;
  toast(`操作失败：${text}`, 'err');
}
window.addEventListener('unhandledrejection', (e) => {
  const reason = e.reason;
  reportGlobalError(reason && (reason.message || reason));
});
window.addEventListener('error', (e) => {
  // 图片等资源加载失败已由各自的 onerror 处理，这里只兜脚本运行时异常
  if (e.target && e.target !== window) return;
  reportGlobalError(e.message || '脚本异常');
});

function fmtSize(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0, n = Number(bytes) || 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 批次 ID（2026-10-20T16-17-05-f7b6，UTC）→ 本地可读时间 */
function fmtBatchId(id) {
  const s = String(id || '');
  const m = s.slice(0, 19).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})$/);
  if (!m) return s;
  const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
  return Number.isFinite(t) ? fmtTime(t) : s;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * 外链地址白名单校验：只放行 http/https。
 * 以图搜源、作者主页这类地址来自外部站点，若夹带 javascript: / data: 协议，
 * 直接塞进 href 会在点击时执行脚本；校验不通过时返回空串，调用方应改为展示纯文本。
 */
function safeHttpUrl(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  try {
    const parsed = new URL(s, location.href);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? s : '';
  } catch (e) { return ''; }
}

/** 图片加载失败时的统一占位图（灯箱原图错误由自身逻辑处理） */
const IMG_PLACEHOLDER = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120" viewBox="0 0 24 18">' +
  '<rect width="24" height="18" fill="#eef1f6"/>' +
  '<path d="M4 3h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" fill="none" stroke="#a8b0bd"/>' +
  '<circle cx="8" cy="7" r="1.5" fill="#a8b0bd"/>' +
  '<path d="M4 13l5-4 3 2.5L16 8l4 5" fill="none" stroke="#a8b0bd"/></svg>');
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || img.id === 'lbImg' || img.dataset.fallback) return;
  img.dataset.fallback = '1';
  img.src = IMG_PLACEHOLDER;
  img.classList.add('img-fallback');
}, true);

function debounce(fn, wait = 280) {
  let t = null;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), wait); };
}

/** 与后端 classify.sanitizeTheme 保持一致，用于前端预览 */
function sanitizeTheme(theme) {
  return String(theme || '').replace(/[\\/:*?"<>|.]/g, '').trim() || '默认';
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    const done = document.execCommand('copy');
    ta.remove();
    if (!done) throw new Error('复制失败，请手动复制');
    return true;
  }
}

function downloadText(filename, text) {
  downloadFile(filename, text);
}

function downloadFile(filename, text, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([text], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}

/* ---------------- 分享 / 导出 ---------------- */

let sharePaths = [];

function shareDateKey() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

function shareRels() {
  const selected = selRels();
  return (selected.length ? selected : state.lib.map((r) => r.rel)).slice(0, 300);
}

async function refreshSharePreview() {
  if (!sharePaths.length) return;
  const format = $('shareFormat').value;
  const r = await api('/api/links/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: sharePaths, linkType: state.linkType, format })
  });
  $('shareText').value = r.text || '';
  $('shareNote').textContent = `共 ${r.count} 张 · ${state.linkType} 链接`;
}

async function openSharePanel() {
  sharePaths = shareRels();
  if (!sharePaths.length) return toast('没有可分享的图片', 'warn');
  const selectedN = selRels().length;
  $('shareMeta').textContent = selectedN
    ? `已选 ${sharePaths.length} 张` : `当前筛选 ${sharePaths.length} 张`;
  if (!$('sharePageTitle').value.trim()) {
    $('sharePageTitle').value = `洛佬の美图 · ${new Date().toLocaleDateString('zh-CN')}`;
  }
  openModal('sharePanel');
  try { await refreshSharePreview(); }
  catch (e) { toast(`生成预览失败：${e.message}`, 'err'); }
}

function buildSharePage(rows, title) {
  const items = rows.map((row) => {
    const rel = String(row.path || '').replace(/^LTYpicture\//, '');
    return {
      url: row.url,
      name: row.name || rel.split('/').pop(),
      alt: state.alts[rel] || row.name || ''
    };
  });
  const urls = JSON.stringify(items.map((it) => it.url)).replace(/</g, '\\u003c');
  const cards = items.map((it, i) => `<figure class="card">
      <img src="${escapeHtml(it.url)}" alt="${escapeHtml(it.alt)}" loading="lazy" data-i="${i}" />
      <figcaption>${escapeHtml(it.name)}</figcaption>
    </figure>`).join('');
  const safeTitle = escapeHtml(title);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 32px 20px 60px; background: #0f1219; color: #e7eaf1; font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }
  h1 { margin: 0 0 6px; font-size: 22px; font-weight: 600; }
  .meta { margin: 0 0 22px; color: #9aa3b5; font-size: 12.5px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 14px; }
  .card { margin: 0; border: 1px solid rgba(255,255,255,.08); border-radius: 12px; overflow: hidden; background: #171b24; cursor: zoom-in; }
  .card img { display: block; width: 100%; aspect-ratio: 4 / 3; object-fit: cover; background: #0b0e14; }
  .card figcaption { padding: 8px 10px; font-size: 12px; color: #b8c0d0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .lb { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(6,8,12,.94); z-index: 9; }
  .lb[hidden] { display: none; }
  .lb img { max-width: 94vw; max-height: 90vh; object-fit: contain; }
  .lb button { position: absolute; border: 1px solid rgba(255,255,255,.22); background: rgba(255,255,255,.08); color: #fff; border-radius: 8px; font-size: 24px; line-height: 1; padding: 8px 14px; cursor: pointer; }
  .lb .prev { left: 16px; } .lb .next { right: 16px; } .lb .close { top: 14px; right: 16px; font-size: 18px; }
  .lb .cap { position: absolute; bottom: 18px; left: 0; right: 0; text-align: center; font-size: 12.5px; color: #b8c0d0; }
</style>
</head>
<body>
<h1>${safeTitle}</h1>
<p class="meta">共 ${items.length} 张 · 生成于 ${new Date().toLocaleString('zh-CN')}</p>
<div class="grid">${cards}</div>
<div class="lb" id="lb" hidden>
  <img id="lbImg" alt="" />
  <button type="button" class="prev" id="lbPrev" aria-label="上一张">‹</button>
  <button type="button" class="next" id="lbNext" aria-label="下一张">›</button>
  <button type="button" class="close" id="lbClose" aria-label="关闭">✕</button>
  <div class="cap" id="lbCap"></div>
</div>
<script>
(function () {
  var urls = ${urls};
  var names = ${JSON.stringify(items.map((it) => it.name)).replace(/</g, '\\u003c')};
  var lb = document.getElementById('lb');
  var img = document.getElementById('lbImg');
  var cap = document.getElementById('lbCap');
  var cur = 0;
  function show(i) {
    cur = (i + urls.length) % urls.length;
    img.src = urls[cur];
    cap.textContent = (cur + 1) + ' / ' + urls.length + ' · ' + names[cur];
    lb.hidden = false;
  }
  document.querySelectorAll('.card img').forEach(function (el) {
    el.addEventListener('click', function () { show(Number(el.dataset.i) || 0); });
  });
  document.getElementById('lbPrev').addEventListener('click', function () { show(cur - 1); });
  document.getElementById('lbNext').addEventListener('click', function () { show(cur + 1); });
  document.getElementById('lbClose').addEventListener('click', function () { lb.hidden = true; });
  lb.addEventListener('click', function (e) { if (e.target === lb) lb.hidden = true; });
  document.addEventListener('keydown', function (e) {
    if (lb.hidden) return;
    if (e.key === 'Escape') lb.hidden = true;
    else if (e.key === 'ArrowLeft') show(cur - 1);
    else if (e.key === 'ArrowRight') show(cur + 1);
  });
})();
</script>
</body>
</html>`;
}

if ($('btnShareSel')) $('btnShareSel').addEventListener('click', openSharePanel);
if ($('shareFormat')) {
  $('shareFormat').addEventListener('change', () => {
    refreshSharePreview().catch((e) => toast(`生成预览失败：${e.message}`, 'err'));
  });
}
if ($('btnShareCopy')) {
  $('btnShareCopy').addEventListener('click', async () => {
    const text = $('shareText').value;
    if (!text) return toast('没有可复制的内容', 'warn');
    try { await copyText(text); toast('已复制到剪贴板', 'ok'); }
    catch (e) { toast(e.message, 'err'); }
  });
}
if ($('btnShareDownload')) {
  $('btnShareDownload').addEventListener('click', () => {
    const fmt = $('shareFormat').value;
    const ext = { markdown: 'md', html: 'html', bbcode: 'txt', txt: 'txt' }[fmt] || 'txt';
    downloadFile(`share-${shareDateKey()}.${ext}`, $('shareText').value,
      fmt === 'html' ? 'text/html;charset=utf-8' : 'text/plain;charset=utf-8');
  });
}
if ($('btnSharePage')) {
  $('btnSharePage').addEventListener('click', async () => {
    try {
      const r = await api('/api/links/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: sharePaths, linkType: state.linkType, format: 'json' })
      });
      const rows = JSON.parse(r.text || '[]');
      if (!rows.length) return toast('没有可生成的图片', 'warn');
      const title = ($('sharePageTitle').value.trim() || '洛佬の美图').slice(0, 80);
      downloadFile(`share-${shareDateKey()}.html`, buildSharePage(rows, title), 'text/html;charset=utf-8');
      toast(`已生成分享页（${rows.length} 张）`, 'ok');
    } catch (e) {
      toast(`生成分享页失败：${e.message}`, 'err');
    }
  });
}

/* ---------------- 维护中心 ---------------- */

function maintTime(ms) {
  const d = new Date(Number(ms) || 0);
  return d.toLocaleString('zh-CN', { hour12: false });
}

function renderMaintenanceReport(rep, backups, deleted) {
  const card = (k, v, s = '') => `<div class="maint-card"><div class="k">${k}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ''}</div>`;
  const meta = rep.metadata || {};
  const cov = meta.coverage || {};
  const pub = rep.publicAttribution;
  $('maintGrid').innerHTML = [
    card('图片索引', `${rep.images} 张`),
    card('回收站', `${rep.trash.files} 个`, `${rep.trash.batches} 个批次 · ${fmtSize(rep.trash.size)}`),
    card('缩略图缓存', `${rep.thumbs.files} 个`, fmtSize(rep.thumbs.size)),
    card('颜色缓存', `${rep.colors.current} / ${rep.colors.entries}`, `算法 v${rep.colors.version}`),
    card('元数据', `${meta.entries || 0} 条`, `孤立 ${meta.orphan || 0} 条 · 已标注 ${cov.tagged || 0}/${cov.total || rep.images}`),
    card('公开标注', pub ? `${pub.count} 张` : '未生成', pub ? `${fmtSize(pub.size)} · ${maintTime(Date.parse(pub.updatedAt))}` : '同步时自动生成')
  ].join('');
  const rows = backups || [];
  $('maintBackups').innerHTML = rows.length
    ? rows.map((b) => `<div class="maint-backup-row">
        <span class="name" title="${escapeHtml(b.name)}">${escapeHtml(b.name)}</span>
        <span class="muted">${fmtSize(b.size)} · ${maintTime(b.mtime)}</span>
        <button class="btn small ghost" type="button" data-export="${escapeHtml(b.name)}">导出</button>
        <button class="btn small ghost" type="button" data-restore="${escapeHtml(b.name)}">恢复</button>
      </div>`).join('')
    : '<div class="muted" style="padding:16px 4px">还没有备份；每天首次写入元数据时会自动生成。</div>';
  const dels = deleted || [];
  $('maintDeleted').innerHTML = dels.length
    ? dels.map((d) => {
        const fields = Object.keys(d.before || {}).filter((k) => k !== 'lastPath' && k !== 'updatedAt').length;
        return `<div class="maint-backup-row">
          <span class="name" title="${escapeHtml(d.rel || d.md5)}">${escapeHtml(d.rel || d.md5.slice(0, 10))}</span>
          <span class="muted">${maintTime(Date.parse(d.ts))} · ${fields} 个字段</span>
          <button class="btn small ghost" type="button" data-deleted-restore="${escapeHtml(d.id)}" data-deleted-md5="${escapeHtml(d.md5)}">恢复</button>
        </div>`;
      }).join('')
    : '<div class="muted" style="padding:12px 4px">没有最近删除的标注</div>';
}

async function loadMaintenance() {
  $('maintGrid').innerHTML = '<div class="muted">正在读取…</div>';
  const [rep, backups, deleted] = await Promise.all([
    api('/api/maintenance/report'),
    api('/api/meta/backups'),
    api('/api/meta/history/deleted?limit=20')
  ]);
  renderMaintenanceReport(rep, (backups && backups.items) || [], (deleted && deleted.items) || []);
  $('maintHint').textContent = '缓存目录：' + (rep.cacheDir || '');
}

async function openMaintenance() {
  openModal('maintenancePanel');
  try {
    await loadMaintenance();
    await loadSnapshots();
  } catch (e) { toast(`读取维护信息失败：${e.message}`, 'err'); }
}

async function maintRun(btn, fn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '处理中…';
  try { await fn(); }
  catch (e) { toast(e.message, 'err'); }
  finally {
    btn.disabled = false;
    btn.textContent = label;
    await loadMaintenance().catch(() => {});
  }
}

if ($('btnMaintenance')) $('btnMaintenance').addEventListener('click', openMaintenance);
if ($('btnMaintReindex')) {
  $('btnMaintReindex').addEventListener('click', (e) => maintRun(e.currentTarget, async () => {
    const r = await api('/api/maintenance/reindex', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    toast(`索引已重建：${r.images} 张`, 'ok');
  }));
}
if ($('btnMaintThumbs')) {
  $('btnMaintThumbs').addEventListener('click', (e) => maintRun(e.currentTarget, async () => {
    const r = await api('/api/maintenance/clean-thumbs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ days: 30 }) });
    toast(`已清理 ${r.removed} 个缩略图缓存`, 'ok');
  }));
}
if ($('btnMaintTrash')) {
  $('btnMaintTrash').addEventListener('click', async (e) => {
    const ok = await confirmDialog({
      title: '清空回收站',
      message: '彻底删除回收站里的全部文件？',
      detail: '删除后无法恢复；此操作只影响已移入回收站的图片。',
      okText: '彻底删除',
      danger: true
    });
    if (!ok) return;
    maintRun(e.currentTarget, async () => {
      const r = await api('/api/maintenance/purge-trash', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      toast(`已清空 ${r.batches} 个批次，删除 ${r.removed} 个文件`, 'ok');
      await refreshLibrary();
    });
  });
}
if ($('btnMaintPublish')) {
  $('btnMaintPublish').addEventListener('click', (e) => maintRun(e.currentTarget, async () => {
    const r = await api('/api/meta/publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    toast(`公开标注已更新：${r.count} 张${r.changed ? '' : '（内容无变化）'}`, 'ok');
  }));
}
if ($('maintBackups')) {
  $('maintBackups').addEventListener('click', async (e) => {
    // 单份元数据备份的导出是纯下载，不需要确认也不进入「处理中」流程
    const dl = e.target.closest('[data-export]');
    if (dl) {
      const name = dl.dataset.export;
      const a = document.createElement('a');
      a.href = `/api/meta/backups/download?name=${encodeURIComponent(name)}`;
      document.body.appendChild(a); a.click(); a.remove();
      toast(`开始下载备份：${name}`, 'ok');
      return;
    }
    const btn = e.target.closest('[data-restore]');
    if (!btn) return;
    const name = btn.dataset.restore;
    const ok = await confirmDialog({
      title: '恢复元数据备份',
      message: `用「${name}」覆盖当前元数据？`,
      detail: '恢复前会自动把当前数据保存为一份 before-restore 快照，可再次恢复。',
      okText: '恢复',
      danger: true
    });
    if (!ok) return;
    await maintRun(btn, async () => {
      await api('/api/meta/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      toast('元数据已恢复', 'ok');
      await refreshLibrary();
    });
  });
}
if ($('maintDeleted')) {
  $('maintDeleted').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-deleted-restore]');
    if (!btn) return;
    await maintRun(btn, async () => {
      await api('/api/meta/history/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ md5: btn.dataset.deletedMd5, id: btn.dataset.deletedRestore, side: 'before' })
      });
      toast('已恢复被删除的标注', 'ok');
      await refreshLibrary();
    });
  });
}

/* ---------------- 整库快照 ---------------- */

let snapshotCurrentJob = null;

function snapshotTargetValue() {
  return ($('snapshotTarget') ? $('snapshotTarget').value : '').trim();
}

function renderSnapshotJob(job) {
  const box = $('snapshotJob');
  if (!box) return;
  box.hidden = false;
  const pct = job.bytesTotal ? (job.bytes / job.bytesTotal) * 100
    : job.total ? (job.done / job.total) * 100
      : (job.state === 'running' ? 5 : 100);
  $('snapshotProgressFill').style.width = `${Math.min(100, Math.max(0, pct)).toFixed(1)}%`;
  const bits = [job.label, job.phase];
  if (job.total) bits.push(`${job.done}/${job.total}`);
  if (job.bytesTotal) bits.push(`${fmtSize(job.bytes)} / ${fmtSize(job.bytesTotal)}`);
  if (job.detail) bits.push(job.detail);
  if (job.error) bits.push(`错误：${job.error}`);
  $('snapshotJobText').textContent = bits.filter(Boolean).join(' · ');
}

async function pollJob(jobId) {
  for (;;) {
    const job = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
    renderSnapshotJob(job);
    if (job.state !== 'running') return job;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

function renderSnapshotList(items) {
  const box = $('snapshotList');
  if (!box) return;
  if (!items || !items.length) {
    box.innerHTML = '<div class="muted" style="padding:12px 4px">这个目录下还没有快照</div>';
    return;
  }
  box.innerHTML = items.map((s) => {
    const created = s.created ? new Date(s.created).toLocaleString('zh-CN', { hour12: false }) : s.name;
    return `<div class="snapshot-row" data-snapshot-path="${escapeHtml(s.path)}">
      <span class="name" title="${escapeHtml(s.path)}">${escapeHtml(created)}</span>
      <span class="meta">${s.images ? '整库' : '仅元数据'} · ${s.files || 0} 个文件 · ${fmtSize(s.bytes || 0)}</span>
      <span class="actions">
        <button class="btn small ghost" type="button" data-snap-verify="1">校验</button>
        <button class="btn small ghost" type="button" data-snap-meta="1">恢复元数据</button>
        ${s.images ? '<button class="btn small ghost danger" type="button" data-snap-full="1">恢复整库</button>' : ''}
      </span>
    </div>`;
  }).join('');
}

async function loadSnapshots() {
  const box = $('snapshotList');
  if (!box) return;
  const target = snapshotTargetValue();
  if (!target) {
    box.innerHTML = '<div class="muted" style="padding:12px 4px">填写备份目录后显示快照列表</div>';
    return;
  }
  box.innerHTML = '<div class="muted" style="padding:12px 4px">正在读取快照…</div>';
  try {
    const r = await api(`/api/maintenance/snapshots?target=${encodeURIComponent(target)}`);
    renderSnapshotList(r.items || []);
  } catch (e) {
    box.innerHTML = `<div class="muted" style="padding:12px 4px">读取失败：${escapeHtml(e.message)}</div>`;
  }
}

async function startSnapshot(withImages) {
  const target = snapshotTargetValue();
  if (!target) return toast('请先填写备份目录', 'warn');
  try { localStorage.setItem('lti.snapshotTarget', target); } catch (e) { /* 忽略 */ }
  const buttons = [$('btnSnapshotFull'), $('btnSnapshotMeta')].filter(Boolean);
  buttons.forEach((b) => { b.disabled = true; });
  try {
    const r = await api('/api/maintenance/snapshot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target, images: withImages })
    });
    snapshotCurrentJob = r.jobId;
    const job = await pollJob(r.jobId);
    if (job.state === 'done') {
      toast(`快照完成：${job.result && job.result.path ? job.result.path : target}`, 'ok');
    } else {
      toast(`快照失败：${job.error || '未知错误'}`, 'err');
    }
    await loadSnapshots();
  } catch (e) {
    toast(`创建快照失败：${e.message}`, 'err');
  } finally {
    snapshotCurrentJob = null;
    buttons.forEach((b) => { b.disabled = false; });
  }
}

async function verifySnapshot(pathValue) {
  try {
    const r = await api('/api/maintenance/snapshot/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: pathValue, deep: !!($('snapshotDeep') && $('snapshotDeep').checked) })
    });
    snapshotCurrentJob = r.jobId;
    const job = await pollJob(r.jobId);
    if (job.state === 'done') {
      const res = job.result || {};
      toast(`校验通过：${res.files || 0} 个文件 · ${fmtSize(res.bytes || 0)}${res.md5Checked ? ` · MD5 ${res.md5Checked} 个` : ''}`, 'ok');
    } else {
      toast(`校验失败：${job.error || '未知错误'}`, 'err');
    }
  } catch (e) {
    toast(`校验失败：${e.message}`, 'err');
  } finally {
    snapshotCurrentJob = null;
  }
}

async function restoreSnapshotMeta(pathValue) {
  const ok = await confirmDialog({
    title: '恢复快照元数据',
    message: '用这个快照里的 metadata.json 覆盖当前标注？',
    detail: '覆盖前会自动把当前标注保存为 metadata-before-snapshot-restore 快照；只恢复作者/出处、标签、Alt 等，不动图片。',
    okText: '恢复元数据',
    danger: true
  });
  if (!ok) return;
  try {
    const r = await api('/api/maintenance/snapshot/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: pathValue, mode: 'metadata' })
    });
    toast(`已恢复元数据：${r.entries || 0} 条`, 'ok');
    await refreshLibrary();
    await loadMaintenance();
  } catch (e) {
    toast(`恢复失败：${e.message}`, 'err');
  }
}

async function restoreSnapshotFull(pathValue) {
  const ok = await confirmDialog({
    title: '恢复整库快照',
    message: '用这个快照覆盖当前图库图片和标注？',
    detail: '当前图库会先整体移到 .trash/restore-…（可在回收站目录手动找回）；恢复在后台进行，完成后会自动重新加载图库。',
    okText: '恢复整库',
    danger: true
  });
  if (!ok) return;
  try {
    const r = await api('/api/maintenance/snapshot/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: pathValue, mode: 'full' })
    });
    snapshotCurrentJob = r.jobId;
    const job = await pollJob(r.jobId);
    if (job.state === 'done') {
      const old = job.result && job.result.oldRoot ? `；旧图库在 ${job.result.oldRoot}` : '';
      toast(`整库恢复完成${old}`, 'ok');
      await refreshLibrary();
      await loadMaintenance();
      await loadSnapshots();
    } else {
      toast(`恢复失败：${job.error || '未知错误'}`, 'err');
    }
  } catch (e) {
    toast(`恢复失败：${e.message}`, 'err');
  } finally {
    snapshotCurrentJob = null;
  }
}

if ($('snapshotTarget')) {
  try {
    const saved = localStorage.getItem('lti.snapshotTarget');
    if (saved) $('snapshotTarget').value = saved;
  } catch (e) { /* 忽略 */ }
  $('snapshotTarget').addEventListener('change', () => {
    try { localStorage.setItem('lti.snapshotTarget', snapshotTargetValue()); } catch (e) { /* 忽略 */ }
    loadSnapshots();
  });
}
if ($('btnSnapshotFull')) $('btnSnapshotFull').addEventListener('click', () => startSnapshot(true));
if ($('btnSnapshotMeta')) $('btnSnapshotMeta').addEventListener('click', () => startSnapshot(false));
if ($('btnSnapshotRefresh')) $('btnSnapshotRefresh').addEventListener('click', () => loadSnapshots());
if ($('btnSnapshotCancel')) {
  $('btnSnapshotCancel').addEventListener('click', async () => {
    if (!snapshotCurrentJob) return toast('当前没有进行中的任务', 'warn');
    try {
      await api(`/api/jobs/${encodeURIComponent(snapshotCurrentJob)}/cancel`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
      });
      toast('已请求取消，当前文件处理完后停止', 'warn');
    } catch (e) { toast(e.message, 'err'); }
  });
}
if ($('snapshotList')) {
  $('snapshotList').addEventListener('click', async (e) => {
    const row = e.target.closest('[data-snapshot-path]');
    if (!row) return;
    const pathValue = row.dataset.snapshotPath;
    if (e.target.closest('[data-snap-verify]')) return verifySnapshot(pathValue);
    if (e.target.closest('[data-snap-meta]')) return restoreSnapshotMeta(pathValue);
    if (e.target.closest('[data-snap-full]')) return restoreSnapshotFull(pathValue);
  });
}

/* ---------------- 备份导出（ZIP 下载） ---------------- */

async function exportBackup(withImages) {
  if (withImages) {
    const ok = await confirmDialog({
      title: '导出完整备份',
      message: '导出包含全部图片的完整备份？',
      detail: '将打包当前图库图片（不含回收站）与本地标注、设置、规则等；体积可能较大，单包上限约 16GB / 6 万个文件（单个文件需小于 4GB），超出时请改用「创建完整快照」写入本机目录。',
      okText: '开始导出',
      danger: false
    });
    if (!ok) return;
  }
  const buttons = [$('btnBackupMeta'), $('btnBackupFull')].filter(Boolean);
  buttons.forEach((b) => { b.disabled = true; });
  try {
    const job = await api('/api/maintenance/backup/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ images: !!withImages })
    });
    const a = document.createElement('a');
    a.href = `/api/maintenance/backup/export?id=${encodeURIComponent(job.id)}`;
    document.body.appendChild(a); a.click(); a.remove();
    const extra = withImages ? ` · ${job.imageFiles} 张图` : '';
    toast(`开始下载备份：${job.fileName}（${job.count} 个文件 · ${fmtSize(job.totalBytes)}${extra}）`, 'ok');
  } catch (e) {
    toast(`导出备份失败：${e.message}`, 'err');
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

if ($('btnBackupMeta')) $('btnBackupMeta').addEventListener('click', () => exportBackup(false));
if ($('btnBackupFull')) $('btnBackupFull').addEventListener('click', () => exportBackup(true));

/* ---------------- 规则 / 自动化 ---------------- */

let rulesData = [];
let editingRuleId = '';

function ruleSummary(rule) {
  const m = rule.match || {};
  const a = rule.apply || {};
  const left = [];
  if (m.dir) left.push(`目录 ${m.dir}`);
  if (m.filename) left.push(`文件名 /${m.filename}/`);
  if (m.sourceHost) left.push(`来源 ${m.sourceHost}`);
  const right = [];
  if (Array.isArray(a.tags) && a.tags.length) right.push(`标签 ${a.tags.join('、')}`);
  if (a.platform) right.push(`平台 ${a.platform}`);
  if (a.source) right.push(`来源 ${a.source}`);
  if (a.license) right.push(`许可 ${a.license}`);
  if (a.note) right.push(`备注 ${a.note}`);
  return `${left.join(' · ') || '无匹配条件'} → ${right.join(' · ') || '无动作'}`;
}

function renderRules() {
  const box = $('rulesList');
  if (!box) return;
  const enabled = rulesData.filter((r) => r.enabled).length;
  $('ruleMeta').textContent = `共 ${rulesData.length} 条 · 启用 ${enabled} 条`;
  box.innerHTML = rulesData.length
    ? rulesData.map((rule) => `<div class="rule-row" data-rule-id="${escapeHtml(rule.id)}">
        <label class="opt-check inline" title="启用/停用这条规则">
          <input type="checkbox" data-rule-toggle ${rule.enabled ? 'checked' : ''} />
        </label>
        <span class="rule-name">${escapeHtml(rule.name || '未命名规则')}</span>
        <span class="rule-summary">${escapeHtml(ruleSummary(rule))}</span>
        <span class="rule-actions">
          <button class="btn small ghost" type="button" data-rule-edit="1">编辑</button>
          <button class="btn small ghost" type="button" data-rule-apply="1">应用到现有</button>
          <button class="btn small ghost danger" type="button" data-rule-delete="1">删除</button>
        </span>
      </div>`).join('')
    : '<div class="rule-empty">还没有规则；点「新增规则」按目录、文件名或来源域名自动补标签。</div>';
}

function openRuleEditor(rule) {
  editingRuleId = rule ? rule.id : '';
  $('ruleEditor').hidden = false;
  $('ruleName').value = rule ? rule.name || '' : '';
  $('ruleDir').value = rule && rule.match ? rule.match.dir || '' : '';
  $('ruleFilename').value = rule && rule.match ? rule.match.filename || '' : '';
  $('ruleSourceHost').value = rule && rule.match ? rule.match.sourceHost || '' : '';
  $('ruleTags').value = rule && rule.apply && Array.isArray(rule.apply.tags) ? rule.apply.tags.join(', ') : '';
  $('rulePlatform').value = rule && rule.apply ? rule.apply.platform || '' : '';
  $('ruleSource').value = rule && rule.apply ? rule.apply.source || '' : '';
  $('ruleLicense').value = rule && rule.apply ? rule.apply.license || '' : '';
  $('ruleNote').value = rule && rule.apply ? rule.apply.note || '' : '';
  $('ruleName').focus();
}

function readRuleForm() {
  const old = rulesData.find((r) => r.id === editingRuleId);
  return {
    id: editingRuleId,
    name: $('ruleName').value.trim(),
    enabled: old ? old.enabled : true,
    match: {
      dir: $('ruleDir').value.trim(),
      filename: $('ruleFilename').value.trim(),
      sourceHost: $('ruleSourceHost').value.trim()
    },
    apply: {
      tags: $('ruleTags').value,
      platform: $('rulePlatform').value.trim(),
      source: $('ruleSource').value.trim(),
      license: $('ruleLicense').value.trim(),
      note: $('ruleNote').value.trim()
    }
  };
}

async function saveRulesToServer(list) {
  const r = await api('/api/rules/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rules: list })
  });
  rulesData = r.rules || [];
  renderRules();
  $('ruleEditor').hidden = true;
  editingRuleId = '';
}

async function loadRulesPanel() {
  try {
    const [r, a] = await Promise.all([api('/api/rules'), api('/api/automation')]);
    rulesData = r.rules || [];
    renderRules();
    $('ruleEditor').hidden = true;
    editingRuleId = '';
    $('autoEnabled').checked = !!a.enabled;
    $('autoHour').value = String(a.hour != null ? a.hour : 3);
    $('autoIndex').checked = !!(a.tasks && a.tasks.index);
    $('autoColors').checked = !!(a.tasks && a.tasks.colors);
    $('autoDedup').checked = !!(a.tasks && a.tasks.dedup);
    renderAutoStatus(a);
    if (a.running && a.jobId) pollAutomationJob(a.jobId);
  } catch (e) {
    toast(`读取规则失败：${e.message}`, 'err');
  }
}

function renderAutoStatus(a) {
  const box = $('autoStatus');
  if (!box) return;
  if (a && a.running) {
    box.textContent = '自动任务运行中…';
    return;
  }
  if (!a || !a.lastRun) {
    box.textContent = '还没有运行记录';
    return;
  }
  const res = a.lastResult || {};
  const bits = [`上次运行：${new Date(a.lastRun).toLocaleString('zh-CN', { hour12: false })}`];
  if (res.colorAdded != null) bits.push(`补全颜色 ${res.colorAdded} 张`);
  if (res.dedup) bits.push(`查重 ${res.dedup.exactGroups} 个完全重复组 / ${res.dedup.similarGroups} 个相似组`);
  box.textContent = bits.join(' · ');
}

async function pollAutomationJob(jobId) {
  for (;;) {
    const job = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
    const box = $('autoStatus');
    if (box) {
      box.textContent = `${job.label} · ${job.phase}` +
        (job.total ? ` · ${job.done}/${job.total}` : '') +
        (job.detail ? ` · ${job.detail}` : '');
    }
    if (job.state !== 'running') {
      if (job.state === 'done') {
        const res = job.result || {};
        toast(`自动任务完成：补全颜色 ${res.colorAdded || 0} 张` +
          (res.dedup ? ` · 查重 ${res.dedup.exactGroups} 个完全重复组` : ''), 'ok');
      } else {
        toast(`自动任务失败：${job.error || '未知错误'}`, 'err');
      }
      try { renderAutoStatus(await api('/api/automation')); } catch (e) { /* 忽略 */ }
      refreshLibrary();
      return job;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const saveAutomationSettings = debounce(async () => {
  try {
    await api('/api/automation/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: $('autoEnabled').checked,
        hour: Number($('autoHour').value) || 0,
        tasks: {
          index: $('autoIndex').checked,
          colors: $('autoColors').checked,
          dedup: $('autoDedup').checked
        }
      })
    });
  } catch (e) { toast(`保存自动任务设置失败：${e.message}`, 'err'); }
}, 300);

if ($('btnRules')) {
  $('btnRules').addEventListener('click', () => {
    openModal('rulesPanel');
    loadRulesPanel();
  });
}
if ($('btnRuleNew')) $('btnRuleNew').addEventListener('click', () => openRuleEditor(null));
if ($('btnRuleCancel')) {
  $('btnRuleCancel').addEventListener('click', () => {
    $('ruleEditor').hidden = true;
    editingRuleId = '';
  });
}
if ($('btnRuleTest')) {
  $('btnRuleTest').addEventListener('click', async () => {
    try {
      const r = await api('/api/rules/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rule: readRuleForm() })
      });
      toast(`匹配 ${r.matched} 张${r.sample && r.sample.length ? `，例如：${r.sample.slice(0, 3).join('、')}` : ''}`, 'ok', { duration: 6000 });
    } catch (e) { toast(`测试失败：${e.message}`, 'err'); }
  });
}
if ($('btnRuleSave')) {
  $('btnRuleSave').addEventListener('click', async () => {
    const rule = readRuleForm();
    const next = [...rulesData];
    const idx = next.findIndex((r) => r.id === rule.id);
    if (idx >= 0) next[idx] = rule; else next.push(rule);
    try { await saveRulesToServer(next); toast('规则已保存', 'ok'); }
    catch (e) { toast(`保存失败：${e.message}`, 'err'); }
  });
}
if ($('rulesList')) {
  $('rulesList').addEventListener('click', async (e) => {
    const row = e.target.closest('[data-rule-id]');
    if (!row) return;
    const id = row.dataset.ruleId;
    const rule = rulesData.find((r) => r.id === id);
    if (!rule) return;
    if (e.target.closest('[data-rule-edit]')) return openRuleEditor(rule);
    if (e.target.closest('[data-rule-apply]')) {
      try {
        const r = await api('/api/rules/apply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id })
        });
        toast(`规则已应用：更新 ${r.updated} 张`, 'ok');
        await refreshLibrary();
      } catch (err) { toast(`应用失败：${err.message}`, 'err'); }
      return;
    }
    if (e.target.closest('[data-rule-delete]')) {
      const ok = await confirmDialog({
        title: '删除规则',
        message: `删除规则「${rule.name}」？`,
        detail: '只删除规则本身，不会撤销已经写入的标注。',
        okText: '删除',
        danger: true
      });
      if (!ok) return;
      try { await saveRulesToServer(rulesData.filter((r) => r.id !== id)); toast('规则已删除', 'ok'); }
      catch (err) { toast(`删除失败：${err.message}`, 'err'); }
    }
  });
  $('rulesList').addEventListener('change', async (e) => {
    const input = e.target.closest('[data-rule-toggle]');
    if (!input) return;
    const row = input.closest('[data-rule-id]');
    const rule = rulesData.find((r) => r.id === row.dataset.ruleId);
    if (!rule) return;
    rule.enabled = input.checked;
    try { await saveRulesToServer(rulesData); }
    catch (err) { toast(`保存失败：${err.message}`, 'err'); loadRulesPanel(); }
  });
}
['autoEnabled', 'autoHour', 'autoIndex', 'autoColors', 'autoDedup'].forEach((id) => {
  const el = $(id);
  if (el) el.addEventListener('change', saveAutomationSettings);
});
if ($('btnAutoRun')) {
  $('btnAutoRun').addEventListener('click', async () => {
    try {
      const r = await api('/api/automation/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      await pollAutomationJob(r.jobId);
    } catch (e) { toast(`启动自动任务失败：${e.message}`, 'err'); }
  });
}

/* ---------------- 随机图 API 面板 ---------------- */

function randomApiPath(dir) {
  return dir ? `/api/random/${dir.split('/').map(encodeURIComponent).join('/')}` : '/api/random';
}

function randomApiRows() {
  const counts = new Map();
  for (const r of state.libAll) {
    const parts = String(r.rel).split('/');
    parts.pop();
    for (let i = 1; i <= parts.length; i += 1) {
      const d = parts.slice(0, i).join('/');
      counts.set(d, (counts.get(d) || 0) + 1);
    }
  }
  const dirs = [...counts.entries()]
    .map(([dir, count]) => ({ dir, count }))
    .sort((a, b) => a.dir.localeCompare(b.dir));
  return [{ dir: '', count: state.libAll.length, root: true }, ...dirs];
}

function renderRandomApiList() {
  const all = randomApiRows();
  const kw = ($('randomApiSearch').value || '').trim().toLowerCase();
  const rows = all.filter((x) => !kw || x.dir.toLowerCase().includes(kw));
  $('randomApiMeta').textContent = `共 ${all.length} 个接口`;
  $('randomApiHint').textContent = `共 ${all.length} 个目录接口 · 复制的是当前访问地址`;
  $('randomApiList').innerHTML = rows.map((x) => {
    const path = randomApiPath(x.dir);
    const depth = x.dir ? x.dir.split('/').length - 1 : 0;
    const name = x.root ? '全部图片' : x.dir.split('/').pop();
    return `<div class="random-api-row" style="padding-left:${4 + depth * 16}px">
      <span class="name" title="${escapeHtml(x.dir || '全库')}">${escapeHtml(name)}</span>
      <span class="count">${x.count} 张</span>
      <span class="path" title="${escapeHtml(path)}">${escapeHtml(path)}</span>
      <span class="actions">
        <button class="btn small ghost" type="button" data-random-copy="${escapeHtml(path)}">复制</button>
        <a class="btn small ghost" href="${escapeHtml(path)}?redirect=1" target="_blank" rel="noopener">打开</a>
      </span>
    </div>`;
  }).join('') || '<div class="muted" style="padding:20px 4px">没有匹配的目录</div>';
}

async function openRandomApiPanel() {
  if (!state.libAll.length) {
    try { await refreshLibrary(); } catch (e) { return toast(e.message, 'err'); }
  }
  renderRandomApiList();
  openModal('randomApiPanel');
}

if ($('btnRandomApi')) $('btnRandomApi').addEventListener('click', openRandomApiPanel);
if ($('randomApiSearch')) $('randomApiSearch').addEventListener('input', renderRandomApiList);
if ($('randomApiList')) {
  $('randomApiList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-random-copy]');
    if (!btn) return;
    try {
      await copyText(location.origin + btn.dataset.randomCopy);
      toast('已复制随机图 API 地址', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });
}

/* ---------------- 弹窗控制器 ---------------- */

const modalHooks = new Map();
const modalGuards = new Map();
const modalFocusMap = new Map();

function syncOverlayLock() {
  const anyModal = [...document.querySelectorAll('.modal')].some((m) => !m.hidden);
  const lightboxOpen = !$('lightbox').hidden;
  const previewEl = $('queuePreview');
  const previewOpen = !!previewEl && !previewEl.hidden;
  document.body.classList.toggle('overlay-open', anyModal || lightboxOpen || previewOpen);
}

/** 让刚打开的浮层（灯箱或弹窗）压在最上层：弹窗默认 z-index 低于灯箱，从灯箱里打开的面板会被挡住 */
function raiseOverlay(el) {
  if (!el || el.hidden) return;
  const others = [...document.querySelectorAll('.modal')].filter((m) => m !== el && !m.hidden);
  const lb = $('lightbox');
  if (lb && lb !== el && !lb.hidden) others.push(lb);
  const maxZ = others.reduce((max, o) => {
    const z = parseInt(getComputedStyle(o).zIndex, 10);
    return Number.isFinite(z) ? Math.max(max, z) : max;
  }, 0);
  const curZ = parseInt(getComputedStyle(el).zIndex, 10) || 0;
  if (curZ <= maxZ) el.style.zIndex = String(maxZ + 1);
}

/** Esc 触发的 history.back() 在等待 popstate；据此区分“用户主动后退”和“关闭浮层” */
let overlayBackPending = null;

function openModal(id, opts = {}) {
  const el = $(id);
  if (!el || !el.hidden) return;
  if (!modalFocusMap.has(id)) modalFocusMap.set(id, document.activeElement);
  el.hidden = false;
  raiseOverlay(el);
  syncOverlayLock();
  if (!opts.skipHistory) {
    const base = history.state && typeof history.state === 'object' ? history.state : {};
    if (base.ltiModal !== id) history.pushState({ ...base, ltiModal: id }, '', location.href);
  }
  const focusable = el.querySelector('input:not([type="hidden"]), select, textarea, button');
  if (focusable) setTimeout(() => focusable.focus(), 0);
}

/** 关闭拦截：dirty() 为真时先确认，避免静默丢弃未保存修改/中断进行中的任务 */
function setModalGuard(id, dirty, message, detail = '') {
  modalGuards.set(id, { dirty, message, detail });
}

function closeModal(id, force = false, skipHistory = false) {
  const el = $(id);
  if (!el || el.hidden) return;
  const guard = modalGuards.get(id);
  if (!force && guard && guard.dirty()) {
    confirmDialog({
      title: '确认关闭',
      message: guard.message || '当前内容尚未保存，关闭后将丢失修改。',
      detail: guard.detail,
      okText: '放弃并关闭',
      danger: true
    }).then((ok) => { if (ok) closeModal(id, true); });
    return;
  }
  if (!force && !skipHistory && history.state && history.state.ltiModal === id) {
    // 已经有一次后退在等 popstate 时忽略重复 Esc，避免连按两次跳过上一层历史
    if (overlayBackPending && overlayBackPending.type === 'modal' && overlayBackPending.id === id) return;
    const pending = { type: 'modal', id };
    overlayBackPending = pending;
    setTimeout(() => { if (overlayBackPending === pending) overlayBackPending = null; }, 1000);
    history.back();
    return;
  }
  el.hidden = true;
  syncOverlayLock();
  const hook = modalHooks.get(id);
  if (hook) { modalHooks.delete(id); hook(); }
  const prev = modalFocusMap.get(id);
  modalFocusMap.delete(id);
  if (prev && prev.isConnected && prev.focus) prev.focus();
  if (history.state && history.state.ltiModal === id) {
    const next = { ...history.state };
    delete next.ltiModal;
    history.replaceState(next, '', location.href);
  }
}

function onModalClose(id, cb) {
  modalHooks.set(id, cb);
}

function trapFocus(container, e) {
  const list = [...container.querySelectorAll(
    'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
  )].filter((el) => el.offsetParent !== null);
  if (!list.length) return;
  const first = list[0], last = list[list.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => closeModal(btn.dataset.close));
});
document.querySelectorAll('.modal').forEach((m) => {
  m.addEventListener('click', (e) => { if (e.target === m) closeModal(m.id); });
});

/**
 * 自定义确认框（替代原生 confirm），返回 Promise<boolean>。
 */
function confirmDialog({ title = '确认操作', message = '', detail = '', okText = '确定', danger = true }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      closeModal('confirmPanel', true, true);
      resolve(v);
    };
    $('confirmTitle').textContent = title;
    $('confirmBody').innerHTML =
      `<p>${escapeHtml(message)}</p>` +
      (detail ? `<p class="muted" style="margin-top:6px">${escapeHtml(detail)}</p>` : '');
    $('confirmOk').textContent = okText;
    $('confirmOk').className = `btn ${danger ? 'danger' : 'primary'}`;
    $('confirmOk').onclick = () => finish(true);
    onModalClose('confirmPanel', () => finish(false));
    openModal('confirmPanel', { skipHistory: true });
    setTimeout(() => $('confirmOk').focus(), 0);
  });
}

/**
 * 自定义输入弹窗（替代原生 prompt），返回 Promise<{ ok: boolean, value: string }>；取消时 ok=false。
 * 原生 prompt 不能换行、不能做长度校验、在手机浏览器里长文本难输入，
 * 这里复用 #confirmPanel 的壳子，动态插一个 input / textarea。
 * 选项：title / message / label / value / multiline / placeholder / maxLength / okText
 */
function promptDialog(opts = {}) {
  const {
    title = '输入内容', message = '', label = '', value = '',
    multiline = false, placeholder = '', maxLength = 300, okText = '确定'
  } = opts;
  return new Promise((resolve) => {
    let settled = false;
    let input = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      const v = ok && input ? String(input.value || '') : '';
      closeModal('confirmPanel', true, true);
      resolve({ ok, value: v });
    };
    $('confirmTitle').textContent = title;

    // 全部用 DOM API 构建：value 里可能带有用户之前填的引号/尖括号，拼 innerHTML 容易出转义问题
    const body = $('confirmBody');
    body.innerHTML = '';
    if (message) {
      const p = document.createElement('p');
      p.textContent = message;
      body.appendChild(p);
    }
    const field = document.createElement('label');
    field.className = 'opt';
    field.style.marginTop = message ? '10px' : '0';
    if (label) {
      const lab = document.createElement('span');
      lab.className = 'opt-label';
      lab.textContent = label;
      field.appendChild(lab);
    }
    input = document.createElement(multiline ? 'textarea' : 'input');
    if (multiline) input.rows = 4;
    else input.type = 'text';
    input.value = value;
    input.placeholder = placeholder;
    input.maxLength = maxLength;
    field.appendChild(input);
    body.appendChild(field);

    $('confirmOk').textContent = okText;
    $('confirmOk').className = 'btn primary';
    $('confirmOk').onclick = () => finish(true);
    // 用 onModalClose 覆盖上一次的钩子，每次弹窗只保留当前这一份回调
    onModalClose('confirmPanel', () => finish(false));
    openModal('confirmPanel', { skipHistory: true });
    // 回车提交：单行直接回车提交，多行用 Ctrl+Enter（避免换行时误提交）
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (!multiline || e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        finish(true);
      }
    });
    setTimeout(() => { input.focus(); input.select(); }, 0);
  });
}

/** 通用结果面板：rows 为 {status:'ok'|'skip'|'fail', title, note} */
function showResult(title, rows) {
  $('resultTitle').textContent = title;
  if (typeof rows === 'string') {
    $('resultBody').innerHTML = rows;
  } else {
    const map = { ok: ['成功', 'ok'], skip: ['跳过', 'dup'], fail: ['失败', 'fail'] };
    $('resultBody').innerHTML = rows.length
      ? `<div class="result-list">${rows.map((r) => {
        const [label, cls] = map[r.status] || ['信息', ''];
        return `<div class="result-row ${r.status || ''}"><span class="tag ${cls}">${label}</span>
          <div class="result-main"><div class="result-name">${escapeHtml(r.title || '')}</div>
          ${r.note ? `<div class="result-note">${escapeHtml(r.note)}</div>` : ''}</div></div>`;
      }).join('')}</div>`
      : '<div class="empty">没有需要展示的结果</div>';
  }
  openModal('resultPanel');
}

/* ================================================================
 * 2. 全局状态与视图切换
 * ================================================================ */

const CAT_NAMES = {
  all: '全部', heng: '横图', shu: '竖图', avatar: '方形',
  emoticon: '表情包', temporary: '临时', '其他': '其他'
};

const CHIP_DIR = {
  all: '',
  heng: 'wallpapers&illustration/heng',
  shu: 'wallpapers&illustration/shu',
  avatar: 'wallpapers&illustration/avatar',
  emoticon: 'emoticon',
  temporary: 'wallpapers&illustration/temporary',
  '其他': '__other__'
};

const PAGE_SIZE = 240;

function readStorage(key, fallback) {
  try { return localStorage.getItem(key) ?? fallback; } catch (e) { return fallback; }
}
function writeStorage(key, value) {
  try { localStorage.setItem(key, value); } catch (e) { /* 忽略隐私模式限制 */ }
}

// 标签/Alt 已迁移到服务端（metadata.json）；旧 localStorage 只在首次迁移时读取
const legacyTagAlt = (() => {
  try { return localStorage.getItem('lti.metaServer') !== '1'; } catch (e) { return true; }
})();

const state = {
  cfg: null,
  linkType: 'jsdelivr',
  queue: [],
  queueFilter: 'all',
  uploading: false,
  uploadStop: false,
  lib: [],
  libAll: [],
  selected: new Set(),
  lastClicked: null,
  dir: '',
  collapsed: new Set((() => {
    try {
      const arr = JSON.parse(readStorage('lti.collapsed', '[]'));
      return Array.isArray(arr) ? arr.filter((v) => typeof v === 'string') : [];
    } catch (e) { return []; }
  })()),
  treeKeyword: '',
  format: 'all',
  keyword: '',
  minSize: 0,
  minWidth: 0,
  colorFilter: '',
  colorCombo: { include: [], exclude: [], mode: 'any' },
  colorMap: new Map(),
  colorBuckets: new Map(),
  colorSets: new Map(),
  colorTried: new Set(),
  colorAnalyzing: false,
  colorDone: 0,
  colorTotal: 0,
  month: '',
  sort: 'numAsc',
  tags: legacyTagAlt ? (() => {
    try {
      const obj = JSON.parse(readStorage('lti.tags', '{}'));
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch (e) { return {}; }
  })() : {},
  alts: legacyTagAlt ? (() => {
    try {
      const obj = JSON.parse(readStorage('lti.alts', '{}'));
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch (e) { return {}; }
  })() : {},
  collections: (() => {
    try {
      const arr = JSON.parse(readStorage('lti.collections', '[]'));
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  })(),
  tagFilter: '',
  metaFilter: '',
  grouped: readStorage('lti.grouped', '0') === '1',
  viewMode: readStorage('lti.viewMode', 'cover'),
  pageLimit: PAGE_SIZE,
  gridRendered: null, // 上一次网格渲染的快照，供「加载更多」判断能否增量追加
  catCounts: null,
  stats: null,
  themeLoaded: false,
  settingsSnapshot: '',
  trashRows: [],
  trashSel: new Set(),
  trashFilter: '',
  lb: { list: [], pos: -1, zoom: 1, x: 0, y: 0, actual: false, drag: null, rows: null },
  order: { dir: '', items: [], original: [], dragging: '', duplicate: false },
  gitSyncing: false,
  gitPushing: false,
  convert: { running: false, stop: false },
  rotate: { rels: [], fromLightbox: false, running: false },
  dupScanning: false,
  dragRels: null // 网格拖拽移动中的图片路径集合
};

/* ---------- 深色 / 浅色主题 ---------- */
const THEME_KEY = 'lti.theme';
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  // 让原生控件（滚动条、下拉列表）跟随主题，与 index.html 头部的内联主题脚本保持一致
  document.documentElement.style.colorScheme = t;
  // 同步移动端浏览器地址栏的配色，避免深色主题下顶部仍是一条亮蓝
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', t === 'dark' ? '#14171d' : '#66ccff');
  const use = $('btnTheme') && $('btnTheme').querySelector('use');
  if (use) use.setAttribute('href', t === 'dark' ? '#i-sun' : '#i-moon');
  try { localStorage.setItem(THEME_KEY, t); } catch (e) { /* 忽略 */ }
}
// 首次加载：本地记忆优先，否则跟随系统
applyTheme(readStorage(THEME_KEY,
  (window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light'));
$('btnTheme').addEventListener('click', () => {
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
});

/* ---------- 镜像类型切换（复制/导出/上传返回链接都走它） ---------- */
$('linkType').addEventListener('change', () => {
  state.linkType = $('linkType').value;
  toast(`链接线路已切换：${$('linkType').selectedOptions[0].textContent}`, 'ok');
});

/* ---------- 进行中任务的关页保护 ---------- */
window.addEventListener('beforeunload', (e) => {
  // 除了进行中的任务，还要检查「未保存的弹窗修改」：
  // 原来只判断任务状态，作者/出处填了一半直接刷新页面会被静默丢弃
  const dirtyModal = [...modalGuards.values()].some((g) => {
    try { return g.dirty(); } catch (err) { return false; }
  });
  if (state.uploading || state.convert.running || state.gitSyncing || state.rotate.running || state.dupScanning || dirtyModal) {
    e.preventDefault();
    e.returnValue = ''; // 触发浏览器"离开确认"原生提示
  }
});

function activateView(view, opts = {}) {
  const prev = document.querySelector('.view.active')?.id;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  if (prev !== `view-${view}` && !opts.keepScroll) window.scrollTo(0, 0);
  updateTabA11y(view);
  if (!opts.keepUrl) syncUrlState('replace');
}

function switchView(view) {
  activateView(view);
  if (view === 'library') refreshLibrary();
  if (view === 'stats') refreshStats();
}

let urlSuppress = false;
let urlInitialized = false;

function currentViewName() {
  return document.querySelector('.view.active')?.id.replace('view-', '') || 'upload';
}

/** 把当前视图/目录/灯箱写进 URL；lightbox 首次打开时 push，便于浏览器后退关闭 */
function syncUrlState(mode = 'replace') {
  if (urlSuppress) return;
  const u = new URL(location.href);
  const view = currentViewName();
  if (view === 'upload') u.searchParams.delete('view');
  else u.searchParams.set('view', view);
  if (state.dir) u.searchParams.set('dir', state.dir);
  else u.searchParams.delete('dir');
  if (state.month) u.searchParams.set('month', state.month);
  else u.searchParams.delete('month');
  const rel = !$('lightbox').hidden ? state.lb.list[state.lb.pos] : '';
  if (rel) u.searchParams.set('img', rel);
  else u.searchParams.delete('img');

  // 筛选/搜索/排序条件也写进 URL：刷新页面、从灯箱后退回来时不必重新选一遍。
  // 参数名取短名保持链接可读；值为默认值时直接删掉参数，避免 URL 被塞满。
  const put = (key, val) => {
    if (val) u.searchParams.set(key, String(val));
    else u.searchParams.delete(key);
  };
  put('kw', state.keyword);
  put('fmt', state.format !== 'all' ? state.format : '');
  put('size', state.minSize || '');
  put('w', state.minWidth || '');
  put('color', state.colorFilter);
  put('meta', state.metaFilter);
  put('tag', state.tagFilter);
  put('sort', state.sort !== 'numAsc' ? state.sort : '');

  const next = u.pathname + (u.search || '');
  const cur = location.pathname + location.search;
  if (next === cur) return;
  const base = history.state && typeof history.state === 'object' ? { ...history.state } : {};
  base.ltiLightbox = !!rel;
  if (mode === 'push') history.pushState(base, '', next);
  else history.replaceState(base, '', next);
}

async function applyUrlState(opts = {}) {
  // Esc/关闭按钮自己发起的后退：UI 已经按目标状态关闭，不再用旧 URL 反向覆盖
  // （例如时间线/筛选方案在弹窗里改了筛选，关闭后应保留新筛选）
  if (opts.skipOverlays) {
    urlInitialized = true;
    return;
  }
  urlSuppress = true;
  try {
    const p = new URL(location.href).searchParams;
    const view = p.get('view') || 'upload';
    const dir = p.get('dir') || '';
    const month = p.get('month') || '';
    const img = p.get('img') || '';
    const monthChanged = month !== state.month;
    state.month = month;

    // 恢复筛选/搜索/排序（与 syncUrlState 写入的参数一一对应）。
    // 下拉类参数用控件里实际存在的 option 值做白名单，防止手改 URL 塞进非法值时
    // 界面状态和控件显示对不上；关键词只保留合理长度。
    const pick = (id, val, def) => {
      const el = $(id);
      if (!el) return def;
      return [...el.options].some((o) => o.value === val) ? val : def;
    };
    const nextFilters = {
      keyword: (p.get('kw') || '').trim().slice(0, 200),
      format: pick('fmtFilter', p.get('fmt') || 'all', 'all'),
      minSize: Number(p.get('size')) > 0 ? Number(p.get('size')) : 0,
      minWidth: Number(p.get('w')) > 0 ? Number(p.get('w')) : 0,
      colorFilter: pick('colorFilter', p.get('color') || '', ''),
      metaFilter: pick('metaFilter', p.get('meta') || '', ''),
      tagFilter: (p.get('tag') || '').trim().slice(0, 100),
      sort: pick('sortSel', p.get('sort') || 'numAsc', 'numAsc')
    };
    let filtersChanged = false;
    for (const k of Object.keys(nextFilters)) {
      if (state[k] !== nextFilters[k]) { state[k] = nextFilters[k]; filtersChanged = true; }
    }
    if (currentViewName() !== view) {
      activateView(view, { keepScroll: true, keepUrl: true });
      if (view === 'library') await refreshLibrary();
      else if (view === 'stats') await refreshStats();
    }
    if (dir && dir !== state.dir) {
      if (!state.libAll.length) await refreshLibrary();
      setDir(dir, { keepScroll: true });
    } else if (!dir && state.dir) {
      setDir('', { keepScroll: true });
    } else if (monthChanged || filtersChanged) {
      renderCatChips();
      updateFilterControls();
      applyFilters();
    }
    if (img) {
      if (!state.libAll.length) await refreshLibrary();
      if ($('lightbox').hidden || state.lb.list[state.lb.pos] !== img) {
        openLightbox(img, { fromUrl: true });
      }
    } else if (!$('lightbox').hidden) {
      closeLightbox(true);
    }

    // 弹窗历史：后退时关闭最上层弹窗；前进时恢复对应弹窗
    if (!urlInitialized) {
      // 刷新时 history.state 可能残留 ltiModal，但弹窗数据尚未加载，不能盲目恢复
      if (history.state && history.state.ltiModal) {
        const next = { ...history.state };
        delete next.ltiModal;
        history.replaceState(next, '', location.href);
      }
    } else {
      const modalId = history.state && history.state.ltiModal;
      const openModals = [...document.querySelectorAll('.modal')].filter((m) => !m.hidden);
      if (modalId) {
        for (const m of openModals) {
          if (m.id !== modalId) closeModal(m.id, true, true);
        }
        if (!openModals.some((m) => m.id === modalId)) openModal(modalId, { skipHistory: true });
      } else {
        // 浏览器后退也要尊重“未保存修改”拦截：找到最上层带 guard 的弹窗，先关掉它上面的无 guard 弹窗
        let dirtyIdx = -1;
        for (let i = openModals.length - 1; i >= 0; i--) {
          const g = modalGuards.get(openModals[i].id);
          if (g && g.dirty()) { dirtyIdx = i; break; }
        }
        if (dirtyIdx >= 0) {
          for (let i = openModals.length - 1; i > dirtyIdx; i--) closeModal(openModals[i].id, true, true);
          const keep = openModals[dirtyIdx];
          history.pushState({ ...(history.state || {}), ltiModal: keep.id }, '', location.href);
          closeModal(keep.id, false, true);
        } else {
          for (const m of openModals) closeModal(m.id, true, true);
        }
      }
    }
  } finally {
    urlSuppress = false;
    urlInitialized = true;
  }
}

window.addEventListener('popstate', () => {
  const pending = overlayBackPending;
  overlayBackPending = null;
  if (pending) {
    // Esc / 关闭按钮自己发起的后退：直接关掉对应的浮层，再清理 URL，
    // 避免目标历史条目里残留的 img=… 把灯箱又打开
    if (pending.type === 'modal') closeModal(pending.id, true, true);
    else if (pending.type === 'lightbox') closeLightbox(true, true);
  }
  applyUrlState({ skipOverlays: !!pending })
    .then(() => { if (pending) syncUrlState('replace'); })
    .catch((e) => toast(e.message, 'err'));
});

function updateTabA11y(view) {
  document.querySelectorAll('.tab').forEach((tab) => {
    const on = tab.dataset.view === view;
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
    tab.tabIndex = on ? 0 : -1;
  });
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

$('tabs').addEventListener('keydown', (e) => {
  const tabs = [...document.querySelectorAll('.tab')];
  const idx = tabs.findIndex((t) => t.dataset.view === document.querySelector('.view.active')?.id.replace('view-', ''));
  let next = null;
  if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
  else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = tabs.length - 1;
  if (next == null) return;
  e.preventDefault();
  const tab = tabs[next];
  switchView(tab.dataset.view);
  tab.focus();
});

/* ================================================================
 * 3. 上传视图
 * ================================================================ */

const dz = $('dropzone');
const fileInput = $('fileInput');
const folderInput = $('folderInput');

function isImageFile(f) {
  return /^image\//.test(f.type) || /\.(jpe?g|png|webp|gif|bmp|avif|heic|heif)$/i.test(f.name);
}

function applyUploadDefaults() {
  if (!state.cfg) return;
  const u = state.cfg.upload || {};
  const quality = Number(u.quality) || 95;
  $('optQuality').value = quality;
  $('qualityVal').textContent = quality;
  $('optDuplicate').value = (state.cfg.dedup && state.cfg.dedup.onExactDuplicate) || 'skip';
  $('maxBatch').textContent = u.maxBatchFiles || 200;
  $('maxFileMB').textContent = u.maxFileMB || 60;
  $('linkType').value = state.linkType;
}

/** 点击选择文件 / 文件夹 */
$('btnPickFiles').addEventListener('click', (e) => {
  e.stopPropagation();
  fileInput.click();
});
$('btnPickFolder').addEventListener('click', (e) => {
  e.stopPropagation();
  folderInput.click();
});
dz.addEventListener('click', (e) => {
  if (e.target.closest('button')) return;
  fileInput.click();
});
dz.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    fileInput.click();
  }
});

fileInput.addEventListener('change', () => {
  addFiles([...fileInput.files]);
  fileInput.value = '';
});
folderInput.addEventListener('change', () => {
  const files = [...folderInput.files];
  maybeAutofillTheme(files);
  addFiles(files);
  folderInput.value = '';
});

// 拖拽视觉反馈（真正的 drop 由 window 统一处理）
['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => {
  e.preventDefault();
  dz.classList.add('dragover');
}));
['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, () => dz.classList.remove('dragover')));

// 页面级拖拽：阻止浏览器直接打开图片，并允许拖到任意位置
function hasFileDrag(e) {
  return !!(e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files'));
}
window.addEventListener('dragover', (e) => {
  if (!hasFileDrag(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
  $('dropOverlay').hidden = false;
});
window.addEventListener('dragleave', (e) => {
  if (!hasFileDrag(e)) return;
  if (!e.relatedTarget) $('dropOverlay').hidden = true;
});
['dragend', 'blur'].forEach((ev) => window.addEventListener(ev, () => {
  $('dropOverlay').hidden = true;
  dz.classList.remove('dragover');
}));
window.addEventListener('drop', async (e) => {
  if (!hasFileDrag(e)) return;
  e.preventDefault();
  $('dropOverlay').hidden = true;
  dz.classList.remove('dragover');
  let files = [];
  try { files = await filesFromDataTransfer(e.dataTransfer); }
  catch (err) { toast(`读取拖入文件失败：${err.message}`, 'err'); return; }
  if (!files.length) return;
  maybeAutofillTheme(files);
  const added = addFiles(files);
  if (added > 0) activateView('upload');
});

/** 递归读取拖入的文件夹（Chrome/Edge 的 webkitGetAsEntry） */
async function filesFromDataTransfer(dt) {
  const items = dt.items ? [...dt.items] : [];
  const entries = items
    .map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null))
    .filter(Boolean);
  if (!entries.length) return [...dt.files];

  const out = [];
  async function walk(entry) {
    if (!entry) return;
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      try {
        Object.defineProperty(file, 'relativePath', { value: String(entry.fullPath || '').replace(/^\//, '') });
      } catch (e) { /* File 不可扩展时忽略，后续用 name */ }
      out.push(file);
      return;
    }
    if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) await walk(child);
      }
    }
  }
  for (const entry of entries) await walk(entry);
  return out.length ? out : [...dt.files];
}

/** 文件夹上传时，如果分类选了表情包且主题为空，用顶层文件夹名自动填主题 */
function maybeAutofillTheme(files) {
  if ($('optCategory').value !== 'emoticon' || $('optTheme').value.trim()) return;
  const tops = new Set(files.map((f) => {
    const p = f.relativePath || f.webkitRelativePath || '';
    return p.includes('/') ? p.split('/')[0] : '';
  }).filter(Boolean));
  if (tops.size === 1) {
    const theme = [...tops][0];
    $('optTheme').value = theme;
    toast(`已按文件夹名填入表情包主题：${theme}`, 'ok');
  }
}

/** 把文件加入上传队列（本地预检：类型 / 大小 / 批次上限） */
function addFiles(fileList) {
  const cfg = state.cfg || {};
  const max = (cfg.upload && cfg.upload.maxBatchFiles) || 200;
  const maxMB = (cfg.upload && cfg.upload.maxFileMB) || 60;
  const maxBytes = maxMB * 1024 * 1024;

  const wasEmpty = state.queue.length === 0;
  let added = 0, skipped = 0, oversize = 0;
  const pendingCount = () => state.queue.filter((it) => !it.done && !it.remote).length;
  for (const f of fileList) {
    if (!isImageFile(f)) { skipped += 1; continue; }
    if (f.size > maxBytes) { oversize += 1; continue; }
    // 批次上限按“待上传”计数：上传中也可以继续准备下一批，已完成项不占名额
    if (pendingCount() >= max) { toast(`单批最多 ${max} 张，超出部分已忽略`, 'warn'); break; }
    state.queue.push({
      file: f,
      previewUrl: URL.createObjectURL(f),
      relPath: f.relativePath || f.webkitRelativePath || ''
    });
    added += 1;
  }
  if (skipped) toast(`已跳过 ${skipped} 个非图片文件`, 'warn');
  if (oversize) toast(`已跳过 ${oversize} 个超过 ${maxMB} MB 的文件`, 'warn');
  if (added) {
    if (wasEmpty && state.queueFilter !== 'all') {
      state.queueFilter = 'all';
      $('queueFilter').value = 'all';
    }
    renderQueue();
    if (state.uploading) toast(`已加入 ${added} 张，将在下一批上传`, 'ok');
  }
  return added;
}

// 表情包主题自动补全
async function ensureThemes() {
  if (state.themeLoaded) return;
  state.themeLoaded = true;
  try {
    const list = state.libAll.length ? state.libAll : await api('/api/images');
    if (!state.libAll.length) state.libAll = list;
    updateThemeDatalist();
  } catch (e) {
    state.themeLoaded = false;
  }
}

function updateThemeDatalist() {
  const themes = [...new Set(
    state.libAll
      .filter((r) => r.category === 'emoticon')
      .map((r) => r.rel.split('/')[1])
      .filter(Boolean)
  )].sort((a, b) => a.localeCompare(b));
  $('themeList').innerHTML = themes.map((t) => `<option value="${escapeHtml(t)}"></option>`).join('');
}

$('optCategory').addEventListener('change', () => {
  $('optThemeWrap').hidden = $('optCategory').value !== 'emoticon';
  if ($('optCategory').value === 'emoticon') ensureThemes();
});
$('optQuality').addEventListener('input', () => { $('qualityVal').textContent = $('optQuality').value; });

// 剪贴板粘贴上传
document.addEventListener('paste', (e) => {
  if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
  if (!$('lightbox').hidden || !$('queuePreview').hidden) return;
  if ([...document.querySelectorAll('.modal')].some((m) => !m.hidden)) return;
  const files = [...(e.clipboardData ? e.clipboardData.files : [])];
  if (!files.length) return;
  const added = addFiles(files);
  if (added > 0) {
    toast(`已从剪贴板加入 ${added} 张图片`, 'ok');
    activateView('upload');
  }
});

/* ---------------- 上传队列渲染 ---------------- */

function queueStatusTag(item) {
  if (item.importing) return '<span class="tag">导入中</span>';
  if (!item.done) return '<span class="tag">待上传</span>';
  const r = item.result || {};
  if (r.status === 'ok') return `<span class="tag ok">已归档 ${escapeHtml(r.assignedName || '')}</span>`;
  if (r.status === 'duplicate') return `<span class="tag dup">库内已有 ${escapeHtml(r.assignedName || '')}</span>`;
  return '<span class="tag fail">失败</span>';
}

function queueItemInner(item, i) {
  const r = item.result || null;
  const statusTag = queueStatusTag(item);
  const catTag = r && r.category
    ? `<span class="tag cat">${CAT_NAMES[r.category] || r.category}</span>` : '';
  const remoteTag = item.remote ? '<span class="tag cat" title="从图片链接导入">URL</span>' : '';
  const dim = r && r.w ? ` · ${r.w}×${r.h}` : '';
  const relPath = item.relPath && item.file.name && item.relPath !== item.file.name
    ? `<div class="cell-path" title="${escapeHtml(item.relPath)}">${escapeHtml(item.relPath)}</div>` : '';

  let notice = '';
  if (item.importing) {
    notice = `<div class="qitem-notice">${icon('info', 'sm')} 正在从链接下载并入库…</div>`;
  } else if (r && r.status === 'duplicate') {
    notice = `<div class="qitem-notice">${icon('info', 'sm')} 与库内 ${escapeHtml(r.assignedName || '')} 完全相同，已按策略跳过</div>`;
  } else if (r && r.notice) {
    notice = `<div class="qitem-notice">${escapeHtml(r.notice)}</div>`;
  }
  const err = r && r.status === 'failed' && r.error
    ? `<div class="qitem-err">${escapeHtml(r.error)}</div>` : '';

  const canCopy = r && (r.status === 'ok' || r.status === 'duplicate') && r.url;
  const copyBtn = canCopy
    ? `<button class="icon-btn" type="button" data-copy-url="${escapeHtml(r.url)}" title="复制链接">${icon('copy')}</button>` : '';
  const retryBtn = r && r.status === 'failed' && !item.remote
    ? `<button class="icon-btn" type="button" data-retry="${i}" title="重试这一项">${icon('retry')}</button>` : '';
  const removeBtn = !item.done
    ? `<button class="icon-btn" type="button" data-remove="${i}" title="移出队列" ${state.uploading ? 'disabled' : ''}>${icon('close')}</button>` : '';

  const serverThumb = r && (r.status === 'ok' || r.status === 'duplicate') && r.rel
    ? `/api/thumb?p=${encodeURIComponent(r.rel)}&w=160&v=${Math.round(r.mtime || 0)}` : '';
  const thumbSrc = serverThumb || item.previewUrl || (item.remote ? item.sourceUrl : '');
  const thumb = thumbSrc
    ? `<img class="qitem-thumb" loading="lazy" src="${escapeHtml(thumbSrc)}" alt="" data-qpreview="${i}"
        tabindex="0" role="button" title="点击浏览大图" />`
    : `<div class="qitem-thumb qitem-thumb-empty">${icon('image')}</div>`;

  return `${thumb}
    <div class="qitem-main">
      <div class="qitem-name">${escapeHtml(item.file.name)}</div>
      ${relPath}
      <div class="qitem-meta">${statusTag} ${remoteTag} ${catTag} <span>${item.file.size ? fmtSize(item.file.size) : '—'}${dim}</span></div>
      ${notice}${err}
    </div>
    <div class="qitem-actions">${copyBtn}${retryBtn}${removeBtn}</div>`;
}

function updateQueueSummary() {
  const q = state.queue;
  const pending = q.filter((it) => !it.done && !it.remote).length;
  const importing = q.filter((it) => it.importing).length;
  const ok = q.filter((it) => it.result && it.result.status === 'ok').length;
  const dup = q.filter((it) => it.result && it.result.status === 'duplicate').length;
  const fail = q.filter((it) => it.result && it.result.status === 'failed').length;
  const totalSize = q.reduce((sum, it) => sum + (it.file.size || 0), 0);
  $('queueSummary').textContent = q.length
    ? `共 ${q.length} 张 · 待上传 ${pending}${importing ? ` · 导入中 ${importing}` : ''}${ok ? ` · 成功 ${ok}` : ''}${dup ? ` · 重复 ${dup}` : ''}${fail ? ` · 失败 ${fail}` : ''} · ${fmtSize(totalSize)}`
    : '';
}

function updateQueueActionState() {
  const q = state.queue;
  const pending = q.filter((it) => !it.done && !it.remote).length;
  const failed = q.filter((it) => it.done && !it.remote && it.result && it.result.status === 'failed').length;
  const hasLinks = q.some((it) => it.result && (it.result.status === 'ok' || it.result.status === 'duplicate') && it.result.url);

  $('btnUpload').hidden = state.uploading;
  $('btnUpload').disabled = state.uploading || pending === 0;
  $('btnUpload').textContent = '开始上传';
  $('btnStop').hidden = !state.uploading;
  $('btnClearDone').hidden = q.filter((it) => it.done).length === 0;
  $('btnClearDone').disabled = state.uploading;
  $('btnClearQueue').disabled = state.uploading;
  $('btnRetryFailed').hidden = state.uploading || failed === 0 || pending > 0;
  $('btnCopyBatch').hidden = state.uploading || !hasLinks;
  $('optAutoSync').disabled = state.uploading;

  // 上传选项在批次开始时就被读取；上传中锁定，避免改了以为会影响当前批次
  ['optCategory', 'optTheme', 'optConvert', 'optQuality', 'optDuplicate', 'optStripMeta']
    .forEach((id) => { const el = $(id); if (el) el.disabled = state.uploading; });
  document.querySelector('.options')?.classList.toggle('locked', state.uploading);
}

function queueMatchesFilter(item, filter) {
  if (!filter || filter === 'all') return true;
  if (item.importing) return false; // 链接还在导入，不属于某一完成状态
  const status = item.done ? (item.result && item.result.status) : 'pending';
  if (filter === 'pending') return status === 'pending' && !item.remote;
  if (filter === 'duplicate') return status === 'duplicate';
  if (filter === 'ok') return status === 'ok';
  if (filter === 'failed') return status === 'failed';
  return true;
}

function renderQueue() {
  $('queueEmpty').hidden = state.queue.length > 0;
  $('queueActions').hidden = state.queue.length === 0;
  $('queueCard').classList.toggle('is-empty', state.queue.length === 0);
  $('queueFilter').hidden = state.queue.length === 0;
  if (!state.queue.length) $('queueProgress').hidden = true;
  const rows = state.queue
    .map((item, i) => ({ item, i }))
    .filter(({ item }) => queueMatchesFilter(item, state.queueFilter));
  $('queueList').innerHTML = rows.length
    ? rows.map(({ item, i }) => `<div class="qitem" data-qi="${i}">${queueItemInner(item, i)}</div>`).join('')
    : '<div class="queue-empty">没有符合筛选条件的文件</div>';
  updateQueueSummary();
  updateQueueActionState();
}

function renderQueueItem(index) {
  const row = $('queueList').querySelector(`[data-qi="${index}"]`);
  const item = state.queue[index];
  if (!row || !item) return;
  row.innerHTML = queueItemInner(item, index);
}

function renderUploadProgress(done, total, ok, dup, fail) {
  const pct = total ? Math.round(done / total * 100) : 0;
  $('queueProgress').hidden = false;
  $('uploadProgressFill').style.width = `${pct}%`;
  $('uploadProgressText').textContent = `${done} / ${total}（${pct}%）`;
  $('uploadProgressStats').textContent = `成功 ${ok} · 重复 ${dup} · 失败 ${fail}`;
}

/* ---------------- 上传队列图片预览 ---------------- */
let queuePreviewRows = [];
let queuePreviewPos = 0;

function queuePreviewSource(item) {
  const r = item.result;
  if (r && (r.status === 'ok' || r.status === 'duplicate') && r.rel) {
    const v = r.mtime ? `&v=${Math.round(r.mtime)}` : '';
    return `/api/thumb?p=${encodeURIComponent(r.rel)}&w=1800${v}`;
  }
  return item.previewUrl || item.sourceUrl || '';
}

function queuePreviewRowsNow() {
  return state.queue
    .map((item, i) => ({ item, i }))
    .filter(({ item }) => queueMatchesFilter(item, state.queueFilter));
}

function renderQueuePreview() {
  const row = queuePreviewRows[queuePreviewPos];
  if (!row) return closeQueuePreview();
  const { item } = row;
  const src = queuePreviewSource(item);
  if (!src) return closeQueuePreview();
  const img = $('queuePreviewImg');
  if (img.getAttribute('src') !== src) img.src = src;
  img.alt = item.file.name || '';
  $('queuePreviewName').textContent = item.file.name || '';

  const r = item.result || {};
  const bits = [];
  if (item.importing) bits.push('导入中');
  else if (!item.done) bits.push('待上传');
  else if (r.status === 'ok') bits.push(`已归档 ${r.assignedName || ''}`);
  else if (r.status === 'duplicate') bits.push(`库内已有 ${r.assignedName || ''}`);
  else if (r.status === 'failed') bits.push('失败');
  if (r.w) bits.push(`${r.w}×${r.h}`);
  if (item.file.size) bits.push(fmtSize(item.file.size));
  bits.push(`第 ${queuePreviewPos + 1} / ${queuePreviewRows.length} 张`);
  $('queuePreviewMeta').textContent = bits.filter(Boolean).join(' · ');
  $('queuePreviewHint').textContent = queuePreviewRows.length > 1 ? '← → 切换 · Esc 关闭' : 'Esc 关闭';
  $('queuePreviewPrev').disabled = queuePreviewRows.length < 2;
  $('queuePreviewNext').disabled = queuePreviewRows.length < 2;
}

function openQueuePreview(index) {
  const rows = queuePreviewRowsNow();
  const pos = rows.findIndex((row) => row.i === index);
  if (pos < 0) return;
  if (!queuePreviewSource(rows[pos].item)) return toast('这张图片暂时没有可预览的源', 'warn');
  queuePreviewRows = rows;
  queuePreviewPos = pos;
  $('queuePreview').hidden = false;
  syncOverlayLock();
  renderQueuePreview();
  setTimeout(() => $('queuePreviewClose').focus(), 0);
}

function stepQueuePreview(delta) {
  if ($('queuePreview').hidden || queuePreviewRows.length < 2) return;
  queuePreviewPos = (queuePreviewPos + delta + queuePreviewRows.length) % queuePreviewRows.length;
  renderQueuePreview();
}

function closeQueuePreview() {
  if ($('queuePreview').hidden) return;
  const row = queuePreviewRows[queuePreviewPos];
  $('queuePreview').hidden = true;
  $('queuePreviewImg').removeAttribute('src');
  syncOverlayLock();
  if (row) {
    const thumb = $('queueList').querySelector(`[data-qpreview="${row.i}"]`);
    if (thumb) thumb.focus();
  }
}

$('queuePreviewClose').addEventListener('click', closeQueuePreview);
$('queuePreviewPrev').addEventListener('click', () => stepQueuePreview(-1));
$('queuePreviewNext').addEventListener('click', () => stepQueuePreview(1));
$('queuePreview').addEventListener('click', (e) => {
  if (e.target === $('queuePreview')) closeQueuePreview();
});
$('queueList').addEventListener('keydown', (e) => {
  const thumb = e.target.closest('[data-qpreview]');
  if (!thumb) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    openQueuePreview(Number(thumb.dataset.qpreview));
  }
});

// 队列事件委托
$('queueList').addEventListener('click', async (e) => {
  const pv = e.target.closest('[data-qpreview]');
  if (pv) {
    openQueuePreview(Number(pv.dataset.qpreview));
    return;
  }
  const rm = e.target.closest('[data-remove]');
  if (rm) {
    if (state.uploading) return toast('上传过程中不能移出队列', 'warn');
    const i = Number(rm.dataset.remove);
    const it = state.queue[i];
    if (!it) return;
    if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
    state.queue.splice(i, 1);
    renderQueue();
    return;
  }
  const cp = e.target.closest('[data-copy-url]');
  if (cp) {
    try { await copyText(cp.dataset.copyUrl); toast('链接已复制', 'ok'); }
    catch (err) { toast(err.message, 'err'); }
    return;
  }
  const retry = e.target.closest('[data-retry]');
  if (retry) {
    if (state.uploading) return toast('上传过程中不能重试', 'warn');
    const i = Number(retry.dataset.retry);
    const it = state.queue[i];
    if (!it) return;
    it.done = false;
    it.result = null;
    if (!it.previewUrl) it.previewUrl = URL.createObjectURL(it.file);
    renderQueue();
    toast('已重新加入待上传队列', 'ok');
  }
});

$('btnRetryFailed').addEventListener('click', () => {
  if (state.uploading) return;
  const failed = state.queue.filter((it) => it.done && !it.remote && it.result && it.result.status === 'failed');
  if (!failed.length) return toast('没有失败的文件', 'warn');
  for (const it of failed) {
    it.done = false;
    it.result = null;
    if (!it.previewUrl) it.previewUrl = URL.createObjectURL(it.file);
  }
  renderQueue();
  toast(`已将 ${failed.length} 个失败文件重新加入队列`, 'ok');
});

$('btnClearQueue').addEventListener('click', () => {
  if (state.uploading) return toast('上传过程中不能清空队列', 'warn');
  state.queue.forEach((it) => { if (it.previewUrl) URL.revokeObjectURL(it.previewUrl); });
  state.queue = [];
  state.queueFilter = 'all';
  $('queueFilter').value = 'all';
  $('queueProgress').hidden = true;
  renderQueue();
});

$('queueFilter').addEventListener('change', () => {
  state.queueFilter = $('queueFilter').value;
  renderQueue();
});

$('btnClearDone').addEventListener('click', () => {
  if (state.uploading) return toast('上传过程中不能清理已完成项', 'warn');
  const keep = [];
  for (const it of state.queue) {
    if (it.done) { if (it.previewUrl) URL.revokeObjectURL(it.previewUrl); }
    else keep.push(it);
  }
  const removed = state.queue.length - keep.length;
  state.queue = keep;
  if (!state.queue.length) {
    state.queueFilter = 'all';
    $('queueFilter').value = 'all';
  }
  renderQueue();
  toast(`已清除 ${removed} 条已完成记录`, 'ok');
});

$('btnStop').addEventListener('click', () => {
  if (!state.uploading) return;
  state.uploadStop = true;
  $('btnStop').disabled = true;
  toast('将在当前文件处理完成后停止', 'warn');
});

$('btnCopyBatch').addEventListener('click', async () => {
  const urls = state.queue
    .filter((it) => it.result && (it.result.status === 'ok' || it.result.status === 'duplicate') && it.result.url)
    .map((it) => it.result.url);
  if (!urls.length) return toast('没有可复制的链接', 'warn');
  try { await copyText(urls.join('\n')); toast(`已复制 ${urls.length} 条链接`, 'ok'); }
  catch (e) { toast(e.message, 'err'); }
});

/** 开始上传：逐文件串行提交，逐项刷新状态与整体进度 */
$('btnUpload').addEventListener('click', async () => {
  if (state.uploading) return;
  const maxBatch = (state.cfg && state.cfg.upload && state.cfg.upload.maxBatchFiles) || 200;
  const allPending = state.queue.filter((it) => !it.done && !it.remote);
  const pending = allPending.slice(0, maxBatch);
  if (!pending.length) return toast('队列中没有待上传的文件', 'warn');
  if (allPending.length > pending.length) {
    toast(`本批处理 ${pending.length} 张，剩余 ${allPending.length - pending.length} 张留待下一批`, 'warn');
  }

  state.uploading = true;
  state.uploadStop = false;
  $('btnStop').disabled = false;
  const total = pending.length;
  let done = 0, okN = 0, dupN = 0, failN = 0;

  const baseOpts = {
    category: $('optCategory').value,
    theme: $('optTheme').value,
    convert: $('optConvert').value,
    quality: Number($('optQuality').value),
    onDuplicate: $('optDuplicate').value,
    stripMeta: $('optStripMeta').checked,
    linkType: state.linkType
  };
  const opts = JSON.stringify({ ...baseOpts, preflight: true });
  const reviewRows = [];

  renderUploadProgress(0, total, 0, 0, 0);
  renderQueue();

  // 3 路并发工作池：阶段一只做转换+比对，服务端按到达顺序处理；
  // 疑似重复的文件暂不入库，待全部上传完成后统一弹窗交由用户裁决
  const CONCURRENCY = 3;
  let cursor = 0;
  const worker = async () => {
    while (!state.uploadStop) {
      const i = cursor++;
      if (i >= pending.length) return;
      const it = pending[i];
      const fd = new FormData();
      fd.append('options', opts);
      fd.append('files', it.file, it.file.name);
      try {
        const { results } = await api('/api/upload', { method: 'POST', body: fd });
        const r = results[0] || { status: 'failed', error: '无结果' };
        it.result = r;
        it.done = r.status !== 'pending-dup';
        if (r.status === 'ok') okN += 1;
        else if (r.status === 'duplicate') dupN += 1;
        else if (r.status === 'pending-dup') reviewRows.push({ it, result: r });
        else failN += 1;
      } catch (e) {
        it.done = true;
        it.result = { status: 'failed', error: e.message };
        failN += 1;
      }
      if (it.done && it.previewUrl && it.result && it.result.status !== 'failed') {
        URL.revokeObjectURL(it.previewUrl);
        it.previewUrl = '';
      }
      done += 1;
      renderQueueItem(state.queue.indexOf(it));
      renderUploadProgress(done, total, okN, dupN, failN);
      updateQueueSummary();
      updateQueueActionState();
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, worker));

    if (state.uploadStop && done < total) {
      toast(`已停止：余下 ${total - done} 张未上传`, 'warn');
    } else {
      toast(`预检完成：直接入库 ${okN} · 重复 ${dupN} · 失败 ${failN}${reviewRows.length ? ` · 待裁决 ${reviewRows.length}` : ''}`, 'info');
    }
    // 疑似重复统一交给用户裁决：弹窗关闭/提交后才结束本次上传
    if (reviewRows.length) await showUploadDupReview(reviewRows, baseOpts);
  } finally {
    state.uploading = false;
    $('btnStop').disabled = false;
    renderQueue();
    refreshGitStatus();
  }
});

/** 上传疑似重复裁决弹窗：按现有规则推荐保留项，用户可改；保留新图会占用库内图序号 */
function showUploadDupReview(rows, baseOpts) {
  return new Promise((resolve) => {
    const body = $('uploadDupBody');
    $('uploadDupMeta').textContent = `共 ${rows.length} 张待裁决`;
    body.innerHTML = '';
    rows.forEach((row, i) => {
      const { it, result } = row;
      const cand = result.similarCandidates || [];
      const rec = result.recommend || {};
      const reasonText = rec.reason === 'crop' ? '裁切组保留完整原图' : '横图 > 方图 > 竖图，同方向保留面积更大者';

      // 默认选中：规则推荐新图 → 用新图占用第 0 张候选的序号；规则推荐库内图 → 保留那张
      let defaultVal;
      if (rec.isNew) defaultVal = 'new:0';
      else {
        const j = Math.max(0, cand.findIndex((c) => c.rel === rec.rel));
        defaultVal = `lib:${j}`;
      }
      row._defaultVal = defaultVal;
      const recName = rec.isNew ? '新上传的图片' : (cand.find((c) => c.rel === rec.rel) || {}).name || '库内图片';

      const libHtml = cand.map((c, j) => `
        <div class="udup-side" data-lib="${escapeHtml(c.rel)}">
          <img loading="lazy" src="/api/thumb?p=${encodeURIComponent(c.rel)}&w=264" alt="${escapeHtml(c.name)}"
               tabindex="0" role="button" title="点击查看大图（库内）" />
          <div class="udup-opts">
            <label><input type="radio" name="udup-${i}" value="lib:${j}" ${defaultVal === `lib:${j}` ? 'checked' : ''} /> 保留这张原图（放弃新图）</label>
            <label><input type="radio" name="udup-${i}" value="new:${j}" ${defaultVal === `new:${j}` ? 'checked' : ''} /> 用新图占用这张序号</label>
          </div>
          <div class="name">${escapeHtml(c.name)}${rec.rel === c.rel && !rec.isNew ? ' <span class="tag ok">规则推荐</span>' : ''}</div>
          <div class="muted">${c.via === 'crop' ? '局部裁切' : c.via === 'ncc' ? '裁切相似' : c.via === 'text' ? '同图异字' : '感知相似'} · ${c.distance}</div>
        </div>`).join('');

      const el = document.createElement('div');
      el.className = 'udup-item';
      el.dataset.review = String(i);
      el.innerHTML = `
        <div class="udup-head">
          <span class="tag warn">待裁决</span>
          <b>${escapeHtml(it.file.name)}</b>
          <span class="muted">${result.w}×${result.h} · ${fmtSize(it.file.size)}</span>
          <span class="flex-sp"></span>
          <span class="muted">检测到 ${cand.length} 张疑似重复</span>
        </div>
        <div class="udup-recommend">规则推荐：<b>${escapeHtml(recName)}</b> <span class="muted">（${reasonText}；可点选项改）</span></div>
        <div class="udup-cmp">
          <div class="udup-side">
            <img src="${it.previewUrl ? escapeHtml(it.previewUrl) : ''}" alt="新上传的图片" />
            <div class="udup-opts">
              <label><input type="radio" name="udup-${i}" value="all" ${defaultVal === 'all' ? 'checked' : ''} /> 都保留（新图另存新编号）</label>
            </div>
            <div class="name">新上传${rec.isNew ? ' <span class="tag ok">规则推荐</span>' : ''}</div>
          </div>
          ${libHtml}
        </div>`;
      // 库内图点击预览大图
      el.querySelectorAll('.udup-side[data-lib] img').forEach((img) => {
        const open = () => openLightbox(img.closest('.udup-side').dataset.lib, {
          rows: cand.map((c) => ({ ...c, name: c.name }))
        });
        img.addEventListener('click', open);
        img.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
        });
      });
      // 选中高亮：new:N 同时高亮新图与被占用序号的库内图
      const syncSel = () => {
        el.querySelectorAll('.udup-side').forEach((s) => s.classList.remove('selected-new', 'selected-lib'));
        const val = (el.querySelector('input[type=radio]:checked') || {}).value || '';
        if (val === 'all' || val.startsWith('new:')) el.querySelector('.udup-side:not([data-lib])')?.classList.add('selected-new');
        if (val.startsWith('new:')) {
          const j = Number(val.split(':')[1]);
          el.querySelectorAll('.udup-side[data-lib]')[j]?.classList.add('selected-lib');
        } else if (val.startsWith('lib:')) {
          const j = Number(val.split(':')[1]);
          el.querySelectorAll('.udup-side[data-lib]')[j]?.classList.add('selected-lib');
        }
      };
      el.querySelectorAll('input[type=radio]').forEach((r) => r.addEventListener('change', syncSel));
      body.appendChild(el);
      syncSel();
    });

    let settled = false;
    const finish = async (apply) => {
      if (settled) return;
      settled = true;
      const btn = $('btnUploadDupApply');
      btn.disabled = true;
      btn.textContent = '处理中…';
      try {
        if (apply) {
          const decisions = rows.map((row, i) => {
            const el = body.querySelector(`[data-review="${i}"]`);
            const val = el ? (el.querySelector('input[type=radio]:checked') || {}).value : (row._defaultVal || 'new:0');
            const cand = row.result.similarCandidates || [];
            const d = { token: row.result.pendingToken, decision: 'keepNew' };
            if (val && val.startsWith('lib:')) {
              // 保留库内这张原图：新图丢弃
              const j = Number(val.split(':')[1]);
              d.decision = 'keepExisting';
              d.keepRel = cand[j] && cand[j].rel;
            } else if (val === 'all') {
              // 都保留：新图另存新编号，不占用库内序号
              d.keepRel = '';
            } else if (val && val.startsWith('new:')) {
              // 保留新图：占用所选库内图的序号/路径（replace，链接不变）
              const j = Number(val.split(':')[1]);
              d.keepRel = cand[j] && cand[j].rel;
            }
            return d;
          });
          const r = await api('/api/upload/commit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decisions })
          });
          const okN = r.summary.ok;
          const failN = r.summary.failed;
          rows.forEach((row, i) => {
            const d = decisions[i];
            const cr = r.results.find((x) => x.token === d.token) || {};
            if (cr.status === 'ok' || cr.status === 'replaced') {
              row.it.done = true;
              row.it.result = { ...row.result, status: 'ok',
                rel: cr.rel, assignedName: cr.assignedName, url: cr.url || safeLinkOf(cr.rel),
                notice: cr.status === 'replaced'
                  ? `新图已占用 ${cr.assignedName} 的序号，链接不变；旧图可在替换历史回滚`
                  : (cr.trashed ? `已按你的选择保留新图，${cr.trashed} 张库内图移入回收站` : '') };
              if (row.it.previewUrl) { URL.revokeObjectURL(row.it.previewUrl); row.it.previewUrl = ''; }
            } else if (cr.status === 'skipped') {
              row.it.done = true;
              row.it.result = { ...row.result, status: 'duplicate',
                rel: d.keepRel, assignedName: d.keepRel ? d.keepRel.split('/').pop() : '',
                notice: '已按你的选择保留库内图片，新上传的图已放弃' };
              if (row.it.previewUrl) { URL.revokeObjectURL(row.it.previewUrl); row.it.previewUrl = ''; }
            } else {
              row.it.done = true;
              row.it.result = { ...row.result, status: 'failed', error: cr.error || '提交失败' };
            }
          });
          toast(`裁决完成：入库/替换 ${okN} 张${failN ? `，失败 ${failN} 张` : ''}`, failN ? 'warn' : 'ok');
        } else {
          const tokens = rows.map((r) => r.result.pendingToken).filter(Boolean);
          if (tokens.length) await api('/api/upload/discard', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tokens })
          }).catch(() => {});
          rows.forEach((row) => {
            row.it.done = true;
            row.it.result = { ...row.result, status: 'failed', error: '用户放弃本次上传' };
          });
          toast('已放弃待裁决图片', 'info');
        }
        closeModal('uploadDupPanel', true, true);
        renderQueue();
        refreshLibrary();
        refreshGitStatus();
        resolve();
      } catch (e) {
        toast(`裁决提交失败：${e.message}`, 'err');
        btn.disabled = false;
        btn.textContent = '应用选择';
        settled = false;
      }
    };
    $('btnUploadDupApply').onclick = () => finish(true);
    $('btnUploadDupKeepAll').onclick = () => finish(true); // 按各自当前选中（默认为规则推荐）一键应用
    onModalClose('uploadDupPanel', () => finish(false));
    openModal('uploadDupPanel', { skipHistory: true });
  });
}

/** 入库后的链接（与后端 buildLink 同源，此处只用于队列展示） */
function safeLinkOf(rel) {
  try {
    const cfg = state.cfg || {};
    const base = `https://cdn.jsdelivr.net/gh/${cfg.repo && cfg.repo.owner}/${cfg.repo && cfg.repo.name}@${(cfg.repo && cfg.repo.branch) || 'main'}/${cfg.imageRoot || 'LTYpicture'}/`;
    return base + rel.split('/').map(encodeURIComponent).join('/').replace(/%26/g, '&');
  } catch (e) { return ''; }
}

/* ================================================================
 * 4. 图片库视图
 * ================================================================ */

function dirOf(rel) {
  return String(rel).split('/').slice(0, -1).join('/');
}

/** 从相对路径推断分类（查重面板的条目没有服务端 category 字段时用） */
function categoryOfRel(rel) {
  const dir = dirOf(rel);
  if (dir === CHIP_DIR.heng) return 'heng';
  if (dir === CHIP_DIR.shu) return 'shu';
  if (dir === CHIP_DIR.avatar) return 'avatar';
  if (dir === CHIP_DIR.temporary) return 'temporary';
  if (dir === CHIP_DIR.emoticon || dir.startsWith(`${CHIP_DIR.emoticon}/`)) return 'emoticon';
  return '其他';
}

/** 文件夹选择顺序：横图 → 竖图 → 方形 → 表情包主题 → 其他（如临时目录） */
function sortDirsForSelect(dirs) {
  const c = (state.cfg && state.cfg.classify) || {};
  const wp = c.wallpaperDir || 'wallpapers&illustration';
  const em = c.emoticonDir || 'emoticon';
  const fixed = [`${wp}/heng`, `${wp}/shu`, `${wp}/avatar`];
  const rank = (d) => {
    const i = fixed.indexOf(d);
    if (i >= 0) return i;
    if (d === em || d.startsWith(`${em}/`)) return 3;
    return 4;
  };
  return [...dirs].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function groupKeyOf(row) {
  return dirOf(row.rel) || '根目录';
}

function groupLabelOf(key) {
  if (!key || key === '根目录') return '根目录';
  if (key.startsWith('emoticon/')) return `表情包 · ${key.split('/')[1] || ''}`;
  if (key.startsWith('wallpapers&illustration/')) {
    const c = key.split('/').pop();
    return `${CAT_NAMES[c] || c} · ${c}`;
  }
  return key;
}

function allDirPaths() {
  const set = new Set();
  for (const r of state.libAll) {
    const parts = r.rel.split('/');
    for (let i = 1; i < parts.length; i++) set.add(parts.slice(0, i).join('/'));
  }
  set.delete('');
  return [...set].sort();
}

/** 渲染分类 chips（计数来自全库统计，不随当前筛选变化） */
function renderCatChips() {
  const cats = ['all', 'heng', 'shu', 'avatar', 'emoticon', 'temporary', '其他'];
  const wrap = $('catChips');
  wrap.innerHTML = '';
  const cc = state.catCounts;
  for (const c of cats) {
    const n = c === 'all'
      ? (cc && cc.total ? cc.total.count : state.libAll.length)
      : (cc && cc.byCategory && cc.byCategory[c])
        ? cc.byCategory[c].count
        : state.libAll.filter((r) => r.category === c).length;
    const active = c === 'emoticon'
      ? (state.dir === CHIP_DIR.emoticon || state.dir.startsWith('emoticon/'))
      : state.dir === CHIP_DIR[c];
    if (c !== 'all' && n === 0 && !active) continue;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `chip${active ? ' active' : ''}`;
    chip.setAttribute('aria-pressed', active ? 'true' : 'false');
    chip.textContent = `${CAT_NAMES[c] || c} ${n}`;
    chip.addEventListener('click', () => { if (!active) setDir(CHIP_DIR[c]); });
    wrap.appendChild(chip);
  }
  if (state.month) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip active';
    chip.setAttribute('aria-pressed', 'true');
    chip.title = '点击清除月份筛选';
    chip.textContent = `${state.month.replace('-', '/')} ✕`;
    chip.addEventListener('click', () => {
      state.month = '';
      renderCatChips();
      applyFilters();
      window.scrollTo(0, 0);
      syncUrlState('replace');
    });
    wrap.appendChild(chip);
  }
  if (state.tagFilter) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip active';
    chip.setAttribute('aria-pressed', 'true');
    chip.title = '点击清除标签筛选';
    chip.textContent = `标签: ${state.tagFilter} ✕`;
    chip.addEventListener('click', () => {
      state.tagFilter = '';
      updateFilterControls();
      renderCatChips();
      applyFilters();
      window.scrollTo(0, 0);
    });
    wrap.appendChild(chip);
  }
  if (hasColorCombo()) {
    const c = state.colorCombo;
    const parts = [];
    if (c.include.length) {
      parts.push(`${c.mode === 'all' ? '同时' : '任一'} ${c.include.map((x) => COLOR_LABELS[x] || x).join(' + ')}`);
    }
    if (c.exclude.length) {
      parts.push(`排除 ${c.exclude.map((x) => COLOR_LABELS[x] || x).join('/')}`);
    }
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip active';
    chip.setAttribute('aria-pressed', 'true');
    chip.title = '点击清除多色组合筛选';
    chip.textContent = `${parts.join(' · ')} ✕`;
    chip.addEventListener('click', () => {
      state.colorCombo = { include: [], exclude: [], mode: 'any' };
      updateFilterControls();
      renderCatChips();
      applyFilters();
      window.scrollTo(0, 0);
    });
    wrap.appendChild(chip);
  }
}

function renderFmtOptions() {
  const sel = $('fmtFilter');
  const cur = state.format;
  const fmts = [...new Set(state.libAll.map((r) => r.format))].sort();
  sel.innerHTML = '<option value="all">全部格式</option>' +
    fmts.map((f) => `<option value="${f}">${f.toUpperCase()}</option>`).join('');
  if (!fmts.includes(cur)) state.format = 'all';
  sel.value = state.format;
}

/** 目录树展示名：把目录约定转成中文，表情包主题仍显示原主题名 */
function treeDisplayName(node) {
  const c = (state.cfg && state.cfg.classify) || {};
  const wp = c.wallpaperDir || 'wallpapers&illustration';
  const em = c.emoticonDir || 'emoticon';
  const p = node.path || '';
  if (!p) return '图库根（全部）';
  if (p === wp) return '壁纸与插画';
  if (p === em) return '表情包';
  if (p === `${wp}/heng`) return '横图';
  if (p === `${wp}/shu`) return '竖图';
  if (p === `${wp}/avatar`) return '方形';
  if (p === c.temporaryDir || p === `${wp}/temporary`) return '临时';
  return node.name || p.split('/').pop();
}

function buildTree(items) {
  const root = { name: '图库根（全部）', path: '', count: 0, children: new Map() };
  for (const it of items) {
    const parts = it.rel.split('/');
    let node = root;
    node.count += 1;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      if (!node.children.has(seg)) {
        node.children.set(seg, {
          name: seg,
          path: node.path ? `${node.path}/${seg}` : seg,
          count: 0,
          children: new Map()
        });
      }
      node = node.children.get(seg);
      node.count += 1;
    }
  }
  return root;
}

function saveCollapsed() {
  writeStorage('lti.collapsed', JSON.stringify([...state.collapsed]));
}

/** 目录搜索：命中节点保留完整子树；仅子孙命中时只保留匹配分支 */
function pruneTree(node, kw) {
  if (!kw) return node;
  const selfHit = treeDisplayName(node).toLowerCase().includes(kw)
    || String(node.path || '').toLowerCase().includes(kw);
  if (selfHit) return node;
  const kids = new Map();
  for (const [k, child] of node.children) {
    const hit = pruneTree(child, kw);
    if (hit) kids.set(k, hit);
  }
  if (!kids.size) return null;
  return { ...node, children: kids };
}

function renderTree() {
  const wrap = $('dirTree');
  wrap.innerHTML = '';
  if (!state.libAll.length) {
    wrap.innerHTML = '<div class="tree-row" style="cursor:default">暂无图片</div>';
    return;
  }
  const kw = state.treeKeyword.trim().toLowerCase();
  const tree = pruneTree(buildTree(state.libAll), kw);
  if (!tree) {
    wrap.innerHTML = '<div class="tree-row" style="cursor:default">没有匹配的目录</div>';
    return;
  }
  renderTreeNode(wrap, tree, !!kw);
}

function renderTreeNode(container, node, forceOpen = false) {
  const item = document.createElement('div');
  item.appendChild(makeTreeRow(node));
  if (node.children.size && (forceOpen || !state.collapsed.has(node.path))) {
    const sub = document.createElement('div');
    sub.className = 'tree-children';
    for (const kid of [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      renderTreeNode(sub, kid, forceOpen);
    }
    item.appendChild(sub);
  }
  container.appendChild(item);
}

function makeTreeRow(node) {
  const row = document.createElement('div');
  row.className = `tree-row${state.dir === node.path ? ' active' : ''}`;
  const hasKids = node.children && node.children.size > 0;
  const collapsed = state.collapsed.has(node.path);

  const label = treeDisplayName(node);

  const arrow = document.createElement('button');
  arrow.type = 'button';
  arrow.className = `tree-arrow-btn${hasKids ? (collapsed ? '' : ' open') : ' leaf'}`;
  arrow.title = hasKids ? (collapsed ? '展开' : '折叠') : '';
  arrow.setAttribute('aria-label', hasKids ? (collapsed ? '展开 ' : '折叠 ') + label : '');
  arrow.tabIndex = hasKids ? 0 : -1;
  arrow.innerHTML = icon('chevron', 'sm');

  const iconEl = document.createElement('span');
  iconEl.className = 'tree-icon';
  iconEl.innerHTML = icon('folder', 'sm');

  const name = document.createElement('span');
  name.className = 'tree-name';
  name.textContent = label;
  name.title = node.path || '全部图片';

  const count = document.createElement('span');
  count.className = 'tree-count';
  count.textContent = node.count;

  row.append(arrow, iconEl, name, count);
  row.setAttribute('role', 'button');
  row.setAttribute('aria-label', `${label}，${node.count} 张`);
  row.tabIndex = 0;
  if (hasKids) row.setAttribute('aria-expanded', String(!collapsed));
  if (state.dir === node.path) row.setAttribute('aria-current', 'true');

  const activate = () => {
    if (state.dir !== node.path) setDir(node.path);
    setDrawer(false); // 移动端抽屉模式下选完目录即收起
  };
  row.addEventListener('click', (e) => { if (!e.target.closest('.tree-arrow-btn')) activate(); });
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openTreeMenu(node, e.clientX, e.clientY);
  });
  row.addEventListener('keydown', (e) => {
    if (e.target !== row) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); }
  });
  if (hasKids) {
    const toggle = (e) => {
      e.stopPropagation();
      if (state.collapsed.has(node.path)) state.collapsed.delete(node.path);
      else state.collapsed.add(node.path);
      saveCollapsed();
      renderTree();
    };
    arrow.addEventListener('click', toggle);
    arrow.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(e); }
    });
  }

  // 拖放目标：从图片网格拖卡片到此行 = 移动分类（放手后统一确认）
  row.addEventListener('dragover', (e) => {
    if (!state.dragRels || !e.dataTransfer.types.includes('text/lti-images')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    row.classList.add('drop-target');
  });
  row.addEventListener('dragleave', () => row.classList.remove('drop-target'));
  row.addEventListener('drop', (e) => {
    e.preventDefault();
    row.classList.remove('drop-target');
    // state.dragRels 在网格 dragend 时会被清空，先取后清
    let rels = state.dragRels;
    try {
      const raw = e.dataTransfer.getData('text/lti-images');
      if (raw) rels = JSON.parse(raw);
    } catch (err) { /* 解析失败退回内存态 */ }
    state.dragRels = null;
    if (rels && rels.length) moveByDrop(rels, node);
  });
  return row;
}

function setDir(dir, opts = {}) {
  state.dir = dir;
  state.pageLimit = PAGE_SIZE;
  renderTree();
  renderCatChips();
  applyFilters();
  if (!opts.keepScroll) window.scrollTo(0, 0);
  syncUrlState('replace');
}

function monthKeyOf(ms) {
  const d = new Date(Number(ms) || 0);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function hasActiveFilters() {
  return !!(state.dir || state.format !== 'all' || state.keyword || state.minSize ||
    state.minWidth || state.month || state.tagFilter || state.colorFilter ||
    hasColorCombo() || state.metaFilter);
}

function updateFilterControls() {
  $('fmtFilter').value = state.format;
  $('sizeFilter').value = String(state.minSize);
  $('widthFilter').value = String(state.minWidth);
  if ($('colorFilter')) $('colorFilter').value = state.colorFilter;
  if ($('metaFilter')) $('metaFilter').value = state.metaFilter;
  $('sortSel').value = state.sort;
  if ($('searchBox').value !== state.keyword) $('searchBox').value = state.keyword;
  $('btnClearFilters').hidden = !hasActiveFilters();
  // 「筛选」菜单上的数字只统计收进菜单的条件，搜索/格式/排序始终可见，不重复提示
  const advancedCount = [state.minSize, state.minWidth, state.month,
    state.tagFilter, state.colorFilter, state.metaFilter].filter(Boolean).length +
    (hasColorCombo() ? 1 : 0);
  const comboBtn = $('btnColorCombo');
  if (comboBtn) comboBtn.classList.toggle('active-chip', hasColorCombo());
  const filterCount = $('filterCount');
  if (filterCount) {
    filterCount.hidden = advancedCount === 0;
    filterCount.textContent = String(advancedCount);
  }
  const filterMenuBtn = $('filterMenuBtn');
  if (filterMenuBtn) filterMenuBtn.classList.toggle('active-chip', advancedCount > 0);
  $('btnGroup').setAttribute('aria-pressed', state.grouped ? 'true' : 'false');
  $('btnGroup').classList.toggle('active-chip', state.grouped);
  $('btnViewMode').querySelector('span').textContent = state.viewMode === 'cover' ? '完整显示' : '裁剪显示';
}

function clearFilters() {
  state.dir = '';
  state.format = 'all';
  state.keyword = '';
  state.minSize = 0;
  state.minWidth = 0;
  state.month = '';
  state.tagFilter = '';
  state.metaFilter = '';
  state.colorFilter = '';
  state.colorCombo = { include: [], exclude: [], mode: 'any' };
  state.pageLimit = PAGE_SIZE;
  renderTree();
  renderCatChips();
  renderFmtOptions();
  applyFilters();
  window.scrollTo(0, 0);
  syncUrlState('replace');
}

/* ---------------- 主色调筛选 ---------------- */
// 颜色由服务端从缩略图算平均值（按 rel+mtime 缓存），前端只负责按 HSL 色相分桶。
function colorKeyOf(row) {
  return `${row.rel}@${Math.round(row.mtime || 0)}`;
}

function colorBucketOf(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return '';
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : (l > 0.5 ? d / (2 - max - min) : d / (max + min));
  if (s < 0.14 || l < 0.05 || l > 0.97) return 'mono';
  let h;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  if (h < 15 || h >= 345) return 'red';
  if (h < 45) return 'orange';
  if (h < 70) return 'yellow';
  if (h < 160) return 'green';
  if (h < 195) return 'cyan';
  if (h < 255) return 'blue';
  if (h < 290) return 'purple';
  if (h < 345) return 'pink';
  return 'mono';
}

const COLOR_LABELS = {
  red: '红色', orange: '橙色', yellow: '黄色', green: '绿色',
  cyan: '青色', blue: '蓝色', purple: '紫色', pink: '粉色', mono: '黑白灰'
};
const COLOR_ORDER = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'pink', 'mono'];
const COLOR_SWATCHES = {
  red: '#e53935', orange: '#fb8c00', yellow: '#fdd835', green: '#43a047',
  cyan: '#00acc1', blue: '#1e88e5', purple: '#8e24aa', pink: '#ec407a', mono: '#9e9e9e'
};

/** 当前是否启用了颜色组合（多选 / 排除） */
function hasColorCombo() {
  const c = state.colorCombo;
  return c.include.length > 0 || c.exclude.length > 0;
}

function colorQueryActive() {
  return !!state.colorFilter || hasColorCombo();
}

/** 取一张图的颜色系；旧数据回退到单主色 */
function colorBucketsOfRow(row) {
  const key = colorKeyOf(row);
  const set = state.colorSets.get(key);
  if (set && set.length) return set.map((s) => s.bucket);
  const hex = state.colorMap.get(key);
  return hex ? [state.colorBuckets.get(key) || colorBucketOf(hex)] : [];
}

/** 单主色 / 多色组合的统一匹配；表情包不参与颜色分类。f 可传入筛选方案对象 */
function rowMatchesColor(row, f = state) {
  if (row.category === 'emoticon') return false;
  const buckets = colorBucketsOfRow(row);
  const combo = f.colorCombo || { include: [], exclude: [], mode: 'any' };
  if (combo.include.length || combo.exclude.length) {
    if (combo.exclude.some((c) => buckets.includes(c))) return false;
    if (!combo.include.length) return true;
    return combo.mode === 'all'
      ? combo.include.every((c) => buckets.includes(c))
      : combo.include.some((c) => buckets.includes(c));
  }
  return f.colorFilter ? buckets.includes(f.colorFilter) : true;
}

/* ---------------- 多色组合面板 ---------------- */
let colorDraft = { include: [], exclude: [], mode: 'any' };

function renderColorChipGrid(el, kind) {
  if (!el) return;
  el.innerHTML = COLOR_ORDER.map((c) => {
    const on = colorDraft[kind].includes(c);
    return `<button type="button" class="color-chip${kind === 'exclude' ? ' exclude' : ''}${on ? ' active' : ''}"
      data-color="${c}" data-kind="${kind}" aria-pressed="${on}">
      <span class="swatch" style="background:${COLOR_SWATCHES[c]}"></span>${COLOR_LABELS[c]}
    </button>`;
  }).join('');
}

function renderColorPanel() {
  renderColorChipGrid($('colorIncludeGrid'), 'include');
  renderColorChipGrid($('colorExcludeGrid'), 'exclude');
  document.querySelectorAll('input[name="colorMode"]').forEach((r) => {
    r.checked = r.value === colorDraft.mode;
  });
}

function openColorPanel() {
  colorDraft = {
    include: [...state.colorCombo.include],
    exclude: [...state.colorCombo.exclude],
    mode: state.colorCombo.mode
  };
  if (!colorDraft.include.length && state.colorFilter) colorDraft.include = [state.colorFilter];
  renderColorPanel();
  openModal('colorPanel');
}

if ($('btnColorCombo')) $('btnColorCombo').addEventListener('click', openColorPanel);
if ($('colorPanel')) {
  $('colorPanel').addEventListener('click', (e) => {
    const chip = e.target.closest('.color-chip');
    if (!chip) return;
    const color = chip.dataset.color;
    const kind = chip.dataset.kind;
    const arr = colorDraft[kind];
    const idx = arr.indexOf(color);
    if (idx >= 0) arr.splice(idx, 1);
    else arr.push(color);
    // 同一颜色不能同时包含与排除
    const other = kind === 'include' ? colorDraft.exclude : colorDraft.include;
    const oi = other.indexOf(color);
    if (oi >= 0) other.splice(oi, 1);
    renderColorPanel();
  });
}
document.querySelectorAll('input[name="colorMode"]').forEach((r) => {
  r.addEventListener('change', () => { if (r.checked) colorDraft.mode = r.value; });
});
if ($('btnColorClear')) {
  $('btnColorClear').addEventListener('click', () => {
    colorDraft = { include: [], exclude: [], mode: 'any' };
    renderColorPanel();
  });
}
if ($('btnColorApply')) {
  $('btnColorApply').addEventListener('click', () => {
    state.colorCombo = {
      include: [...colorDraft.include],
      exclude: [...colorDraft.exclude],
      mode: colorDraft.mode
    };
    if (hasColorCombo()) {
      state.colorFilter = '';
      if ($('colorFilter')) $('colorFilter').value = '';
    }
    closeModal('colorPanel');
    updateFilterControls();
    renderCatChips();
    applyFilters();
    window.scrollTo(0, 0);
  });
}

/** 分批向服务端请求主色；完成后重新应用筛选。失败项标记为已尝试，避免反复请求。 */
async function ensureColors(rows) {
  if (state.colorAnalyzing) return;
  const pending = rows.filter((r) => {
    if (r.category === 'emoticon') return false; // 表情包不参与颜色分类
    const key = colorKeyOf(r);
    return !state.colorMap.has(key) && !state.colorTried.has(key);
  });
  if (!pending.length) return;

  state.colorAnalyzing = true;
  state.colorDone = 0;
  state.colorTotal = pending.length;
  const CHUNK = 200;
  try {
    for (let i = 0; i < pending.length; i += CHUNK) {
      const chunk = pending.slice(i, i + CHUNK);
      let res;
      try {
        res = await api('/api/colors', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rels: chunk.map((r) => r.rel) }),
          timeoutMs: 120000
        });
      } catch (e) {
        for (const r of chunk) state.colorTried.add(colorKeyOf(r));
        throw e;
      }
      const colors = res.colors || {};
      const buckets = res.buckets || {};
      const sets = res.sets || {};
      for (const r of chunk) {
        const key = colorKeyOf(r);
        if (colors[r.rel]) {
          const dominantBucket = buckets[r.rel] || colorBucketOf(colors[r.rel]);
          state.colorMap.set(key, colors[r.rel]);
          state.colorBuckets.set(key, dominantBucket);
          const list = Array.isArray(sets[r.rel]) && sets[r.rel].length
            ? sets[r.rel]
            : [{ bucket: dominantBucket, color: colors[r.rel], share: 1 }];
          state.colorSets.set(key, list);
        } else {
          state.colorTried.add(key);
        }
      }
      state.colorDone += chunk.length;
      const lc = $('libCount');
      if (lc && state.colorAnalyzing) lc.textContent = `颜色分析中 ${state.colorDone}/${state.colorTotal}…`;
    }
  } catch (e) {
    toast(`颜色分析失败：${e.message}`, 'err');
  } finally {
    state.colorAnalyzing = false;
    applyFilters();
  }
}

/* ---------------- 搜索语法（支持多条件 AND、引号与排除） ----------------
 * 可用键：
 *   tag:标签  author:作者  platform:平台  source:来源/域名  dir:目录前缀  title:标题
 *   name:文件名  theme:表情包主题
 *   size:>5mb  w:>=1920  h:>=1080（支持 > >= < <= = 与 b/kb/mb/gb 单位）
 *   ratio:16:9|ratio:>1.5|ratio:<=1（宽/高，支持 a:b 与数值比较）
 *   color:红色|blue|#66ccff（按主色/多色组合的颜色系匹配，首次会分析颜色）
 *   fmt:png（格式，jpeg 视作 jpg）  cat:heng|shu|avatar|emoticon|temporary
 *   month:2026-12|2026  year:2026（文件修改时间）
 *   is:tagged|partial|untagged|no-author|no-source|no-tags|no-alt|no-platform|no-description
 * 多个条件以空格分隔（同时满足）；任意条件前加 - 表示排除；值可用双引号包裹（支持空格与冒号）；
 * 无法识别的 `键:值` 按普通关键词处理，避免误伤文件名里自带冒号的搜索。 */

/** 把搜索框文本按空格切分为 token，同时保留双引号内的空格（支持 \" 转义） */
function tokenizeSearch(input) {
  const s = String(input || '');
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    let tok = '';
    let quote = false;
    while (i < s.length) {
      const ch = s[i];
      if (quote) {
        if (ch === '\\' && i + 1 < s.length) { tok += s[i + 1]; i += 2; continue; }
        if (ch === '"') { quote = false; i++; continue; }
        tok += ch; i++;
      } else {
        if (ch === '"') { quote = true; i++; continue; }
        if (/\s/.test(ch)) break;
        tok += ch; i++;
      }
    }
    if (tok) tokens.push(tok);
  }
  return tokens;
}

/** 语法键集合：只有这些前缀会被当成条件，其余冒号内容按普通关键词搜索 */
const SEARCH_SYNTAX_KEYS = new Set([
  'tag', 'author', 'platform', 'source', 'dir', 'title', 'name', 'theme',
  'size', 'w', 'width', 'h', 'height', 'ratio', 'month', 'year',
  'color', 'fmt', 'format', 'ext', 'cat', 'category', 'is'
]);

/** 解析单个 token：{ negate, key, value }；命中语法键才有 key */
function parseSearchToken(raw) {
  let text = String(raw || '');
  let negate = false;
  if (text.startsWith('-') && text.length > 1) {
    negate = true;
    text = text.slice(1);
  }
  const m = /^([a-zA-Z]+):(.*)$/.exec(text);
  if (m) {
    const key = m[1].toLowerCase();
    if (SEARCH_SYNTAX_KEYS.has(key)) {
      return { negate, key, value: m[2].trim() };
    }
  }
  return { negate, key: '', value: text };
}

/** 数值表达式比较（如 `>5mb`、`>=1920`、`=3`）；无单位时直接按数值比较 */
function compareNumericExpr(actual, expr) {
  const m = /^(>=|<=|>|<|=)?\s*([\d.]+)\s*(b|kb|mb|gb)?$/i.exec(String(expr || '').trim());
  if (!m) return false;
  let n = parseFloat(m[2]);
  if (!Number.isFinite(n)) return false;
  const unit = (m[3] || '').toLowerCase();
  const mult = { b: 1, kb: 1024, mb: 1048576, gb: 1073741824 }[unit] || 1;
  n *= mult;
  const v = Number(actual) || 0;
  switch (m[1] || '>=') {
    case '>': return v > n;
    case '>=': return v >= n;
    case '<': return v < n;
    case '<=': return v <= n;
    case '=': return v === n;
    default: return v >= n;
  }
}

/**
 * 宽高比表达式比较：`16:9` / `16/9`（无运算符时容差 2%）、`>1.5`、`<=1`。
 * 按 宽/高 计算，竖图比例小于 1（如 9:16 → 0.5625）。
 */
function compareRatioExpr(row, expr) {
  const w = Number(row.w) || 0;
  const h = Number(row.h) || 0;
  if (!w || !h) return false;
  const actual = w / h;
  const s = String(expr || '').trim().toLowerCase();
  const cmp = (v, target, op) => {
    switch (op || '=') {
      case '>': return v > target;
      case '>=': return v >= target;
      case '<': return v < target;
      case '<=': return v <= target;
      default: return Math.abs(v - target) <= target * 0.02;
    }
  };
  let m = /^(>=|<=|>|<|=)?\s*(\d+(?:\.\d+)?)\s*(?::|\/)\s*(\d+(?:\.\d+)?)$/.exec(s);
  if (m) {
    const a = parseFloat(m[2]);
    const b = parseFloat(m[3]);
    if (!a || !b) return false;
    return cmp(actual, a / b, m[1] || '');
  }
  m = /^(>=|<=|>|<|=)?\s*(\d+(?:\.\d+)?)$/.exec(s);
  if (!m) return false;
  const target = parseFloat(m[2]);
  if (!Number.isFinite(target) || target <= 0) return false;
  return cmp(actual, target, m[1] || '');
}

/** 关键词里是否包含 color: 条件（用于触发懒分析颜色） */
function keywordColorTokens(keyword) {
  if (!keyword) return [];
  return tokenizeSearch(keyword)
    .map(parseSearchToken)
    .filter((t) => t.key === 'color' && t.value);
}

const COLOR_LABEL_TO_BUCKET = {
  红色: 'red', 红: 'red', 橙色: 'orange', 橙: 'orange', 黄色: 'yellow', 黄: 'yellow',
  绿色: 'green', 绿: 'green', 青色: 'cyan', 青: 'cyan', 蓝色: 'blue', 蓝: 'blue',
  紫色: 'purple', 紫: 'purple', 粉色: 'pink', 粉: 'pink', 红色系: 'red',
  黑白灰: 'mono', 灰色: 'mono', 黑白: 'mono', 灰度: 'mono'
};

/** 从来源链接/来源说明中提取来源域名（去掉 www.），无法识别时返回空串 */
function sourceHostOf(row) {
  for (const raw of [row.sourceUrl, row.source]) {
    if (!raw) continue;
    const text = String(raw).trim();
    try {
      const u = new URL(text);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        return u.hostname.toLowerCase().replace(/^www\./, '');
      }
    } catch (e) { /* 不是完整 URL，继续尝试从文本里匹配域名 */ }
    const m = /(?:^|[/\s])((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/\s:?#]|$)/i.exec(text);
    if (m) return m[1].toLowerCase().replace(/^www\./, '');
  }
  return '';
}

/** 判断单条图片记录是否命中一个已解析的搜索条件 */
function rowMatchesSearchToken(r, parsed) {
  const { negate, key, value } = parsed;
  const val = String(value || '').toLowerCase();
  // 语法键但值为空：视为无效条件直接忽略，避免 `-tag:` 意外匹配全部
  if (key && !val) return true;
  const rowTags = Array.isArray(state.tags[r.rel])
    ? state.tags[r.rel]
    : (Array.isArray(r.tags) ? r.tags : []);
  const alt = String(state.alts[r.rel] || r.alt || '').toLowerCase();
  let hit = false;

  if (!key) {
    const credit = [r.author, r.source, r.platform, r.license, r.title, r.description, r.note, r.originalName, r.sourceUrl]
      .filter(Boolean).join(' ').toLowerCase();
    hit = String(r.rel || '').toLowerCase().includes(val) ||
      String(r.name || '').toLowerCase().includes(val) ||
      alt.includes(val) || credit.includes(val) ||
      rowTags.some((t) => String(t).toLowerCase().includes(val));
  } else if (key === 'tag') {
    hit = rowTags.some((t) => String(t).toLowerCase().includes(val));
  } else if (key === 'author') {
    hit = String(r.author || '').toLowerCase().includes(val);
  } else if (key === 'platform') {
    hit = String(r.platform || '').toLowerCase().includes(val);
  } else if (key === 'source') {
    const hay = `${r.source || ''} ${r.sourceUrl || ''} ${sourceHostOf(r)}`.toLowerCase();
    hit = hay.includes(val);
  } else if (key === 'title') {
    hit = String(r.title || '').toLowerCase().includes(val);
  } else if (key === 'dir') {
    const dir = String(value || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
    const rel = String(r.rel || '').toLowerCase();
    hit = !!dir && (rel.startsWith(`${dir}/`) || rel === dir);
  } else if (key === 'size') {
    hit = compareNumericExpr(r.size, value);
  } else if (key === 'w' || key === 'width') {
    hit = compareNumericExpr(r.w, value);
  } else if (key === 'h' || key === 'height') {
    hit = compareNumericExpr(r.h, value);
  } else if (key === 'name') {
    hit = String(r.name || '').toLowerCase().includes(val);
  } else if (key === 'theme') {
    const em = (state.cfg && state.cfg.classify && state.cfg.classify.emoticonDir) || 'emoticon';
    const rel = String(r.rel || '');
    if (rel.startsWith(`${em}/`)) {
      const rest = rel.slice(em.length + 1);
      const slash = rest.indexOf('/');
      const theme = slash >= 0 ? rest.slice(0, slash) : '';
      hit = theme.toLowerCase().includes(val);
    } else {
      hit = false;
    }
  } else if (key === 'ratio') {
    hit = compareRatioExpr(r, value);
  } else if (key === 'month') {
    const mk = monthKeyOf(r.mtime);
    hit = mk === val || (/^\d{4}$/.test(val) && mk.startsWith(`${val}-`));
  } else if (key === 'year') {
    hit = monthKeyOf(r.mtime).slice(0, 4) === val;
  } else if (key === 'color') {
    if (r.category === 'emoticon') {
      hit = false; // 表情包不参与颜色分类
    } else {
      const ckey = colorKeyOf(r);
      const buckets = colorBucketsOfRow(r);
      if (!buckets.length && !state.colorMap.has(ckey)) {
        // 颜色尚未分析：先视为命中，applyFilters 会触发 ensureColors，完成后再收窄结果
        hit = !state.colorTried.has(ckey);
      } else {
        const requested = COLOR_LABEL_TO_BUCKET[val] || (COLOR_LABELS[val] ? val : '');
        if (requested) {
          hit = buckets.includes(requested);
        } else if (/^#?[0-9a-f]{6}$/i.test(val)) {
          const hex = val.startsWith('#') ? val : `#${val}`;
          hit = buckets.includes(colorBucketOf(hex));
        } else {
          hit = false;
        }
      }
    }
  } else if (key === 'fmt' || key === 'format' || key === 'ext') {
    const normalize = (x) => (String(x || '').toLowerCase() === 'jpeg' ? 'jpg' : String(x || '').toLowerCase());
    hit = normalize(val) === normalize(r.format);
  } else if (key === 'cat' || key === 'category') {
    hit = String(r.category || '').toLowerCase() === val ||
      String(CAT_NAMES[r.category] || '').toLowerCase() === val;
  } else if (key === 'is') {
    if (val === 'tagged') hit = r.status === 'tagged';
    else if (val === 'partial') hit = r.status === 'partial';
    else if (val === 'untagged') hit = !r.status || r.status === 'empty';
    else if (val === 'no-author') hit = !r.author;
    else if (val === 'no-source') hit = !(r.source || r.sourceUrl);
    else if (val === 'no-tags') hit = !rowTags.length;
    else if (val === 'no-alt') hit = !(state.alts[r.rel] || r.alt);
    else if (val === 'no-platform') hit = !r.platform;
    else if (val === 'no-description') hit = !r.description;
    else hit = false;
  }
  return negate ? !hit : hit;
}

/** 判断单条图片记录是否命中整段搜索词（多个 token 同时满足） */
function rowMatchesSearch(r, keyword) {
  const tokens = tokenizeSearch(keyword);
  if (!tokens.length) return true;
  return tokens.every((tok) => rowMatchesSearchToken(r, parseSearchToken(tok)));
}

/**
 * 单张图是否命中筛选条件。
 * opts.filter：使用给定筛选对象（如筛选方案/智能集合）代替当前 state，
 * 供集合面板统计命中数量；opts.ignoreMonth 供时间线统计时忽略月份条件。
 */
function rowMatchesFilters(r, opts = {}) {
  const f = opts.filter || state;
  const d = f.dir;
  if (d === '__other__') { if (r.category !== '其他') return false; }
  else if (d && !(r.rel === d || r.rel.startsWith(d + '/'))) return false;
  if (f.format && f.format !== 'all' && r.format !== f.format) return false;
  const rowTags = Array.isArray(state.tags[r.rel]) ? state.tags[r.rel] : [];
  if (f.tagFilter && !rowTags.includes(f.tagFilter)) return false;
  if (f.metaFilter === 'tagged' && r.status !== 'tagged') return false;
  if (f.metaFilter === 'partial' && r.status !== 'partial') return false;
  if (f.metaFilter === 'untagged' && r.status && r.status !== 'empty') return false;
  // 搜索框支持多条件语法（tag:/author:/size:/ratio:/color:/is: 等），空搜索词视为全部命中
  if (f.keyword && !rowMatchesSearch(r, f.keyword)) return false;
  if (f.minSize && !(r.size >= f.minSize)) return false;
  if (f.minWidth && !((r.w || 0) >= f.minWidth)) return false;
  if (!opts.ignoreMonth && f.month && monthKeyOf(r.mtime) !== f.month) return false;
  return true;
}

/** 本地过滤 + 排序 */
function applyFilters() {
  let rows = state.libAll.filter((r) => rowMatchesFilters(r));

  if (colorQueryActive()) {
    const pending = rows.filter((r) => {
      if (r.category === 'emoticon') return false; // 表情包不参与颜色分类
      const key = colorKeyOf(r);
      return !state.colorMap.has(key) && !state.colorTried.has(key);
    });
    if (pending.length && !state.colorAnalyzing) ensureColors(pending);
    // 分析期间先展示完整结果并显示进度，算完再收窄，避免页面空白/闪烁
    if (!state.colorAnalyzing) {
      rows = rows.filter((r) => rowMatchesColor(r));
    }
  }

  // 搜索语法里的 color: 条件：同样按需触发颜色分析，完成后再收窄结果
  if (keywordColorTokens(state.keyword).length) {
    const pending = rows.filter((r) => {
      if (r.category === 'emoticon') return false;
      const key = colorKeyOf(r);
      return !state.colorMap.has(key) && !(state.colorSets.get(key) || []).length &&
        !state.colorTried.has(key);
    });
    if (pending.length && !state.colorAnalyzing) ensureColors(pending);
  }

  const CAT_ORDER = { heng: 0, shu: 1, avatar: 2, emoticon: 3, temporary: 4, '其他': 5 };
  const numOf = (name) => { const m = String(name).match(/\d+/); return m ? Number(m[0]) : NaN; };
  const isTime = state.sort.startsWith('time');

  if (state.sort === 'sizeDesc') {
    rows.sort((a, b) => (b.size || 0) - (a.size || 0));
  } else {
    rows.sort((a, b) => {
      if (isTime) return a.mtime - b.mtime;
      const ca = CAT_ORDER[a.category] ?? 99, cb = CAT_ORDER[b.category] ?? 99;
      if (ca !== cb) return ca - cb;
      // 先按目录/主题分组，避免不同主题的 001 交错在一起
      const da = dirOf(a.rel), db = dirOf(b.rel);
      if (da !== db) return da.localeCompare(db);
      const na = numOf(a.name), nb = numOf(b.name);
      const va = Number.isNaN(na) ? Infinity : na;
      const vb = Number.isNaN(nb) ? Infinity : nb;
      if (va !== vb) return va - vb;
      return String(a.name).localeCompare(String(b.name));
    });
  }
  if (state.sort.endsWith('Desc') && state.sort !== 'sizeDesc') rows.reverse();

  state.lib = rows;
  // 只保留仍在当前结果中的选中项：排序不丢选区，筛选只丢弃不可见项
  const visible = new Set(rows.map((r) => r.rel));
  state.selected = new Set([...state.selected].filter((rel) => visible.has(rel)));
  if (state.lastClicked && !visible.has(state.lastClicked)) state.lastClicked = null;
  state.pageLimit = PAGE_SIZE;
  updateFilterControls();
  renderGrid();
  // 筛选/排序变了就同步到 URL（replaceState，不产生多余历史记录），刷新后可原样恢复
  syncUrlState('replace');
}

/** 卡片副标题：分类目录已由 meta 显示，只保留表情包主题等额外信息 */
function cellSubLabel(dir) {
  const c = (state.cfg && state.cfg.classify) || {};
  const wp = c.wallpaperDir || 'wallpapers&illustration';
  const em = c.emoticonDir || 'emoticon';
  if (!dir || (state.dir && dir === state.dir)) return '';
  if (dir === `${wp}/heng` || dir === `${wp}/shu` || dir === `${wp}/avatar`) return '';
  if (dir === `${wp}/temporary` || dir === c.temporaryDir) return '';
  if (dir.startsWith(`${em}/`)) return `主题 · ${dir.slice(em.length + 1)}`;
  return dir.replace(`${wp}/`, '');
}

function cellHtml(row) {
  const sel = state.selected.has(row.rel);
  const dir = dirOf(row.rel);
  const pathLabel = cellSubLabel(dir);
  const dim = row.w && row.h ? `${row.w}×${row.h}` : '';
  // 表情包不参与颜色分类，不显示主色点；其他图片可显示多个颜色系
  let colorSet = row.category === 'emoticon' ? [] : (state.colorSets.get(colorKeyOf(row)) || []);
  if (!colorSet.length && row.category !== 'emoticon') {
    const c = state.colorMap.get(colorKeyOf(row)) || '';
    if (c) {
      const bucket = state.colorBuckets.get(colorKeyOf(row)) || colorBucketOf(c);
      colorSet = [{ bucket, color: c }];
    }
  }
  const colorDots = colorSet.slice(0, 3).map((s, i) => {
    const label = COLOR_LABELS[s.bucket] || s.bucket;
    const pct = s.share != null ? ` ${Math.round(Number(s.share) * 100)}%` : '';
    const title = `${i === 0 ? '主色' : '辅色'} ${s.color} · ${label}${pct}`;
    return `<span class="cell-color${i === 0 ? '' : ' secondary'}" title="${escapeHtml(title)}" style="background:${escapeHtml(s.color)}"></span>`;
  }).join('');
  const colorDotsHtml = colorDots ? `<span class="cell-colors">${colorDots}</span>` : '';
  const altText = state.alts[row.rel] || row.name;
  const label = `${row.name}，${CAT_NAMES[row.category] || row.category}，${sel ? '已选择' : '未选择'}。回车预览，空格选择`;
  return `<div class="cell${sel ? ' selected' : ''}" data-rel="${escapeHtml(row.rel)}" data-name="${escapeHtml(row.name)}"
      role="option" aria-selected="${sel ? 'true' : 'false'}" tabindex="0" draggable="true" aria-label="${escapeHtml(label)}">
    <button class="cell-check${sel ? ' checked' : ''}" type="button" data-check="1" tabindex="-1" aria-hidden="true"
      aria-label="${sel ? '取消选择' : '选择'} ${escapeHtml(row.name)}">${icon('check')}</button>
    <button class="cell-open" type="button" data-preview="1" tabindex="-1" aria-hidden="true" title="预览大图">${icon('expand')}</button>
    <button class="cell-more" type="button" data-more="1" tabindex="-1" aria-hidden="true" title="更多操作">${icon('more')}</button>
    <img class="cell-img" loading="lazy" decoding="async" alt="${escapeHtml(altText)}"
      src="/api/thumb?p=${encodeURIComponent(row.rel)}&w=360&v=${Math.round(row.mtime || 0)}" />
    <div class="cell-info">
      <div class="cell-name" title="${escapeHtml(row.rel)}">${escapeHtml(row.name)}</div>
      <div class="cell-path" title="${escapeHtml(dir)}">${escapeHtml(pathLabel)}</div>
      <div class="cell-meta">${colorDotsHtml}<span>${escapeHtml(CAT_NAMES[row.category] || row.category)}</span><span>${dim} · ${fmtSize(row.size)}</span></div>
    </div>
  </div>`;
}

/** 分组标题旁的计数文案：显示数量少于总数时提示还能继续加载 */
function groupCountText(shownCount, allCount) {
  return shownCount < allCount
    ? `${shownCount}/${allCount} 张（继续加载显示更多）`
    : `${shownCount} 张`;
}

/**
 * 渲染图库网格
 * @param {{append?: boolean}} opts append=true 仅用于「加载更多」：
 *   只把新增的卡片追加到现有 DOM 末尾，不重写已经渲染好的卡片。
 *   旧实现每点一次「加载更多」就整块 innerHTML 重建，已加载的几百张卡片会被销毁再重建
 *   （图片重新解码、滚动位置抖动），图库越大越明显。
 */
function renderGrid(opts = {}) {
  const grid = $('libGrid');
  grid.classList.toggle('contain', state.viewMode === 'contain');
  const grouped = state.grouped && !state.dir;
  const total = state.lib.length;
  let shown = 0;

  // 分组模式下先把列表按分类切开：两种渲染路径（增量/全量）都要用到
  const groups = new Map();
  if (total && grouped) {
    for (const r of state.lib) {
      const k = groupKeyOf(r);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
  }
  // 每组应显示的条数：pageLimit 均分给所有分组，保证首屏能看到所有分类，又不会一次插入上千张
  const perGroup = grouped
    ? (state.pageLimit >= total ? Infinity : Math.max(1, Math.ceil(state.pageLimit / Math.max(1, groups.size))))
    : Infinity;

  // 增量追加的前提：列表对象没变（state.lib 引用相同）、分组/视图模式没变、总数一致、
  // pageLimit 确实变大，并且网格里确实已有卡片。任一条件不满足（筛选、排序、切目录、
  // 搜索、刷新列表）都退回全量重建，保证显示结果始终和 state.lib 一致。
  const prev = state.gridRendered;
  const canAppend = !!opts.append && !!prev
    && prev.libRef === state.lib
    && prev.grouped === grouped
    && prev.viewMode === state.viewMode
    && prev.total === total
    && state.pageLimit > prev.pageLimit
    && grid.childElementCount > 0;

  if (canAppend) {
    // —— 增量路径：只拼新增部分，已有 DOM 原样保留 ——
    if (grouped) {
      const sections = [...grid.querySelectorAll(':scope > .grid-group')];
      let idx = 0;
      for (const [k, all] of groups) {
        const sec = sections[idx++];
        if (!sec) break;
        const inner = sec.querySelector('.grid-inner');
        if (!inner) continue;
        const oldCount = prev.groupCounts.get(k) || 0;
        const newCount = Math.min(perGroup, all.length);
        if (newCount > oldCount) {
          inner.insertAdjacentHTML('beforeend', all.slice(oldCount, newCount).map(cellHtml).join(''));
        }
        // 顺便刷新该分组标题里的数量文案
        const cnt = sec.querySelector('.grid-group-head .muted');
        if (cnt) cnt.textContent = groupCountText(newCount, all.length);
        shown += newCount;
      }
    } else {
      const inner = grid.querySelector('.grid-inner');
      const rows = state.lib.slice(prev.shown, Math.min(prev.shown + (state.pageLimit - prev.pageLimit), total));
      if (inner && rows.length) inner.insertAdjacentHTML('beforeend', rows.map(cellHtml).join(''));
      shown = Math.min(prev.shown + rows.length, total);
    }
  } else {
    // —— 全量路径：列表/筛选/模式变化时走这里 ——
    let html = '';
    if (total && grouped) {
      for (const [k, all] of groups) {
        const items = all.slice(0, perGroup);
        shown += items.length;
        html += `<section class="grid-group" role="group" aria-label="${escapeHtml(groupLabelOf(k))}">
        <div class="grid-group-head"><span>${escapeHtml(groupLabelOf(k))}</span><span class="muted">${groupCountText(items.length, all.length)}</span></div>
        <div class="grid-inner" role="presentation">${items.map(cellHtml).join('')}</div>
      </section>`;
      }
    } else if (total) {
      const rows = state.lib.slice(0, state.pageLimit);
      shown = rows.length;
      html = `<div class="grid-inner" role="presentation">${rows.map(cellHtml).join('')}</div>`;
    }
    grid.innerHTML = html;
  }

  state.gridShown = shown;
  // 记录本次渲染状态，供下一次「加载更多」判断能否增量
  const groupCounts = new Map();
  if (grouped) for (const [k, all] of groups) groupCounts.set(k, Math.min(perGroup, all.length));
  state.gridRendered = { libRef: state.lib, grouped, viewMode: state.viewMode, total, pageLimit: state.pageLimit, shown, groupCounts };

  const colorNote = state.colorAnalyzing ? ` · 颜色分析中 ${state.colorDone}/${state.colorTotal}` : '';
  $('libCount').textContent = `${total} 张${total > shown ? `（已显示 ${shown}）` : ''}${colorNote}`;
  const allHint = `全选当前筛选结果，共 ${total} 张${total > shown ? `（当前显示 ${shown} 张）` : ''}`;
  $('btnSelectAllTop').title = allHint;
  $('btnSelAll').title = allHint;
  $('libEmpty').hidden = total > 0;
  $('libMore').hidden = shown >= total;
  if (shown < total) $('btnLoadMore').textContent = `加载更多（剩余 ${total - shown} 张）`;

  if (!total) {
    grid.innerHTML = '';
    state.gridRendered = null;
    updateBulkbar();
    return;
  }
  updateBulkbar();
}

function updateBulkbar() {
  $('bulkbar').hidden = state.selected.size === 0;
  $('selCount').textContent = state.selected.size;
}

function syncGridSelection() {
  document.querySelectorAll('#libGrid .cell').forEach((cell) => {
    const rel = cell.dataset.rel;
    const sel = state.selected.has(rel);
    cell.classList.toggle('selected', sel);
    cell.setAttribute('aria-selected', sel ? 'true' : 'false');
    cell.setAttribute('aria-label',
      `${cell.dataset.name || rel}，${sel ? '已选择' : '未选择'}。回车预览，空格选择`);
    const check = cell.querySelector('.cell-check');
    if (check) {
      check.classList.toggle('checked', sel);
      check.setAttribute('aria-label', `${sel ? '取消选择' : '选择'} ${cell.dataset.name || rel}`);
    }
  });
}

function toggleSelect(rel, opts = {}) {
  if (opts.shift && state.lastClicked) {
    const rels = state.lib.map((r) => r.rel);
    const a = rels.indexOf(state.lastClicked);
    const b = rels.indexOf(rel);
    if (a >= 0 && b >= 0) {
      const [start, end] = a < b ? [a, b] : [b, a];
      for (let i = start; i <= end; i++) state.selected.add(rels[i]);
    } else if (state.selected.has(rel)) {
      state.selected.delete(rel);
    } else {
      state.selected.add(rel);
    }
  } else if (state.selected.has(rel)) {
    state.selected.delete(rel);
  } else {
    state.selected.add(rel);
  }
  state.lastClicked = rel;
  syncGridSelection();
  updateBulkbar();
}

function visibleCellCount() {
  if (state.grouped && !state.dir) return Number(state.gridShown) || 0;
  return Math.min(state.pageLimit, state.lib.length);
}

function selectAllVisible() {
  let added = 0;
  state.lib.forEach((r) => {
    if (!state.selected.has(r.rel)) { state.selected.add(r.rel); added += 1; }
  });
  syncGridSelection();
  updateBulkbar();
  if (added) {
    const total = state.lib.length;
    const hidden = total - visibleCellCount();
    toast(`已选择 ${total} 张${hidden > 0 ? `（含 ${hidden} 张未显示）` : ''}`, 'ok');
  }
}

function clearSelection() {
  state.selected.clear();
  state.lastClicked = null;
  syncGridSelection();
  updateBulkbar();
}

function selRels() { return [...state.selected]; }

// 网格事件委托：勾选按钮 = 多选；其余点击 = 预览；Ctrl/Shift 点击 = 多选
$('libGrid').addEventListener('click', (e) => {
  const cell = e.target.closest('.cell');
  if (!cell) return;
  const rel = cell.dataset.rel;
  if (e.target.closest('[data-more]')) {
    e.stopPropagation();
    openCellMenu(rel, cell);
    return;
  }
  if (e.target.closest('[data-check]')) {
    e.stopPropagation();
    toggleSelect(rel, { shift: e.shiftKey });
    return;
  }
  if (e.target.closest('[data-preview]')) {
    openLightbox(rel);
    return;
  }
  if (e.ctrlKey || e.metaKey || e.shiftKey) {
    e.preventDefault();
    toggleSelect(rel, { shift: e.shiftKey });
    return;
  }
  openLightbox(rel);
});

/* ---------- 网格拖拽：拖到目录树行 = 移动分类 ---------- */
$('libGrid').addEventListener('dragstart', (e) => {
  const cell = e.target.closest('.cell');
  if (!cell || !e.dataTransfer) return;
  const rel = cell.dataset.rel;
  // 拖动已选中项则带上整个选区，否则只拖当前卡片
  const rels = state.selected.has(rel) ? selRels() : [rel];
  state.dragRels = rels;
  e.dataTransfer.setData('text/lti-images', JSON.stringify(rels));
  e.dataTransfer.effectAllowed = 'move';
});
$('libGrid').addEventListener('dragend', () => {
  state.dragRels = null;
  document.querySelectorAll('.tree-row.drop-target').forEach((r) => r.classList.remove('drop-target'));
});

/** 把一组图片移动到目标目录（拖拽放下与移动弹窗共用确认文案风格） */
async function moveByDrop(rels, node) {
  const dirKey = node.path;
  if (!dirKey || !rels.length) return;
  const cd = state.cfg.classify;
  let category, theme = '';
  if (dirKey === cd.emoticonDir) { category = 'emoticon'; theme = '默认'; }
  else if (dirKey.startsWith(cd.emoticonDir + '/')) { category = 'emoticon'; theme = dirKey.slice(cd.emoticonDir.length + 1); }
  else if (dirKey === cd.temporaryDir) category = 'temporary';
  else if (dirKey.startsWith(cd.wallpaperDir + '/')) category = dirKey.slice(cd.wallpaperDir.length + 1);
  else return toast('该目录不支持移动（请拖到具体分类或表情包主题）', 'warn');

  const target = category === 'emoticon' ? `emoticon/${theme}` : dirKey;
  const ok = await confirmDialog({
    title: '移动分类',
    message: `把 ${rels.length} 张图片移动到「${target}」？`,
    detail: '目标目录内按最大编号续排；移动后旧链接会失效。',
    okText: '移动'
  });
  if (!ok) return;
  try {
    const { results, movedCount } = await api('/api/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: rels, category, theme })
    });
    const fails = results.filter((r) => !r.ok || r.error);
    if (fails.length) {
      showResult('移动分类结果', results.map((r) => r.error || !r.ok
        ? { status: 'fail', title: r.rel, note: r.error || '移动失败，批次已回滚' }
        : { status: 'ok', title: r.rel, note: `→ ${r.newRel}` }));
    } else {
      const undoPairs = results.filter((r) => r.ok && r.newRel)
        .map((r) => ({ from: r.newRel, to: r.rel }));
      toast(`已移动 ${movedCount} 张到「${target}」`, 'ok',
        undoPairs.length ? { action: { label: '撤销移动', onClick: () => undoRenamePairs(undoPairs, '移动') }, duration: 12000 } : {});
    }
    for (const rel of rels) state.selected.delete(rel);
    updateBulkbar();
    refreshLibrary();
    refreshGitStatus();
  } catch (e) { toast(e.message, 'err'); }
}

// 网格键盘：方向键移动、空格选择、回车预览、Delete 删除
$('libGrid').addEventListener('keydown', (e) => {
  const cell = e.target.closest('.cell');
  if (!cell) return;
  const cells = [...$('libGrid').querySelectorAll('.cell')];
  const idx = cells.indexOf(cell);
  const rel = cell.dataset.rel;

  if (e.key === ' ' || e.key === 'Spacebar') {
    e.preventDefault();
    toggleSelect(rel, { shift: e.shiftKey });
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    openLightbox(rel);
    return;
  }
  if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    trashPaths(state.selected.size ? selRels() : [rel]);
    return;
  }
  if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
    e.preventDefault();
    openCellMenu(rel, cell);
    return;
  }
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
  e.preventDefault();
  let next = idx;
  if (e.key === 'ArrowLeft') next = idx - 1;
  else if (e.key === 'ArrowRight') next = idx + 1;
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = cells.length - 1;
  else {
    const inner = cell.closest('.grid-inner');
    const cols = inner
      ? getComputedStyle(inner).gridTemplateColumns.split(' ').filter(Boolean).length
      : 1;
    next = idx + (e.key === 'ArrowUp' ? -cols : cols);
  }
  const target = cells[Math.max(0, Math.min(cells.length - 1, next))];
  if (target) target.focus();
});

// 工具栏事件
$('fmtFilter').addEventListener('change', () => { state.format = $('fmtFilter').value; applyFilters(); window.scrollTo(0, 0); });
$('sizeFilter').addEventListener('change', () => { state.minSize = Number($('sizeFilter').value) || 0; applyFilters(); window.scrollTo(0, 0); });
$('widthFilter').addEventListener('change', () => { state.minWidth = Number($('widthFilter').value) || 0; applyFilters(); window.scrollTo(0, 0); });
if ($('colorFilter')) {
  $('colorFilter').addEventListener('change', () => {
    state.colorFilter = $('colorFilter').value;
    // 单选颜色时清掉多色组合，避免两套条件互相干扰
    if (state.colorFilter) state.colorCombo = { include: [], exclude: [], mode: 'any' };
    // 重新选择颜色时允许重试上次分析失败的文件
    if (state.colorFilter) state.colorTried.clear();
    updateFilterControls();
    renderCatChips();
    applyFilters();
    window.scrollTo(0, 0);
  });
}
if ($('metaFilter')) {
  $('metaFilter').addEventListener('change', () => {
    state.metaFilter = $('metaFilter').value;
    applyFilters();
    window.scrollTo(0, 0);
  });
}
$('sortSel').addEventListener('change', () => { state.sort = $('sortSel').value; applyFilters(); window.scrollTo(0, 0); });
$('searchBox').addEventListener('input', debounce(() => {
  state.keyword = $('searchBox').value.trim();
  applyFilters();
  window.scrollTo(0, 0);
}));
$('btnClearFilters').addEventListener('click', clearFilters);
$('btnEmptyClear').addEventListener('click', clearFilters);
$('btnLibRetry').addEventListener('click', () => refreshLibrary());

/* 图片库工具栏分组菜单：同一时间只开一个，点击菜单项或空白处自动收起 */
const toolbarMenus = [...document.querySelectorAll('details.toolbar-menu')];
function closeToolbarMenus(except) {
  for (const menu of toolbarMenus) {
    if (menu !== except && menu.open) menu.open = false;
  }
}
for (const menu of toolbarMenus) {
  menu.addEventListener('toggle', () => {
    if (menu.open) closeToolbarMenus(menu);
  });
  const pop = menu.querySelector('.menu-pop');
  if (pop) {
    pop.addEventListener('click', (e) => {
      if (e.target.closest('button, a')) menu.open = false;
    });
  }
}
document.addEventListener('click', (e) => {
  if (!e.target.closest('details.toolbar-menu')) closeToolbarMenus();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeToolbarMenus();
});

$('btnViewMode').addEventListener('click', () => {
  state.viewMode = state.viewMode === 'cover' ? 'contain' : 'cover';
  writeStorage('lti.viewMode', state.viewMode);
  renderGrid();
  updateFilterControls();
});
$('btnGroup').addEventListener('click', () => {
  state.grouped = !state.grouped;
  writeStorage('lti.grouped', state.grouped ? '1' : '0');
  renderGrid();
  updateFilterControls();
});
$('btnLoadMore').addEventListener('click', () => {
  state.pageLimit += PAGE_SIZE;
  // append=true：只把新增的卡片追加到已有网格末尾，避免整块重建带来的闪烁与重复解码
  renderGrid({ append: true });
});
$('btnTreeToggle').addEventListener('click', () => {
  const dirs = allDirPaths();
  const allCollapsed = dirs.length > 0 && dirs.every((d) => state.collapsed.has(d));
  if (allCollapsed) state.collapsed.clear();
  else dirs.forEach((d) => state.collapsed.add(d));
  saveCollapsed();
  renderTree();
});
$('treeSearch').addEventListener('input', debounce(() => {
  state.treeKeyword = $('treeSearch').value;
  renderTree();
}));

$('btnSelAll').addEventListener('click', selectAllVisible);
$('btnSelectAllTop').addEventListener('click', selectAllVisible);
$('btnSelNone').addEventListener('click', clearSelection);

/* ================================================================
 * 5. 灯箱
 * ================================================================ */

let lbLastFocus = null;
const lbPointers = new Map();
let lbPinch = null;
let lbSwipe = null;
let lbPushedHistory = false;
let lbPreloadListener = null; // 当前等待大图 load 的预加载回调，翻页时替换，避免叠加

// 按 libAll 数组对象缓存 rel → 行 的索引：
// WeakMap 的键是数组引用，刷新列表后 state.libAll 换成了新数组，旧缓存会自动被回收失效。
const lbRowIndex = new WeakMap();

/** 灯箱当前图片的元数据：优先用 openLightbox 传入的自定义行（查重面板等），否则查图库全量列表 */
function lbRowOf(rel) {
  const rows = state.lb && state.lb.rows;
  if (rows && rows.has(rel)) return rows.get(rel);
  // 原实现每次调用都对全库做一次 find（切一张图会调用 3~4 次），图库大了会明显掉帧
  let map = lbRowIndex.get(state.libAll);
  if (!map) {
    map = new Map();
    for (const r of state.libAll) map.set(r.rel, r);
    lbRowIndex.set(state.libAll, map);
  }
  return map.get(rel) || {};
}

function previewUrl(rel, w = 1800) {
  const row = lbRowOf(rel);
  const v = row && row.mtime ? `&v=${Math.round(row.mtime)}` : '';
  return `/api/thumb?p=${encodeURIComponent(rel)}&w=${w}${v}`;
}

function rawUrl(rel) {
  return `/api/raw?p=${encodeURIComponent(rel)}`;
}

/**
 * 打开大图预览。
 * @param {string} rel 图片相对路径
 * @param {object} [opts] 可选
 * @param {Array} [opts.rows] 自定义导航与元数据列表（如当前相似组）；
 *   传入后左右切换只在本组内进行，不跟随图片库筛选列表。
 */
function openLightbox(rel, opts = {}) {
  const wasOpen = !$('lightbox').hidden;
  const customRows = Array.isArray(opts.rows) ? opts.rows : null;
  const list = customRows ? customRows.map((r) => r.rel) : state.lib.map((r) => r.rel);
  const pos = list.indexOf(rel);
  if (pos < 0) {
    // 不在当前筛选结果中（例如从统计页跳转）时，补进导航列表
    list.unshift(rel);
  }
  lbLastFocus = document.activeElement;
  state.lb = {
    list,
    pos: Math.max(0, list.indexOf(rel)),
    zoom: 1, x: 0, y: 0, actual: false, drag: null,
    rows: customRows ? new Map(customRows.map((r) => [r.rel, r])) : null
  };
  $('lbStage').classList.remove('actual');
  $('lightbox').hidden = false;
  raiseOverlay($('lightbox'));
  syncOverlayLock();
  renderLightbox();
  if (opts.fromUrl) {
    lbPushedHistory = false;
  } else if (wasOpen) {
    syncUrlState('replace');
  } else {
    syncUrlState('push');
    lbPushedHistory = true;
  }
  setTimeout(() => $('lbClose').focus(), 0);
}

function closeLightbox(fromPop = false, skipHistory = false) {
  if (!fromPop && !skipHistory && lbPushedHistory) {
    // 已经有一次后退在等 popstate 时忽略重复 Esc，避免连按两次跳过上一层历史
    if (overlayBackPending && overlayBackPending.type === 'lightbox') return;
    const pending = { type: 'lightbox' };
    overlayBackPending = pending;
    setTimeout(() => { if (overlayBackPending === pending) overlayBackPending = null; }, 1000);
    history.back(); // 用浏览器后退关闭，历史记录保持干净
    return;
  }
  if (fromPop) lbPushedHistory = false;
  $('lightbox').hidden = true;
  $('lbInfo').hidden = true;
  $('lbImg').src = '';
  $('lbStage').classList.remove('actual', 'dragging', 'zoomed', 'loading');
  if (state.lb) { state.lb.actual = false; state.lb.rows = null; }
  lbPointers.clear();
  lbPinch = null;
  lbSwipe = null;
  syncOverlayLock();
  if (!fromPop && !skipHistory) syncUrlState('replace');
  if (lbLastFocus && lbLastFocus.isConnected && lbLastFocus.focus) lbLastFocus.focus();
}

function lbStep(delta) {
  if (!state.lb.list.length) return;
  state.lb.pos = (state.lb.pos + delta + state.lb.list.length) % state.lb.list.length;
  state.lb.zoom = 1;
  state.lb.x = 0;
  state.lb.y = 0;
  state.lb.actual = false;
  $('lbStage').classList.remove('actual', 'dragging', 'zoomed', 'loading');
  renderLightbox();
  syncUrlState('replace');
}

function updateLbMeta(rel) {
  const row = lbRowOf(rel);
  $('lbMeta').textContent =
    `${state.lb.pos + 1}/${state.lb.list.length}` +
    ` · ${CAT_NAMES[row.category] || row.category || ''}` +
    `${row.w ? ` · ${row.w}×${row.h}` : ''}${row.size ? ` · ${fmtSize(row.size)}` : ''}` +
    (state.lb.actual ? ' · 1:1 原图' : '');
}

function renderLightbox() {
  const rel = state.lb.list[state.lb.pos];
  if (!rel) return;
  const row = lbRowOf(rel);
  const nextSrc = state.lb.actual ? rawUrl(rel) : previewUrl(rel);
  if ($('lbImg').getAttribute('src') !== nextSrc) $('lbImg').src = nextSrc;
  $('lbImg').alt = state.alts[rel] || row.name || rel;
  $('lbTitle').textContent = row.name || rel;
  $('lbPath').textContent = rel;
  $('lbTotal').textContent = state.lb.list.length;
  $('lbJump').max = String(state.lb.list.length);
  $('lbJump').value = String(state.lb.pos + 1);
  updateLbMeta(rel);

  applyLbTransform();
  if (!$('lbInfo').hidden) renderLbInfo(rel); // 信息面板展开时同步刷新
  scheduleLbPreload(rel);
}

/**
 * 预加载灯箱的下一张。
 * 旧实现每次渲染都立刻并发预加载前后各一张（都是 1800px），快速连按方向键就会在服务端
 * 堆积一串没人看的大图重编码任务；现在只在「当前大图加载完成」后才预加载下一张，
 * 既保留翻页不闪白的体验，又不会产生无效请求。
 */
function scheduleLbPreload(rel) {
  const lbImg = $('lbImg');
  // 清掉上一次还没触发的监听，避免连续翻页时叠加多个回调
  if (lbPreloadListener) { lbImg.removeEventListener('load', lbPreloadListener); lbPreloadListener = null; }
  const next = state.lb.list[(state.lb.pos + 1) % state.lb.list.length];
  if (!next || next === rel) return;
  const run = () => {
    // 等待期间可能又翻页或关闭了灯箱，这时放弃本次预加载
    if (state.lb.list[state.lb.pos] !== rel || $('lightbox').hidden) return;
    const img = new Image();
    img.src = previewUrl(next);
  };
  if (lbImg.complete) run();
  else { lbPreloadListener = run; lbImg.addEventListener('load', run, { once: true }); }
}

/* ---------- 灯箱信息面板 ---------- */
async function renderLbInfo(rel) {
  const row = lbRowOf(rel);
  const name = row.name || rel.split('/').pop();
  const ext = (name.split('.').pop() || '').toUpperCase();
  $('lbInfoList').innerHTML = `
    <dt>文件名</dt><dd>${escapeHtml(name)}</dd>
    <dt>路径</dt><dd>${escapeHtml(rel)}</dd>
    <dt>分类</dt><dd>${escapeHtml(CAT_NAMES[row.category] || row.category || '—')}</dd>
    <dt>分辨率</dt><dd>${row.w ? `${row.w} × ${row.h}` : '—'}</dd>
    <dt>体积</dt><dd>${row.size ? fmtSize(row.size) : '—'}</dd>
    <dt>格式</dt><dd>${escapeHtml(ext || '—')}</dd>
    <dt>修改时间</dt><dd>${row.mtime ? fmtTime(row.mtime) : '—'}</dd>`;
  try {
    const b = await api(`/api/link?p=${encodeURIComponent(rel)}&type=${state.linkType}`);
    if (state.lb.list[state.lb.pos] !== rel || $('lbInfo').hidden) return; // 翻页或已关闭，丢弃过期结果
    const entries = [['纯链接', b.url], ['Markdown', b.markdown], ['HTML', b.html], ['BBCode', b.bbcode]];
    $('lbInfoLinks').innerHTML = '';
    entries.forEach(([label, text]) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn small';
      btn.textContent = label;
      btn.addEventListener('click', async () => {
        try { await copyText(text); toast(`已复制${label}`, 'ok'); }
        catch (e) { toast(e.message, 'err'); }
      });
      $('lbInfoLinks').appendChild(btn);
    });
  } catch (e) {
    if (!$('lbInfo').hidden) $('lbInfoLinks').innerHTML = `<span class="muted">${escapeHtml(e.message)}</span>`;
  }
}

function toggleLbInfo(show) {
  const want = show != null ? !!show : $('lbInfo').hidden;
  $('lbInfo').hidden = !want;
  if (want) renderLightbox(); // 借渲染主流程顺带填充信息
}
$('lbInfoBtn').addEventListener('click', () => toggleLbInfo());
$('lbInfoClose').addEventListener('click', () => toggleLbInfo(false));

function clampLbPan() {
  const lb = state.lb;
  const stage = $('lbStage');
  const img = $('lbImg');
  const sw = stage.clientWidth || 0;
  const sh = stage.clientHeight || 0;
  const iw = img.clientWidth || 0;
  const ih = img.clientHeight || 0;
  const maxX = Math.max(0, (iw * lb.zoom - sw) / 2);
  const maxY = Math.max(0, (ih * lb.zoom - sh) / 2);
  lb.x = Math.max(-maxX, Math.min(maxX, lb.x));
  lb.y = Math.max(-maxY, Math.min(maxY, lb.y));
}

function applyLbTransform() {
  const lb = state.lb;
  if (lb.zoom <= 1) {
    lb.zoom = 1;
    if (!lb.actual) { lb.x = 0; lb.y = 0; }
  }
  clampLbPan();
  $('lbImg').style.transform = `translate(${lb.x}px, ${lb.y}px) scale(${lb.zoom})`;
  $('lbStage').classList.toggle('actual', !!lb.actual);
  $('lbStage').classList.toggle('zoomed', lb.zoom > 1);
  $('lbZoomReset').textContent = lb.zoom > 1 ? `${Math.round(lb.zoom * 100)}%` : '适应';
  $('lbZoomReset').setAttribute('aria-label',
    lb.zoom > 1 ? `当前缩放 ${Math.round(lb.zoom * 100)}%，点击适应窗口` : '适应窗口');
}

function lbZoom(factor) {
  state.lb.zoom = Math.max(1, Math.min(5, state.lb.zoom * factor));
  if (state.lb.zoom === 1 && !state.lb.actual) { state.lb.x = 0; state.lb.y = 0; }
  applyLbTransform();
}

function lbResetZoom() {
  const rel = state.lb.list[state.lb.pos];
  state.lb.zoom = 1;
  state.lb.x = 0;
  state.lb.y = 0;
  if (state.lb.actual) {
    state.lb.actual = false;
    $('lbStage').classList.remove('loading');
    if (rel) $('lbImg').src = previewUrl(rel);
  }
  applyLbTransform();
  if (rel) updateLbMeta(rel);
}

function lbJumpTo(value) {
  const total = state.lb.list.length;
  if (!total) return;
  const idx = Math.max(0, Math.min(total - 1, Math.round(Number(value)) - 1));
  if (!Number.isFinite(idx) || idx === state.lb.pos) return;
  state.lb.pos = idx;
  state.lb.zoom = 1;
  state.lb.x = 0;
  state.lb.y = 0;
  state.lb.actual = false;
  $('lbStage').classList.remove('actual', 'dragging', 'zoomed', 'loading');
  renderLightbox();
  syncUrlState('replace');
}

$('lbJump').addEventListener('change', () => lbJumpTo($('lbJump').value));
$('lbJump').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    lbJumpTo($('lbJump').value);
    $('lbJump').blur();
  }
});

/** 在“适应窗口”和原图 1:1 之间切换；1:1 直接加载原图，避免把 1800px 预览放大当原图 */
function lbSetActual(on) {
  const rel = state.lb.list[state.lb.pos];
  if (!rel) return;
  const want = !!on;
  if (want === !!state.lb.actual) return;
  state.lb.actual = want;
  state.lb.zoom = 1;
  state.lb.x = 0;
  state.lb.y = 0;
  $('lbStage').classList.toggle('loading', want);
  $('lbImg').src = want ? rawUrl(rel) : previewUrl(rel);
  applyLbTransform();
  updateLbMeta(rel);
}

$('lbPrev').addEventListener('click', () => lbStep(-1));
$('lbNext').addEventListener('click', () => lbStep(1));
$('lbClose').addEventListener('click', () => closeLightbox());
$('lbRotateLeft').addEventListener('click', () => {
  const rel = state.lb.list[state.lb.pos];
  if (rel) openRotatePanel([rel], { angle: -90, fromLightbox: true });
});
$('lbRotateRight').addEventListener('click', () => {
  const rel = state.lb.list[state.lb.pos];
  if (rel) openRotatePanel([rel], { angle: 90, fromLightbox: true });
});
$('lbZoomIn').addEventListener('click', () => lbZoom(1.25));
$('lbZoomOut').addEventListener('click', () => lbZoom(0.8));
$('lbZoomReset').addEventListener('click', lbResetZoom);
$('lightbox').addEventListener('click', (e) => { if (e.target === $('lightbox')) closeLightbox(); });

$('lbStage').addEventListener('wheel', (e) => {
  if ($('lightbox').hidden) return;
  e.preventDefault();
  lbZoom(e.deltaY < 0 ? 1.12 : 0.89);
}, { passive: false });

$('lbStage').addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  $('lbStage').setPointerCapture(e.pointerId);
  lbPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (lbPointers.size === 2) {
    const [a, b] = [...lbPointers.values()];
    const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    lbPinch = { dist, zoom: state.lb.zoom };
    state.lb.drag = null;
    lbSwipe = null;
    $('lbStage').classList.add('dragging');
    return;
  }
  if (lbPointers.size !== 1) return;

  if (state.lb.zoom > 1 || state.lb.actual) {
    state.lb.drag = { startX: e.clientX, startY: e.clientY, x: state.lb.x, y: state.lb.y };
    $('lbStage').classList.add('dragging');
  } else {
    lbSwipe = { startX: e.clientX, startY: e.clientY, dx: 0, dy: 0 };
  }
});

$('lbStage').addEventListener('pointermove', (e) => {
  if (!lbPointers.has(e.pointerId)) return;
  lbPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  // 双指缩放
  if (lbPinch && lbPointers.size >= 2) {
    const [a, b] = [...lbPointers.values()];
    const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    state.lb.zoom = Math.max(1, Math.min(5, lbPinch.zoom * (dist / lbPinch.dist)));
    if (state.lb.zoom === 1 && !state.lb.actual) { state.lb.x = 0; state.lb.y = 0; }
    applyLbTransform();
    return;
  }

  // 放大或 1:1 时拖动平移
  const d = state.lb.drag;
  if (d) {
    state.lb.x = d.x + (e.clientX - d.startX);
    state.lb.y = d.y + (e.clientY - d.startY);
    applyLbTransform();
    return;
  }

  // 适应窗口时横向滑动切图
  if (lbSwipe) {
    lbSwipe.dx = e.clientX - lbSwipe.startX;
    lbSwipe.dy = e.clientY - lbSwipe.startY;
  }
});

const lbPointerEnd = () => {
  if (lbPointers.size < 2) lbPinch = null;
  if (lbPointers.size === 0) {
    state.lb.drag = null;
    $('lbStage').classList.remove('dragging');
    if (lbSwipe) {
      const { dx, dy } = lbSwipe;
      lbSwipe = null;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.2 && state.lb.zoom <= 1 && !state.lb.actual) {
        lbStep(dx < 0 ? 1 : -1);
      }
    }
  } else if (state.lb.zoom > 1 || state.lb.actual) {
    // 双指松开一根后，剩下那根继续平移
    const p = [...lbPointers.values()][0];
    state.lb.drag = { startX: p.x, startY: p.y, x: state.lb.x, y: state.lb.y };
  }
};
$('lbStage').addEventListener('pointerup', (e) => {
  lbPointers.delete(e.pointerId);
  lbPointerEnd();
});
$('lbStage').addEventListener('pointercancel', (e) => {
  lbPointers.delete(e.pointerId);
  lbSwipe = null; // 系统手势取消时不要误触发翻页
  lbPointerEnd();
});

$('lbCopy').addEventListener('click', async () => {
  const rel = state.lb.list[state.lb.pos];
  if (!rel) return;
  try {
    const b = await api(`/api/link?p=${encodeURIComponent(rel)}&type=${state.linkType}`);
    await copyText(b.url);
    toast('链接已复制', 'ok');
  } catch (e) { toast(e.message, 'err'); }
});

$('lbDownload').addEventListener('click', () => {
  const rel = state.lb.list[state.lb.pos];
  if (!rel) return;
  const row = lbRowOf(rel);
  const a = document.createElement('a');
  a.href = rawUrl(rel);
  a.download = row.name || rel.split('/').pop();
  document.body.appendChild(a);
  a.click();
  a.remove();
});
$('lbOpen').addEventListener('click', () => {
  const rel = state.lb.list[state.lb.pos];
  if (rel) window.open(rawUrl(rel), '_blank', 'noopener');
});

$('lbImg').addEventListener('load', () => {
  $('lbStage').classList.remove('loading');
  applyLbTransform();
});

$('lbImg').addEventListener('error', () => {
  $('lbStage').classList.remove('loading');
  if ($('lightbox').hidden || !state.lb.actual) return;
  toast('原图加载失败，已回到预览图', 'err');
  lbSetActual(false);
});

// 双击图片 / 按 1：适应窗口 ⇄ 原图 1:1
$('lbStage').addEventListener('dblclick', (e) => {
  if (e.target === $('lbImg')) lbSetActual(!state.lb.actual);
});

$('lbSwap').addEventListener('click', () => {
  const rel = state.lb.list[state.lb.pos];
  if (!rel) return;
  openSwapPanel(rel, { fromLightbox: true }).catch((e) => toast(e.message, 'err'));
});

$('lbTrash').addEventListener('click', async () => {
  const rel = state.lb.list[state.lb.pos];
  if (!rel) return;
  const ok = await confirmDialog({
    title: '移入回收站',
    message: `将 ${rel} 移入回收站？`,
    detail: '文件不会立即删除，可在回收站恢复。',
    okText: '移入回收站'
  });
  if (!ok) return;
  const res = await trashPaths([rel], { confirm: false });
  if (!res || res.ok === 0) return;
  state.lb.list.splice(state.lb.pos, 1);
  if (!state.lb.list.length) closeLightbox();
  else {
    state.lb.pos %= state.lb.list.length;
    state.lb.zoom = 1;
    state.lb.actual = false;
    $('lbStage').classList.remove('actual');
    $('lbImg').src = '';
    renderLightbox();
    syncUrlState('replace');
  }
  refreshLibrary();
});

/* ================================================================
 * 6. 批量操作
 * ================================================================ */

/**
 * 撤销一次“移入回收站”：整批恢复该批次。
 * @param {string} batchId 回收站批次号
 * @param {number} [undoOf] 历史面板里被撤销那条记录的时间戳（用于在历史里标记“已撤销”）
 */
function undoTrashBatch(batchId, undoOf) {
  return api('/api/trash/restore-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ batchId, undoOf: undoOf || undefined })
  }).then(({ results }) => {
    const okN = results.filter((r) => !r.error).length;
    const renN = results.filter((r) => r.renamed).length;
    toast(`已撤销删除：恢复 ${okN}/${results.length} 项${renN ? `（${renN} 项因编号占用改号）` : ''}`, 'ok');
    refreshLibrary();
    refreshGitStatus();
    if (!$('trashPanel').hidden) loadTrash();
  }).catch((e) => toast(`撤销失败：${e.message}`, 'err'));
}

/** 把 organize 返回的 [旧路径, 新路径] 映射转成"从新路径还原到旧路径"的撤销对 */
function renameUndoPairs(mapping) {
  return (Array.isArray(mapping) ? mapping : [])
    .map((pair) => ({ from: pair && pair[1], to: pair && pair[0] }))
    .filter((p) => p.from && p.to && p.from !== p.to);
}

/**
 * 撤销移动/编号规整/手动排序：按当前路径 → 旧路径批量还原。
 * @param {number} [undoOf] 历史面板里被撤销那条记录的时间戳（用于在历史里标记“已撤销”）
 */
async function undoRenamePairs(pairs, label = '操作', undoOf) {
  const list = (Array.isArray(pairs) ? pairs : []).filter((p) => p && p.from && p.to && p.from !== p.to);
  if (!list.length) return toast('没有可撤销的改名记录', 'warn');
  try {
    const r = await api('/api/undo/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairs: list, undoOf: undoOf || undefined }),
      timeoutMs: 180000
    });
    toast(`已撤销${label}：恢复 ${r.restored} 张`, 'ok');
    refreshLibrary();
    refreshGitStatus();
    if (!$('trashPanel').hidden) loadTrash();
  } catch (e) {
    toast(`撤销失败：${e.message}`, 'err');
  }
}

/** 软删除一组路径，成功后提供“撤销” */
async function trashPaths(rels, opts = {}) {
  if (!rels.length) return null;
  if (opts.confirm !== false) {
    const ok = await confirmDialog({
      title: '移入回收站',
      message: `将选中的 ${rels.length} 张图片移入回收站？`,
      detail: opts.detail || '可以随时在回收站恢复；不会直接删除文件。',
      okText: '移入回收站'
    });
    if (!ok) return null;
  }
  try {
    const r = await api('/api/trash', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: rels })
    });
    const failed = r.moved.filter((m) => m.error);
    const okN = r.moved.length - failed.length;
    if (failed.length) {
      showResult('移入回收站结果', failed.map((m) => ({ status: 'fail', title: m.rel, note: m.error })));
    }
    toast(
      `已移入回收站 ${okN} 张${failed.length ? `，失败 ${failed.length} 张` : ''}`,
      failed.length ? 'warn' : 'ok',
      okN ? { action: { label: '撤销', onClick: () => undoTrashBatch(r.batchId) }, duration: 12000 } : {}
    );
    refreshLibrary();
    refreshGitStatus();
    if (!$('trashPanel').hidden) loadTrash();
    return { ok: okN, fail: failed.length, result: r };
  } catch (e) {
    toast(e.message, 'err');
    return null;
  }
}

/* ---------------- 批量复制 / 导出 ---------------- */

$('btnTrashSel').addEventListener('click', () => {
  if (!state.selected.size) return toast('请先选择图片', 'warn');
  trashPaths(selRels());
});

$('btnCopySel').addEventListener('click', async () => {
  if (!state.selected.size) return toast('请先选择图片', 'warn');
  const fmt = $('copyFmt').value;
  try {
    const { text } = await api('/api/links/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: selRels(), linkType: state.linkType, format: fmt })
    });
    await copyText(text);
    const names = { txt: '纯链接', markdown: 'Markdown', html: 'HTML', bbcode: 'BBCode' };
    toast(`已复制 ${state.selected.size} 条${names[fmt] || ''}链接`, 'ok');
  } catch (e) { toast(e.message, 'err'); }
});

$('btnExportSel').addEventListener('click', () => {
  if (!state.selected.size) return toast('请先选择图片', 'warn');
  const linkLabel = $('linkType').selectedOptions[0]?.textContent || state.linkType;
  $('exportInfo').textContent = `将导出 ${state.selected.size} 条链接，链接类型：${linkLabel}`;
  openModal('exportPanel');
});

$('btnExportConfirm').addEventListener('click', async () => {
  if (!state.selected.size) return;
  const fmt = $('exportFormat').value;
  try {
    const { text, count } = await api('/api/links/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: selRels(), linkType: state.linkType, format: fmt })
    });
    const ext = { txt: 'txt', json: 'json', csv: 'csv', markdown: 'md' }[fmt] || 'txt';
    downloadText(`图床链接_${new Date().toISOString().slice(0, 10)}.${ext}`, text);
    closeModal('exportPanel');
    toast(`已导出 ${count} 条链接`, 'ok');
  } catch (e) { toast(e.message, 'err'); }
});

/* ---------------- 移动分类 ---------------- */

function updateMovePreview() {
  const cat = $('moveCategory').value;
  $('moveThemeWrap').hidden = cat !== 'emoticon';
  let target;
  if (cat === 'emoticon') target = `emoticon/${sanitizeTheme($('moveTheme').value)}`;
  else if (cat === 'temporary') target = 'wallpapers&illustration/temporary';
  else target = `wallpapers&illustration/${cat}`;
  $('movePreview').innerHTML =
    `${icon('info', 'sm')}<span>目标目录：<b>${escapeHtml(target)}</b></span>`;
}

$('btnMoveSel').addEventListener('click', () => {
  if (!state.selected.size) return toast('请先选择图片', 'warn');
  $('moveInfo').textContent = `已选 ${state.selected.size} 张图片。移动后会在目标目录内续排编号。`;
  // 默认选一个与当前选中项不同的分类，避免"原地移动"造成无意义改号
  const cats = new Set(selRels().map((rel) => {
    const row = state.libAll.find((r) => r.rel === rel);
    return row ? row.category : '';
  }));
  const order = ['heng', 'shu', 'avatar', 'temporary', 'emoticon'];
  const pick = order.find((c) => !cats.has(c)) || 'avatar';
  $('moveCategory').value = pick;
  updateMovePreview();
  openModal('movePanel');
});
$('moveCategory').addEventListener('change', updateMovePreview);
$('moveTheme').addEventListener('input', updateMovePreview);

$('btnMoveConfirm').addEventListener('click', async () => {
  if (!state.selected.size) return;
  const category = $('moveCategory').value;
  const theme = $('moveTheme').value;
  if (category === 'emoticon' && !sanitizeTheme(theme)) return;
  const target = category === 'emoticon'
    ? `emoticon/${sanitizeTheme(theme)}`
    : category === 'temporary'
      ? 'wallpapers&illustration/temporary'
      : `wallpapers&illustration/${category}`;
  const ok = await confirmDialog({
    title: '移动分类',
    message: `把 ${state.selected.size} 张图片移动到「${target}」？`,
    detail: '目标目录内按最大编号续排；移动后旧链接会失效。',
    okText: '移动'
  });
  if (!ok) return;
  try {
    const { results, movedCount } = await api('/api/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: selRels(), category, theme })
    });
    closeModal('movePanel');
    const fails = results.filter((r) => !r.ok || r.error);
    if (fails.length) {
      showResult('移动分类结果', results.map((r) => r.error || !r.ok
        ? { status: 'fail', title: r.rel, note: r.error || '移动失败，批次已回滚' }
        : { status: 'ok', title: r.rel, note: `→ ${r.newRel}` }));
    } else {
      const undoPairs = results.filter((r) => r.ok && r.newRel)
        .map((r) => ({ from: r.newRel, to: r.rel }));
      toast(`已移动 ${movedCount} 张`, 'ok',
        undoPairs.length ? { action: { label: '撤销移动', onClick: () => undoRenamePairs(undoPairs, '移动') }, duration: 12000 } : {});
    }
    refreshLibrary();
    refreshGitStatus();
  } catch (e) { toast(e.message, 'err'); }
});

/* ---------------- 图片旋转 ---------------- */

/** 按宽高推断横/方/竖（与后端 classify.decideCategory 规则一致，仅用于弹窗预览） */
function targetCategoryForSize(w, h) {
  const width = Number(w) || 0;
  const height = Number(h) || 0;
  if (!width || !height) return '';
  const limit = Number(state.cfg && state.cfg.classify && state.cfg.classify.avatarRatioMax) || 1.2;
  const ratio = Math.max(width, height) / Math.min(width, height);
  if (ratio <= limit) return 'avatar';
  return width > height ? 'heng' : 'shu';
}

/** 旋转弹窗里的“预计移动/保持”提示 */
function updateRotatePreview() {
  const box = $('rotatePreview');
  const rels = state.rotate.rels || [];
  if (!rels.length) { box.innerHTML = ''; return; }
  const angle = Number($('rotateAngle').value);
  if (!$('rotateReclassify').checked) {
    box.innerHTML = `${icon('info', 'sm')}<span>将原地旋转 ${rels.length} 张，不改变分类和文件路径。</span>`;
    return;
  }
  let moveN = 0;
  let keepN = 0;
  for (const rel of rels) {
    const row = state.libAll.find((r) => r.rel === rel);
    if (!row || !['heng', 'shu', 'avatar'].includes(row.category)) { keepN += 1; continue; }
    const swap = angle !== 180;
    const target = targetCategoryForSize(swap ? row.h : row.w, swap ? row.w : row.h);
    if (target && target !== row.category) moveN += 1;
    else keepN += 1;
  }
  const parts = [];
  if (moveN) parts.push(`<b>${moveN}</b> 张方向改变，将移动到对应分类并重新编号（旧链接失效）`);
  if (keepN) parts.push(`${keepN} 张保持原分类或原目录`);
  box.innerHTML = `${icon('info', 'sm')}<span>${parts.join('；')}</span>`;
}

/**
 * 打开旋转弹窗。
 * @param {string[]} rels 要旋转的图片
 * @param {object} [opts] { angle: 90|-90|180, fromLightbox: boolean }
 */
function openRotatePanel(rels, opts = {}) {
  const list = [...new Set((rels || []).filter((r) => typeof r === 'string' && r))];
  if (!list.length) return toast('请先选择图片', 'warn');
  state.rotate = { rels: list, fromLightbox: !!opts.fromLightbox, running: false };
  const angle = [-90, 180].includes(Number(opts.angle)) ? Number(opts.angle) : 90;
  $('rotateAngle').value = String(angle);
  $('rotateReclassify').checked = true;
  $('rotateInfo').textContent = `已选 ${list.length} 张图片。旋转会重新编码并剥离 EXIF。`;
  // 从灯箱进入时弹窗要盖在灯箱之上（灯箱 z-index 130）
  $('rotatePanel').style.zIndex = opts.fromLightbox ? '135' : '';
  updateRotatePreview();
  openModal('rotatePanel');
}

setModalGuard('rotatePanel',
  () => !!state.rotate.running,
  '图片正在旋转，关闭面板会丢失进度。',
  '旋转请求可能仍在后台执行；建议等待完成。');

$('btnRotateSel').addEventListener('click', () => {
  if (!state.selected.size) return toast('请先选择图片', 'warn');
  openRotatePanel(selRels());
});
$('rotateAngle').addEventListener('change', updateRotatePreview);
$('rotateReclassify').addEventListener('change', updateRotatePreview);

$('btnRotateConfirm').addEventListener('click', async () => {
  const { rels, fromLightbox } = state.rotate;
  if (!rels.length) return;
  const angle = Number($('rotateAngle').value);
  const reclassify = $('rotateReclassify').checked;
  const btn = $('btnRotateConfirm');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '旋转中…';
  state.rotate.running = true;
  try {
    const { results } = await api('/api/rotate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: rels, angle, reclassify }),
      timeoutMs: 10 * 60 * 1000
    });
    state.rotate.running = false;
    closeModal('rotatePanel', true);
    const moved = results.filter((r) => r.ok && !r.skipped && r.newRel !== r.rel);
    const fails = results.filter((r) => !r.ok);
    const skipped = results.filter((r) => r.skipped);
    if (moved.length || fails.length || skipped.length) {
      showResult('图片旋转结果', results.map((r) => {
        if (!r.ok) return { status: 'fail', title: r.rel, note: r.error || '旋转失败' };
        if (r.skipped) return { status: 'skip', title: r.rel, note: r.notice || '已跳过' };
        const dims = r.w && r.h ? ` · ${r.w}×${r.h}` : '';
        return { status: 'ok', title: r.rel, note: `→ ${r.newRel}${dims}${r.notice ? ` · ${r.notice}` : ''}` };
      }));
    } else {
      toast(`已旋转 ${results.length} 张`, 'ok');
    }
    if (fromLightbox) closeLightbox();
    state.selected.clear();
    syncGridSelection();
    updateBulkbar();
    refreshLibrary();
    refreshGitStatus();
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    state.rotate.running = false;
    btn.disabled = false;
    btn.textContent = label;
  }
});

/* ---------------- 格式转换 ---------------- */

function renderConvertResult(rel, r) {
  const box = $('convertResults');
  const row = [...box.children].find((el) => el.dataset.rel === rel);
  if (!row) return;
  let status = 'ok', tagCls = 'ok', label = '成功';
  let note = '';
  if (!r || r.ok === false) {
    status = 'fail'; tagCls = 'fail'; label = '失败';
    note = (r && r.error) || '未知错误';
  } else if (r.skipped) {
    status = 'skip'; tagCls = 'dup'; label = '跳过';
    note = r.notice || '已跳过';
  } else {
    note = `→ ${r.newRel || r.rel}${r.trashed ? '（原图已移入回收站）' : ''}${r.notice ? ` · ${r.notice}` : ''}`;
  }
  row.className = `result-row ${status}`;
  row.innerHTML = `<span class="tag ${tagCls}">${label}</span>
    <div class="result-main"><div class="result-name">${escapeHtml(rel)}</div>
    <div class="result-note">${escapeHtml(note)}</div></div>`;
}

$('btnConvertSel').addEventListener('click', () => {
  if (!state.selected.size) return toast('请先选择图片', 'warn');
  if (state.convert.running) return toast('已有转换任务正在进行中', 'warn');
  const q = Number(state.cfg?.upload?.quality) || 95;
  $('convertInfo').textContent = `已选 ${state.selected.size} 张图片。转换会生成新文件，原图按下方选项处理。`;
  $('convertQuality').value = q;
  $('convertQualityVal').textContent = q;
  $('convertReplace').checked = false;
  $('convertAnimated').checked = false;
  $('convertResults').innerHTML = '';
  $('convertProgress').hidden = true;
  $('btnConvertStart').disabled = false;
  $('btnConvertStart').textContent = '开始转换';
  $('btnConvertStop').hidden = true;
  state.convert.running = false;
  state.convert.stop = false;
  openModal('convertPanel');
});

$('convertQuality').addEventListener('input', () => {
  $('convertQualityVal').textContent = $('convertQuality').value;
});

$('btnConvertStop').addEventListener('click', () => {
  if (!state.convert.running) return;
  state.convert.stop = true;
  $('btnConvertStop').disabled = true;
  toast('将在当前文件完成后停止转换', 'warn');
});

setModalGuard('convertPanel',
  () => state.convert.running,
  '格式转换仍在进行，关闭面板会丢失进度。',
  '可以先点“停止”，等待当前文件处理完后再关闭。');

$('btnConvertStart').addEventListener('click', async () => {
  if (state.convert.running) return;
  const rels = selRels();
  if (!rels.length) return toast('请先选择图片', 'warn');

  state.convert.running = true;
  state.convert.stop = false;
  $('btnConvertStart').disabled = true;
  $('btnConvertStart').textContent = '转换中…';
  $('btnConvertStop').hidden = false;
  $('btnConvertStop').disabled = false;
  $('convertProgress').hidden = false;
  $('convertResults').innerHTML = rels.map((rel) =>
    `<div class="result-row pending" data-rel="${escapeHtml(rel)}"><span class="tag">处理中</span>
      <div class="result-main"><div class="result-name">${escapeHtml(rel)}</div></div></div>`).join('');

  const target = $('convertTarget').value;
  const quality = Number($('convertQuality').value) || 100;
  const replaceOriginal = $('convertReplace').checked;
  const allowAnimatedLoss = $('convertAnimated').checked;

  let done = 0, okN = 0, skipN = 0, failN = 0;
  try {
    for (const rel of rels) {
      if (state.convert.stop) break;
      try {
        const { results } = await api('/api/convert', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            paths: [rel], target, quality, replaceOriginal, allowAnimatedLoss,
            linkType: state.linkType
          })
        });
        const r = results[0] || { rel, ok: false, error: '无结果' };
        renderConvertResult(rel, r);
        if (!r.ok) failN += 1;
        else if (r.skipped) skipN += 1;
        else okN += 1;
      } catch (e) {
        renderConvertResult(rel, { ok: false, error: e.message });
        failN += 1;
      }
      done += 1;
      $('convertProgressFill').style.width = `${Math.round(done / rels.length * 100)}%`;
      $('convertProgressText').textContent = `${done} / ${rels.length}`;
      $('convertProgressStats').textContent = `成功 ${okN} · 跳过 ${skipN} · 失败 ${failN}`;
    }
    if (state.convert.stop && done < rels.length) {
      toast(`已停止：余下 ${rels.length - done} 张未处理`, 'warn');
    } else {
      toast(`转换完成：成功 ${okN} · 跳过 ${skipN} · 失败 ${failN}`, failN ? 'warn' : 'ok');
    }
  } finally {
    state.convert.running = false;
    $('btnConvertStart').disabled = false;
    $('btnConvertStart').textContent = '再次转换';
    $('btnConvertStop').hidden = true;
    refreshLibrary();
    refreshGitStatus();
  }
});

/* ================================================================
 * 7. 查重 / 回收站 / 整理
 * ================================================================ */

/* ---------------- 查重 ---------------- */

setModalGuard('dupPanel',
  () => state.dupScanning,
  '重复检测仍在扫描，关闭面板会丢失本次结果。',
  '服务端可能继续扫描；建议等结果出来后再关闭。');

// 查重“已用时”计时器提到模块级：面板被关闭时也要能停掉，避免它在后台空转
let dupTimer = null;
onModalClose('dupPanel', () => {
  if (dupTimer) { clearInterval(dupTimer); dupTimer = null; }
});

/**
 * 单张图片查重：只刷新这一张的指纹并与图库索引比对，
 * 不做全库解码重扫（上传前查重用的同一套指纹）。
 */
async function scanDuplicatesFor(rel) {
  if (!rel) return toast('请先选择图片', 'warn');
  if (state.dupScanning) return toast('正在扫描，请稍候', 'warn');
  openModal('dupPanel');
  $('dupMeta').textContent = '正在查找与当前图片重复或相似的内容…';
  $('btnKeepOriginalAll').hidden = true;
  $('dupBody').innerHTML = `<div class="empty">
    <div class="skeleton" style="width:42px;height:42px;border-radius:50%"></div>
    <div class="dup-wait">正在比对这张图的指纹…</div></div>`;
  state.dupScanning = true;
  try {
    let r;
    try {
      r = await api('/api/duplicates/scan-one', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel }),
        timeoutMs: 120000
      });
    } catch (e) {
      if (!/请求失败（HTTP 404）/.test(e.message)) throw e;
      // 兼容旧服务端（没有 scan-one）：退回全库扫描，再取包含当前图片的组
      const full = await api('/api/duplicates/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deep: true }),
        timeoutMs: 10 * 60 * 1000
      });
      const all = [
        ...(full.exactGroups || []).map((g) => ({ g, exact: true })),
        ...(full.similarGroups || []).map((g) => ({ g, exact: false }))
      ];
      const hit = all.find((x) => x.g.some((it) => it.rel === rel));
      r = {
        exactGroups: hit && hit.exact ? [hit.g] : [],
        similarGroups: hit && !hit.exact ? [hit.g] : []
      };
    }
    $('dupBody').innerHTML = '';
    state.dupScanning = false;
    const exact = r.exactGroups || [];
    const similar = r.similarGroups || [];
    if (!exact.length && !similar.length) {
      $('dupMeta').textContent = '单图查重';
      $('dupBody').innerHTML = '<div class="empty">没有找到与这张图重复或相似的图片</div>';
      return;
    }
    const countOf = (groups) => groups.reduce((n, g) => n + Math.max(0, g.length - 1), 0);
    $('dupMeta').textContent =
      `单图查重 · 完全重复 ${countOf(exact)} 张 · 疑似相似 ${countOf(similar)} 张`;
    if (exact.length) renderDupGroups(exact, '完全重复（字节级相同）', false);
    if (similar.length) renderDupGroups(similar, '疑似相似（感知哈希）', true);
    syncKeepAllVisibility();
  } catch (e) {
    state.dupScanning = false;
    $('dupMeta').textContent = '';
    const msg = /请求失败（HTTP 404）/.test(e.message)
      ? '服务端版本较旧，重启管理器后再试'
      : e.message;
    $('dupBody').innerHTML = `<div class="empty">查找失败：${escapeHtml(msg)}</div>`;
  }
}

/* ---------------- 单图以图搜源（IQDB） ---------------- */

let sourceSearchState = null;

function renderSourceResults() {
  const { rel, results } = sourceSearchState || {};
  const box = $('sourceResults');
  if (!results || !results.length) {
    box.innerHTML = '<div class="source-empty">没有找到匹配结果，也可能是 IQDB 临时限流；稍后再试一次。</div>';
    return;
  }
  box.innerHTML = results.map((x, i) => {
    const artistTag = (x.tags || []).find((t) => /^artist:/i.test(t));
    // 外部检索结果一律做转义与协议校验（来源站点不受我们控制）
    const pageUrl = safeHttpUrl(x.pageUrl);
    return `<div class="source-row" data-i="${i}">
      <div class="source-head">
        <span class="source-sim">${escapeHtml(x.similarity)}%</span>
        <span class="source-site">${escapeHtml(x.site || '')}</span>
        ${pageUrl
          ? `<a class="source-link" href="${escapeHtml(pageUrl)}" target="_blank" rel="noopener">${escapeHtml(pageUrl)}</a>`
          : `<span class="source-link">${escapeHtml(x.pageUrl || '')}</span>`}
      </div>
      <div class="source-tags">
        ${(x.tags || []).slice(0, 24).map((t) => `<span class="source-tag">${escapeHtml(t)}</span>`).join('')}
        ${(x.tags || []).length > 24 ? `<span class="source-tag">+${x.tags.length - 24}</span>` : ''}
      </div>
      <div class="source-actions">
        <button class="btn small" type="button" data-source-use="${i}">用作出处</button>
        ${artistTag ? `<button class="btn small ghost" type="button" data-source-author="${i}">填作者</button>` : ''}
        <button class="btn small ghost" type="button" data-source-tags="${i}">复制标签</button>
      </div>
    </div>`;
  }).join('');

  const patchMeta = async (patch) => {
    await api('/api/meta', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [rel], patch })
    });
    await refreshLibrary();
  };
  box.querySelectorAll('[data-source-use]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const x = results[Number(btn.dataset.sourceUse)];
      if (!x) return;
      try {
        await patchMeta({
          source: `${x.site || 'IQDB'} · IQDB ${x.similarity}%`,
          sourceUrl: x.pageUrl,
          platform: x.site || ''
        });
        toast('已写入出处信息', 'ok');
      } catch (e) { toast(`写入失败：${e.message}`, 'err'); }
    });
  });
  box.querySelectorAll('[data-source-author]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const x = results[Number(btn.dataset.sourceAuthor)];
      const tag = (x.tags || []).find((t) => /^artist:/i.test(t));
      if (!tag) return;
      const author = tag.replace(/^artist:/i, '').replace(/_/g, ' ').slice(0, 120);
      try {
        await patchMeta({ author });
        toast(`已填入作者：${author}`, 'ok');
      } catch (e) { toast(`写入失败：${e.message}`, 'err'); }
    });
  });
  box.querySelectorAll('[data-source-tags]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const x = results[Number(btn.dataset.sourceTags)];
      const text = (x.tags || []).join(' ');
      if (!text) return toast('这一条没有标签', 'warn');
      try { await copyText(text); toast('标签已复制', 'ok'); }
      catch (e) { toast(e.message, 'err'); }
    });
  });
}

async function searchSourceFor(rel) {
  if (!rel) return toast('请先选择图片', 'warn');
  sourceSearchState = { rel, results: [] };
  $('sourceMeta').textContent = '检索中…';
  $('sourceHint').textContent = '';
  $('sourceResults').innerHTML = '<div class="source-empty">正在把图片上传到 IQDB 并检索，通常需要几秒…</div>';
  openModal('sourcePanel');
  try {
    const r = await api('/api/provenance/iqdb', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rel }),
      timeoutMs: 80000
    });
    sourceSearchState = { rel, results: r.results || [] };
    $('sourceMeta').textContent = `${r.results.length} 条结果 · ${Math.round((r.ms || 0) / 1000)}s`;
    $('sourceHint').textContent = r.note || '';
    renderSourceResults();
  } catch (e) {
    $('sourceMeta').textContent = '';
    $('sourceResults').innerHTML = `<div class="source-empty">检索失败：${escapeHtml(e.message)}</div>`;
  }
}

$('btnDupScan').addEventListener('click', async () => {
  if (state.dupScanning) return toast('重复检测正在进行，请稍候', 'warn');
  openModal('dupPanel');
  $('dupMeta').textContent = '';
  $('btnKeepOriginalAll').hidden = true;
  state.dupScanning = true;
  $('dupBody').setAttribute('aria-busy', 'true');
  $('dupBody').innerHTML = `<div class="empty">
    <div class="skeleton" style="width:42px;height:42px;border-radius:50%"></div>
    <div class="dup-wait">正在扫描（首次会建立裁切指纹与比对缩略图，可能需要几十秒）…</div></div>`;
  const dupStarted = Date.now();
  dupTimer = setInterval(() => {
    const el = $('dupBody').querySelector('.dup-wait');
    if (el) el.textContent = `正在扫描…已用时 ${Math.round((Date.now() - dupStarted) / 1000)} 秒（首次可能需要几十秒）`;
  }, 1000);
  try {
    const r = await api('/api/duplicates/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deep: true }),
      timeoutMs: 10 * 60 * 1000 // 首次建裁切指纹可能较久，放宽到 10 分钟
    });
    $('dupMeta').textContent =
      `已扫描 ${r.scanned} 张 · 完全重复组 ${r.exactGroups.length} · 相似组 ${r.similarGroups.length}` +
      (r.ignoredPairs ? ` · 已忽略 ${r.ignoredPairs} 张` : '') +
      ` · 截取组保留原图 · 其他：${keepPriorityLabel(r.keepPriority)}` +
      (r.cropThreshold != null ? ` · 局部裁切阈值：${r.cropThreshold}` : '');
    // 关键：先清空“正在扫描”占位，避免加载文案与结果同时显示
    $('dupBody').innerHTML = '';
    $('dupBody').removeAttribute('aria-busy');
    renderDupGroups(r.exactGroups, '完全重复（字节级相同）');
    renderDupGroups(r.similarGroups, '疑似相似（感知哈希）', true);
    if (!r.exactGroups.length && !r.similarGroups.length) {
      $('dupBody').insertAdjacentHTML('beforeend', '<div class="empty">未发现重复或相似图片</div>');
    }
    syncKeepAllVisibility();
    clearInterval(dupTimer);
    state.dupScanning = false;
    if (r.ignoredPairs > 0) await appendIgnoredSection();
  } catch (e) {
    clearInterval(dupTimer);
    state.dupScanning = false;
    $('dupBody').removeAttribute('aria-busy');
    $('btnKeepOriginalAll').hidden = true;
    $('dupBody').innerHTML = `<div class="empty">扫描失败：${escapeHtml(e.message)}</div>`;
  }
});

/* 一键处理当前所有分组：每组保留完整原图/最高清的一张 */
$('btnKeepOriginalAll').addEventListener('click', async () => {
  const sections = [...$('dupBody').querySelectorAll('.dup-group:not(.ignored-sec)')];
  const groups = sections
    .map((sec) => [...sec.querySelectorAll('.dup-item')].map((el) => el.dataset.rel))
    .filter((g) => g.length > 1);
  if (!groups.length) return toast('当前没有可处理的重复/相似组', 'warn');

  const total = groups.reduce((sum, g) => sum + g.length, 0);
  const ok = await confirmDialog({
    title: '一键保留原图',
    message: `将处理当前 ${groups.length} 个组（共 ${total} 张），每组只保留一张原图？`,
    detail: '裁切组保留完整原图；其他组保留像素面积最大（分辨率最高）的一张。其余图片移入回收站，可随时恢复。保留图会自动改为同目录组内最小序号（目标序号被占用时保持原名）。',
    okText: '开始处理'
  });
  if (!ok) return;

  const btn = $('btnKeepOriginalAll');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '处理中…';
  try {
    const r = await api('/api/duplicates/keep-original-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ groups })
    });
    const failed = Number(r.failed) || 0;
    let msg = `已处理 ${r.kept} 组：每组保留 1 张，${r.trashed} 张移入回收站`;
    if (failed) msg += `；${failed} 张移入失败`;
    toast(msg, failed ? 'warn' : 'ok', r.trash && r.trash.batchId && !failed
      ? { action: { label: '撤销删除', onClick: () => undoTrashBatch(r.trash.batchId) }, duration: 15000 }
      : {});

    // 成功的组直接移除；有失败的组保留下来，并列出失败项
    const failedRels = new Set((r.groups || []).flatMap((g) => g.failed || []));
    for (const sec of sections) {
      const rels = [...sec.querySelectorAll('.dup-item')].map((el) => el.dataset.rel);
      if (!rels.some((rel) => failedRels.has(rel))) sec.remove();
    }
    if (!$('dupBody').querySelector('.dup-group:not(.ignored-sec)')) {
      $('dupBody').insertAdjacentHTML('beforeend', '<div class="empty">已按“保留原图”处理全部组</div>');
    }
    if (failed) {
      showResult('一键保留原图结果', (r.groups || []).flatMap((g) => (g.failed || []).map((rel) => ({
        status: 'fail', title: rel, note: '移入回收站失败'
      }))));
    }
    refreshLibrary();
    refreshGitStatus();
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = label;
    syncKeepAllVisibility();
  }
});

async function appendIgnoredSection() {  let ignored;
  try { ignored = await api('/api/duplicates/ignored'); }
  catch (e) { return; }
  if (!ignored.items.length) return;

  const collapsed = ignored.items.length > 12;
  const previewRows = ignored.items.map((it) => ({ ...it, category: categoryOfRel(it.rel) }));
  const sec = document.createElement('div');
  sec.className = 'dup-group ignored-sec';
  sec.id = 'dupIgnoredSec';
  sec.innerHTML = `
    <div class="dup-group-title">
      <span class="tag">已忽略</span> ${ignored.items.length} 张
      <span class="muted">（不再参与相似归组；取消忽略后下次扫描生效）</span>
      <span class="flex-sp"></span>
      <button class="btn small ghost" type="button" id="btnToggleIgnored">
        ${collapsed ? '展开' : '收起'}
      </button>
    </div>
    <div class="dup-row ignored-list${collapsed ? ' collapsed' : ''}">
      ${ignored.items.map((it) => `
        <div class="dup-item" data-rel="${escapeHtml(it.rel)}">
          <img loading="lazy" src="/api/thumb?p=${encodeURIComponent(it.rel)}&w=264"
            alt="${escapeHtml(it.name)}" tabindex="0" role="button"
            title="点击预览大图" aria-label="预览 ${escapeHtml(it.name)}" />
          <div class="name" title="${escapeHtml(it.rel)}">${escapeHtml(it.name)}</div>
          <div class="muted">${escapeHtml(it.sizeText || '')}</div>
          <button class="btn small" type="button" data-unignore="${escapeHtml(it.rel)}">取消忽略</button>
        </div>`).join('')}
    </div>`;

  // 已忽略列表同样支持点击预览大图（左右切换仅在本列表内）
  sec.querySelectorAll('.dup-item img').forEach((img) => {
    const item = img.closest('.dup-item');
    const open = () => openLightbox(item.dataset.rel, { rows: previewRows });
    img.addEventListener('click', open);
    img.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  });

  sec.querySelector('#btnToggleIgnored').addEventListener('click', (e) => {
    const list = sec.querySelector('.ignored-list');
    const hide = !list.classList.toggle('collapsed');
    e.currentTarget.textContent = hide ? '收起' : '展开';
  });

  sec.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-unignore]');
    if (!btn) return;
    try {
      await api('/api/duplicates/unignore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys: [btn.dataset.unignore] })
      });
      toast('已取消忽略，下次查重扫描将重新参与归组', 'ok');
      btn.closest('.dup-item').remove();
      if (!sec.querySelectorAll('.dup-item').length) sec.remove();
    } catch (e2) { toast(e2.message, 'err'); }
  });
  $('dupBody').appendChild(sec);
}

const ORIENTATION_LABELS = { heng: '横图', avatar: '方图', shu: '竖图' };
const KEEP_RANK = { heng: 3, avatar: 2, shu: 1 };

/** 默认保留顺序的中文简写：横 > 方 > 竖 */
function keepPriorityLabel(priority) {
  const short = { heng: '横', avatar: '方', shu: '竖' };
  const list = Array.isArray(priority) && priority.length ? priority : ['heng', 'avatar', 'shu'];
  return list.map((k) => short[k] || k).join(' > ');
}

/**
 * 兼容旧服务端：未返回 keeper 标记时，前端按同一规则计算保留项。
 * 规则：横图 > 方图 > 竖图；同方向比像素面积；面积相同比文件体积。
 */
function fallbackKeepIndex(group) {
  const keyOf = (it) => {
    const w = Number(it.w) || 0;
    const h = Number(it.h) || 0;
    let orientation = it.orientation || '';
    if (!orientation && w > 0 && h > 0) {
      const limit = Number(state.cfg && state.cfg.classify && state.cfg.classify.avatarRatioMax) || 1.2;
      orientation = Math.max(w, h) / Math.min(w, h) <= limit ? 'avatar' : (w > h ? 'heng' : 'shu');
    }
    return [KEEP_RANK[orientation] || 0, w * h, Number(it.size) || 0];
  };
  let best = 0;
  let bestKey = keyOf(group[0]);
  group.forEach((it, i) => {
    const k = keyOf(it);
    if (k[0] > bestKey[0] || (k[0] === bestKey[0] && k[1] > bestKey[1]) ||
        (k[0] === bestKey[0] && k[1] === bestKey[1] && k[2] > bestKey[2])) {
      best = i;
      bestKey = k;
    }
  });
  return best;
}

/** 只有存在可处理的分组时才显示“一键保留原图” */
function syncKeepAllVisibility() {
  const btn = $('btnKeepOriginalAll');
  if (!btn) return;
  btn.hidden = !$('dupBody').querySelector('.dup-group:not(.ignored-sec)');
}

function renderDupGroups(groups, label, ignorable = false) {
  if (!groups.length) return;
  const body = $('dupBody');
  groups.forEach((g, gi) => {
    const sec = document.createElement('div');
    sec.className = 'dup-group';
    // 服务端已按统一规则标出 keeper；旧数据/旧服务端则在前端用同一规则兜底
    let best = g.findIndex((it) => it.keeper);
    if (best < 0) best = fallbackKeepIndex(g);
    const cross = g.some((it) => it.crossOrientation);
    const cropGroup = g.some((it) => it.cropGroup);
    const cropItems = g.filter((it) => it.isCrop);
    // 灯箱导航只在当前相似组内切换；补齐 category 供信息面板显示
    const previewRows = g.map((it) => ({ ...it, category: categoryOfRel(it.rel) }));
    sec.innerHTML = `
      <div class="dup-group-title">
        <span class="tag">${escapeHtml(label)}</span> 第 ${gi + 1} 组（${g.length} 张）
        ${cross ? '<span class="tag ok" title="组内含横/方/竖不同方向，可能是同一作品的局部裁切">跨方向</span>' : ''}
        <label title="包含推荐保留图；可只勾选要删除的图片"><input type="checkbox" class="dup-group-sel" /> 全选本组</label>
        <button class="btn small warn keep-best" type="button"
          title="${cropGroup
            ? '已识别出被截取的图：保留完整原图，其余移入回收站；保留图会自动改为组内最小序号（同目录且目标未被占用时）'
            : '按规则保留：横图 > 方图 > 竖图，同方向保留分辨率最高的一张；其余移入回收站。保留图会自动改为组内最小序号（同目录且目标未被占用时）'}">${cropGroup ? '保留原图' : '按规则保留'}</button>
        ${ignorable ? `<button class="btn small ignore-group" type="button"
          title="这些图只是画风相似——之后查重不再提示它们">忽略本组</button>` : ''}
        <button class="btn small danger dup-delete" type="button">删除所选</button>
      </div>
      <div class="dup-row">
        ${g.map((it, i) => `
          <div class="dup-item${i === best ? ' best' : ''}" data-rel="${escapeHtml(it.rel)}">
            <img loading="lazy" src="/api/thumb?p=${encodeURIComponent(it.rel)}&w=264"
              alt="${escapeHtml(it.name)}" tabindex="0" role="button"
              title="点击预览大图" aria-label="预览 ${escapeHtml(it.name)}" />
            <div class="dup-item-actions">
              <label title="勾选后可与其他图片一起移入回收站"><input type="checkbox" class="dup-item-sel" value="${escapeHtml(it.rel)}" /> 删除</label>
              ${i === best
                ? `<span class="tag ok" title="推荐保留；勾选左侧删除可连它一起人工筛选">${cropGroup ? '保留原图' : '保留'}${!cropGroup && it.orientation ? ' · ' + (ORIENTATION_LABELS[it.orientation] || '') : ''}</span>`
                : ''}
              ${it.isCrop ? '<span class="tag dup" title="识别为从完整原图截取出的局部图">截取</span>' : ''}
            </div>
            <div class="name" title="${escapeHtml(it.rel)}">${escapeHtml(it.name)}${i === best ? ' ⭐' : ''}</div>
            <div class="muted">${it.w && it.h ? `${it.w}×${it.h} · ` : ''}${it.orientation ? `${ORIENTATION_LABELS[it.orientation] || ''} · ` : ''}${escapeHtml(it.sizeText || '')}</div>
          </div>`).join('')}
      </div>`;

    // 点击/回车预览大图：左右切换限制在当前相似组内
    sec.querySelectorAll('.dup-item img').forEach((img) => {
      const item = img.closest('.dup-item');
      const open = () => openLightbox(item.dataset.rel, { rows: previewRows });
      img.addEventListener('click', open);
      img.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
      });
    });

    sec.querySelector('.dup-group-sel').addEventListener('change', (e) => {
      sec.querySelectorAll('.dup-item-sel').forEach((c) => {
        c.checked = e.target.checked;
        c.closest('.dup-item').classList.toggle('marked-delete', c.checked);
      });
    });
    // 推荐保留图同样可勾选删除：勾选后红框提示，避免误删无感知
    sec.querySelectorAll('.dup-item-sel').forEach((c) => {
      c.addEventListener('change', () => {
        c.closest('.dup-item').classList.toggle('marked-delete', c.checked);
      });
    });

    sec.querySelector('.keep-best').addEventListener('click', async () => {
      const keepItem = g[best];
      const rels = g.map((it) => it.rel).filter((rel) => rel !== keepItem.rel);
      if (!rels.length) return toast('本组只有一张，无需清理', 'warn');
      const keepOrient = keepItem.orientation ? `${ORIENTATION_LABELS[keepItem.orientation] || ''} ` : '';
      const cropNames = cropItems.map((it) => it.name).slice(0, 5).join('、');
      const cropDetail = cropGroup && cropItems.length
        ? `识别到 ${cropItems.length} 张被截取的图${cropNames ? `：${cropNames}${cropItems.length > 5 ? '…' : ''}` : ''}。`
        : '';
      const ok = await confirmDialog({
        title: cropGroup ? '保留原图' : '按规则保留',
        message: cropGroup
          ? `保留完整原图 ${keepItem.name}（${keepItem.w}×${keepItem.h}），其余 ${rels.length} 张移入回收站？`
          : `保留 ${keepItem.name}（${keepOrient}${keepItem.w}×${keepItem.h}），其余 ${rels.length} 张移入回收站？`,
        detail: cropGroup
          ? `${cropDetail}将保留完整原图并去除截取版本。保留图会自动改为同目录组内最小序号（目标序号被占用时保持原名）。`
          : '默认规则：横图 > 方图 > 竖图；同方向保留分辨率最高的一张。保留图会自动改为同目录组内最小序号（目标序号被占用时保持原名）。',
        okText: '清理'
      });
      if (!ok) return;
      try {
        // 不传 keep：由服务端按裁切方向/统一规则决策，避免前后端规则漂移
        const r = await api('/api/duplicates/keep-best', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ group: g.map((it) => it.rel) })
        });
        const failed = (r.trash && r.trash.moved ? r.trash.moved : []).filter((m) => m.error);
        const keptName = (r.keep || keepItem.rel).split('/').pop();
        const keptOrient = r.keepOrientation ? `${ORIENTATION_LABELS[r.keepOrientation] || ''} ` : '';
        const keptReason = r.keepReason || (cropGroup ? 'crop' : 'rule');
        let msg;
        if (keptReason === 'crop') {
          const n = Array.isArray(r.cropRels) ? r.cropRels.length : cropItems.length;
          msg = `已保留完整原图 ${keptName}，${rels.length} 张移入回收站${n ? `（含 ${n} 张截取图）` : ''}`;
        } else if (keptReason === 'manual') {
          msg = `已保留 ${keptOrient}${keptName}，${rels.length} 张移入回收站`;
        } else {
          msg = `已按规则保留 ${keptOrient}${keptName}，${rels.length} 张移入回收站`;
        }
        if (r.compact && r.compact.renamed) msg += `；保留图序号已改为 ${r.compact.keptRel.split('/').pop()}`;
        else if (r.compact && r.compact.reason === 'target-occupied') msg += '；最小序号已被占用，保留图未改名';
        if (failed.length) msg += `；${failed.length} 张移入失败`;
        toast(msg, failed.length ? 'warn' : 'ok', r.trash && r.trash.batchId && !failed.length
          ? { action: { label: '撤销删除', onClick: () => undoTrashBatch(r.trash.batchId) }, duration: 12000 }
          : {});
        sec.remove();
        syncKeepAllVisibility();
        refreshLibrary();
        refreshGitStatus();
      } catch (e) { toast(e.message, 'err'); }
    });

    const ignoreBtn = sec.querySelector('.ignore-group');
    if (ignoreBtn) {
      ignoreBtn.addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: '忽略相似组',
          message: `忽略本组 ${g.length} 张图片？`,
          detail: '它们之后不再参与相似归组（其他图片之间的相似提示不受影响），可随时在面板底部“已忽略”中取消。',
          okText: '忽略本组'
        });
        if (!ok) return;
        try {
          const r = await api('/api/duplicates/ignore', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ paths: g.map((it) => it.rel) })
          });
          toast(`已忽略 ${r.added} 张（共 ${r.total} 张）`, 'ok');
          sec.remove();
          syncKeepAllVisibility();
        } catch (e) { toast(e.message, 'err'); }
      });
    }

    sec.querySelector('.dup-delete').addEventListener('click', async () => {
      const rels = [...sec.querySelectorAll('.dup-item-sel:checked')].map((c) => c.value);
      if (!rels.length) return toast('请先勾选要删除的图片', 'warn');
      const keeper = g[best];
      const includesKeeper = rels.includes(keeper.rel);
      const deletesAll = rels.length === g.length;
      const survivors = g.map((it) => it.rel).filter((rel) => !rels.includes(rel));
      const compactHint = survivors.length === 1
        ? `本组只剩 ${survivors[0].split('/').pop()}，删除成功后会自动把它改为组内最小序号（目标序号被占用时保持原名）。`
        : '';
      const detail = deletesAll
        ? '本组将没有保留图。图片会移入回收站，可随时恢复；若想留下其中一张，请取消勾选它后再删除。'
        : (includesKeeper
          ? `图片会移入回收站，可随时恢复；若想留下推荐保留图，请取消勾选它后再删除。${compactHint}`
          : compactHint || '图片会移入回收站，可随时恢复。');
      // 勾选里包含推荐保留图时，单独确认一次：这正是“人工筛选”允许的操作
      if (includesKeeper) {
        const ok = await confirmDialog({
          title: deletesAll ? '删除整组' : '删除所选（含保留图）',
          message: deletesAll
            ? `将本组 ${rels.length} 张图片全部移入回收站？`
            : `所选包含推荐保留图 ${keeper.name}，仍要删除这 ${rels.length} 张？`,
          detail,
          okText: '移入回收站'
        });
        if (!ok) return;
      }
      const res = await trashPaths(rels, { confirm: !includesKeeper, detail });
      if (!res || res.ok === 0) return;
      // 人工删到组内只剩一张时，也把它压回组内最小序号（与“按规则保留”一致）
      if (survivors.length === 1 && res.fail === 0) {
        try {
          const c = await api('/api/duplicates/compact', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ group: g.map((it) => it.rel), keep: survivors[0] })
          });
          const cp = c.compact || {};
          if (cp.renamed) toast(`本组只剩一张，序号已改为 ${cp.keptRel.split('/').pop()}`, 'ok');
          else if (cp.reason === 'target-occupied') toast('组内最小序号已被同目录其他图片占用，保留图未改名', 'warn');
        } catch (e) {
          toast(/404/.test(e.message) ? '服务端版本较旧，重启管理器后即可自动补序号' : `序号整理失败：${e.message}`, 'err');
        }
      }
      sec.remove();
      syncKeepAllVisibility();
      refreshLibrary();
    });

    body.appendChild(sec);
  });
  syncKeepAllVisibility();
}

/* ---------------- 回收站 ---------------- */

$('btnTrash').addEventListener('click', () => {
  openModal('trashPanel');
  state.trashSel.clear();
  state.trashFilter = '';
  $('trashFilter').value = '';
  const days = state.cfg?.trashRetentionDays || 30;
  $('trashRetention').textContent = `保留 ${days} 天，过期自动清理`;
  loadTrash();
});

async function loadTrash() {
  state.trashSel.clear();
  $('trashBody').innerHTML = '<div class="empty">加载中…</div>';
  try {
    const rows = await api('/api/trash');
    state.trashRows = rows;
    renderTrash(rows);
  } catch (e) {
    state.trashRows = [];
    $('trashBody').innerHTML = `<div class="empty">加载失败：${escapeHtml(e.message)}</div>`;
  }
}

function trashKey(r) { return `${r.batchId}|${r.flat}`; }

function trashVisibleRows() {
  const kw = state.trashFilter.trim().toLowerCase();
  if (!kw) return state.trashRows;
  return state.trashRows.filter((r) =>
    String(r.rel || '').toLowerCase().includes(kw) ||
    String(r.batchId || '').toLowerCase().includes(kw) ||
    fmtBatchId(r.batchId).includes(kw));
}

function updateTrashSelUI() {
  const visible = trashVisibleRows();
  const keys = visible.map(trashKey);
  const selectedVisible = keys.filter((k) => state.trashSel.has(k)).length;
  const total = state.trashSel.size;
  $('trashSelCount').textContent = total ? `已选 ${total} 张` : '未选择';
  $('btnTrashRestoreSel').disabled = total === 0;
  $('btnTrashPurgeSel').disabled = total === 0;
  const all = $('trashSelAll');
  all.checked = keys.length > 0 && selectedVisible === keys.length;
  all.indeterminate = selectedVisible > 0 && selectedVisible < keys.length;
}

function renderTrash(rows) {
  const body = $('trashBody');
  $('btnTrashPurgeAll').hidden = rows.length === 0;
  $('trashTools').hidden = rows.length === 0;
  if (!rows.length) {
    body.innerHTML = '<div class="empty">回收站是空的</div>';
    updateTrashSelUI();
    return;
  }
  const visible = trashVisibleRows();
  if (!visible.length) {
    body.innerHTML = '<div class="empty">没有匹配的回收站内容</div>';
    updateTrashSelUI();
    return;
  }
  const byBatch = new Map();
  for (const r of visible) {
    if (!byBatch.has(r.batchId)) byBatch.set(r.batchId, []);
    byBatch.get(r.batchId).push(r);
  }
  const days = state.cfg?.trashRetentionDays || 30;
  body.innerHTML = [...byBatch.entries()].map(([batchId, items]) => `
    <section class="trash-batch" data-batch="${escapeHtml(batchId)}">
      <div class="trash-batch-head">
        <span class="tag">批次 ${escapeHtml(fmtBatchId(batchId))}</span>
        <span>${items.length} 项</span>
        <span class="flex-sp"></span>
        <button class="btn small" type="button" data-restore-batch="${escapeHtml(batchId)}">整批恢复</button>
        <button class="btn small danger" type="button" data-purge-batch="${escapeHtml(batchId)}" title="不可恢复">清空本批</button>
      </div>
      <div class="trash-list">
        ${items.map((r) => {
          const key = trashKey(r);
          const sel = state.trashSel.has(key);
          return `
          <div class="trash-item${sel ? ' trash-selected' : ''}" data-flat="${escapeHtml(r.flat)}" data-key="${escapeHtml(key)}">
            <input class="trash-sel" type="checkbox" data-key="${escapeHtml(key)}" ${sel ? 'checked' : ''}
              aria-label="选择 ${escapeHtml(r.rel)}" />
            <img class="trash-thumb" loading="lazy" alt=""
              src="/api/trash/thumb?b=${encodeURIComponent(r.batchId)}&f=${encodeURIComponent(r.flat)}" />
            <div class="trash-info">
              <div class="path" title="${escapeHtml(r.rel)}">${escapeHtml(r.rel)}</div>
              <div class="meta">${escapeHtml(r.sizeText || '')} · ${fmtTime(r.trashedAt)} · ${days} 天后自动清理</div>
            </div>
            <div class="trash-actions">
              <button class="btn small" type="button" data-restore="${escapeHtml(r.batchId)}" data-flat2="${escapeHtml(r.flat)}">恢复</button>
              <button class="btn small danger" type="button" data-purge="${escapeHtml(r.batchId)}" data-flat2="${escapeHtml(r.flat)}" title="彻底删除，不可恢复">彻底删除</button>
            </div>
          </div>`;
        }).join('')}
      </div>
    </section>`).join('');
  updateTrashSelUI();
}

$('trashFilter').addEventListener('input', () => {
  state.trashFilter = $('trashFilter').value;
  renderTrash(state.trashRows);
});

$('trashSelAll').addEventListener('change', () => {
  const visible = trashVisibleRows();
  if ($('trashSelAll').checked) visible.forEach((r) => state.trashSel.add(trashKey(r)));
  else visible.forEach((r) => state.trashSel.delete(trashKey(r)));
  renderTrash(state.trashRows);
});

$('trashBody').addEventListener('change', (e) => {
  const cb = e.target.closest('.trash-sel');
  if (!cb) return;
  const key = cb.dataset.key;
  if (cb.checked) state.trashSel.add(key);
  else state.trashSel.delete(key);
  const row = cb.closest('.trash-item');
  if (row) row.classList.toggle('trash-selected', cb.checked);
  updateTrashSelUI();
});

function selectedTrashRows() {
  return state.trashRows.filter((r) => state.trashSel.has(trashKey(r)));
}

$('btnTrashRestoreSel').addEventListener('click', async () => {
  const rows = selectedTrashRows();
  if (!rows.length) return;
  const ok = await confirmDialog({
    title: '恢复所选',
    message: `从回收站恢复选中的 ${rows.length} 项？`,
    detail: '编号已被占用时会自动改号，不会覆盖现有图片。',
    okText: '恢复',
    danger: false
  });
  if (!ok) return;
  let okN = 0, renN = 0, failN = 0;
  for (const r of rows) {
    try {
      const res = await api('/api/trash/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId: r.batchId, flat: r.flat })
      });
      okN += 1;
      if (res.renamed) renN += 1;
    } catch (e) { failN += 1; }
  }
  toast(`已恢复 ${okN}/${rows.length} 项${renN ? `（${renN} 项自动改号）` : ''}${failN ? `，失败 ${failN} 项` : ''}`, failN ? 'warn' : 'ok');
  refreshLibrary();
  refreshGitStatus();
  loadTrash();
});

$('btnTrashPurgeSel').addEventListener('click', async () => {
  const rows = selectedTrashRows();
  if (!rows.length) return;
  const ok = await confirmDialog({
    title: '彻底删除所选',
    message: `彻底删除选中的 ${rows.length} 项？`,
    detail: '此操作不可恢复。',
    okText: '彻底删除'
  });
  if (!ok) return;
  const byBatch = new Map();
  for (const r of rows) {
    if (!byBatch.has(r.batchId)) byBatch.set(r.batchId, []);
    byBatch.get(r.batchId).push(r.flat);
  }
  let failN = 0;
  for (const [batchId, flats] of byBatch) {
    try {
      await api('/api/trash/purge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId, flats })
      });
    } catch (e) { failN += flats.length; }
  }
  toast(failN ? `已删除 ${rows.length - failN} 项，失败 ${failN} 项` : `已彻底删除 ${rows.length} 项`, failN ? 'warn' : 'ok');
  loadTrash();
});

$('trashBody').addEventListener('click', async (e) => {
  const restoreBatch = e.target.closest('[data-restore-batch]');
  if (restoreBatch) {
    const batchId = restoreBatch.dataset.restoreBatch;
    const items = state.trashRows.filter((r) => r.batchId === batchId).length;
    const ok = await confirmDialog({
      title: '整批恢复',
      message: `恢复批次 ${fmtBatchId(batchId)} 的全部 ${items} 项？`,
      detail: '编号已被占用时会自动改号，不会覆盖现有图片。',
      okText: '恢复',
      danger: false
    });
    if (!ok) return;
    try {
      const { results } = await api('/api/trash/restore-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId })
      });
      const okN = results.filter((r) => !r.error).length;
      const renN = results.filter((r) => r.renamed).length;
      toast(`已恢复 ${okN}/${results.length} 项${renN ? `（${renN} 项自动改号）` : ''}`, 'ok');
      refreshLibrary();
      refreshGitStatus();
      loadTrash();
    } catch (e2) { toast(e2.message, 'err'); }
    return;
  }

  const purgeBatch = e.target.closest('[data-purge-batch]');
  if (purgeBatch) {
    const batchId = purgeBatch.dataset.purgeBatch;
    const items = state.trashRows.filter((r) => r.batchId === batchId).length;
    const ok = await confirmDialog({
      title: '彻底删除批次',
      message: `彻底删除批次 ${fmtBatchId(batchId)} 的全部 ${items} 项？`,
      detail: '此操作不可恢复。',
      okText: '彻底删除'
    });
    if (!ok) return;
    try {
      await api('/api/trash/purge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId })
      });
      toast('批次已彻底删除', 'ok');
      loadTrash();
    } catch (e2) { toast(e2.message, 'err'); }
    return;
  }

  const purge = e.target.closest('[data-purge]');
  if (purge) {
    const batchId = purge.dataset.purge;
    const flat = purge.dataset.flat2;
    const ok = await confirmDialog({
      title: '彻底删除',
      message: `彻底删除 ${flat}？`,
      detail: '此操作不可恢复。',
      okText: '彻底删除'
    });
    if (!ok) return;
    try {
      await api('/api/trash/purge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId, flats: [flat] })
      });
      toast('已彻底删除', 'ok');
      loadTrash();
    } catch (e2) { toast(e2.message, 'err'); }
    return;
  }

  const restore = e.target.closest('[data-restore]');
  if (!restore) return;
  try {
    const { restored, renamed } = await api('/api/trash/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchId: restore.dataset.restore, flat: restore.dataset.flat2 })
    });
    toast(renamed ? `编号被占用，已恢复为：${restored}` : `已恢复：${restored}`, 'ok');
    refreshLibrary();
    refreshGitStatus();
    loadTrash();
  } catch (e2) { toast(e2.message, 'err'); }
});

$('btnTrashPurgeAll').addEventListener('click', async () => {
  const batchIds = [...new Set(state.trashRows.map((r) => r.batchId))];
  if (!batchIds.length) return toast('回收站是空的', 'warn');
  const ok = await confirmDialog({
    title: '清空回收站',
    message: `彻底清空回收站的全部 ${batchIds.length} 个批次？`,
    detail: '此操作不可恢复。',
    okText: '清空回收站'
  });
  if (!ok) return;
  try {
    for (const batchId of batchIds) {
      await api('/api/trash/purge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId })
      });
    }
    toast(`已清空回收站（${batchIds.length} 个批次）`, 'ok');
    loadTrash();
  } catch (e) { toast(e.message, 'err'); }
});

/* ---------------- 整理 ---------------- */

$('btnOrganize').addEventListener('click', () => {
  const dirs = sortDirsForSelect(
    [...new Set(state.libAll.map((r) => dirOf(r.rel)))].filter(Boolean)
  );
  const themes = dirs.filter((d) => d.startsWith('emoticon/')).map((d) => d.slice('emoticon/'.length));
  const defaultDir = state.dir && dirs.includes(state.dir) ? state.dir : (dirs[0] || '');

  $('organizeBody').innerHTML = `
    <h4 class="org-title">编号规整</h4>
    <p class="muted">用末尾编号回填空位，尽量少改名：已在连续编号内的文件保持原名。</p>
    <div class="opt-grid">
      <label class="opt">
        <span class="opt-label">选择目录</span>
        <select id="orgDir">${dirs.map((d) => `<option value="${escapeHtml(d)}"${d === defaultDir ? ' selected' : ''}>${escapeHtml(d)}</option>`).join('')}</select>
      </label>
      <div class="opt">
        <span class="opt-label">影响范围</span>
        <div class="callout" id="orgCount" style="margin-top:0"></div>
      </div>
    </div>
    <div class="callout warn" style="margin-top:12px">
      ${icon('warning', 'sm')}
      <span>只有被移动去填补空位的文件会改名，其余文件的旧链接保持不变。建议先同步 Git，确认无误后再操作；「一键规整全部目录」会逐个目录执行，某个目录失败时停止，已完成目录不回滚。</span>
    </div>
    <div class="queue-actions">
      <button class="btn warn" id="btnRenumber" type="button">填补空位（最小改动）</button>
      <button class="btn ghost" id="btnRenumberAll" type="button">一键规整全部目录</button>
    </div>

    <h4 class="org-title" style="margin-top:22px">表情包主题改名</h4>
    <div class="opt-grid">
      <label class="opt">
        <span class="opt-label">现有主题</span>
        <select id="orgTheme">${themes.length
          ? themes.map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('')
          : '<option value="">（暂无表情包主题）</option>'}</select>
      </label>
      <label class="opt">
        <span class="opt-label">新主题名</span>
        <input type="text" id="orgNewTheme" placeholder="例如：流光2" />
      </label>
    </div>
    <div class="callout" id="orgThemePreview"></div>
    <div class="queue-actions">
      <button class="btn warn" id="btnRenameTheme" type="button" ${themes.length ? '' : 'disabled'}>重命名主题</button>
    </div>`;

  const updateOrgCount = () => {
    const dir = $('orgDir').value;
    const n = state.libAll.filter((r) => r.rel.startsWith(dir + '/')).length;
    $('orgCount').innerHTML = `${icon('info', 'sm')}<span>目录内 <b>${n}</b> 个文件；只重命名需要填补空位的文件，其余保持原名</span>`;
  };
  const updateThemePreview = () => {
    const from = $('orgTheme').value;
    const to = $('orgNewTheme').value;
    const safe = sanitizeTheme(to);
    if (!from || !to.trim()) {
      $('orgThemePreview').innerHTML = `${icon('info', 'sm')}<span>输入新主题名后显示最终目录名。</span>`;
      return;
    }
    const exists = state.libAll.some((r) => r.rel.startsWith(`emoticon/${safe}/`)) && safe !== from;
    $('orgThemePreview').innerHTML = exists
      ? `${icon('warning', 'sm')}<span class="warn-text">目标主题「${escapeHtml(safe)}」已存在，无法改名。</span>`
      : `${icon('info', 'sm')}<span>将把「${escapeHtml(from)}」改为「${escapeHtml(safe)}」。</span>`;
  };

  $('orgDir').addEventListener('change', updateOrgCount);
  $('orgTheme').addEventListener('change', updateThemePreview);
  $('orgNewTheme').addEventListener('input', updateThemePreview);
  updateOrgCount();
  updateThemePreview();

  $('btnRenumber').addEventListener('click', async () => {
    const dir = $('orgDir').value;
    const n = state.libAll.filter((r) => r.rel.startsWith(dir + '/')).length;
    const ok = await confirmDialog({
      title: '编号规整（最小改动）',
      message: `用末尾编号回填「${dir}」的空位，尽量少改名？`,
      detail: '只重命名需要填补空位的文件；已在连续编号内的文件保持原名。若目标文件名被占用会中止且不做任何修改。',
      okText: '开始规整'
    });
    if (!ok) return;
    try {
      toast('正在规整…', 'info');
      const r = await api('/api/renumber', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dir })
      });
      const filled = r.filled != null ? r.filled : r.renumbered;
      const kept = r.alreadyInPlace != null ? r.alreadyInPlace : Math.max(0, r.total - r.renumbered);
      const undoPairs = renameUndoPairs(r.mapping);
      toast(`规整完成：共 ${r.total} 个文件，保持 ${kept} 个不变，填补 ${filled} 个空位（重命名 ${r.renumbered} 个）`, 'ok',
        undoPairs.length ? { action: { label: '撤销规整', onClick: () => undoRenamePairs(undoPairs, '编号规整') }, duration: 15000 } : {});
      closeModal('organizePanel');
      refreshLibrary();
      refreshGitStatus();
    } catch (e) { toast(e.message, 'err'); }
  });

  $('btnRenumberAll').addEventListener('click', () => {
    quickRenumber({ all: true }).catch((e) => toast(e.message, 'err'));
  });

  $('btnRenameTheme').addEventListener('click', async () => {
    const from = $('orgTheme').value;
    const to = $('orgNewTheme').value.trim();
    if (!from || !to) return toast('请填写新主题名', 'warn');
    const safe = sanitizeTheme(to);
    if (safe === '默认') return toast('主题名不能为空或全部为非法字符', 'warn');
    if (safe === from) return toast('新旧主题名相同', 'warn');
    if (state.libAll.some((r) => r.rel.startsWith(`emoticon/${safe}/`))) {
      return toast(`目标主题「${safe}」已存在`, 'err');
    }
    const ok = await confirmDialog({
      title: '主题改名',
      message: `把表情包主题「${from}」改名为「${safe}」？`,
      detail: '目录内所有文件随之迁移，旧主题链接会失效。',
      okText: '改名'
    });
    if (!ok) return;
    try {
      const r = await api('/api/rename-theme', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to })
      });
      toast(`已改名：${r.oldRel} → ${r.newRel}（${r.count} 个文件）`, 'ok');
      closeModal('organizePanel');
      refreshLibrary();
      refreshGitStatus();
    } catch (e) { toast(e.message, 'err'); }
  });

  openModal('organizePanel');
});

/* ---------------- 一键编号规整 ---------------- */

function renumberDirLabel(dir) {
  const wp = (state.cfg && state.cfg.classify && state.cfg.classify.wallpaperDir) || 'wallpapers&illustration';
  const s = String(dir || '');
  return s.startsWith(`${wp}/`) ? s.slice(wp.length + 1) : s;
}

/** 参与编号规整的标准目录/表情包主题（只保留含数字编号图片的目录） */
function renumberEligibleDirs() {
  const c = (state.cfg && state.cfg.classify) || {};
  const wp = c.wallpaperDir || 'wallpapers&illustration';
  const em = c.emoticonDir || 'emoticon';
  const known = new Set([
    `${wp}/heng`, `${wp}/shu`, `${wp}/avatar`,
    c.temporaryDir || `${wp}/temporary`
  ]);
  const dirs = [...new Set((state.libAll || []).map((r) => dirOf(r.rel)).filter(Boolean))]
    .filter((d) => known.has(d) || d.startsWith(`${em}/`))
    .filter((d) => (state.libAll || []).some((r) => dirOf(r.rel) === d && /^\d+\.\w+$/.test(r.name)));
  return sortDirsForSelect(dirs);
}

/** 预估一个目录按“末尾编号回填空位”会改多少张 */
function renumberPlanOf(dir) {
  const nums = (state.libAll || [])
    .filter((r) => dirOf(r.rel) === dir && /^\d+\.\w+$/.test(r.name))
    .map((r) => parseInt(r.name, 10))
    .filter((n) => Number.isFinite(n));
  const total = nums.length;
  if (!total) return { dir, total: 0, gaps: 0, rename: 0, kept: 0 };
  const occupied = new Set();
  let kept = 0;
  for (const n of nums) {
    if (n >= 1 && n <= total && !occupied.has(n)) {
      occupied.add(n);
      kept += 1;
    }
  }
  const gaps = total - occupied.size;
  return { dir, total, gaps, rename: gaps, kept };
}

/**
 * 一键编号规整：
 *  - 指定目录/父目录时规整该范围内目录；
 *  - 未指定目录或 opts.all=true 时规整全部标准目录；
 *  - 逐目录调用 /api/renumber（最小改动），失败停止并汇报已完成部分。
 */
async function quickRenumber(opts = {}) {
  if (!state.libAll.length) return toast('图片库尚未加载完成，请稍后重试', 'warn');
  const allDirs = renumberEligibleDirs();
  let dirs;
  if (opts.all || !state.dir) {
    dirs = allDirs;
  } else {
    dirs = allDirs.filter((d) => d === state.dir || d.startsWith(`${state.dir}/`));
  }
  const plans = dirs.map(renumberPlanOf).filter((p) => p.rename > 0);
  if (!plans.length) {
    return toast(opts.all || !state.dir ? '全部目录编号已连续，无需规整' : '当前范围编号已连续，无需规整', 'warn');
  }

  const totalRename = plans.reduce((s, p) => s + p.rename, 0);
  const totalKept = plans.reduce((s, p) => s + p.kept, 0);
  const preview = plans.slice(0, 6)
    .map((p) => `${renumberDirLabel(p.dir)}：改名 ${p.rename} / 保持 ${p.kept}`)
    .join('；') + (plans.length > 6 ? `；等共 ${plans.length} 个目录` : '');
  const scope = plans.length === 1
    ? `「${renumberDirLabel(plans[0].dir)}」`
    : (opts.all || !state.dir ? `全部 ${plans.length} 个目录` : `${plans.length} 个目录`);
  const ok = await confirmDialog({
    title: '一键编号规整',
    message: `规整${scope}的编号？`,
    detail: `${preview}。合计预计重命名 ${totalRename} 张、保持 ${totalKept} 张；只有需填补空位的文件会改名，旧链接可能失效。逐目录执行，某个目录失败时停止，已完成目录不回滚。`,
    okText: '开始规整'
  });
  if (!ok) return;

  const results = [];
  try {
    toast('正在规整…', 'info');
    for (const p of plans) {
      const r = await api('/api/renumber', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dir: p.dir })
      });
      results.push({ dir: p.dir, ...r });
    }
    const renamed = results.reduce((s, r) => s + (r.renumbered || 0), 0);
    const filled = results.reduce((s, r) => s + (r.filled || 0), 0);
    const kept = results.reduce((s, r) => s + (r.alreadyInPlace || 0), 0);
    const undoPairs = results.flatMap((r) => renameUndoPairs(r.mapping));
    toast(`规整完成：${results.length} 个目录，填补 ${filled} 个空位，重命名 ${renamed} 张，保持 ${kept} 张`, 'ok',
      undoPairs.length ? { action: { label: '撤销规整', onClick: () => undoRenamePairs(undoPairs, '编号规整') }, duration: 15000 } : {});
    closeModal('organizePanel');
    await refreshLibrary();
    refreshGitStatus();
  } catch (e) {
    const failed = plans[results.length];
    const done = results.length;
    const undoPairs = results.flatMap((r) => renameUndoPairs(r.mapping));
    let msg = e.message;
    if (failed && /目标文件名已被占用/.test(msg)) {
      msg = `${renumberDirLabel(failed.dir)}：${msg}`;
    }
    toast(`规整中断${failed ? `（${renumberDirLabel(failed.dir)}）` : ''}：${msg}${done ? `；已完成 ${done} 个目录` : ''}`, 'err',
      undoPairs.length ? { action: { label: '撤销已完成部分', onClick: () => undoRenamePairs(undoPairs, '编号规整') }, duration: 15000 } : {});
    closeModal('organizePanel');
    await refreshLibrary();
    refreshGitStatus();
  }
}

$('btnQuickRenumber').addEventListener('click', () => {
  quickRenumber().catch((e) => toast(e.message, 'err'));
});

/* ---------------- 图片顺序管理 ---------------- */

/** 目录内全部编号图片的目标编号（沿用当前已有的编号集合，升序） */
function orderTargetNumbers() {
  return state.order.original
    .map((it) => parseInt(it.name, 10))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
}

/** 当前顺序相对原顺序会有多少张图片需要改名 */
function orderMovedCount() {
  const slots = orderTargetNumbers();
  let moved = 0;
  state.order.items.forEach((it, i) => {
    if (slots[i] !== parseInt(it.name, 10)) moved += 1;
  });
  return moved;
}

function updateOrderStats() {
  const stats = $('orderStats');
  const save = $('btnOrderSave');
  const reset = $('btnOrderReset');
  if (!stats) return;
  const total = state.order.items.length;
  const moved = orderMovedCount();
  if (state.order.duplicate) {
    stats.innerHTML = `${icon('warning', 'sm')}<span class="warn-text">目录内存在重复编号，请先在“整理 → 填补空位”中整理编号。</span>`;
    if (save) save.disabled = true;
    if (reset) reset.disabled = moved === 0;
    return;
  }
  stats.innerHTML = `${icon('info', 'sm')}<span>共 <b>${total}</b> 张；保存后将重命名 <b>${moved}</b> 张，其余保持原名</span>`;
  if (save) save.disabled = total < 2 || moved === 0;
  if (reset) reset.disabled = moved === 0;
}

function renderOrderList() {
  const list = $('orderList');
  if (!list) return;
  const items = state.order.items;
  if (!items.length) {
    list.innerHTML = '<div class="empty">该目录没有可排序的编号图片</div>';
    updateOrderStats();
    return;
  }
  const moved = orderMovedCount();
  const canQuickSwap = moved === 0 && !state.order.duplicate;
  list.innerHTML = items.map((it, i) => {
    const v = it.mtime ? `&v=${Math.round(it.mtime)}` : '';
    const thumb = `/api/thumb?p=${encodeURIComponent(it.rel)}&w=160${v}`;
    const dim = it.w && it.h ? `${it.w}×${it.h} · ` : '';
    return `<div class="order-row${state.order.dragging === it.name ? ' dragging' : ''}"
        draggable="true" data-name="${escapeHtml(it.name)}">
      <span class="order-handle" title="拖动排序" aria-hidden="true">⠿</span>
      <input class="order-pos" type="number" min="1" max="${items.length}" value="${i + 1}"
        data-name="${escapeHtml(it.name)}" title="输入目标序号后按回车交换位置"
        aria-label="输入 ${escapeHtml(it.name)} 的目标序号，回车交换" />
      <img loading="lazy" src="${thumb}" alt="" />
      <div class="order-info">
        <div class="order-name" title="${escapeHtml(it.rel)}">${escapeHtml(it.name)}</div>
        <div class="muted">${dim}${fmtSize(it.size || 0)}</div>
      </div>
      <div class="order-btns">
        <button class="icon-btn" type="button" data-order-swap
          title="${canQuickSwap ? '与另一张交换位置' : '请先保存/重置顺序或整理重复编号，再使用快捷交换'}"
          ${canQuickSwap ? '' : 'disabled'}>${icon('swap', 'sm')}</button>
        <button class="icon-btn" type="button" data-order-move="-1" title="上移" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button class="icon-btn" type="button" data-order-move="1" title="下移" ${i === items.length - 1 ? 'disabled' : ''}>↓</button>
      </div>
    </div>`;
  }).join('');
  updateOrderStats();
}

function loadOrderDir(dir) {
  const rows = state.libAll
    .filter((r) => dirOf(r.rel) === dir && /^\d+\.\w+$/.test(r.name))
    .sort((a, b) => {
      const na = parseInt(a.name, 10);
      const nb = parseInt(b.name, 10);
      return na - nb || a.name.localeCompare(b.name);
    });
  const numbers = rows.map((r) => parseInt(r.name, 10));
  state.order = {
    dir,
    items: rows.slice(),
    original: rows.slice(),
    dragging: '',
    duplicate: new Set(numbers).size !== numbers.length
  };
  renderOrderList();
}

async function saveOrder() {
  const { dir, items, duplicate } = state.order;
  const moved = orderMovedCount();
  if (duplicate) return toast('目录内存在重复编号，请先整理编号', 'warn');
  if (items.length < 2) return toast('该目录图片太少，无需排序', 'warn');
  if (!moved) return toast('顺序没有变化', 'warn');
  const ok = await confirmDialog({
    title: '保存图片顺序',
    message: `保存「${dir}」的新顺序？`,
    detail: `将重命名 ${moved} 张图片，旧链接会变化；其余 ${items.length - moved} 张保持原名。`,
    okText: '保存顺序'
  });
  if (!ok) return;
  try {
    const r = await api('/api/reorder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir, order: items.map((it) => it.name) })
    });
    const undoPairs = renameUndoPairs(r.mapping);
    toast(`顺序已保存：重命名 ${r.renumbered} 张（共 ${r.total} 张）`, 'ok',
      undoPairs.length ? { action: { label: '撤销排序', onClick: () => undoRenamePairs(undoPairs, '手动排序') }, duration: 15000 } : {});
    closeModal('orderPanel', true);
    refreshLibrary();
    refreshGitStatus();
  } catch (e) {
    let msg = e.message;
    if (/HTTP 404/.test(e.message)) {
      msg = '保存接口不可用：请完整退出并重启图床管理器（当前进程可能是旧版本）';
    } else if (/必须包含目录内全部编号图片|无效或重复文件/.test(e.message)) {
      msg = '目录内容已变化（可能有新图或删图），请点“刷新”更新列表后重试';
    } else if (/重复编号/.test(e.message)) {
      msg = '目录内存在重复编号，请先在“整理 → 填补空位”中整理编号';
    }
    toast(msg, 'err');
  }
}

function setupOrderDrag() {
  const list = $('orderList');
  if (!list) return;

  list.addEventListener('dragstart', (e) => {
    const row = e.target.closest('.order-row');
    if (!row || e.target.closest('button, input, select, textarea') || !e.dataTransfer) {
      e.preventDefault();
      return;
    }
    state.order.dragging = row.dataset.name;
    row.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', row.dataset.name);
  });

  list.addEventListener('dragend', () => {
    state.order.dragging = '';
    list.querySelectorAll('.order-row').forEach((r) => r.classList.remove('dragging', 'drop-before', 'drop-after'));
  });

  list.addEventListener('dragover', (e) => {
    if (!state.order.dragging) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const row = e.target.closest('.order-row');
    list.querySelectorAll('.order-row').forEach((r) => r.classList.remove('drop-before', 'drop-after'));
    if (!row) return;
    const rect = row.getBoundingClientRect();
    row.classList.add(e.clientY < rect.top + rect.height / 2 ? 'drop-before' : 'drop-after');
  });

  list.addEventListener('dragleave', (e) => {
    if (e.relatedTarget && list.contains(e.relatedTarget)) return;
    list.querySelectorAll('.order-row').forEach((r) => r.classList.remove('drop-before', 'drop-after'));
  });

  list.addEventListener('drop', (e) => {
    e.preventDefault();
    const dragging = state.order.dragging || e.dataTransfer.getData('text/plain');
    const row = e.target.closest('.order-row');
    list.querySelectorAll('.order-row').forEach((r) => r.classList.remove('dragging', 'drop-before', 'drop-after'));
    state.order.dragging = '';
    if (!dragging) return;

    const from = state.order.items.findIndex((it) => it.name === dragging);
    if (from < 0) return;

    let to;
    if (row) {
      const idx = state.order.items.findIndex((it) => it.name === row.dataset.name);
      if (idx < 0) return;
      const rect = row.getBoundingClientRect();
      to = e.clientY < rect.top + rect.height / 2 ? idx : idx + 1;
    } else {
      to = state.order.items.length;
    }
    if (from < to) to -= 1;
    if (to === from) { renderOrderList(); return; }
    const [moved] = state.order.items.splice(from, 1);
    state.order.items.splice(to, 0, moved);
    renderOrderList();
  });

  // 直接在序号框输入目标位置：回车或失焦后与目标位置交换（只改两张图）
  const applyOrderPosition = (input) => {
    if (!input || input.dataset.applied === '1') return;
    const items = state.order.items;
    const from = items.findIndex((it) => it.name === input.dataset.name);
    if (from < 0) return;
    const raw = input.value.trim();
    if (!raw) { renderOrderList(); return; }
    const target = Math.round(Number(raw));
    if (!Number.isFinite(target)) { renderOrderList(); return; }
    const to = Math.max(0, Math.min(items.length - 1, target - 1));
    if (to === from) { renderOrderList(); return; }
    // 与目标位置交换，而不是整体顺延：只影响两张图，改名代价最小
    input.dataset.applied = '1'; // 防止回车后的 blur/change 再交换回去
    const movedName = items[from].name;
    [items[from], items[to]] = [items[to], items[from]];
    renderOrderList();
    const nextInput = [...list.querySelectorAll('.order-pos')].find((el) => el.dataset.name === movedName);
    if (nextInput) { nextInput.focus(); nextInput.select(); }
  };

  list.addEventListener('change', (e) => {
    const input = e.target.closest('.order-pos');
    if (input) applyOrderPosition(input);
  });

  list.addEventListener('keydown', (e) => {
    const input = e.target.closest('.order-pos');
    if (!input) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      applyOrderPosition(input);
      input.blur();
    } else if (e.key === 'Escape') {
      e.stopPropagation(); // 只重置输入，不关闭整个面板
      renderOrderList();
    }
  });

  list.addEventListener('click', (e) => {
    const row = e.target.closest('.order-row');
    if (!row) return;
    if (e.target.closest('[data-order-swap]')) {
      const item = state.order.items.find((it) => it.name === row.dataset.name);
      if (item) openSwapPanel(item.rel).catch((err) => toast(err.message, 'err'));
      return;
    }
    const btn = e.target.closest('[data-order-move]');
    if (!btn) return;
    const idx = state.order.items.findIndex((it) => it.name === row.dataset.name);
    const to = idx + Number(btn.dataset.orderMove);
    if (idx < 0 || to < 0 || to >= state.order.items.length) return;
    const [moved] = state.order.items.splice(idx, 1);
    state.order.items.splice(to, 0, moved);
    renderOrderList();
  });
}

async function openOrderPanel() {
  // 每次都拉一次最新列表：外部工具刚上传的新图也能进入排序面板
  await refreshLibrary();
  const dirs = sortDirsForSelect(
    [...new Set(
      state.libAll
        .filter((r) => /^\d+\.\w+$/.test(r.name))
        .map((r) => dirOf(r.rel))
        .filter(Boolean)
    )]
  );
  if (!dirs.length) return toast('图库中没有可排序的编号图片', 'warn');
  // 优先跟随当前目录树；没有具体目录时按“横 → 竖 → 方 → 表情包 → 其他”取第一个
  const defaultDir = state.dir && dirs.includes(state.dir) ? state.dir : dirs[0];

  $('orderBody').innerHTML = `
    <div class="opt-grid">
      <label class="opt">
        <span class="opt-label">选择目录</span>
        <select id="orderDir">${dirs.map((d) =>
          `<option value="${escapeHtml(d)}"${d === defaultDir ? ' selected' : ''}>${escapeHtml(d)}</option>`).join('')}</select>
      </label>
      <div class="opt">
        <span class="opt-label">影响范围</span>
        <div class="callout" id="orderStats" style="margin-top:0"></div>
      </div>
    </div>
    <div class="callout warn" style="margin-top:12px">
      ${icon('warning', 'sm')}
      <span>拖动行、使用 ↑/↓、点每行 ⇄ 与同目录另一张立即交换（二次确认并展示两张预览），或直接修改每行左侧序号后按回车与目标位置交换（只改两张图）。保存后按新顺序改写编号，旧链接可能变化；位置未变的图片保持原名。</span>
    </div>
    <div class="order-list" id="orderList" aria-label="图片顺序列表"></div>
    <div class="queue-actions">
      <button class="btn ghost" id="btnOrderRefresh" type="button">刷新</button>
      <button class="btn ghost" id="btnOrderReset" type="button">重置</button>
      <button class="btn primary" id="btnOrderSave" type="button">保存顺序</button>
    </div>`;

  loadOrderDir(defaultDir);
  setupOrderDrag();

  $('orderDir').addEventListener('change', async () => {
    const next = $('orderDir').value;
    if (next === state.order.dir) return;
    if (orderMovedCount() > 0) {
      const ok = await confirmDialog({
        title: '切换目录',
        message: '当前顺序尚未保存，切换后将丢弃修改？',
        okText: '丢弃并切换'
      });
      if (!ok) { $('orderDir').value = state.order.dir; return; }
    }
    loadOrderDir(next);
  });

  $('btnOrderRefresh').addEventListener('click', async () => {
    if (orderMovedCount() > 0) {
      const ok = await confirmDialog({
        title: '刷新顺序列表',
        message: '当前顺序尚未保存，刷新后将丢弃修改？',
        okText: '丢弃并刷新'
      });
      if (!ok) return;
    }
    const keepDir = state.order.dir;
    await refreshLibrary();
    const stillExists = state.libAll.some((r) => dirOf(r.rel) === keepDir && /^\d+\.\w+$/.test(r.name));
    if (stillExists) loadOrderDir(keepDir);
    else await openOrderPanel();
  });

  $('btnOrderReset').addEventListener('click', () => {
    if (!state.order.original.length) return;
    state.order.items = state.order.original.slice();
    renderOrderList();
  });

  $('btnOrderSave').addEventListener('click', saveOrder);
  openModal('orderPanel');
}

setModalGuard('orderPanel',
  () => state.order.original.length > 0 && orderMovedCount() > 0,
  '图片顺序尚未保存，关闭后将丢弃刚才的调整。',
  '可以点“保存顺序”，或选择放弃本次调整。');

$('btnOrder').addEventListener('click', () => {
  openOrderPanel().catch((e) => toast(e.message, 'err'));
});

/* ---------------- 快捷交换顺序 ---------------- */

let swapState = null;

/** 当前图片的元数据：优先当前图库列表，其次灯箱自定义行，最后按路径兜底 */
function swapRowOf(rel) {
  const fromLib = (state.libAll || []).find((r) => r.rel === rel);
  if (fromLib) return fromLib;
  const lb = state.lb && state.lb.rows ? state.lb.rows.get(rel) : null;
  return lb || { rel, name: String(rel || '').split('/').pop() };
}

function swapDirOf(rel) {
  return String(rel || '').split('/').slice(0, -1).join('/');
}

/** 同目录全部数字编号图片，按当前编号升序 */
function swapDirRows(dir) {
  return (state.libAll || [])
    .filter((r) => swapDirOf(r.rel) === dir && /^\d+\.\w+$/.test(r.name))
    .sort((a, b) => {
      const na = parseInt(a.name, 10);
      const nb = parseInt(b.name, 10);
      return na - nb || a.name.localeCompare(b.name);
    });
}

function swapMeta(row) {
  const bits = [];
  const no = parseInt(row && row.name, 10);
  if (Number.isFinite(no)) bits.push(`序号 ${no}`);
  if (row && row.w && row.h) bits.push(`${row.w}×${row.h}`);
  if (row && row.size) bits.push(fmtSize(row.size));
  return bits.join(' · ') || '—';
}

function swapTargetCardHtml() {
  const target = swapState.rows.find((r) => r.rel === swapState.targetRel);
  if (!target) {
    return `<div class="swap-card target-empty" id="swapTargetCard">
      <div class="swap-card-title"><span>交换对象</span><span class="flex-sp"></span><span>未选择</span></div>
      <div class="swap-holder">从下方选择另一张同目录图片…</div>
    </div>`;
  }
  return `<div class="swap-card" id="swapTargetCard">
    <div class="swap-card-title"><span>交换对象</span><span class="flex-sp"></span><span>${escapeHtml(swapMeta(target))}</span></div>
    <img src="${previewUrl(target.rel, 720)}" alt="${escapeHtml(target.name)}" />
    <div class="swap-name">${escapeHtml(target.name)}</div>
    <div class="muted">${escapeHtml(swapMeta(target))}</div>
  </div>`;
}

function updateSwapTargetCard() {
  const card = $('swapTargetCard');
  if (card) card.outerHTML = swapTargetCardHtml();
  const next = $('swapNext');
  if (next) next.disabled = !swapState.targetRel || swapState.sourceIdx < 0 || swapState.duplicate;
}

function filterSwapCandidates() {
  const q = String((swapState && swapState.search) || '').trim().toLowerCase();
  document.querySelectorAll('#swapCandidates .swap-candidate').forEach((el) => {
    el.hidden = !!q && !String(el.dataset.search || '').includes(q);
  });
}

function renderSwapPick() {
  const s = swapState;
  if (!s) return;
  const src = s.rows.find((r) => r.rel === s.sourceRel) || s.source;
  const candidates = s.rows.filter((r) => r.rel !== s.sourceRel);
  const canSwap = s.sourceIdx >= 0 && !s.duplicate && candidates.length > 0;
  const cards = candidates.map((r) => `
    <button type="button" class="swap-candidate${r.rel === s.targetRel ? ' selected' : ''}"
      data-swap-target="${escapeHtml(r.rel)}"
      aria-pressed="${r.rel === s.targetRel ? 'true' : 'false'}"
      data-search="${escapeHtml(`${r.name} ${r.rel}`.toLowerCase())}">
      <img loading="lazy" src="${previewUrl(r.rel, 240)}" alt="" />
      <span class="name">${escapeHtml(r.name)}</span>
      <span class="muted">${escapeHtml(swapMeta(r))}</span>
    </button>`).join('');

  let warning = '';
  if (s.sourceIdx < 0) {
    warning = `<div class="callout warn">${icon('warning', 'sm')}<span>当前图片不是数字编号（或目录中已找不到），无法参与顺序交换。请先把它整理为 4 位数字编号。</span></div>`;
  } else if (s.duplicate) {
    warning = `<div class="callout warn">${icon('warning', 'sm')}<span>目录内存在重复编号，请先在“整理 → 填补空位”中整理编号后再交换。</span></div>`;
  } else if (!candidates.length) {
    warning = `<div class="callout warn">${icon('warning', 'sm')}<span>同目录没有其他数字编号图片，无需交换。</span></div>`;
  }

  $('swapBody').innerHTML = `
    <div class="swap-pair">
      <div class="swap-card">
        <div class="swap-card-title"><span>当前图片</span><span class="flex-sp"></span><span>${escapeHtml(s.dir)}</span></div>
        <img src="${previewUrl(s.sourceRel, 720)}" alt="${escapeHtml(src.name || '')}" />
        <div class="swap-name">${escapeHtml(src.name || s.sourceRel)}</div>
        <div class="muted">${escapeHtml(swapMeta(src))}</div>
      </div>
      <div class="swap-arrow" aria-hidden="true">⇄</div>
      ${swapTargetCardHtml()}
    </div>
    ${warning}
    ${canSwap ? `<div class="swap-candidates">
      <div class="swap-candidates-head">
        <span>选择同目录的另一张图片</span>
        <span class="muted">共 ${candidates.length} 张</span>
        <span class="flex-sp"></span>
        ${candidates.length > 12 ? `<input type="search" id="swapSearch" class="search swap-search"
          placeholder="搜索文件名或序号…" value="${escapeHtml(s.search || '')}" />` : ''}
      </div>
      <div class="swap-candidate-grid" id="swapCandidates">${cards}</div>
    </div>` : ''}`;

  $('swapFoot').innerHTML = `
    <button class="btn ghost" id="swapCancel" type="button">取消</button>
    <button class="btn primary" id="swapNext" type="button"${canSwap && s.targetRel ? '' : ' disabled'}>下一步：确认交换</button>`;
  filterSwapCandidates();
}

function renderSwapConfirm() {
  const s = swapState;
  if (!s) return;
  const src = s.rows.find((r) => r.rel === s.sourceRel) || s.source;
  const target = s.rows.find((r) => r.rel === s.targetRel);
  if (!target) { s.step = 'pick'; renderSwapPick(); return; }
  const card = (label, row) => `<div class="swap-confirm-card">
    <div class="swap-card-title"><span>${label}</span></div>
    <img src="${previewUrl(row.rel, 1200)}" alt="${escapeHtml(row.name)}" />
    <div class="name">${escapeHtml(row.name)}</div>
    <div class="muted">${escapeHtml(swapMeta(row))}</div>
    <div class="muted">${escapeHtml(row.rel)}</div>
  </div>`;
  $('swapBody').innerHTML = `
    <div class="swap-confirm-grid">
      ${card('图片 A（当前）', src)}
      <div class="swap-confirm-arrow" aria-hidden="true">⇄</div>
      ${card('图片 B（交换对象）', target)}
    </div>
    <div class="callout warn">
      ${icon('warning', 'sm')}
      <span>确认后两张图片的编号/文件名互换，其他图片保持原名；这两张图片的旧链接会失效。操作会立即写入磁盘并记录到操作历史。</span>
    </div>`;
  $('swapFoot').innerHTML = `
    <button class="btn ghost" id="swapBack" type="button">返回重选</button>
    <button class="btn primary" id="swapConfirm" type="button">确认交换</button>`;
  $('swapBody').scrollTop = 0;
  setTimeout(() => { if ($('swapConfirm')) $('swapConfirm').focus(); }, 0);
}

function renderSwapPanel() {
  if (!swapState) return;
  if (swapState.step === 'confirm') renderSwapConfirm();
  else renderSwapPick();
}

/**
 * 打开“交换顺序”面板：选定同目录另一张图片 → 二次确认 → 立即交换编号。
 * @param {string} rel 当前图片
 * @param {object} [opts] { fromLightbox:boolean, targetRel?:string }
 */
async function openSwapPanel(rel, opts = {}) {
  if (!rel) return toast('请先选择图片', 'warn');
  try {
    await refreshLibrary();
  } catch (e) {
    return toast(`图片库加载失败：${e.message}`, 'err');
  }
  const dir = swapDirOf(rel);
  const rows = swapDirRows(dir);
  const sourceIdx = rows.findIndex((r) => r.rel === rel);
  const source = sourceIdx >= 0 ? rows[sourceIdx] : swapRowOf(rel);
  const numbers = rows.map((r) => parseInt(r.name, 10));
  const duplicate = new Set(numbers).size !== numbers.length;
  let targetRel = opts.targetRel || '';
  if (targetRel && !rows.some((r) => r.rel === targetRel && r.rel !== rel)) targetRel = '';

  swapState = {
    dir,
    rows,
    sourceRel: rel,
    source: { ...source, rel },
    sourceIdx,
    duplicate,
    targetRel,
    search: '',
    step: 'pick',
    busy: false
  };
  $('swapPanel').style.zIndex = opts.fromLightbox ? '135' : '';
  $('swapDir').textContent = dir || '—';
  renderSwapPanel();
  onModalClose('swapPanel', () => {
    swapState = null;
    $('swapPanel').style.zIndex = '';
  });
  openModal('swapPanel');
}

async function executeSwap() {
  const s = swapState;
  if (!s || s.busy) return;
  const a = s.rows.findIndex((r) => r.rel === s.sourceRel);
  const b = s.rows.findIndex((r) => r.rel === s.targetRel);
  if (a < 0 || b < 0 || a === b) {
    return toast('图片信息已变化，请返回重选', 'warn');
  }
  const order = s.rows.map((r) => r.name);
  [order[a], order[b]] = [order[b], order[a]];
  const srcName = s.rows[a].name;
  const targetName = s.rows[b].name;
  s.busy = true;
  const btn = $('swapConfirm');
  if (btn) { btn.disabled = true; btn.textContent = '交换中…'; }

  const wasLb = !$('lightbox').hidden;
  const lbRel = wasLb ? state.lb.list[state.lb.pos] : '';
  try {
    const r = await api('/api/reorder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: s.dir, order })
    });
    const mapping = new Map((r.mapping || []).map(([from, to]) => [from, to]));
    const undoPairs = renameUndoPairs(r.mapping);
    closeModal('swapPanel');
    toast(`交换完成：${srcName} ↔ ${targetName}（重命名 ${r.renumbered} 张）`, 'ok',
      undoPairs.length ? { action: { label: '撤销交换', onClick: () => undoRenamePairs(undoPairs, '交换') }, duration: 15000 } : {});
    await refreshLibrary();
    refreshGitStatus();
    if (!$('orderPanel').hidden && state.order && state.order.dir === s.dir) {
      loadOrderDir(s.dir);
    }
    if (wasLb) {
      // 当前大图若正好是被交换的图片，按 mapping 跟随到新路径；
      // 若映射缺失且旧路径已不存在，则只关闭灯箱，避免停留在失效链接。
      const mapped = lbRel ? mapping.get(lbRel) : '';
      const stillThere = lbRel && (state.libAll || []).some((r) => r.rel === lbRel);
      const nextRel = mapped || (stillThere ? lbRel : '');
      const wasPushed = lbPushedHistory;
      closeLightbox(false, true);
      if (nextRel) {
        openLightbox(nextRel, { fromUrl: true });
        lbPushedHistory = wasPushed;
        syncUrlState('replace');
      } else {
        syncUrlState('replace');
      }
    }
  } catch (e) {
    s.busy = false;
    if (btn) { btn.disabled = false; btn.textContent = '确认交换'; }
    let msg = e.message;
    if (/必须包含目录内全部编号图片|无效或重复文件/.test(msg)) {
      msg = '目录内容已变化（可能有新图、删图或改名），请返回重选或刷新后重试';
    } else if (/重复编号/.test(msg)) {
      msg = '目录内存在重复编号，请先在“整理 → 填补空位”中整理编号';
    }
    toast(msg, 'err');
  }
}

$('swapBody').addEventListener('click', (e) => {
  const cand = e.target.closest('[data-swap-target]');
  if (!cand || !swapState || swapState.step !== 'pick') return;
  swapState.targetRel = cand.dataset.swapTarget;
  $('swapBody').querySelectorAll('.swap-candidate').forEach((el) => {
    const on = el === cand;
    el.classList.toggle('selected', on);
    el.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  updateSwapTargetCard();
});

$('swapBody').addEventListener('input', (e) => {
  if (e.target.id !== 'swapSearch' || !swapState) return;
  swapState.search = e.target.value;
  filterSwapCandidates();
});

$('swapFoot').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn || !swapState) return;
  if (btn.id === 'swapCancel') closeModal('swapPanel');
  else if (btn.id === 'swapNext') {
    if (!swapState.targetRel) return toast('请先选择交换对象', 'warn');
    swapState.step = 'confirm';
    renderSwapPanel();
  } else if (btn.id === 'swapBack') {
    swapState.step = 'pick';
    renderSwapPanel();
  } else if (btn.id === 'swapConfirm') {
    executeSwap();
  }
});

/* ================================================================
 * 8. 统计 / 设置 / Git / 初始化
 * ================================================================ */

const PALETTE = ['#66ccff', '#7c9cf0', '#33bfa3', '#e8a33d', '#e86a6a', '#8fa3bf', '#b48beb'];

async function refreshStats() {
  try {
    state.stats = await api('/api/stats');
    renderStats(state.stats);
  } catch (e) {
    toast(`统计加载失败：${e.message}`, 'err');
  }
}

function renderStats(s) {
  const formatCount = Object.keys(s.byFormat).length;
  // 磁盘剩余（statfs 不可用的平台返回 null，自动隐藏该卡）
  const diskCard = s.disk
    ? `<div class="stat-card">
         <span class="stat-icon tone-gray">${icon('drive')}</span>
         <div class="stat-body">
           <div class="stat-num">${fmtSize(s.disk.free)}</div>
           <div class="stat-label" title="磁盘剩余 / 总容量">剩余 / 共 ${fmtSize(s.disk.total)}</div>
           <div class="usage-track"><div class="usage-fill${s.disk.total - s.disk.free > 0 ? '' : ' zero'}"
             style="width:${Math.min(100, ((s.disk.total - s.disk.free) / Math.max(1, s.disk.total)) * 100).toFixed(1)}%"></div></div>
         </div>
       </div>`
    : '';
  const card = (ic, tone, num, label) => `
    <div class="stat-card">
      <span class="stat-icon${tone ? ` ${tone}` : ''}">${icon(ic)}</span>
      <div class="stat-body">
        <div class="stat-num">${num}</div>
        <div class="stat-label">${label}</div>
      </div>
    </div>`;
  $('statCards').innerHTML = [
    card('image', '', s.total.count, '图片总数'),
    card('folder', 'tone-green', s.total.sizeText, '占用空间'),
    card('grid', 'tone-purple', s.categoryCount, '分类数'),
    card('convert', 'tone-orange', formatCount, '格式数')
  ].join('') + diskCard;

  // —— 分类环形图（纯 SVG）——
  const cats = Object.entries(s.byCategory).sort((a, b) => b[1].count - a[1].count);
  const total = Math.max(1, s.total.count);
  const R = 40, C = 2 * Math.PI * R;
  let offset = 0;
  const segs = cats.map(([cat, v], i) => {
    const frac = v.count / total;
    const seg = `<circle r="${R}" cx="60" cy="60" fill="none" stroke="${PALETTE[i % PALETTE.length]}"
      stroke-width="16" stroke-dasharray="${(frac * C).toFixed(2)} ${(C - frac * C).toFixed(2)}"
      stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 60 60)" />`;
    offset += frac * C;
    return seg;
  }).join('');
  const legend = cats.map(([cat, v], i) => `
    <button class="legend-item" type="button" data-cat="${escapeHtml(cat)}" title="${escapeHtml(CAT_NAMES[cat] || cat)}：${v.count} 张 · ${escapeHtml(v.sizeText || fmtSize(v.size))}">
      <span class="legend-dot" style="background:${PALETTE[i % PALETTE.length]}"></span>
      <span class="legend-name">${escapeHtml(CAT_NAMES[cat] || cat)}</span>
      <span class="legend-val">${v.count} 张</span>
      <span class="legend-pct">${(v.count / total * 100).toFixed(1)}%</span>
    </button>`).join('');
  $('donutWrap').innerHTML = `
    <div class="donut-svg">
      <svg viewBox="0 0 120 120" width="150" height="150" role="img" aria-label="分类占比环形图">${segs}</svg>
      <div class="donut-center"><b>${s.total.count}</b><span>张图片</span></div>
    </div>
    <div class="legend">${legend || '<span class="muted">暂无数据</span>'}</div>`;

  // —— 格式分布 ——
  const fmts = Object.entries(s.byFormat).sort((a, b) => b[1].count - a[1].count);
  const maxN = Math.max(1, ...fmts.map(([, v]) => v.count));
  $('fmtBars').innerHTML = fmts.map(([f, v]) => `
    <button class="bar-row clickable" type="button" data-format="${escapeHtml(f)}">
      <span>${escapeHtml(f.toUpperCase())}</span>
      <div class="bar-track"><div class="bar-fill" style="width:${(v.count / maxN * 100).toFixed(1)}%"></div></div>
      <span class="bar-val"><b>${v.count}</b> 张 · ${fmtSize(v.size)}</span>
    </button>`).join('') || '<div class="empty">暂无数据</div>';

  // —— 分类明细 ——
  $('catDetail').innerHTML = cats.map(([cat, v], i) => `
    <button class="cat-detail-row" type="button" data-cat="${escapeHtml(cat)}">
      <span class="cat-detail-name">
        <span class="legend-dot" style="background:${PALETTE[i % PALETTE.length]}"></span>${escapeHtml(CAT_NAMES[cat] || cat)}
      </span>
      <div class="cat-detail-usage">
        <div class="usage-head">
          <span>编号 ${String(v.maxNumber).padStart(4, '0')} / ${v.cap}</span>
          <span>${v.usage}%</span>
        </div>
        <div class="usage-track"><div class="usage-fill" style="width:${Math.min(100, v.usage)}%"></div></div>
      </div>
      <span class="cat-detail-val"><b>${v.count}</b> 张 · ${escapeHtml(v.sizeText || fmtSize(v.size))}</span>
    </button>`).join('') || '<div class="empty">暂无数据</div>';

  // —— 最近更新 ——
  $('recentList').innerHTML = s.latest.map((r) => {
    const name = String(r.rel).split('/').pop();
    return `
      <button class="recent-row" type="button" data-rel="${escapeHtml(r.rel)}">
        <img class="recent-thumb" loading="lazy" alt="" src="/api/thumb?p=${encodeURIComponent(r.rel)}&w=108&v=${Math.round(r.mtime || 0)}" />
        <span class="recent-info">
          <span class="recent-name" title="${escapeHtml(r.rel)}">${escapeHtml(name)}</span>
          <span class="recent-meta">
            <span class="tag cat">${escapeHtml(CAT_NAMES[r.category] || r.category || '其他')}</span>
            <span>${fmtTime(r.mtime)}</span>
          </span>
        </span>
        <span class="recent-size">${escapeHtml(r.sizeText || fmtSize(r.size))}</span>
      </button>`;
  }).join('') || '<div class="empty">暂无数据</div>';

  // —— 全部月份新增（服务端聚合，首次直接进入统计页也有数据）——
  const monthly = Array.isArray(s.monthly) && s.monthly.length ? s.monthly : [];
  if (monthly.length) {
    const maxC = Math.max(1, ...monthly.map((m) => m.count));
    const activeMonths = monthly.filter((m) => m.count).length;
    $('trendSummary').textContent =
      `${monthly[0].label} – ${monthly[monthly.length - 1].label} · ${activeMonths} 个月有新增`;
    const rowHtml = (m) => `
      <div class="bar-row${m.count ? ' clickable' : ' zero-run'}"${m.count ? ` data-month="${escapeHtml(m.key)}"` : ''} title="${escapeHtml(m.key)}：${m.count} 张 · ${escapeHtml(m.sizeText || fmtSize(m.size))}">
        <span>${escapeHtml(m.label.slice(5))} 月</span>
        <div class="bar-track"><div class="bar-fill${m.count ? '' : ' zero'}" style="width:${m.count ? (m.count / maxC * 100).toFixed(1) : 0}%"></div></div>
        <span class="bar-val"><b>${m.count}</b> 张 · ${escapeHtml(m.sizeText || fmtSize(m.size))}</span>
      </div>`;
    // 连续无新增的月份合并成一行，避免图表被空行拉长
    const runHtml = (rows, first, last) => `
      <div class="bar-row zero-run" title="${escapeHtml(first.label)} – ${escapeHtml(last.label)}：无新增">
        <span>${escapeHtml(first.label.slice(5))}–${escapeHtml(last.label.slice(5))}</span>
        <div class="bar-track"><div class="bar-fill zero" style="width:0%"></div></div>
        <span class="bar-val">无新增 · ${rows} 个月</span>
      </div>`;
    const groupHtml = (rows) => {
      const out = [];
      let zeroRun = [];
      const flushZero = () => {
        if (!zeroRun.length) return;
        if (zeroRun.length === 1) out.push(rowHtml(zeroRun[0]));
        else out.push(runHtml(zeroRun.length, zeroRun[0], zeroRun[zeroRun.length - 1]));
        zeroRun = [];
      };
      for (const m of rows) {
        if (m.count) { flushZero(); out.push(rowHtml(m)); }
        else zeroRun.push(m);
      }
      flushZero();
      return out.join('');
    };
    // 按年份分组：年份作为分隔标题，附当年新增合计
    const byYear = new Map();
    for (const m of monthly) {
      const y = m.key.slice(0, 4);
      if (!byYear.has(y)) byYear.set(y, []);
      byYear.get(y).push(m);
    }
    const html = [];
    for (const [year, rows] of byYear) {
      const yCount = rows.reduce((a, m) => a + m.count, 0);
      const ySize = rows.reduce((a, m) => a + m.size, 0);
      html.push(`
        <div class="trend-year"><span>${escapeHtml(year)} 年</span><span class="muted">${yCount} 张 · ${fmtSize(ySize)}</span></div>`);
      html.push(groupHtml(rows));
    }
    $('trendBars').innerHTML = html.join('');
  } else {
    $('trendSummary').textContent = '';
    $('trendBars').innerHTML = '<div class="empty">暂无数据</div>';
  }
}

// 统计页点击穿透到图片库
$('view-stats').addEventListener('click', (e) => {
  const cat = e.target.closest('[data-cat]');
  if (cat) return goLibraryFilter({ cat: cat.dataset.cat });
  const fmt = e.target.closest('[data-format]');
  if (fmt) return goLibraryFilter({ format: fmt.dataset.format });
  const month = e.target.closest('[data-month]');
  if (month) return goLibraryMonth(month.dataset.month);
  const rel = e.target.closest('[data-rel]');
  if (rel) return goToImage(rel.dataset.rel);
});

function goLibraryFilter({ cat, format }) {
  state.dir = cat ? (CHIP_DIR[cat] ?? '') : '';
  state.format = format || 'all';
  state.keyword = '';
  state.minSize = 0;
  state.minWidth = 0;
  state.month = '';
  state.pageLimit = PAGE_SIZE;
  activateView('library');
  refreshLibrary();
}

function goLibraryMonth(key) {
  state.dir = '';
  state.format = 'all';
  state.keyword = '';
  state.minSize = 0;
  state.minWidth = 0;
  state.month = key || '';
  state.pageLimit = PAGE_SIZE;
  activateView('library');
  refreshLibrary();
}

async function goToImage(rel) {
  state.dir = '';
  state.format = 'all';
  state.keyword = '';
  state.minSize = 0;
  state.minWidth = 0;
  state.month = '';
  state.pageLimit = PAGE_SIZE;
  activateView('library');
  await refreshLibrary();
  openLightbox(rel);
}

/* ---------------- 设置 ---------------- */

function settingsFormValue() {
  return JSON.stringify({
    quality: $('setQuality').value,
    maxBatch: $('setMaxBatch').value,
    maxFileMB: $('setMaxFileMB').value,
    hamming: $('setHamming').value,
    crop: $('setCropThreshold').value,
    onDup: $('setOnDup').value,
    linkFormat: $('setLinkFormat').value,
    purgeCdn: $('setPurgeCdn').checked
  });
}

function markSettingsClean() { state.settingsSnapshot = settingsFormValue(); }

function fillSettings(view) {
  $('setQuality').value = view['upload.quality'].value;
  $('setQualityVal').textContent = view['upload.quality'].value;
  $('setMaxBatch').value = view['upload.maxBatchFiles'].value;
  $('setMaxFileMB').value = view['upload.maxFileMB'].value;
  $('setHamming').value = view['dedup.hammingThreshold'].value;
  $('setCropThreshold').value = view['dedup.cropThreshold'].value;
  $('setOnDup').value = view['dedup.onExactDuplicate'].value;
  $('setLinkFormat').value = view['linkFormat'].value;
  $('setPurgeCdn').checked = !!view['git.purgeCdn'].value;
  updateExtApiExample();
  markSettingsClean();
  $('settingsMsg').hidden = true;
  $('settingsMsg').className = 'form-msg';
}

setModalGuard('settingsPanel',
  () => state.settingsSnapshot !== '' && settingsFormValue() !== state.settingsSnapshot,
  '设置有未保存的修改，关闭后将丢失。',
  '可以点“保存设置”后再关闭，或选择放弃修改。');

/* ---------- 外部上传接口说明（设置面板内） ---------- */
function updateExtApiExample() {
  $('extApiExample').textContent =
`PicGo → 自定义图床 / ShareX → 自定义上传：
  POST  ${location.origin}/api/external/upload
  文件字段名：file（任意字段名均可）
  无需任何鉴权头（本工具只在本机自用）
  返回：data.url 即为可用链接（完整结果在 data.results）
  可选参数（query 或表单字段）：category / theme / convert / quality / linkType`;
}

function setCfgByKey(key, value) {
  if (!state.cfg) return;
  const parts = key.split('.');
  let cur = state.cfg;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

const SETTING_LABELS = {
  'upload.quality': '默认压缩质量',
  'upload.maxBatchFiles': '单批最多文件数',
  'upload.maxFileMB': '单文件上限',
  'dedup.hammingThreshold': '相似判定阈值',
  'dedup.cropThreshold': '局部裁切相似阈值',
  'dedup.onExactDuplicate': '完全重复策略',
  'linkFormat': '默认链接格式',
  'git.purgeCdn': '同步后刷新缓存'
};

$('btnSettings').addEventListener('click', async () => {
  try {
    const view = await api('/api/settings');
    fillSettings(view);
    openModal('settingsPanel');
  } catch (e) { toast(`设置加载失败：${e.message}`, 'err'); }
});

$('setQuality').addEventListener('input', () => {
  $('setQualityVal').textContent = $('setQuality').value;
});

$('btnSaveSettings').addEventListener('click', async () => {
  try {
    const res = await api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        'upload.quality': Number($('setQuality').value),
        'upload.maxBatchFiles': Number($('setMaxBatch').value),
        'upload.maxFileMB': Number($('setMaxFileMB').value),
        'dedup.hammingThreshold': Number($('setHamming').value),
        'dedup.cropThreshold': Number($('setCropThreshold').value),
        'dedup.onExactDuplicate': $('setOnDup').value,
        'linkFormat': $('setLinkFormat').value,
        'git.purgeCdn': $('setPurgeCdn').checked
      })
    });
    // 把服务端确认后的值写回内存配置，上传面板立刻使用新默认值
    for (const [key, info] of Object.entries(res.settings || {})) setCfgByKey(key, info.value);
    state.linkType = state.cfg.linkFormat || state.linkType;
    applyUploadDefaults();

    if (res.invalid && res.invalid.length) {
      $('settingsMsg').hidden = false;
      $('settingsMsg').className = 'form-msg err';
      $('settingsMsg').textContent =
        `以下设置无效，未保存：${res.invalid.map((k) => SETTING_LABELS[k] || k).join('、')}`;
      toast('部分设置无效，请检查数值范围', 'warn');
    } else {
      markSettingsClean();
      closeModal('settingsPanel', true);
      toast('设置已保存', 'ok');
    }
  } catch (e) {
    $('settingsMsg').hidden = false;
    $('settingsMsg').className = 'form-msg err';
    $('settingsMsg').textContent = `保存失败：${e.message}`;
    toast(`保存失败：${e.message}`, 'err');
  }
});

/* ---------------- Git 同步 ---------------- */

async function refreshGitStatus() {
  const badge = $('gitCount');
  const aheadBadge = $('gitAhead');
  const pushBtn = $('btnGitPush');
  try {
    const st = await api('/api/git/status');
    if (st.enabled === false) {
      badge.textContent = '—';
      badge.classList.add('warn');
      aheadBadge.hidden = true;
      pushBtn.disabled = true;
      pushBtn.title = '同步功能已在配置中关闭';
      $('btnGitSync').disabled = true;
      $('btnGitSync').title = '同步功能已在配置中关闭';
      return st;
    }
    if (st.ok === false) {
      badge.textContent = '!';
      badge.classList.add('warn');
      aheadBadge.hidden = true;
      pushBtn.disabled = true;
      pushBtn.title = `无法读取同步状态：${st.error || '未知错误'}`;
      $('btnGitSync').title = `无法读取同步状态：${st.error || '未知错误'}`;
      return st;
    }
    const ahead = Number(st.ahead) || 0;
    const behind = Number(st.behind) || 0;
    badge.textContent = st.count;
    badge.classList.toggle('warn', st.count > 0);
    aheadBadge.textContent = `↑${ahead}`;
    aheadBadge.hidden = ahead <= 0;
    aheadBadge.classList.toggle('warn', ahead > 0);
    pushBtn.disabled = !!state.gitPushing || !!state.gitSyncing || ahead <= 0;
    pushBtn.title = ahead > 0
      ? `${ahead} 个本地提交待推送；只执行 push，不会重新提交`
      : '没有待推送的提交';
    $('btnGitSync').disabled = !!state.gitSyncing;
    $('btnGitSync').title = st.count
      ? `${st.count} 项变更待同步${behind > 0 ? `；远端领先 ${behind} 个提交` : ''}`
      : (ahead > 0 ? `没有本地变更；有 ${ahead} 个提交待推送` : '没有本地变更；同步仍会先拉取远端更新');
    return st;
  } catch (e) {
    badge.textContent = '!';
    badge.classList.add('warn');
    aheadBadge.hidden = true;
    pushBtn.disabled = true;
    pushBtn.title = `无法读取同步状态：${e.message}`;
    $('btnGitSync').title = `无法读取同步状态：${e.message}`;
    return null;
  }
}

function gitFlagInfo(flag) {
  const f = String(flag || '').trim().toUpperCase();
  if (f === '??') return ['新增', 'add'];
  if (f.startsWith('A')) return ['新增', 'add'];
  if (f.startsWith('D')) return ['删除', 'del'];
  if (f.startsWith('R')) return ['改名', 'mod'];
  if (f.startsWith('C')) return ['复制', 'mod'];
  return ['修改', 'mod'];
}

const GIT_CONFLICT_LABELS = {
  UU: '双方修改',
  AA: '双方新增',
  DD: '双方删除',
  AU: '我方新增',
  UA: '对方新增',
  DU: '我方删除',
  UD: '对方删除'
};
const GIT_OP_LABELS = { merge: '合并', rebase: '变基', 'cherry-pick': '拣选', revert: '回滚' };

/**
 * 读取并渲染未解决的 Git 冲突。只读检查，不会自动解决或丢弃任何文件。
 * @param {boolean} manual 用户主动点击时给出 toast 反馈
 */
async function refreshGitConflicts(manual = false) {
  const meta = $('gitConflictMeta');
  const box = $('gitConflicts');
  const btn = $('btnGitConflicts');
  if (!meta || !box) return null;
  if (manual && btn) {
    btn.disabled = true;
    btn.textContent = '检查中…';
  }
  try {
    const r = await api('/api/git/conflicts');
    if (r.ok === false) {
      meta.textContent = `检查失败：${r.error || '未知错误'}`;
      box.hidden = true;
      if (manual) toast(`冲突检查失败：${r.error || '未知错误'}`, 'err');
      return r;
    }
    const files = Array.isArray(r.files) ? r.files : [];
    const ops = Array.isArray(r.inProgress) ? r.inProgress : [];
    const opText = ops.map((o) => GIT_OP_LABELS[o] || o).join('、');
    if (!files.length && !ops.length) {
      meta.textContent = '未发现冲突';
      box.hidden = true;
      if (manual) toast('未发现 Git 冲突', 'ok');
      return r;
    }

    meta.textContent = files.length
      ? `${files.length} 个文件冲突${opText ? `（${opText}进行中）` : ''}`
      : `${opText}进行中，暂无未解决冲突`;
    const hint = files.length
      ? '这些文件存在未解决的冲突。冲突不会影响磁盘上的图片本身；请在仓库根目录用 Git 工具解决冲突、保留需要的内容并暂存（git add），完成后回到这里点“检查 Git 冲突”确认，再重新同步。'
      : `当前有${opText}操作尚未完成，但冲突文件已全部暂存。请在仓库根目录继续完成该操作，再重新同步。`;
    box.hidden = false;
    box.innerHTML = `<div class="callout warn">
        <svg class="icon sm" aria-hidden="true"><use href="#i-warning"></use></svg>
        <span>${escapeHtml(hint)}</span>
      </div>` + files.map((f) => `<div class="git-conflict-row">
        <span class="git-flag mod">${escapeHtml(GIT_CONFLICT_LABELS[f.code] || f.code || '冲突')}</span>
        <span class="git-path">${escapeHtml(f.path || '')}</span>
        <button class="btn small ghost" type="button" data-git-copy="${escapeHtml(f.path || '')}">复制路径</button>
      </div>`).join('');
    if (manual) toast(files.length ? `发现 ${files.length} 个冲突文件` : '未发现未解决冲突', files.length ? 'warn' : 'ok');
    return r;
  } catch (e) {
    meta.textContent = `检查失败：${e.message}`;
    box.hidden = true;
    if (manual) toast(`冲突检查失败：${e.message}`, 'err');
    return null;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '检查 Git 冲突';
    }
  }
}

if ($('btnGitConflicts')) {
  $('btnGitConflicts').addEventListener('click', () => refreshGitConflicts(true));
}
if ($('gitConflicts')) {
  $('gitConflicts').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-git-copy]');
    if (!btn) return;
    try {
      await copyText(btn.dataset.gitCopy);
      toast('冲突文件路径已复制', 'ok');
    } catch (err) { toast('复制失败', 'err'); }
  });
}

async function openGitPreview() {
  if (state.gitSyncing) return toast('正在同步，请稍候', 'warn');
  let st;
  try {
    st = await api('/api/git/status');
  } catch (e) {
    return toast(`无法读取同步状态：${e.message}`, 'err');
  }
  if (st.enabled === false) return toast('同步功能已在配置中关闭', 'warn');
  if (st.ok === false) return toast(`无法读取同步状态：${st.error || '未知错误'}`, 'err');

  const count = Number(st.count) || 0;
  const ahead = Number(st.ahead) || 0;
  const behind = Number(st.behind) || 0;
  $('gitSummary').textContent =
    `${st.branch || '—'}${st.upstream ? ` → ${st.upstream}` : ''} · ${count} 项变更` +
    `${ahead > 0 ? ` · ${ahead} 个提交待推送` : ''}${behind > 0 ? ` · 远端领先 ${behind}` : ''}`;

  const info = [];
  if (ahead > 0) info.push(`本地有 ${ahead} 个已提交但未推送的提交，本次会一并推送。`);
  if (behind > 0) info.push(`远端领先 ${behind} 个提交，同步前会先拉取（rebase）。`);
  if (st.lastCommit) info.push(`最近提交：${st.lastCommit}`);
  $('gitAheadInfo').hidden = info.length === 0;
  $('gitAheadInfo').innerHTML = info.map((s) => `<span>${escapeHtml(s)}</span>`).join('');

  const entries = Array.isArray(st.entries) ? st.entries : [];
  $('gitChanges').innerHTML = entries.length
    ? entries.map((en) => {
      const [label, cls] = gitFlagInfo(en.flag);
      return `<div class="git-change-row">
        <span class="git-flag ${cls}">${label}</span>
        <span class="git-path">${escapeHtml(en.path || '')}</span>
      </div>`;
    }).join('')
    : `<div class="empty">${ahead > 0 ? '没有本地文件变更；本次只会推送已有提交。' : '没有需要同步的变更。'}</div>`;

  $('gitMessage').value = '';
  $('btnGitConfirm').disabled = false;
  $('btnGitConfirm').textContent = count > 0
    ? '开始同步'
    : (ahead > 0 ? `推送 ${ahead} 个提交` : '检查并同步');
  refreshGitConflicts(false);
  refreshGitStatus();
  openModal('gitPanel');
}

$('btnGitStatus').addEventListener('click', () => {
  openGitPreview().catch((e) => toast(e.message, 'err'));
});

$('btnGitConfirm').addEventListener('click', () => {
  const message = $('gitMessage').value.trim();
  closeModal('gitPanel', true);
  runGitSync(false, { skipConfirm: true, message });
});

async function runGitSync(auto = false, opts = {}) {
  if (state.gitSyncing) return;
  if (state.cfg && state.cfg.git && state.cfg.git.enabled === false) {
    if (!auto) toast('同步功能已在配置中关闭', 'warn');
    return;
  }
  if (!auto && !opts.skipConfirm) {
    const ok = await confirmDialog({
      title: '同步到 GitHub',
      message: '将图库全部变更提交并推送到 GitHub？',
      detail: '会先拉取远端更新；同步失败不会影响本地图片文件。',
      okText: '同步',
      danger: false
    });
    if (!ok) return;
  }
  state.gitSyncing = true;
  const btn = $('btnGitSync');
  const label = $('gitSyncLabel');
  btn.disabled = true;
  label.textContent = '同步中…';
  const syncStarted = Date.now();
  const syncTimer = setInterval(() => {
    label.textContent = `同步中… ${Math.round((Date.now() - syncStarted) / 1000)}s`;
  }, 1000);
  try {
    const r = await api('/api/git/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: opts.message || '' })
    });
    const rows = (r.steps || []).map((s) => ({
      status: s.ok ? 'ok' : 'fail',
      title: s.step,
      note: s.detail || ''
    }));
    if (r.ok) {
      toast(r.message, 'ok');
      if (!auto) showResult('Git 同步结果', rows);
    } else {
      toast(r.message, 'err');
      showResult('Git 同步结果', rows.length ? rows : '<div class="empty">同步失败</div>');
      // 失败后顺手检查是否为冲突，帮助用户判断下一步；无冲突时静默
      refreshGitConflicts(false).then((c) => {
        if (c && Array.isArray(c.files) && c.files.length) {
          toast(`检测到 ${c.files.length} 个冲突文件，重新打开同步面板可查看`, 'warn');
        }
      }).catch(() => {});
    }
    refreshGitStatus();
  } catch (e) {
    toast(`同步失败：${e.message}`, 'err');
  } finally {
    clearInterval(syncTimer);
    state.gitSyncing = false;
    btn.disabled = false;
    label.textContent = '同步到 GitHub';
    refreshGitStatus();
  }
}

$('btnGitSync').addEventListener('click', () => {
  openGitPreview().catch((e) => toast(e.message, 'err'));
});

/* 只推送已提交但未推送的提交：commit 成功、push 因网络失败的补救入口 */
async function runGitPush() {
  if (state.gitPushing || state.gitSyncing) return;
  if (state.cfg && state.cfg.git && state.cfg.git.enabled === false) {
    return toast('同步功能已在配置中关闭', 'warn');
  }

  let st;
  try {
    st = await api('/api/git/status');
  } catch (e) {
    return toast(`无法读取同步状态：${e.message}`, 'err');
  }
  if (st.ok === false) return toast(`无法读取同步状态：${st.error || '未知错误'}`, 'err');
  const ahead = Number(st.ahead) || 0;
  if (ahead <= 0) return toast('本地没有待推送的提交', 'warn');

  const ok = await confirmDialog({
    title: '推送到 GitHub',
    message: `将本地 ${ahead} 个已提交的变更推送到 GitHub？`,
    detail: '只执行 push，不会重新提交或修改本地文件。网络失败时提交会保留在本地，可随时重试。',
    okText: '推送',
    danger: false
  });
  if (!ok) return;

  state.gitPushing = true;
  const btn = $('btnGitPush');
  const label = $('gitPushLabel');
  btn.disabled = true;
  label.textContent = '推送中…';
  const pushStarted = Date.now();
  const pushTimer = setInterval(() => {
    label.textContent = `推送中… ${Math.round((Date.now() - pushStarted) / 1000)}s`;
  }, 1000);
  try {
    const r = await api('/api/git/push', { method: 'POST' });
    const rows = (r.steps || []).map((s) => ({
      status: s.ok ? 'ok' : 'fail',
      title: s.step,
      note: s.detail || ''
    }));
    toast(r.message, r.ok ? 'ok' : 'err');
    showResult('Git 推送结果', rows.length ? rows : `<div class="empty">${r.ok ? '推送完成' : '推送失败'}</div>`);
  } catch (e) {
    toast(`推送失败：${e.message}`, 'err');
  } finally {
    clearInterval(pushTimer);
    state.gitPushing = false;
    btn.disabled = false;
    label.textContent = '推送';
    refreshGitStatus();
  }
}

$('btnGitPush').addEventListener('click', runGitPush);

/* ---------------- 图片库数据加载 ---------------- */

let libPromise = null;
let metaMigrationRunning = false;

function markMetaMigrated() {
  try { localStorage.setItem('lti.metaServer', '1'); } catch (e) { /* 忽略 */ }
}

/** 以服务端标注为准；首次升级时把旧 localStorage 里的标签/Alt 迁移过去 */
function syncTagAltFromLibrary(rows) {
  const pending = new Map();
  const queue = (rel, patch) => {
    const cur = pending.get(rel) || {};
    Object.assign(cur, patch);
    pending.set(rel, cur);
  };
  for (const r of rows) {
    const serverTags = Array.isArray(r.tags) ? r.tags : [];
    const serverAlt = typeof r.alt === 'string' ? r.alt : '';
    const localTags = Array.isArray(state.tags[r.rel]) ? state.tags[r.rel] : [];
    const localAlt = state.alts[r.rel] || '';

    if (serverTags.length) {
      const merged = legacyTagAlt ? [...new Set([...serverTags, ...localTags])] : serverTags;
      state.tags[r.rel] = merged;
      if (merged.length !== serverTags.length) queue(r.rel, { tags: merged });
    } else if (localTags.length) {
      state.tags[r.rel] = localTags;
      queue(r.rel, { tags: localTags });
    } else {
      delete state.tags[r.rel];
    }

    if (serverAlt) state.alts[r.rel] = serverAlt;
    else if (localAlt) {
      state.alts[r.rel] = localAlt;
      queue(r.rel, { alt: localAlt });
    } else {
      delete state.alts[r.rel];
    }
  }
  if (!legacyTagAlt) return;
  if (!pending.size) { markMetaMigrated(); return; }
  if (metaMigrationRunning) return;
  metaMigrationRunning = true;
  const items = [...pending].map(([rel, patch]) => ({ rel, patch }));
  (async () => {
    try {
      for (let i = 0; i < items.length; i += 100) {
        await api('/api/meta/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ items: items.slice(i, i + 100) })
        });
      }
      markMetaMigrated();
      toast(`已把 ${items.length} 张图片的本地标签/Alt 迁移到服务端`, 'ok');
    } catch (e) {
      toast(`标签/Alt 迁移失败：${e.message}（下次加载会自动重试）`, 'err');
    } finally {
      metaMigrationRunning = false;
    }
  })();
}

function refreshLibrary() {
  if (libPromise) return libPromise;
  const firstLoad = state.libAll.length === 0;
  if (firstLoad) {
    $('libError').hidden = true;
    $('libGrid').innerHTML = Array.from({ length: 12 }, () => '<div class="cell skeleton" aria-hidden="true"></div>').join('');
    $('libGrid').setAttribute('aria-busy', 'true');
  }
  libPromise = (async () => {
    try {
      const [list, st] = await Promise.all([api('/api/images'), api('/api/stats')]);
      state.libAll = list;
      syncTagAltFromLibrary(list);
      state.catCounts = st;
      updateThemeDatalist();
      renderCatChips();
      renderFmtOptions();
      renderTree();
      applyFilters();
      $('libError').hidden = true;
    } catch (e) {
      toast(`图片库加载失败：${e.message}`, 'err');
      if (firstLoad) {
        $('libGrid').innerHTML = '';
        $('libErrorText').textContent = `图片库加载失败：${e.message}`;
        $('libError').hidden = false;
      }
    } finally {
      $('libGrid').removeAttribute('aria-busy');
    }
  })();
  libPromise.finally(() => { libPromise = null; });
  return libPromise;
}

/* ---------------- 全局键盘 ---------------- */

function isTypingTarget(el) {
  return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}

document.addEventListener('keydown', (e) => {
  // 输入框打字时，除 Esc（关弹窗）和 Tab（切焦点）外的快捷键一律不拦截。
  // 这一句必须放在最前面：下面要遍历弹窗并读取 z-index，在输入框里每敲一个字都跑一遍
  // 就会触发强制样式计算，字符串越长输入越卡。
  if (isTypingTarget(e.target) && e.key !== 'Escape' && e.key !== 'Tab') return;

  // 上传队列图片预览：最上层浮层
  if (!$('queuePreview').hidden) {
    if (e.key === 'Escape') { e.preventDefault(); closeQueuePreview(); return; }
    if (e.key === 'ArrowLeft') { e.preventDefault(); stepQueuePreview(-1); return; }
    if (e.key === 'ArrowRight') { e.preventDefault(); stepQueuePreview(1); return; }
    return;
  }

  // 右键菜单优先收回
  if (!$('cellMenu').hidden && e.key === 'Escape') { e.preventDefault(); closeCellMenu(); return; }
  if (!$('treeMenu').hidden && e.key === 'Escape') { e.preventDefault(); closeTreeMenu(); return; }

  // 按实际层叠顺序决定 Esc/Tab 作用于谁：灯箱和弹窗可能互相叠加
  // （弹窗从灯箱打开时盖住灯箱；在面板里预览大图时灯箱又盖住面板）
  let topModal = null;
  // 只遍历当前打开的弹窗：隐藏的弹窗无需读取样式。
  // 原来每次按键都要对全部 31 个弹窗逐一 getComputedStyle 取 z-index（强制同步样式计算），
  // 是按键响应慢的主要来源之一。
  for (const m of document.querySelectorAll('.modal:not([hidden])')) {
    const z = parseInt(getComputedStyle(m).zIndex, 10) || 0;
    if (!topModal || z >= topModal.z) topModal = { el: m, z };
  }
  const lb = $('lightbox');
  const lbOpen = !lb.hidden;
  const lbZ = lbOpen ? (parseInt(getComputedStyle(lb).zIndex, 10) || 0) : -1;
  const lbOnTop = lbOpen && (!topModal || lbZ >= topModal.z);

  if (topModal && !lbOnTop) {
    if (e.key === 'Escape') { e.preventDefault(); closeModal(topModal.el.id); }
    else if (e.key === 'Tab') trapFocus(topModal.el, e);
    return;
  }

  // 灯箱
  if (lbOnTop) {
    if (isTypingTarget(e.target) && e.key !== 'Escape' && e.key !== 'Tab') return;
    if (e.key === 'Tab') { trapFocus(lb, e); return; }
    else if (e.key === 'Escape') { e.preventDefault(); closeLightbox(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); lbStep(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); lbStep(1); }
    else if (e.key === '+' || e.key === '=') { e.preventDefault(); lbZoom(1.25); }
    else if (e.key === '-') { e.preventDefault(); lbZoom(0.8); }
    else if (e.key === '0') { e.preventDefault(); lbResetZoom(); }
    else if (e.key === '1') { e.preventDefault(); lbSetActual(!state.lb.actual); }
    else if (e.key === 'i' || e.key === 'I') { e.preventDefault(); toggleLbInfo(); }
    return;
  }

  // 快捷键帮助 / 聚焦搜索（输入框内不劫持）
  if (e.key === '?' && !isTypingTarget(e.target)) { e.preventDefault(); openModal('helpPanel'); return; }
  if (e.key === '/' && !e.ctrlKey && !e.metaKey && !isTypingTarget(e.target)) {
    e.preventDefault();
    if (!document.querySelector('#view-library').classList.contains('active')) switchView('library');
    setTimeout(() => $('searchBox').focus(), 0);
    return;
  }

  // 图片库快捷键
  if (!document.querySelector('#view-library').classList.contains('active')) return;
  if (isTypingTarget(e.target)) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    selectAllVisible();
  } else if (e.key === 'Escape') {
    clearSelection();
  }
});

/* ================================================================
 * 9. 单图菜单 / 打包下载 / 镜像测速 / 操作历史 / 移动端抽屉
 * ================================================================ */

/* ---------- 单图快捷菜单（卡片 ⋯ 或右键触发） ---------- */
let cellMenuRel = null;
let cellMenuRels = [];

function openCellMenu(rel, cell, at = null) {
  cellMenuRel = rel;
  cellMenuRels = state.selected.has(rel) && state.selected.size > 1 ? selRels() : [rel];
  const menu = $('cellMenu');
  document.querySelectorAll('.cell.menu-open').forEach((c) => c.classList.remove('menu-open'));
  cell.classList.add('menu-open');

  const n = cellMenuRels.length;
  const multi = n > 1;
  const setItem = (act, label, hide = false) => {
    const btn = menu.querySelector(`button[data-act="${act}"]`);
    if (!btn) return;
    btn.textContent = label;
    btn.hidden = hide;
  };
  setItem('copy', multi ? `复制 ${n} 条链接` : '复制链接');
  setItem('preview', '查看大图');
  // 找相似 / 替换图片只针对单张：多选时隐藏，避免误操作
  setItem('similar', '在库内找相似…', multi);
  setItem('replace', '替换图片…', multi);
  setItem('download', multi ? `打包下载 ${n} 张` : '下载原图');
  setItem('rotate', multi ? `旋转 ${n} 张…` : '旋转…');
  setItem('swap', multi ? '交换顺序…（仅单张）' : '交换顺序…', multi);
  setItem('move', multi ? `移动 ${n} 张分类…` : '移动分类…');
  setItem('trash', multi ? `移入回收站（${n} 张）` : '移入回收站');

  menu.hidden = false;
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  let x, y;
  if (at) {
    x = at.x;
    y = at.y;
  } else {
    const anchor = cell.querySelector('.cell-more').getBoundingClientRect();
    x = anchor.right - mw;
    y = anchor.bottom + 6;
    if (y + mh > window.innerHeight - 8) y = Math.max(8, anchor.top - mh - 6);
  }
  x = Math.max(8, Math.min(x, window.innerWidth - mw - 8));
  y = Math.max(8, Math.min(y, window.innerHeight - mh - 8));
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
}

function closeCellMenu() {
  if ($('cellMenu').hidden) return;
  $('cellMenu').hidden = true;
  cellMenuRel = null;
  cellMenuRels = [];
  document.querySelectorAll('.cell.menu-open').forEach((c) => c.classList.remove('menu-open'));
}

// 桌面右键：在指针位置打开同一套菜单；右键未选中卡片时先收敛选区
$('libGrid').addEventListener('contextmenu', (e) => {
  const cell = e.target.closest('.cell');
  if (!cell) return;
  e.preventDefault();
  closeTreeMenu();
  const rel = cell.dataset.rel;
  if (!state.selected.has(rel)) {
    state.selected = new Set([rel]);
    syncGridSelection();
    updateBulkbar();
  }
  openCellMenu(rel, cell, { x: e.clientX, y: e.clientY });
});

/* ---------- 目录树右键菜单 ---------- */
let treeMenuNode = null;

function placeCtxMenu(menu, x, y) {
  menu.hidden = false;
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - w - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - h - 8))}px`;
}

function openTreeMenu(node, x, y) {
  closeCellMenu();
  treeMenuNode = node;
  const menu = $('treeMenu');
  const copyBtn = menu.querySelector('[data-tact="copyPath"]');
  const renumBtn = menu.querySelector('[data-tact="renumber"]');
  copyBtn.hidden = !node.path;
  renumBtn.textContent = node.path ? `一键规整「${treeDisplayName(node)}」` : '一键规整全部目录';
  placeCtxMenu(menu, x, y);
}

function closeTreeMenu() {
  if ($('treeMenu').hidden) return;
  $('treeMenu').hidden = true;
  treeMenuNode = null;
}

$('treeMenu').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-tact]');
  if (!btn || !treeMenuNode) return;
  const node = treeMenuNode;
  closeTreeMenu();
  try {
    if (btn.dataset.tact === 'open') {
      setDir(node.path);
      setDrawer(false);
    } else if (btn.dataset.tact === 'copyPath') {
      if (!node.path) return toast('根目录没有可复制的相对路径', 'warn');
      await copyText(node.path);
      toast('目录路径已复制', 'ok');
    } else if (btn.dataset.tact === 'renumber') {
      if (state.dir !== node.path) setDir(node.path);
      quickRenumber();
    }
  } catch (err) { toast(err.message, 'err'); }
});

// 点击菜单外 / 滚动 / 拖放开始 → 收起
document.addEventListener('click', (e) => {
  if (!$('cellMenu').hidden && !e.target.closest('#cellMenu') && !e.target.closest('[data-more]')) closeCellMenu();
  if (!$('treeMenu').hidden && !e.target.closest('#treeMenu')) closeTreeMenu();
});
// 滚动 / 拖放开始 → 收起菜单；passive 声明不阻止默认滚动，滚动更顺滑；
// 没有菜单打开时直接返回，避免每个滚动事件都做 DOM 查询
window.addEventListener('scroll', () => {
  if ($('cellMenu').hidden && $('treeMenu').hidden) return;
  closeCellMenu();
  closeTreeMenu();
}, { capture: true, passive: true });

$('cellMenu').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn || !cellMenuRel) return;
  const rel = cellMenuRel;
  const rels = cellMenuRels.length ? [...cellMenuRels] : [rel];
  const multi = rels.length > 1;
  closeCellMenu();
  const row = state.libAll.find((r) => r.rel === rel) || { rel, name: rel.split('/').pop() };
  try {
    if (btn.dataset.act === 'copy') {
      if (multi) {
        const { text } = await api('/api/links/export', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths: rels, linkType: state.linkType, format: 'txt' })
        });
        await copyText(text);
        toast(`已复制 ${rels.length} 条链接`, 'ok');
      } else {
        const b = await api(`/api/link?p=${encodeURIComponent(rel)}&type=${state.linkType}`);
        await copyText(b.url);
        toast('已复制链接', 'ok');
      }
    } else if (btn.dataset.act === 'preview') {
      openLightbox(rel);
    } else if (btn.dataset.act === 'similar') {
      // 找相似 / 替换图片的界面由 features.js 提供，通过自定义事件解耦（app.js 不依赖新面板实现）
      if (multi) toast('找相似只支持单张图片', 'warn');
      else window.dispatchEvent(new CustomEvent('lti:find-similar', { detail: { rel } }));
    } else if (btn.dataset.act === 'replace') {
      if (multi) toast('替换图片只支持单张图片', 'warn');
      else window.dispatchEvent(new CustomEvent('lti:replace-image', { detail: { rel } }));
    } else if (btn.dataset.act === 'dup') {
      await scanDuplicatesFor(rel);
    } else if (btn.dataset.act === 'source') {
      await searchSourceFor(rel);
    } else if (btn.dataset.act === 'download') {
      if (multi) {
        await downloadZip(rels);
      } else {
        const a = document.createElement('a');
        a.href = rawUrl(rel);
        a.download = row.name || '';
        document.body.appendChild(a); a.click(); a.remove();
      }
    } else if (btn.dataset.act === 'rotate') {
      openRotatePanel(rels);
    } else if (btn.dataset.act === 'swap') {
      await openSwapPanel(rel);
    } else if (btn.dataset.act === 'move') {
      state.selected = new Set(rels);
      syncGridSelection();
      updateBulkbar();
      $('moveInfo').textContent = `已选 ${rels.length} 张图片。移动后会在目标目录内续排编号。`;
      updateMovePreview();
      openModal('movePanel');
    } else if (btn.dataset.act === 'trash') {
      await trashPaths(rels);
    }
  } catch (err) { toast(err.message, 'err'); }
});

/* ---------- 打包下载（选中 → ZIP） ---------- */
async function downloadZip(rels) {
  if (!rels.length) return;
  const job = await api('/api/download/zip', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: rels })
  });
  const a = document.createElement('a');
  // 不再在下载地址里拼 token：鉴权 Cookie 会随同源请求自动带上
  a.href = `/api/download/zip?id=${encodeURIComponent(job.id)}`;
  document.body.appendChild(a); a.click(); a.remove();
  toast(`服务器打包中，浏览器即将开始下载（${job.count} 张）`, 'ok');
}
$('btnZipSel').addEventListener('click', () => {
  downloadZip(selRels()).catch((e) => toast(e.message, 'err'));
});

/* ---------- 镜像测速：HEAD 探测各线路，自动切到最快 ---------- */
async function runSpeedTest() {
  if (!state.cfg || !state.cfg.repo || !state.cfg.repo.owner) {
    return toast('仓库信息未就绪，稍后重试', 'warn');
  }
  const btn = $('btnSpeed');
  btn.disabled = true;
  toast('正在测速各线路…', 'info', { duration: 2500 });
  try {
    const { owner, name, branch } = state.cfg.repo;
    const hosts = state.cfg.linkHosts || {};
    const probes = Object.entries(hosts).map(([key, host]) =>
      ({ key, url: `https://${host}/gh/${owner}/${name}@${branch}/README.md` }));
    probes.push({ key: 'raw', url: `https://raw.githubusercontent.com/${owner}/${name}/${branch}/README.md` });
    const LABELS = { jsdelivr: 'jsDelivr', fastly: 'Fastly', testingcf: 'Cloudflare', gcore: 'Gcore', raw: 'Raw' };
    const results = await Promise.all(probes.map(async (p) => {
      const t0 = performance.now();
      try {
        await fetch(p.url, { method: 'HEAD', mode: 'no-cors', cache: 'no-store' });
        return { key: p.key, ms: Math.round(performance.now() - t0) };
      } catch (e) { return { key: p.key, ms: null }; }
    }));
    const avail = results.filter((r) => r.ms != null).sort((a, b) => a.ms - b.ms);
    if (!avail.length) { toast('所有线路均不可达，请检查网络', 'err'); return; }
    const best = avail[0];
    if ($('linkType').value !== best.key) {
      $('linkType').value = best.key;
      $('linkType').dispatchEvent(new Event('change')); // 复用切换逻辑与提示
    }
    const detail = results.map((r) => `${LABELS[r.key] || r.key} ${r.ms == null ? '超时' : r.ms + 'ms'}`).join(' · ');
    toast(`${detail} —— 最快：${LABELS[best.key] || best.key}`, 'ok', { duration: 8000 });
  } finally { btn.disabled = false; }
}
$('btnSpeed').addEventListener('click', runSpeedTest);

/* ---------- 操作历史 ---------- */
const HISTORY_TYPES = {
  upload: '上传', trash: '回收站', restore: '恢复', purge: '彻底删除',
  move: '移动', convert: '转换', replace: '替换', rotate: '旋转', renumber: '规整', reorder: '排序',
  'rename-theme': '改名', sync: '同步',
  undo: '撤销', metadata: '标注', maintenance: '维护', settings: '设置'
};
let historyOffset = 0;
let historyEntries = [];
let historyTotal = 0;

/**
 * 判断一条历史记录能否撤销。
 * 只有服务端在记录时同时存下了回滚数据（pairs / batchId / undo）且尚未被撤销过的记录，
 * 才返回撤销信息；老版本写入的历史记录没有这些字段，因此不会出现点了没反应的按钮。
 */
function historyUndoOf(en) {
  if (!en || en.undone) return null;
  const d = en.detail || {};
  if (Array.isArray(d.pairs) && d.pairs.length) {
    const label = { move: '移动', renumber: '编号规整', reorder: '排序' }[en.type] || '操作';
    return { kind: 'pairs', pairs: d.pairs, label };
  }
  if (en.type === 'trash' && d.batchId) return { kind: 'trash', batchId: d.batchId, label: '删除' };
  if (d.undo && d.undo.kind === 'rotate') return { kind: 'op', op: 'rotate', label: '旋转' };
  if (d.undo && d.undo.kind === 'convert' && Array.isArray(d.undo.items) && d.undo.items.length) {
    return { kind: 'op', op: 'convert', label: '格式转换', replaceOriginal: !!d.undo.replaceOriginal };
  }
  if (d.undo && d.undo.kind === 'rename-theme') return { kind: 'op', op: 'rename-theme', label: '主题改名' };
  return null;
}

/** 撤销旋转 / 格式转换 / 主题改名：回滚数据由服务端按 undoOf 读取，这里只传记录时间戳 */
async function undoBackedOperation(op, undoOf) {
  const r = await api(`/api/undo/${op}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ undoOf }),
    timeoutMs: 180000
  });
  if (op === 'rotate') {
    toast(`已撤销旋转：恢复 ${r.restored || 0} 张原图`, 'ok');
  } else if (op === 'convert') {
    toast(`已撤销格式转换：恢复原图 ${r.restored || 0} 张，转换结果已移入回收站`, 'ok');
  } else if (op === 'rename-theme') {
    toast(`已撤销主题改名：${r.newRel || ''} → ${r.oldRel || ''}`, 'ok');
  } else {
    toast('已撤销', 'ok');
  }
  refreshLibrary();
  refreshGitStatus();
  if (!$('trashPanel').hidden) loadTrash();
}

function renderHistory() {
  const type = $('histTypeSel').value;
  const kw = $('histSearch').value.trim().toLowerCase();
  const rows = historyEntries.filter((en) => {
    if (type !== 'all' && en.type !== type) return false;
    if (!kw) return true;
    const hay = `${en.summary || ''} ${JSON.stringify(en.detail || {})}`.toLowerCase();
    return hay.includes(kw);
  });
  $('histCount').textContent = rows.length === historyEntries.length
    ? `已加载 ${historyEntries.length} / ${historyTotal} 条`
    : `筛选出 ${rows.length} 条（已加载 ${historyEntries.length} / ${historyTotal}）`;
  $('historyBody').innerHTML = rows.length
    ? rows.map((en) => {
      const rel = en.detail && en.detail.rel;
      const undo = historyUndoOf(en);
      return `<div class="hist-row">
        <span class="hist-time">${fmtTime(en.ts)}</span>
        <span class="hist-type">${escapeHtml(HISTORY_TYPES[en.type] || en.type)}</span>
        <span class="hist-summary">${escapeHtml(en.summary)}</span>
        ${en.undone ? '<span class="hist-undone" title="这次操作已经被撤销过">已撤销</span>' : ''}
        ${undo ? `<button class="btn small ghost" type="button" data-hist-undo="${en.ts}" title="撤销这次操作，把路径/编号改回去">撤销</button>` : ''}
        ${rel ? `<button class="icon-btn" type="button" data-hist-rel="${escapeHtml(rel)}" title="在图片库中查看">${icon('eye', 'sm')}</button>` : ''}
        <button class="icon-btn" type="button" data-hist-copy="${escapeHtml(en.summary || '')}" title="复制摘要">${icon('copy', 'sm')}</button>
      </div>`;
    }).join('')
    : `<div class="empty">${historyEntries.length ? '没有匹配的操作记录' : '还没有操作记录'}</div>`;
  $('historyMoreWrap').hidden = historyOffset >= historyTotal;
}

async function loadHistory(reset) {
  if (reset) {
    historyOffset = 0;
    historyEntries = [];
    $('historyBody').innerHTML = '<div class="empty">加载中…</div>';
  }
  const res = await api(`/api/history?limit=50&offset=${historyOffset}`);
  historyEntries = historyEntries.concat(res.entries || []);
  historyTotal = Number(res.total) || historyEntries.length;
  historyOffset += (res.entries || []).length;
  renderHistory();
}

$('btnHistory').addEventListener('click', () => {
  openModal('historyPanel');
  loadHistory(true).catch((e) => toast(e.message, 'err'));
});
$('btnHistoryMore').addEventListener('click', () => loadHistory(false).catch((e) => toast(e.message, 'err')));
$('histTypeSel').addEventListener('change', renderHistory);
$('histSearch').addEventListener('input', debounce(renderHistory, 200));
$('historyBody').addEventListener('click', async (e) => {
  // 历史面板里的撤销：把这次操作的回滚数据重新发给后端（与 toast 里的撤销是同一套接口）
  const undoBtn = e.target.closest('[data-hist-undo]');
  if (undoBtn) {
    const ts = Number(undoBtn.dataset.histUndo);
    const en = historyEntries.find((x) => Number(x.ts) === ts);
    const undo = historyUndoOf(en);
    if (!undo) return;
    let detail = '会把图片改回这次操作之前的路径与编号；目标位置被占用时会整批拒绝。';
    if (undo.kind === 'trash') {
      detail = '会把这次移入回收站的图片整批恢复回原位置；编号被占用时会自动改号。';
    } else if (undo.kind === 'op' && undo.op === 'rotate') {
      detail = '会用操作前备份的原始字节恢复图片与原路径；被自动归类改到其他目录/编号的图片会移回原位。目标路径被占用时会拒绝。';
    } else if (undo.kind === 'op' && undo.op === 'convert') {
      detail = undo.replaceOriginal
        ? '会恢复转换时移入回收站的原图，并把转换出的新文件移入回收站（可再恢复）。原图若已被清理则无法撤销。'
        : '会把转换出的新文件移入回收站（可再恢复），原始图片保持不变。';
    } else if (undo.kind === 'op' && undo.op === 'rename-theme') {
      detail = '会把表情包主题目录名改回旧名；旧名目录已存在时会拒绝。';
    }
    const go = await confirmDialog({
      title: '撤销这次操作',
      message: `撤销「${en.summary}」？`,
      detail,
      okText: '撤销',
      danger: true
    });
    if (!go) return;
    undoBtn.disabled = true;
    try {
      if (undo.kind === 'trash') await undoTrashBatch(undo.batchId, ts);
      else if (undo.kind === 'op') await undoBackedOperation(undo.op, ts);
      else await undoRenamePairs(undo.pairs, undo.label, ts);
      // 重新拉取历史：被撤销的那条会带上 undone 标记，按钮自动消失
      await loadHistory(true);
    } catch (err) {
      toast(`撤销失败：${err.message}`, 'err');
      undoBtn.disabled = false;
    }
    return;
  }

  const copyBtn = e.target.closest('[data-hist-copy]');
  if (copyBtn) {
    try { await copyText(copyBtn.dataset.histCopy); toast('摘要已复制', 'ok'); }
    catch (err) { toast(err.message, 'err'); }
    return;
  }
  const relBtn = e.target.closest('[data-hist-rel]');
  if (relBtn) {
    closeModal('historyPanel', true);
    goToImage(relBtn.dataset.histRel).catch((err) => toast(err.message, 'err'));
  }
});

/* ---------- 移动端目录抽屉 ---------- */
function setDrawer(open) {
  const side = document.querySelector('.lib-side');
  if (!side) return;
  side.classList.toggle('open', open);
  $('drawerMask').hidden = !open;
  document.body.classList.toggle('drawer-open', open);
}
$('btnTreeDrawer').addEventListener('click', () => setDrawer(true));
$('drawerMask').addEventListener('click', () => setDrawer(false));

/* ---------- 顶栏高度同步 ----------
 * 顶栏是 sticky 定位，窗口变窄时会自动换行、高度变大；左侧目录树与图片库工具栏的
 * 吸顶位置都依赖它（CSS 变量 --topbar-h）。这里实时测量顶栏高度写入变量，
 * 替代以前写死的 68px / 96px / 100px，避免换行后吸顶元素被顶栏遮住或露出空隙。 */
(function syncTopbarHeight() {
  const bar = document.querySelector('.topbar');
  if (!bar) return;
  const apply = () => {
    const h = Math.round(bar.getBoundingClientRect().height);
    if (h > 0) document.documentElement.style.setProperty('--topbar-h', `${h}px`);
  };
  apply();
  if (typeof ResizeObserver === 'function') {
    // 用 ResizeObserver 而不是只听 resize：顶栏高度还可能因字体加载、内容变化而改变
    new ResizeObserver(apply).observe(bar);
  } else {
    window.addEventListener('resize', apply, { passive: true });
  }
})();

/* ---------------- 初始化 ---------------- */

(async function init() {
  try {
    state.cfg = await api('/api/config');
    state.linkType = state.cfg.linkFormat || 'jsdelivr';
    $('linkType').value = state.linkType;
    $('repoLabel').textContent = `${state.cfg.repo.owner}/${state.cfg.repo.name}`;
    applyUploadDefaults();
    refreshGitStatus();
    // 原「上传页后台预热主题清单」已移除：那会用 /api/images 把整个图库列表拉一遍，
    // 而默认视图是上传页，用户常常并不上传表情包；切到图片库时 refreshLibrary 还会再拉一次。
    // 现在改为选择「表情包」分类时由 optCategory 的 change 事件按需调用 ensureThemes()。
    // 支持 ?view=library&dir=...&img=... 深链接与刷新恢复
    await applyUrlState();
  } catch (e) {
    toast(`初始化失败：${e.message}`, 'err');
  }
})();
