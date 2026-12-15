'use strict';
/**
 * 模块：图片作者 / 出处等标注信息的本地存储
 * ---------------------------------------------------------------
 * 设计要点：
 *  1. 以"内容 md5"为键，而不是文件路径。编号规整、排序、移动、删除恢复、
 *     Android 端移动都不会改变字节，因此标注会自动跟随图片。
 *  2. 数据只落在 manager/.local/metadata.json（已 gitignore），
 *     不进入 LTYpicture，也不会被 Git 同步推送到远端。
 *  3. 旋转 / 格式转换会改变字节，需要调用 copy(oldMd5, newMd5) 迁移标注。
 *  4. 写入使用 tmp + rename 原子替换；单进程内串行化，避免并发覆盖。
 */

const fsp = require('fs/promises');
const path = require('path');

/** 可编辑字段（顺序也用于 CSV 导出列） */
const FIELDS = ['author', 'authorUrl', 'source', 'platform', 'license', 'title', 'description', 'note', 'originalName', 'sourceUrl', 'tags', 'alt'];

/** 参与"已标注"判断的字段：必须真的知道作者或出处，仅有平台/许可/标题不算完成标注 */
const TAG_FIELDS = ['author', 'authorUrl', 'source', 'sourceUrl'];

/** 有这些字段之一即视为"已调查/部分标注"，用于覆盖率区分 */
const PARTIAL_FIELDS = ['platform', 'license', 'title', 'description', 'note'];

const LIMITS = {
  author: 120,
  authorUrl: 500,
  source: 500,
  platform: 40,
  license: 200,
  title: 200,
  description: 500,
  note: 1000,
  originalName: 300,
  sourceUrl: 1000,
  alt: 300
};

const EMPTY = () => ({ version: 1, updatedAt: '', entries: {} });

let store = EMPTY();
let filePath = '';
let writeChain = Promise.resolve();

/* ---------------- 变更历史（追加写，按大小轮转） ---------------- */

const HISTORY_KEEP_BYTES = 8 * 1024 * 1024;
let historyChain = Promise.resolve();
let historySeq = 0;

function historyFile(suffix = '') {
  return path.join(path.dirname(filePath), `metadata-history.jsonl${suffix}`);
}

/** 历史快照只保留可编辑字段 + 路径/时间，不记录内部结构 */
function summarizeEntry(entry) {
  if (!entry) return null;
  const out = {};
  for (const field of FIELDS) {
    if (field === 'tags') {
      if (Array.isArray(entry.tags) && entry.tags.length) out.tags = [...entry.tags];
    } else if (entry[field]) {
      out[field] = entry[field];
    }
  }
  if (entry.lastPath) out.lastPath = entry.lastPath;
  if (entry.updatedAt) out.updatedAt = entry.updatedAt;
  return out;
}

/** 记录一条变更；只有字段真的变化时才写，避免路径/时间变动刷历史 */
function recordChange(md5, op, before, after, extra = {}) {
  if (!filePath || !md5) return;
  const b = summarizeEntry(before);
  const a = summarizeEntry(after);
  const sameFields = FIELDS.every((field) => JSON.stringify(b && b[field]) === JSON.stringify(a && a[field]));
  if (sameFields && b && a) return;
  const record = {
    id: `${Date.now()}-${++historySeq}`,
    ts: new Date().toISOString(),
    md5, op, before: b, after: a, ...extra
  };
  const line = JSON.stringify(record) + '\n';
  historyChain = historyChain.then(async () => {
    const file = historyFile();
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.appendFile(file, line, 'utf8');
    const st = await fsp.stat(file).catch(() => null);
    if (st && st.size > HISTORY_KEEP_BYTES) {
      await fsp.rm(historyFile('.1'), { force: true }).catch(() => {});
      await fsp.rename(file, historyFile('.1')).catch(() => {});
    }
  }).catch((e) => console.error('[标注] 写历史失败：', e.message));
}

async function readHistoryLines() {
  const out = [];
  for (const file of [historyFile('.1'), historyFile()]) {
    let raw = '';
    try { raw = await fsp.readFile(file, 'utf8'); } catch (e) { continue; }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch (e) { /* 跳过损坏行 */ }
    }
  }
  return out;
}

