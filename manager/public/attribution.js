/* 作者 / 出处 / 描述本地标注页
 * 依赖后端已有接口：
 *   GET  /api/images       图片列表（已附带本地标注）
 *   POST /api/meta         单张/批量设置
 *   POST /api/meta/clear   清除
 *   GET  /api/meta/export  导出 CSV
 *   POST /api/meta/import  导入 CSV
 */
(function () {
  'use strict';

  const TOKEN_KEY = 'lti.token';
  const META_FIELDS = ['author', 'authorUrl', 'source', 'sourceUrl', 'platform', 'license', 'title', 'description', 'note', 'originalName', 'updatedAt', 'lastPath', 'tagged', 'status'];
  const $ = (id) => document.getElementById(id);

  const state = {
    rows: [],
    filtered: [],
    page: 1,
    pageSize: 60,
    selected: new Set(),
    currentRel: '',
    loading: false,
  };

  /* ---------------- 通用 ---------------- */

  function escapeHtml(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getToken() {
    try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
  }

  function tokenQuery() {
    const t = getToken();
    return t ? `&token=${encodeURIComponent(t)}` : '';
  }

  async function api(url, options = {}) {
    const opts = { ...options, headers: new Headers(options.headers || {}) };
    const t = getToken();
    if (t) opts.headers.set('Authorization', `Bearer ${t}`);
    let res = await fetch(url, opts);
    if (res.status === 401) {
      const input = window.prompt('需要访问令牌（manager/config.json 的 accessToken）：', getToken());
      if (!input) throw new Error('需要访问令牌才能继续');
      try { localStorage.setItem(TOKEN_KEY, input.trim()); } catch (e) { /* 忽略 */ }
      return api(url, options);
    }
    let body = null;
    try { body = await res.json(); } catch (e) { /* 非 JSON */ }
    if (!res.ok || (body && body.ok === false)) {
      throw new Error((body && body.error) || `请求失败（HTTP ${res.status}）`);
    }
    return body ? body.data : null;
  }

  let toastTimer = 0;
  function toast(message, isError) {
    const el = $('toast');
    el.textContent = message;
    el.classList.toggle('err', !!isError);
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
  }

  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
  }

  function thumbUrl(rel) {
    return `/api/thumb?p=${encodeURIComponent(rel)}&w=160${tokenQuery()}`;
  }

  function rawUrl(rel) {
    return `/api/raw?p=${encodeURIComponent(rel)}${tokenQuery()}`;
  }

  /* ---------------- 数据 ---------------- */

  async function load() {
    if (state.loading) return;
    state.loading = true;
    try {
      const data = await api('/api/images');
      state.rows = (Array.isArray(data) ? data : []).map((row) => ({
        ...row,
        status: row.status || (row.tagged ? 'tagged' : 'empty'),
      }));
      state.selected.clear();
      state.page = 1;
      applyFilters();
      toast(`已加载 ${state.rows.length} 张图片的本地标注`);
    } catch (e) {
      toast(`加载失败：${e.message}`, true);
    } finally {
      state.loading = false;
    }
  }

  function statusOf(row) {
    return row.status || (row.tagged ? 'tagged' : 'empty');
  }

  function matches(row) {
    const q = $('search').value.trim().toLowerCase();
    if (q) {
      const hay = [row.rel, row.author, row.source, row.description, row.title, row.note, row.platform]
        .filter(Boolean).join('\n').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    const st = $('statusFilter').value;
    if (st !== 'all') {
      const s = statusOf(row);
      if (st === 'untagged' ? s !== 'empty' : s !== st) return false;
    }
    const cat = $('categoryFilter').value;
    if (cat !== 'all' && row.category !== cat) return false;
    if ($('onlyNoDescription').checked && row.description) return false;
    return true;
  }

  function applyFilters() {
    state.filtered = state.rows.filter(matches).sort((a, b) =>
      String(a.rel).localeCompare(String(b.rel), 'zh-Hans-CN', { numeric: true })
    );
    const pages = pageCount();
    if (state.page > pages) state.page = pages;
    renderStats();
    renderTable();
  }

  function pageCount() {
    return Math.max(1, Math.ceil(state.filtered.length / state.pageSize));
  }

  /* ---------------- 渲染 ---------------- */

  function renderStats() {
    const total = state.rows.length;
    let tagged = 0;
    let partial = 0;
    for (const row of state.rows) {
      const s = statusOf(row);
      if (s === 'tagged') tagged += 1;
      else if (s === 'partial') partial += 1;
    }
    const untagged = total - tagged - partial;
    $('statTotal').textContent = total;
    $('statTagged').textContent = tagged;
    $('statPartial').textContent = partial;
    $('statUntagged').textContent = untagged;
    $('progressBar').style.width = total ? `${Math.round(((tagged + partial) / total) * 100)}%` : '0%';
    $('coverageHint').textContent = total
      ? `已知作者/出处 ${tagged} 张；仅有部分信息 ${partial} 张；完全未标注 ${untagged} 张。描述已填写 ${state.rows.filter((r) => !!r.description).length} 张。`
      : '暂无图片';
  }

  function renderTable() {
    const tbody = $('tbody');
    const start = (state.page - 1) * state.pageSize;
    const pageRows = state.filtered.slice(start, start + state.pageSize);
    tbody.innerHTML = pageRows.map(rowHtml).join('');
    $('emptyState').hidden = pageRows.length > 0;
    $('pageInfo').textContent = `共 ${state.filtered.length} 张（全库 ${state.rows.length}）`;
    $('pagerText').textContent = `第 ${state.page} / ${pageCount()} 页`;
    $('btnPrev').disabled = state.page <= 1;
    $('btnNext').disabled = state.page >= pageCount();
    $('selectAll').checked = pageRows.length > 0 && pageRows.every((r) => state.selected.has(r.rel));
    $('selectAll').indeterminate = !$('selectAll').checked && pageRows.some((r) => state.selected.has(r.rel));
    updateBatchBar();
  }

  function rowHtml(row) {
    const status = statusOf(row);
    const dir = row.rel.includes('/') ? row.rel.slice(0, row.rel.lastIndexOf('/')) : '';
    const name = row.rel.split('/').pop();
    const dim = row.w && row.h ? `${row.w}×${row.h}` : '';
    const desc = row.description || row.title || '';
    const statusText = status === 'tagged' ? '已标注' : status === 'partial' ? '部分信息' : '未标注';
    return `<tr data-rel="${escapeHtml(row.rel)}" class="${state.selected.has(row.rel) ? 'selected' : ''}">
      <td class="col-check"><input type="checkbox" class="row-check" ${state.selected.has(row.rel) ? 'checked' : ''} /></td>
      <td class="col-thumb"><img class="thumb" loading="lazy" src="${escapeHtml(thumbUrl(row.rel))}" alt="" /></td>
      <td class="col-path"><span class="path">${escapeHtml(dir)}/<b>${escapeHtml(name)}</b></span><br><span class="placeholder">${escapeHtml(dim)} · ${fmtSize(row.size)}</span></td>
      <td class="col-desc"><div class="desc" title="${escapeHtml(desc)}">${desc ? escapeHtml(desc) : '<span class="placeholder">— 无描述 —</span>'}</div></td>
      <td class="col-author"><div class="author" title="${escapeHtml(row.author || '')}">${row.author ? (row.authorUrl ? `<a href="${escapeHtml(row.authorUrl)}" target="_blank" rel="noopener">${escapeHtml(row.author)}</a>` : escapeHtml(row.author)) : '<span class="placeholder">—</span>'}</div></td>
      <td class="col-source"><div class="source" title="${escapeHtml(row.source || row.sourceUrl || '')}">${row.source || row.sourceUrl ? (row.sourceUrl ? `<a href="${escapeHtml(row.sourceUrl)}" target="_blank" rel="noopener">${escapeHtml(row.source || row.sourceUrl)}</a>` : escapeHtml(row.source)) : '<span class="placeholder">—</span>'}</div></td>
      <td class="col-status"><span class="badge ${status}">${statusText}</span></td>
    </tr>`;
  }

  function updateBatchBar() {
    const n = state.selected.size;
    $('batchBar').hidden = n === 0;
    $('selectedCount').textContent = n;
  }

  function updateRowMeta(rel, meta) {
    const row = state.rows.find((r) => r.rel === rel);
    if (!row) return;
    for (const key of META_FIELDS) delete row[key];
    Object.assign(row, meta);
    row.status = meta.status || (meta.tagged ? 'tagged' : 'empty');
  }

  /* ---------------- 抽屉 ---------------- */

  function fillDrawer(row) {
    state.currentRel = row.rel;
    $('drawerTitle').textContent = row.rel.split('/').pop();
    $('drawerImg').src = rawUrl(row.rel);
    $('drawerImg').alt = row.description || row.rel;
    $('drawerMeta').textContent = `${row.rel}\n${row.w || 0}×${row.h || 0} · ${fmtSize(row.size)} · md5 ${row.md5 || '—'}`;
    $('fDescription').value = row.description || '';
    $('fTitle').value = row.title || '';
    $('fAuthor').value = row.author || '';
    $('fPlatform').value = row.platform || '';
    $('fAuthorUrl').value = row.authorUrl || '';
    $('fSource').value = row.source || '';
    $('fSourceUrl').value = row.sourceUrl || '';
    $('fLicense').value = row.license || '';
    $('fNote').value = row.note || '';
    $('drawer').hidden = false;
  }

  function openDrawer(rel) {
    const row = state.rows.find((r) => r.rel === rel);
    if (row) fillDrawer(row);
  }

  function closeDrawer() {
    $('drawer').hidden = true;
    state.currentRel = '';
  }

  function drawerPatch() {
    return {
      description: $('fDescription').value,
      title: $('fTitle').value,
      author: $('fAuthor').value,
      platform: $('fPlatform').value,
      authorUrl: $('fAuthorUrl').value,
      source: $('fSource').value,
      sourceUrl: $('fSourceUrl').value,
      license: $('fLicense').value,
      note: $('fNote').value,
    };
  }

  async function saveCurrent(next) {
    const rel = state.currentRel;
    if (!rel) return;
    const btn = next ? $('btnSaveNext') : $('btnSave');
    btn.disabled = true;
    try {
      const data = await api('/api/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [rel], patch: drawerPatch() }),
      });
      const item = data.items && data.items[0];
      if (item) updateRowMeta(rel, item);
      renderStats();
      renderTable();
      toast(`已保存：${rel.split('/').pop()}`);
      if (next) {
        const index = state.filtered.findIndex((r) => r.rel === rel);
        const nextRow = state.filtered[index + 1];
        if (nextRow) {
          openDrawer(nextRow.rel);
          // 让新记录进入当前页，避免“下一张”跨页后表单一闪而过
          const newIndex = state.filtered.indexOf(nextRow);
          state.page = Math.floor(newIndex / state.pageSize) + 1;
          renderTable();
        } else {
          toast('已经是最后一张');
        }
      }
    } catch (e) {
      toast(`保存失败：${e.message}`, true);
    } finally {
      btn.disabled = false;
    }
  }

  async function clearCurrent() {
    const rel = state.currentRel;
    if (!rel) return;
    if (!confirm(`清除 ${rel} 的全部作者/出处/描述标注？`)) return;
    try {
      await api('/api/meta/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [rel] }),
      });
      const row = state.rows.find((r) => r.rel === rel);
      if (row) {
        for (const key of META_FIELDS) delete row[key];
        row.status = 'empty';
      }
      fillDrawer(row || { rel, w: 0, h: 0, size: 0 });
      renderStats();
      renderTable();
      toast('已清除');
    } catch (e) {
      toast(`清除失败：${e.message}`, true);
    }
  }

  function step(delta) {
    if (!state.currentRel) return;
    const index = state.filtered.findIndex((r) => r.rel === state.currentRel);
    const next = state.filtered[index + delta];
    if (!next) {
      toast(delta > 0 ? '已经是最后一张' : '已经是第一张');
      return;
    }
    const nextIndex = state.filtered.indexOf(next);
    state.page = Math.floor(nextIndex / state.pageSize) + 1;
    renderTable();
    openDrawer(next.rel);
  }

  /* ---------------- 批量 ---------------- */

  async function applyBatch() {
    if (!state.selected.size) return;
    const patch = {
      author: $('batchAuthor').value,
      source: $('batchSource').value,
      description: $('batchDescription').value,
    };
    const nonEmpty = Object.entries(patch).filter(([, v]) => String(v || '').trim());
    if (!nonEmpty.length) {
      toast('至少填写一个要批量应用的字段', true);
      return;
    }
    const paths = [...state.selected];
    const btn = $('btnBatchApply');
    btn.disabled = true;
    try {
      const data = await api('/api/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths, patch, onlyEmpty: $('batchOnlyEmpty').checked }),
      });
      for (const item of data.items || []) updateRowMeta(item.rel, item);
      renderStats();
      renderTable();
      toast(`批量完成：更新 ${data.updated} 张${data.skipped ? `，跳过 ${data.skipped} 张（已有值）` : ''}`);
    } catch (e) {
      toast(`批量失败：${e.message}`, true);
    } finally {
      btn.disabled = false;
    }
  }

  function selectedOnPage() {
    const start = (state.page - 1) * state.pageSize;
    return state.filtered.slice(start, start + state.pageSize);
  }

  /* ---------------- CSV ---------------- */

  async function importCsv(file) {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      toast('CSV 超过 2MB，请拆分后再导入', true);
      return;
    }
    try {
      const csv = await file.text();
      const data = await api('/api/meta/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csv }),
      });
      toast(`导入完成：更新 ${data.updated} 张${data.unmatched ? `，未匹配 ${data.unmatched}` : ''}${data.errors && data.errors.length ? `（${data.errors[0]}）` : ''}`);
      await load();
    } catch (e) {
      toast(`导入失败：${e.message}`, true);
    } finally {
      $('csvFile').value = '';
    }
  }

  /* ---------------- 事件 ---------------- */

  $('search').addEventListener('input', () => { state.page = 1; applyFilters(); });
  $('statusFilter').addEventListener('change', () => { state.page = 1; applyFilters(); });
  $('categoryFilter').addEventListener('change', () => { state.page = 1; applyFilters(); });
  $('onlyNoDescription').addEventListener('change', () => { state.page = 1; applyFilters(); });
  $('pageSize').addEventListener('change', () => {
    state.pageSize = Number($('pageSize').value) || 60;
    state.page = 1;
    renderTable();
  });
  $('btnPrev').addEventListener('click', () => { if (state.page > 1) { state.page -= 1; renderTable(); } });
  $('btnNext').addEventListener('click', () => { if (state.page < pageCount()) { state.page += 1; renderTable(); } });
  $('btnReload').addEventListener('click', load);
  $('btnExport').addEventListener('click', (e) => {
    e.currentTarget.href = `/api/meta/export${getToken() ? `?token=${encodeURIComponent(getToken())}` : ''}`;
  });
  $('csvFile').addEventListener('change', (e) => importCsv(e.target.files && e.target.files[0]));

  $('tbody').addEventListener('click', (e) => {
    if (e.target.closest('a')) return; // 来源/作者链接走浏览器默认行为
    const tr = e.target.closest('tr[data-rel]');
    if (!tr) return;
    const rel = tr.dataset.rel;
    if (e.target.closest('.row-check')) {
      if (state.selected.has(rel)) state.selected.delete(rel);
      else state.selected.add(rel);
      tr.classList.toggle('selected', state.selected.has(rel));
      renderTable();
      return;
    }
    openDrawer(rel);
  });

  $('selectAll').addEventListener('change', (e) => {
    const checked = e.target.checked;
    for (const row of selectedOnPage()) {
      if (checked) state.selected.add(row.rel);
      else state.selected.delete(row.rel);
    }
    renderTable();
  });

  $('btnBatchApply').addEventListener('click', applyBatch);
  $('btnClearSelection').addEventListener('click', () => {
    state.selected.clear();
    renderTable();
  });

  $('btnCloseDrawer').addEventListener('click', closeDrawer);
  $('btnSave').addEventListener('click', () => saveCurrent(false));
  $('btnSaveNext').addEventListener('click', () => saveCurrent(true));
  $('btnClearOne').addEventListener('click', clearCurrent);
  $('btnPrevOne').addEventListener('click', () => step(-1));

  document.addEventListener('keydown', (e) => {
    if ($('drawer').hidden) return;
    if (e.key === 'Escape') { closeDrawer(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); saveCurrent(true); return; }
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '');
    if (!typing && e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
    if (!typing && e.key === 'ArrowRight') { e.preventDefault(); step(1); }
  });

  load();
})();
