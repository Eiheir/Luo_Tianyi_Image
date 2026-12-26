'use strict';
/**
 * 模块：可撤销操作的原始文件备份
 * ---------------------------------------------------------------
 * 旋转 / 格式转换等操作会覆盖或删除原图字节，撤销时需要把原图还原回来。
 * 这里提供按操作批次存放原图字节的本地缓存（manager/.cache/undo-history/），
 * 每个批次一个目录：manifest.json + 0.bin / 1.bin…，结构简单、可手删。
 *
 *  - archive 用 createSession() 创建会话：add(rel, buffer, meta) 逐张写入，
 *    finalize(meta) 写清单并清理超量旧批次（只保留最近 MAX_SESSIONS 个、
 *    总大小不超过 MAX_TOTAL_BYTES，按批次时间从旧到新淘汰）。
 *  - 这些备份只用于"操作历史里撤销"，属于本地缓存，不进入图库、不参与 Git。
 */

const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const MAX_SESSIONS = 40;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024; // 约 1GB 软上限，防止缓存无限膨胀

function root(cfg) {
  return path.join(cfg._paths.cacheDir || path.join(cfg._paths.moduleRoot || '.', '.cache'), 'undo-history');
}

function validateId(id) {
  const s = String(id || '');
  if (!/^[a-z][a-z0-9-]{4,80}$/.test(s)) throw new Error('非法撤销备份标识');
  return s;
}

/**
 * 创建一个撤销备份会话（内存对象，按需在首次 add 时才建目录）。
 * @param {object} cfg
 * @param {string} kind 'rotate' | 'convert' ...
 */
function createSession(cfg, kind) {
  const safeKind = String(kind || 'op').replace(/[^a-z-]/g, '') || 'op';
  const id = `${safeKind}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const dir = path.join(root(cfg), id);
  const files = [];
  let created = false;
  let done = false;
  return {
    id,
    kind: safeKind,
    dir,
    files,
    async add(rel, buffer, meta = {}) {
      if (done) throw new Error('备份会话已结束');
      if (!created) {
        // 首次写入才真正创建目录，避免批量操作全部跳过时留下空目录
        await fsp.mkdir(dir, { recursive: true });
        created = true;
      }
      const file = `${Date.now().toString(36)}-${files.length}.bin`;
      await fsp.writeFile(path.join(dir, file), buffer);
      const entry = { file, rel, size: buffer.length, ...meta };
      files.push(entry);
      return entry;
    },
    /** 只保留满足条件的备份条目（用于剔除最终失败、未真正改写文件的项） */
    retain(predicate) {
      if (typeof predicate !== 'function' || done) return;
      for (let i = files.length - 1; i >= 0; i--) {
        if (!predicate(files[i])) files.splice(i, 1);
      }
    },
    async finalize(meta = {}) {
      if (done) return id;
      done = true;
      if (!created) return null;
      const manifest = {
        version: 1,
        id,
        kind: safeKind,
        at: Date.now(),
        ...meta,
        files
      };
      if (!files.length) {
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
        return null;
      }
      await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
      await prune(cfg);
      return id;
    },
    async abort() {
      done = true;
      if (created) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

/** 读取某次撤销备份的清单（manifest）；不存在或损坏时抛错 */
async function loadManifest(cfg, id) {
  const fid = validateId(id);
  const dir = path.join(root(cfg), fid);
  let manifest;
  try {
    manifest = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8'));
  } catch (e) {
    throw new Error('撤销备份不存在或已清理');
  }
  if (!manifest || !Array.isArray(manifest.files)) throw new Error('撤销备份清单损坏');
  return manifest;
}

/** 读取备份中的某份原始字节（只接受清单同目录下的 .bin 文件，拒绝路径与清单文件本身） */
async function readFileBuffer(cfg, id, file) {
  const fid = validateId(id);
  const raw = String(file || '');
  if (!raw || raw !== path.basename(raw) || !/^[\w.-]+\.bin$/.test(raw)) {
    throw new Error('备份文件标识非法');
  }
  const abs = path.join(root(cfg), fid, raw);
  return fsp.readFile(abs);
}

/** 删除一个撤销备份批次 */
async function remove(cfg, id) {
  try {
    const fid = validateId(id);
    await fsp.rm(path.join(root(cfg), fid), { recursive: true, force: true });
  } catch (e) { /* 清理失败不影响撤销结果 */ }
}

/** 清理过旧/过大的撤销备份（保留最近 MAX_SESSIONS 个且总量受控） */
async function prune(cfg) {
  const base = root(cfg);
  let names;
  try { names = await fsp.readdir(base); } catch (e) { return; }
  const list = [];
  for (const name of names) {
    const dir = path.join(base, name);
    let manifest = null;
    try { manifest = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8')); }
    catch (e) { continue; }
    const size = (manifest.files || []).reduce((s, f) => s + (Number(f.size) || 0), 0);
    list.push({ name, dir, at: Number(manifest.at) || 0, size });
  }
  list.sort((a, b) => b.at - a.at);
  let total = 0;
  for (let i = 0; i < list.length; i++) {
    total += list[i].size;
    if (i >= MAX_SESSIONS || total > MAX_TOTAL_BYTES) {
      await fsp.rm(list[i].dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

module.exports = { createSession, loadManifest, readFileBuffer, remove, prune, root };