/** 某张图片的最近 N 条变更（新的在前） */
async function historyOf(md5, limit = 50) {
  if (!md5) return [];
  const all = await readHistoryLines();
  return all.filter((r) => r.md5 === md5).slice(-limit).reverse();
}

/** 最近被删除（或清空）的标注，按 md5 取最后状态 */
async function deletedEntries(limit = 30) {
  const all = await readHistoryLines();
  const last = new Map();
  for (const r of all) last.set(r.md5, r);
  return [...last.values()]
    .filter((r) => (!r.after || !Object.keys(r.after).length) && r.before && Object.keys(r.before).length)
    .sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
    .slice(0, limit);
}

/** 把一条历史快照恢复为当前标注（snapshot 为空表示删除） */
function replaceEntry(md5, snapshot, opts = {}) {
  if (!md5) return null;
  const before = store.entries[md5] || null;
  if (!snapshot || !Object.keys(snapshot).length) {
    delete store.entries[md5];
  } else {
    const entry = { ...snapshot };
    if (Array.isArray(entry.tags)) entry.tags = normalizeTags(entry.tags);
    entry.updatedAt = new Date().toISOString();
    store.entries[md5] = entry;
  }
  const after = store.entries[md5] || null;
  recordChange(md5, opts.op || 'restore', before, after, { restoredFrom: opts.ts || '' });
  return after;
}

function text(v, max) {
  if (v == null) return '';
  return String(v).replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 标签规范化：支持数组、逗号/分号/竖线分隔；去空白、去重、限长 */
function normalizeTags(v) {
  const arr = Array.isArray(v) ? v : String(v == null ? '' : v).split(/[,，;；|]/);
  const out = [];
  for (const raw of arr) {
    const t = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim().slice(0, 40);
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 30);
}

/** 规范化一个补丁：空字符串表示清除该字段，未提供的字段保持原值 */
function normalizePatch(patch) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  for (const field of FIELDS) {
    if (!(field in patch)) continue;
    if (field === 'tags') {
      out.tags = normalizeTags(patch.tags);
      continue;
    }
    out[field] = text(patch[field], LIMITS[field]);
  }
  return out;
}

function isTagged(entry) {
  if (!entry) return false;
  return TAG_FIELDS.some((field) => !!entry[field]);
}

/** 标注状态：tagged 已知作者/出处；partial 只有平台/许可/标题/描述等；empty 无记录 */
function statusOf(entry) {
  if (!entry) return 'empty';
  if (isTagged(entry)) return 'tagged';
  return PARTIAL_FIELDS.some((field) => !!entry[field]) ? 'partial' : 'empty';
}

function isEmpty(entry) {
  if (!entry) return true;
  return FIELDS.every((field) => (field === 'tags'
    ? !(Array.isArray(entry.tags) && entry.tags.length)
    : !entry[field]));
}

/** 加载本地标注文件；文件不存在或损坏时以空表启动（损坏文件会保留为 .bad） */
async function load(cfg) {
  filePath = cfg._paths.metaFile;
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  let raw;
  try {
    raw = JSON.parse(await fsp.readFile(filePath, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') {
      const bad = `${filePath}.bad-${Date.now()}`;
      await fsp.rename(filePath, bad).catch(() => {});
      console.warn(`[标注] metadata.json 读取失败，已备份为 ${bad}，以空表启动`);
    }
    store = EMPTY();
    return store;
  }
  const entries = raw && raw.entries && typeof raw.entries === 'object' ? raw.entries : {};
  store = { version: 1, updatedAt: raw.updatedAt || '', entries };
  await ensureDailyBackup().catch(() => {});
  return store;
}

/** 持久化（原子写；多次调用按顺序串行执行） */
function save() {
  const json = JSON.stringify(store, null, 2);
  writeChain = writeChain.then(async () => {
    const tmp = `${filePath}.tmp`;
    await fsp.writeFile(tmp, json, 'utf8');
    await fsp.rename(tmp, filePath);
    await ensureDailyBackup().catch(() => {});
  }).catch((e) => {
    console.error('[标注] 保存失败：', e.message);
    throw e;
  });
  return writeChain;
}

/* ---------------- 每日备份 ---------------- */

const BACKUP_KEEP = 30;

function backupDir() {
  return path.join(path.dirname(filePath), 'backups');
}

function dayKey(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 每天最多生成一份 metadata-YYYY-MM-DD.json；清理超过保留数量的旧备份 */
async function ensureDailyBackup() {
  if (!filePath) return null;
  const dir = backupDir();
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, `metadata-${dayKey()}.json`);
  try {
    await fsp.access(file);
    return file;
  } catch (e) { /* 当天还没有备份 */ }
  let raw;
  try {
    raw = await fsp.readFile(filePath, 'utf8');
    JSON.parse(raw);
  } catch (e) {
    return null;
  }
  await fsp.writeFile(file, raw, 'utf8');
  try {
    const names = (await fsp.readdir(dir))
      .filter((n) => /^metadata-\d{4}-\d{2}-\d{2}\.json$/.test(n))
      .sort()
      .reverse();
    for (const old of names.slice(BACKUP_KEEP)) {
      await fsp.unlink(path.join(dir, old)).catch(() => {});
    }
  } catch (e) { /* 清理失败不影响备份 */ }
  return file;
}

/** 列出可用备份（新的在前） */
async function listBackups() {
  const dir = backupDir();
  let names;
  try { names = await fsp.readdir(dir); }
  catch (e) { return []; }
  const out = [];
  for (const name of names) {
    if (!/^metadata-(?:\d{4}-\d{2}-\d{2}|before-restore-[\w-]+)\.json$/.test(name)) continue;
    const st = await fsp.stat(path.join(dir, name)).catch(() => null);
    if (st) out.push({ name, size: st.size, mtime: st.mtimeMs });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** 从指定备份恢复；恢复前先把当前数据另存为 before-restore 快照 */
async function restoreBackup(name) {
  if (!/^metadata-(?:\d{4}-\d{2}-\d{2}|before-restore-[\w-]+)\.json$/.test(String(name || ''))) {
    throw new Error('非法备份文件名');
  }
  const dir = backupDir();
  const file = path.join(dir, name);
  const raw = await fsp.readFile(file, 'utf8');
  const parsed = JSON.parse(raw);
  const entries = parsed && parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)
    ? parsed.entries : null;
  if (!entries) throw new Error('备份文件格式不正确');
  // 恢复前快照，避免误恢复无法回退
  try {
    const current = await fsp.readFile(filePath, 'utf8');
    await fsp.writeFile(path.join(dir, `metadata-before-restore-${Date.now()}.json`), current, 'utf8');
  } catch (e) { /* 当前文件不存在时无需快照 */ }
  store = { version: 1, updatedAt: parsed.updatedAt || '', entries };
  await save();
  return { name, entries: Object.keys(entries).length };
}

function get(md5) {
  return md5 ? store.entries[md5] || null : null;
}

/** 下发给前端的简要标注（不暴露内部时间戳以外的多余结构） */
function brief(md5) {
  const entry = get(md5);
  if (!entry) return { tagged: false, status: 'empty' };
  const out = { tagged: isTagged(entry), status: statusOf(entry) };
  for (const field of FIELDS) {
    if (field === 'tags') {
      if (Array.isArray(entry.tags) && entry.tags.length) out.tags = entry.tags;
    } else if (entry[field]) {
      out[field] = entry[field];
    }
  }
  if (entry.updatedAt) out.updatedAt = entry.updatedAt;
  if (entry.lastPath) out.lastPath = entry.lastPath;
  return out;
}

/** 更新一条标注（md5 键）。patch 中空字符串会清除对应字段。 */
function set(md5, patch, opts = {}) {
  if (!md5) return null;
  const before = store.entries[md5] ? { ...store.entries[md5] } : null;
  const entry = { ...(store.entries[md5] || {}) };
  const clean = normalizePatch(patch);
  for (const [field, value] of Object.entries(clean)) {
    const cleared = field === 'tags' ? !value.length : !value;
    if (!cleared) entry[field] = value;
    else delete entry[field];
  }
  if (opts.lastPath) entry.lastPath = String(opts.lastPath).replace(/\\/g, '/');
  if (opts.touch !== false && Object.keys(clean).length) entry.updatedAt = new Date().toISOString();
  if (isEmpty(entry)) {
    delete store.entries[md5];
    recordChange(md5, 'set', before, null, { source: opts.source || '' });
    return null;
  }
  store.entries[md5] = entry;
  recordChange(md5, 'set', before, entry, { source: opts.source || '' });
  return entry;
}

/** 旋转 / 转换后，把旧内容的标注迁移到新内容（旧条目默认保留，避免误删同内容副本的标注） */
function copy(oldMd5, newMd5, opts = {}) {
  if (!oldMd5 || !newMd5 || oldMd5 === newMd5) return null;
  const old = store.entries[oldMd5];
  if (!old) return null;
  const entry = { ...old, updatedAt: new Date().toISOString() };
  store.entries[newMd5] = entry;
  if (opts.removeOld) delete store.entries[oldMd5];
  recordChange(newMd5, 'copy', null, entry, { from: oldMd5 });
  return entry;
}

function remove(md5) {
  if (md5 && store.entries[md5]) {
    const before = { ...store.entries[md5] };
    delete store.entries[md5];
    recordChange(md5, 'remove', before, null, {});
    return true;
  }
  return false;
}

/** 重命名/合并标签：to 为空表示删除该标签；返回受影响的图片数 */
function renameTag(from, to) {
  const f = text(from, 40);
  const t = text(to, 40);
  if (!f) return 0;
  let changed = 0;
  for (const [md5, entry] of Object.entries(store.entries)) {
    if (!Array.isArray(entry.tags) || !entry.tags.includes(f)) continue;
    const before = { ...entry, tags: [...entry.tags] };
    const next = [...new Set(entry.tags.map((x) => (x === f ? t : x)).filter(Boolean))].slice(0, 30);
    if (next.length) entry.tags = next; else delete entry.tags;
    entry.updatedAt = new Date().toISOString();
    recordChange(md5, 'tag-rename', before, entry, { from: f, to: t });
    changed += 1;
  }
  return changed;
}

/** 列出所有标签及图片数（按数量降序） */
function tagCounts(index) {
  const counts = new Map();
  for (const [rel, it] of Object.entries((index && index.items) || {})) {
    const entry = get(it && it.md5);
    const tags = entry && Array.isArray(entry.tags) ? entry.tags : [];
    for (const tag of tags) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return [...counts.entries()].map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}
/**
 * 去重删除前，把将被删除图片的标注并入保留图：
 * 标签取并集；作者/出处等只在保留图为空时补上；备注去重追加。
 * @returns {boolean} 是否有变化
 */
function mergeInto(targetMd5, sourceMd5) {
  if (!targetMd5 || !sourceMd5 || targetMd5 === sourceMd5) return false;
  const src = store.entries[sourceMd5];
  if (!src) return false;
  const beforeEntry = store.entries[targetMd5] ? { ...store.entries[targetMd5] } : null;
  const dst = { ...(store.entries[targetMd5] || {}) };
  const before = JSON.stringify(dst);

  const tags = [...new Set([
    ...(Array.isArray(dst.tags) ? dst.tags : []),
    ...(Array.isArray(src.tags) ? src.tags : [])
  ])].slice(0, 30);
  if (tags.length) dst.tags = tags; else delete dst.tags;

  for (const field of FIELDS) {
    if (field === 'tags') continue;
    if (!dst[field] && src[field]) {
      dst[field] = src[field];
    } else if (field === 'note' && dst[field] && src[field] && !dst[field].includes(src[field])) {
      dst[field] = `${dst[field]}\n${src[field]}`.slice(0, LIMITS.note);
    }
  }

  if (JSON.stringify(dst) === before) return false;
  dst.updatedAt = new Date().toISOString();
  store.entries[targetMd5] = dst;
  recordChange(targetMd5, 'merge', beforeEntry, dst, { from: sourceMd5 });
  return true;
}

/** 根据索引批量统计覆盖率 */
/** 标注存储概况：总条数与已不在索引中的孤立条目（仅统计，不自动删除） */
function stats(index) {
  const md5s = new Set(Object.values((index && index.items) || {})
    .map((it) => it && it.md5).filter(Boolean));
  let orphan = 0;
  for (const md5 of Object.keys(store.entries)) if (!md5s.has(md5)) orphan += 1;
  return { entries: Object.keys(store.entries).length, orphan, images: md5s.size };
}

function coverage(index) {
  let total = 0;
  let tagged = 0;
  let partial = 0;
  const byCategory = {};
  for (const [rel, it] of Object.entries((index && index.items) || {})) {
    total += 1;
    if (!byCategory[rel.split('/')[0]]) {
      byCategory[rel.split('/')[0]] = { total: 0, tagged: 0, partial: 0 };
    }
    byCategory[rel.split('/')[0]].total += 1;
    const status = statusOf(get(it && it.md5));
    if (status === 'tagged') {
      tagged += 1;
      byCategory[rel.split('/')[0]].tagged += 1;
    } else if (status === 'partial') {
      partial += 1;
      byCategory[rel.split('/')[0]].partial += 1;
    }
  }
  return { total, tagged, partial, untagged: total - tagged - partial, byCategory };
}

/**
 * 上传完成后记录可自动获得的溯源信息。
 * 只填充空字段，绝不覆盖用户已手工填写的作者/来源。
 * @param {object} index 内存索引
 * @param {Array} results uploader.processBatch 的结果
 * @param {object} opts { sourceUrl, author, source, platform, license, note }
 */
function recordUpload(index, results, opts = {}) {
  let changed = false;
  for (const result of Array.isArray(results) ? results : []) {
    if (!result || (result.status !== 'ok' && result.status !== 'duplicate')) continue;
    const md5 = result.md5 || ((index.items[result.rel] || {}).md5);
    if (!md5) continue;
    const existing = store.entries[md5] || {};
    const embedded = result.embedded || {};
    const patch = {};
    // 自动信息优先级：本次显式参数 > 图片内嵌 EXIF > 空
    const candidates = {
      author: opts.author || embedded.artist,
      source: opts.source || '',
      platform: opts.platform || '',
      license: opts.license || embedded.copyright,
      title: opts.title || embedded.title,
      description: opts.description || embedded.description,
      note: opts.note || '',
      originalName: result.originalName,
      sourceUrl: opts.sourceUrl
    };
    for (const [field, value] of Object.entries(candidates)) {
      const v = text(value, LIMITS[field]);
      if (v && !existing[field]) patch[field] = v;
    }
    const before = JSON.stringify(store.entries[md5] || {});
    if (Object.keys(patch).length) set(md5, patch, { lastPath: result.rel, source: 'upload' });
    else if (store.entries[md5]) store.entries[md5].lastPath = result.rel;
    if (JSON.stringify(store.entries[md5] || {}) !== before) changed = true;  }
  return changed;
}

/* ---------------- CSV 导入 / 导出 ---------------- */

function csvCell(value) {
  const s = value == null ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function exportCsv(index) {
  const header = ['path', 'md5', ...FIELDS];
  const lines = [header.join(',')];
  for (const rel of Object.keys((index && index.items) || {}).sort()) {
    const it = index.items[rel] || {};
    const entry = get(it.md5) || {};
    lines.push([rel, it.md5 || '', ...FIELDS.map((f) => (f === 'tags'
      ? (Array.isArray(entry.tags) ? entry.tags.join('|') : '')
      : (entry[f] || '')))].map(csvCell).join(','));
  }
  return lines.join('\r\n');
}

/** 解析 CSV（支持引号、换行、双引号转义；Excel 导出的 BOM 会忽略） */
function parseCsv(text) {
  const s = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += ch;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n') {
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else if (ch !== '\r') {
      field += ch;
    }
  }
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  return rows;
}

const HEADER_ALIASES = {
  path: ['path', '路径', 'rel', '相对路径'],
  md5: ['md5', 'hash', '哈希'],
  author: ['author', '作者', '画师'],
  authorUrl: ['authorurl', 'author_url', '作者主页', '作者链接', '主页'],
  source: ['source', '来源', '出处'],
  platform: ['platform', '平台'],
  license: ['license', 'licence', '许可', '版权', '版权说明'],
  title: ['title', '标题', '作品名'],
  description: ['description', 'desc', '描述', '内容', '内容描述'],
  note: ['note', '备注', '说明'],
  originalName: ['originalname', 'original_name', '原文件名', '原始文件名'],
  sourceUrl: ['sourceurl', 'source_url', '来源链接', '原始链接'],
  tags: ['tags', 'tag', '标签'],
  alt: ['alt', 'alttext', 'alt_text', '替代文本', '图片描述']
};

const CLEAR_TOKEN = '__clear__';

/**
 * 导入 CSV。按 md5 优先匹配，其次按 path 解析到索引中的 md5。
 * 空单元格 = 不改动；单元格填写 __clear__ = 清除该字段。
 * @returns {{rows:number, updated:number, unmatched:number, cleared:number, errors:string[]}}
 */
function importCsv(text, index, normalizeRel) {
  const table = parseCsv(text);
  if (table.length < 2) return { rows: 0, updated: 0, unmatched: 0, cleared: 0, errors: ['CSV 没有数据行'] };
  const headers = table[0].map((h) => String(h || '').trim());
  const fieldOf = (header) => {
    const key = header.toLowerCase().replace(/[\s-]/g, '');
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
      if (aliases.some((a) => a.toLowerCase() === key)) return field;
    }
    return '';
  };
  const mapping = headers.map(fieldOf);
  if (!mapping.includes('md5') && !mapping.includes('path')) {
    return { rows: 0, updated: 0, unmatched: 0, cleared: 0, errors: ['缺少 md5 或 path 列'] };
  }

  const knownMd5 = new Set();
  for (const it of Object.values((index && index.items) || {})) {
    if (it && it.md5) knownMd5.add(it.md5);
  }
  let updated = 0;
  let unmatched = 0;
  let cleared = 0;
  const errors = [];
  for (let r = 1; r < table.length; r++) {
    const cells = table[r];
    const row = {};
    mapping.forEach((field, i) => { if (field) row[field] = String(cells[i] == null ? '' : cells[i]).trim(); });
    let md5 = row.md5 || '';
    if (!md5 && row.path) {
      const rel = typeof normalizeRel === 'function' ? normalizeRel(row.path) : row.path.replace(/\\/g, '/');
      const it = index.items[rel];
      if (it) md5 = it.md5;
    }
    if (!md5 || !knownMd5.has(md5)) { unmatched += 1; continue; }
    const patch = {};
    for (const field of FIELDS) {
      if (!(field in row)) continue;
      if (row[field] === CLEAR_TOKEN) patch[field] = '';
      else if (row[field]) patch[field] = row[field];
    }
    if (!Object.keys(patch).length) continue;
    const before = JSON.stringify(get(md5) || {});
    set(md5, patch, { lastPath: row.path || undefined, source: 'csv' });
    if (JSON.stringify(get(md5) || {}) !== before) {
      updated += 1;
      if (FIELDS.some((f) => patch[f] === '')) cleared += 1;
    }
  }
  return { rows: table.length - 1, updated, unmatched, cleared, errors };
}

module.exports = {
  FIELDS,
  TAG_FIELDS,
  PARTIAL_FIELDS,
  load,
  save,
  get,
  brief,
  set,
  copy,
  remove,
  mergeInto,
  renameTag,
  tagCounts,
  historyOf,
  deletedEntries,
  replaceEntry,
  coverage,
  stats,
  recordUpload,
  exportCsv,
  importCsv,
  ensureDailyBackup,
  listBackups,
  restoreBackup,
  isTagged,
  statusOf,
  isEmpty,
  _parseCsv: parseCsv
};
