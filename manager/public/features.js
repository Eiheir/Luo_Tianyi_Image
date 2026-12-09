/* 标签 / 筛选方案 / 时间线 / 对比 / 幻灯片 / 单图找相似 */
(function () {
  'use strict';

  const TAG_KEY = 'lti.tags';
  const COLL_KEY = 'lti.collections';
  const ALT_KEY = 'lti.alts';

  function persist(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* 忽略 */ }
  }

  // 收藏功能已移除，清理旧版本残留的收藏数据
  try { localStorage.removeItem('lti.favorites'); } catch (e) { /* 忽略 */ }

  function tagsOf(rel) {
    const v = state.tags[rel];
    return Array.isArray(v) ? v : [];
  }

  function saveTags() { persist(TAG_KEY, state.tags); }
  function saveCollections() { persist(COLL_KEY, state.collections); }
  function saveAlts() { persist(ALT_KEY, state.alts); }

  /* ---------------- 标签 ---------------- */
  const tagBtn = $('lbTag');
  if (tagBtn) {
    tagBtn.addEventListener('click', () => {
      const rel = state.lb.list[state.lb.pos];
      if (!rel) return;
      const current = tagsOf(rel).join(', ');
      const raw = window.prompt('标签（用逗号分隔，留空清除）', current);
      if (raw == null) return;
      const tags = [...new Set(raw.split(/[,，]/).map((s) => s.trim()).filter(Boolean))].slice(0, 20);
      if (tags.length) state.tags[rel] = tags;
      else delete state.tags[rel];
      saveTags();
      if (state.tagFilter && !tagsOf(rel).includes(state.tagFilter)) applyFilters();
      toast(tags.length ? `已保存标签：${tags.join('、')}` : '已清除标签', 'ok');
    });
  }

  /* ---------------- Alt 替代文本 ---------------- */
  const altBtn = $('lbAlt');
  if (altBtn) {
    altBtn.addEventListener('click', () => {
      const rel = state.lb.list[state.lb.pos];
      if (!rel) return;
      const raw = window.prompt('Alt 替代文本（描述图片内容，参与搜索；留空清除）', state.alts[rel] || '');
      if (raw == null) return;
      const alt = raw.replace(/\s+/g, ' ').trim().slice(0, 200);
      if (alt) state.alts[rel] = alt;
      else delete state.alts[rel];
      saveAlts();
      const lbImg = $('lbImg');
      if (lbImg) lbImg.alt = alt || rel;
      // 同步网格卡片的 alt，不重绘整个图库，避免滚动位置跳动
      for (const cell of document.querySelectorAll('#libGrid .cell')) {
        if (cell.dataset.rel !== rel) continue;
        const img = cell.querySelector('.cell-img');
        if (img) img.alt = alt || cell.dataset.name || rel;
        break;
      }
      if (state.keyword) applyFilters(); // Alt 文本参与关键词搜索
      toast(alt ? '已保存 Alt 文本' : '已清除 Alt 文本', 'ok');
    });
  }

  /* ---------------- 批量描述（Alt） ---------------- */
  const BATCH_ALT_TEMPLATE_KEY = 'lti.batchAltTemplate';
  let batchAltRows = [];

  function altDate(ts) {
    const d = new Date(Number(ts) || Date.now());
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function altTextFor(row, index, total, template) {
    const stem = String(row.name || '').replace(/\.[^.]+$/, '');
    const map = {
      stem,
      name: row.name || '',
      dir: dirOf(row.rel),
      category: CAT_NAMES[row.category] || row.category || '',
      index: String(index + 1),
      total: String(total),
      width: row.w ? String(row.w) : '',
      height: row.h ? String(row.h) : '',
      date: altDate(row.mtime)
    };
    return String(template).replace(/\{(stem|name|dir|category|index|total|width|height|date)\}/g,
      (m, key) => (map[key] != null ? map[key] : m))
      .replace(/\s+/g, ' ').trim().slice(0, 200);
  }

  function refreshAltAttrs(rels) {
    const changed = new Set(rels);
    for (const cell of document.querySelectorAll('#libGrid .cell')) {
      if (!changed.has(cell.dataset.rel)) continue;
      const img = cell.querySelector('.cell-img');
      if (img) img.alt = state.alts[cell.dataset.rel] || cell.dataset.name || cell.dataset.rel;
    }
    const lbRel = state.lb.list[state.lb.pos];
    if (lbRel && changed.has(lbRel)) {
      const img = $('lbImg');
      if (img) img.alt = state.alts[lbRel] || lbRel;
    }
  }

  function batchAltMsg(text, isError) {
    const box = $('batchAltMsg');
    if (!box) return;
    box.hidden = !text;
    box.className = `form-msg${isError ? ' err' : ''}`;
    box.textContent = text || '';
  }

  function renderBatchAltPreview() {
    const box = $('batchAltPreview');
    if (!box) return;
    const same = $('batchAltSame').checked;
    const skipExisting = $('batchAltSkipExisting').checked;
    const template = $('batchAltTemplate').value;
    const sample = batchAltRows.slice(0, 5);
    box.innerHTML = sample.map((row, i) => {
      const has = !!state.alts[row.rel];
      const skipped = has && skipExisting;
      const text = skipped ? '' : (same ? template.replace(/\s+/g, ' ').trim().slice(0, 200)
        : altTextFor(row, i, batchAltRows.length, template));
      const value = skipped
        ? '<span class="muted">已有描述，将跳过</span>'
        : (text ? escapeHtml(text) : '<span class="muted">（空，不会写入）</span>');
      return `<div class="batch-alt-row">
        <img src="/api/thumb?p=${encodeURIComponent(row.rel)}&w=72&v=${Math.round(row.mtime || 0)}" alt="" loading="lazy" />
        <div class="batch-alt-copy">
          <div class="batch-alt-name">${escapeHtml(row.name)}${has ? '<span class="batch-alt-badge">已有</span>' : ''}</div>
          <div class="batch-alt-value">${value}</div>
        </div>
      </div>`;
    }).join('') + (batchAltRows.length > sample.length
      ? `<div class="batch-alt-more">还有 ${batchAltRows.length - sample.length} 张，应用后统一更新</div>`
      : '');
    const existing = batchAltRows.filter((r) => state.alts[r.rel]).length;
    $('batchAltMeta').textContent = `${batchAltRows.length} 张${existing ? ` · ${existing} 张已有描述` : ''}`;
  }

  function openBatchAltModal() {
    batchAltRows = state.lib.filter((r) => state.selected.has(r.rel));
    if (!batchAltRows.length) return toast('请先选择图片', 'warn');
    let template = '{category} · {stem}';
    try { template = localStorage.getItem(BATCH_ALT_TEMPLATE_KEY) || template; } catch (e) { /* 忽略 */ }
    $('batchAltTemplate').value = template;
    $('batchAltSame').checked = false;
    $('batchAltSkipExisting').checked = true;
    batchAltMsg('');
    renderBatchAltPreview();
    openModal('batchAltPanel');
  }

  function applyBatchAlt() {
    if (!batchAltRows.length) return;
    const same = $('batchAltSame').checked;
    const skipExisting = $('batchAltSkipExisting').checked;
    const template = $('batchAltTemplate').value;
    if (!template.trim()) {
      batchAltMsg('请先填写描述或选择模板；如需清除描述，请使用“清空所选描述”。', true);
      return;
    }
    try { localStorage.setItem(BATCH_ALT_TEMPLATE_KEY, template); } catch (e) { /* 忽略 */ }

    let updated = 0;
    let skipped = 0;
    let empty = 0;
    let unchanged = 0;
    const changed = [];
    batchAltRows.forEach((row, i) => {
      if (skipExisting && state.alts[row.rel]) { skipped += 1; return; }
      const text = same ? template.replace(/\s+/g, ' ').trim().slice(0, 200)
        : altTextFor(row, i, batchAltRows.length, template);
      if (!text) { empty += 1; return; }
      if (state.alts[row.rel] === text) { unchanged += 1; return; }
      state.alts[row.rel] = text;
      changed.push(row.rel);
      updated += 1;
    });
    if (!changed.length) {
      const reason = empty ? '模板生成了空描述，未写入' : '没有需要更新的图片';
      batchAltMsg(`${reason}${skipped ? `（跳过 ${skipped} 张已有描述）` : ''}。`, true);
      return;
    }
    saveAlts();
    refreshAltAttrs(changed);
    if (state.keyword) applyFilters();
    closeModal('batchAltPanel', true);
    toast(`已更新 ${updated} 张描述${skipped ? `，跳过 ${skipped} 张已有描述` : ''}${empty ? `，${empty} 张生成空值未写入` : ''}`, 'ok');
  }

  async function clearBatchAlt() {
    const existing = batchAltRows.filter((r) => state.alts[r.rel]).length;
    if (!existing) return toast('选中的图片都没有描述', 'warn');
    const ok = await confirmDialog({
      title: '清空所选描述',
      message: `清除 ${existing} 张图片的描述？`,
      detail: '只会清除本地保存的描述，不会修改图片文件或链接。',
      okText: '清空描述',
      danger: true
    });
    if (!ok) return;
    const changed = [];
    for (const row of batchAltRows) {
      if (state.alts[row.rel]) {
        delete state.alts[row.rel];
        changed.push(row.rel);
      }
    }
    saveAlts();
    refreshAltAttrs(changed);
    if (state.keyword) applyFilters();
    closeModal('batchAltPanel', true);
    toast(`已清空 ${changed.length} 张描述`, 'ok');
  }

  if ($('btnAltSel')) $('btnAltSel').addEventListener('click', openBatchAltModal);
  if ($('batchAltTemplate')) {
    $('batchAltTemplate').addEventListener('input', () => { batchAltMsg(''); renderBatchAltPreview(); });
    $('batchAltSame').addEventListener('change', () => { batchAltMsg(''); renderBatchAltPreview(); });
    $('batchAltSkipExisting').addEventListener('change', renderBatchAltPreview);
    for (const btn of document.querySelectorAll('[data-batch-alt-preset]')) {
      btn.addEventListener('click', () => {
        $('batchAltTemplate').value = btn.dataset.batchAltPreset || '';
        $('batchAltSame').checked = false;
        batchAltMsg('');
        renderBatchAltPreview();
      });
    }
    $('btnBatchAltApply').addEventListener('click', applyBatchAlt);
    $('btnBatchAltClear').addEventListener('click', () => clearBatchAlt().catch((e) => toast(e.message, 'err')));
  }

  // 搜索框支持 tag:关键词
  const libHint = $('libHint');
  if (libHint && !libHint.dataset.tagHint) {
    libHint.dataset.tagHint = '1';
    libHint.insertAdjacentHTML('beforeend', '；搜索框支持 <span class="tag-hint">tag:标签</span>，Alt 文本也会参与搜索');
  }

  /* ---------------- 筛选方案 ---------------- */
  function snapshot() {
    return {
      dir: state.dir,
      format: state.format,
      keyword: state.keyword,
      minSize: state.minSize,
      minWidth: state.minWidth,
      month: state.month,
      sort: state.sort,
      tagFilter: state.tagFilter
    };
  }

  function snapshotText(f) {
    const bits = [];
    if (f.dir) bits.push(f.dir === '__other__' ? '其他目录' : f.dir);
    if (f.format && f.format !== 'all') bits.push(f.format.toUpperCase());
    if (f.keyword) bits.push(`搜索“${f.keyword}”`);
    if (f.minSize) bits.push(`≥${Math.round(f.minSize / 1048576)}MB`);
    if (f.minWidth) bits.push(`宽≥${f.minWidth}`);
    if (f.month) bits.push(f.month);
    if (f.tagFilter) bits.push(`标签:${f.tagFilter}`);
    if (!bits.length) return '全部图片';
    return bits.join(' · ');
  }

  function renderCollections() {
    const body = $('collectionsBody');
    if (!body) return;
    const rows = state.collections.map((c, i) => `
      <div class="collection-row" data-index="${i}">
        <div>
          <div class="collection-name">${escapeHtml(c.name)}</div>
          <div class="collection-desc">${escapeHtml(snapshotText(c.filter || {}))}</div>
        </div>
        <span class="flex-sp"></span>
        <button class="btn small primary" type="button" data-apply="${i}">应用</button>
        <button class="btn small ghost" type="button" data-del="${i}">删除</button>
      </div>`).join('');
    body.innerHTML = `
      <div class="collection-list">${rows || '<div class="collection-empty">还没有筛选方案。调整好筛选条件后，点下面保存。</div>'}</div>
      <div style="margin-top:14px;display:flex;gap:8px;justify-content:flex-end">
        <button class="btn small primary" type="button" id="btnSaveCollection">保存当前筛选为方案</button>
      </div>`;
    body.querySelector('#btnSaveCollection').addEventListener('click', () => {
      const name = window.prompt('筛选方案名称', '我的筛选');
      if (!name || !name.trim()) return;
      state.collections.push({ name: name.trim().slice(0, 30), filter: snapshot() });
      saveCollections();
      renderCollections();
      toast('筛选方案已保存', 'ok');
    });
    body.querySelectorAll('[data-apply]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = state.collections[Number(btn.dataset.apply)];
        if (!c) return;
        Object.assign(state, c.filter || {});
        state.pageLimit = PAGE_SIZE;
        applyFilters();
        closeModal('collectionsPanel');
        syncUrlState('replace');
        window.scrollTo(0, 0);
        toast(`已应用筛选方案：${c.name}`, 'ok');
      });
    });
    body.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.del);
        const c = state.collections[i];
        if (!c) return;
        if (!window.confirm(`删除筛选方案「${c.name}」？`)) return;
        state.collections.splice(i, 1);
        saveCollections();
        renderCollections();
      });
    });
  }

  const collBtn = $('btnCollections');
  if (collBtn) {
    collBtn.addEventListener('click', () => {
      renderCollections();
      openModal('collectionsPanel');
    });
  }

  /* ---------------- 时间线 ---------------- */
  function openTimeline() {
    const groups = new Map();
    for (const row of state.libAll) {
      const key = monthKeyOf(row.mtime);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const keys = [...groups.keys()].sort().reverse();
    $('timelineMeta').textContent = `共 ${state.libAll.length} 张 · ${keys.length} 个月`;
    const body = $('timelineBody');
    if (!keys.length) {
      body.innerHTML = '<div class="empty">还没有图片</div>';
    } else {
      body.innerHTML = `<div class="timeline-grid">${keys.map((key) => {
        const rows = groups.get(key).slice().sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
        const covers = rows.slice(0, 4).map((r) =>
          `<img loading="lazy" alt="" src="/api/thumb?p=${encodeURIComponent(r.rel)}&w=220&v=${Math.round(r.mtime || 0)}" />`
        ).join('') || '<span></span>';
        return `<button class="timeline-month${state.month === key ? ' active' : ''}" type="button" data-month="${escapeHtml(key)}">
          <span class="timeline-covers">${covers}</span>
          <span class="timeline-month-info"><b>${escapeHtml(key.replace('-', ' / '))}</b><span>${rows.length} 张</span></span>
        </button>`;
      }).join('')}</div>`;
    }
    body.querySelectorAll('[data-month]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.month = btn.dataset.month;
        state.pageLimit = PAGE_SIZE;
        applyFilters();
        closeModal('timelinePanel');
        syncUrlState('replace');
        window.scrollTo(0, 0);
      });
    });
    openModal('timelinePanel');
  }

  const timelineBtn = $('btnTimeline');
  if (timelineBtn) timelineBtn.addEventListener('click', openTimeline);

  /* ---------------- 单图找相似 ---------------- */
  const similarBtn = $('lbSimilar');
  if (similarBtn) {
    similarBtn.addEventListener('click', async () => {
      const rel = state.lb.list[state.lb.pos];
      if (!rel) return;
      if (state.dupScanning) return toast('正在扫描，请稍候', 'warn');
      openModal('dupPanel');
      $('dupMeta').textContent = '正在查找与当前图片相似的内容…';
      $('dupBody').innerHTML = `<div class="empty"><div class="skeleton" style="width:42px;height:42px;border-radius:50%"></div>
        <div class="dup-wait">正在扫描图库指纹，首次可能需要几十秒…</div></div>`;
      state.dupScanning = true;
      try {
        const r = await api('/api/duplicates/scan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deep: true }),
          timeoutMs: 10 * 60 * 1000
        });
        const all = [
          ...r.exactGroups.map((g) => ({ g, label: '完全重复（字节级相同）', similar: false })),
          ...r.similarGroups.map((g) => ({ g, label: '疑似相似（感知哈希）', similar: true }))
        ];
        const hit = all.find((x) => x.g.some((it) => it.rel === rel));
        $('dupBody').innerHTML = '';
        state.dupScanning = false;
        if (!hit) {
          $('dupMeta').textContent = '单图相似查找';
          $('dupBody').innerHTML = '<div class="empty">没有找到与这张图重复或相似的图片</div>';
          $('btnKeepOriginalAll').hidden = true;
          return;
        }
        $('dupMeta').textContent = `单图相似查找 · ${hit.g.length} 张`;
        renderDupGroups([hit.g], hit.label, hit.similar);
        syncKeepAllVisibility();
      } catch (e) {
        state.dupScanning = false;
        $('dupMeta').textContent = '';
        $('dupBody').innerHTML = `<div class="empty">查找失败：${escapeHtml(e.message)}</div>`;
      }
    });
  }

  /* ---------------- 图片对比 ---------------- */
  function openCompare(a, b) {
    const url = (rel) => `/api/thumb?p=${encodeURIComponent(rel)}&w=1600`;
    $('compareMeta').textContent = `${a.name || a.rel} ↔ ${b.name || b.rel}`;
    $('compareBody').innerHTML = `
      <div class="compare-stage" id="compareStage">
        <img class="compare-left" src="${url(a.rel)}" alt="${escapeHtml(a.name || a.rel)}" />
        <img class="compare-right" id="compareRight" src="${url(b.rel)}" alt="${escapeHtml(b.name || b.rel)}" />
        <div class="compare-line" id="compareLine"></div>
        <input class="compare-range" id="compareRange" type="range" min="0" max="100" value="50" aria-label="对比分割线位置" />
      </div>
      <div class="compare-labels">
        <span><b>左：</b>${escapeHtml(a.rel)}</span>
        <span><b>右：</b>${escapeHtml(b.rel)}</span>
      </div>`;
    const range = $('compareRange');
    const right = $('compareRight');
    const line = $('compareLine');
    const update = () => {
      const v = Number(range.value);
      right.style.clipPath = `inset(0 0 0 ${v}%)`;
      line.style.left = `${v}%`;
    };
    range.addEventListener('input', update);
    update();
    openModal('comparePanel');
  }

  const cmpBtn = $('btnCompareSel');
  if (cmpBtn) {
    cmpBtn.addEventListener('click', () => {
      const rels = selRels();
      if (rels.length < 2) return toast('请选择两张图片再对比', 'warn');
      openCompare(
        state.libAll.find((r) => r.rel === rels[0]) || { rel: rels[0] },
        state.libAll.find((r) => r.rel === rels[1]) || { rel: rels[1] }
      );
    });
  }

  /* ---------------- 幻灯片 ---------------- */
  let ssTimer = null;
  let ssActive = false;

  function stopSlideshow() {
    ssActive = false;
    if (ssTimer) clearInterval(ssTimer);
    ssTimer = null;
    const box = $('lightbox');
    if (box) box.classList.remove('slideshow');
    const bar = $('lbSlideshowBar');
    if (bar) bar.hidden = true;
  }

  function scheduleSlideshow() {
    if (!ssActive) return;
    if (ssTimer) clearInterval(ssTimer);
    const delay = Number($('lbSsInterval').value) || 5000;
    ssTimer = setInterval(() => {
      if (!ssActive || $('lightbox').hidden || state.lb.list.length < 2) return;
      if ($('lbSsRandom').checked) {
        let n = state.lb.pos;
        while (n === state.lb.pos && state.lb.list.length > 1) {
          n = Math.floor(Math.random() * state.lb.list.length);
        }
        lbStep(n - state.lb.pos);
      } else {
        lbStep(1);
      }
    }, delay);
  }

  function startSlideshow() {
    if ($('lightbox').hidden || state.lb.list.length === 0) return;
    ssActive = true;
    $('lightbox').classList.add('slideshow');
    $('lbSlideshowBar').hidden = false;
    if (!$('lbInfo').hidden) toggleLbInfo(false);
    scheduleSlideshow();
  }

  const ssBtn = $('lbSlideshow');
  if (ssBtn) {
    ssBtn.addEventListener('click', () => {
      if (ssActive) stopSlideshow();
      else startSlideshow();
    });
  }
  if ($('lbSsStop')) $('lbSsStop').addEventListener('click', stopSlideshow);
  if ($('lbSsInterval')) $('lbSsInterval').addEventListener('change', scheduleSlideshow);
  if ($('lbClose')) $('lbClose').addEventListener('click', stopSlideshow);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ssActive) stopSlideshow();
  });

  /* ---------------- 链接体检 ---------------- */
  const linkCheckBtn = $('btnLinkCheck');
  if (linkCheckBtn) {
    linkCheckBtn.addEventListener('click', async () => {
      const selected = selRels();
      const rels = (selected.length ? selected : state.lib.map((r) => r.rel)).slice(0, 200);
      if (!rels.length) return toast('当前没有可检测的图片', 'warn');
      openModal('linkCheckPanel');
      $('linkCheckMeta').textContent = '检测中…';
      $('linkCheckBody').innerHTML = `<div class="linkcheck-summary">正在检测 ${rels.length} 个链接（最多 200 个）…</div>`;
      try {
        const r = await api('/api/links/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rels, type: state.linkType }),
          timeoutMs: 5 * 60 * 1000
        });
        $('linkCheckMeta').textContent = `${r.total} 个 · 失败 ${r.total - r.okCount}`;
        const rows = r.results.map((it) => {
          const status = it.ok
            ? `HTTP ${it.status || 200}`
            : (it.status ? `HTTP ${it.status}` : (it.error || '失败'));
          return `<div class="linkcheck-row ${it.ok ? 'ok' : 'fail'}">
            <span class="linkcheck-status">${it.ok ? '正常' : '异常'}</span>
            <span class="linkcheck-status">${escapeHtml(status)}</span>
            <span class="linkcheck-url" title="${escapeHtml(it.rel || '')}">${escapeHtml(it.rel || '')}</span>
            ${it.url ? `<a class="linkcheck-url" href="${escapeHtml(it.url)}" target="_blank" rel="noopener" title="${escapeHtml(it.url)}">打开</a>` : ''}
            <span class="muted">${it.ms != null ? it.ms + 'ms' : ''}</span>
          </div>`;
        }).join('');
        $('linkCheckBody').innerHTML = `<div class="linkcheck-summary">
          共 ${r.total} 个 · 正常 ${r.okCount} · 异常 ${r.total - r.okCount}${selected.length ? ' · 仅检测选中图片' : ' · 检测当前筛选（最多 200 个）'}
        </div><div class="linkcheck-list">${rows}</div>`;
      } catch (e) {
        $('linkCheckMeta').textContent = '';
        $('linkCheckBody').innerHTML = `<div class="empty">检测失败：${escapeHtml(e.message)}</div>`;
      }
    });
  }

  /* ---------------- URL / 文件夹导入 ---------------- */
  async function runImport(kind) {
    const isUrl = kind === 'url';
    const input = isUrl ? $('importUrl') : $('importFolder');
    const btn = isUrl ? $('btnImportUrl') : $('btnImportFolder');
    const value = (input && input.value || '').trim();
    if (!value) return toast(isUrl ? '请填写图片 URL' : '请填写服务器文件夹路径', 'warn');
    const status = $('importStatus');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '导入中…';
    if (status) status.textContent = isUrl ? '正在下载并入库…' : '正在扫描文件夹并入库…';
    try {
      const r = await api(isUrl ? '/api/import/url' : '/api/import/folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isUrl ? { url: value } : { path: value }),
        timeoutMs: 10 * 60 * 1000
      });
      const s = r.summary || {};
      const msg = `导入完成：成功 ${s.ok || 0} · 重复 ${s.duplicate || 0} · 失败 ${s.failed || 0}`;
      if (status) status.textContent = msg;
      toast(msg, (s.failed || 0) ? 'warn' : 'ok');
      await refreshLibrary();
      refreshGitStatus();
    } catch (e) {
      if (status) status.textContent = `导入失败：${e.message}`;
      toast(`导入失败：${e.message}`, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }
  if ($('btnImportUrl')) $('btnImportUrl').addEventListener('click', () => runImport('url'));
  if ($('btnImportFolder')) $('btnImportFolder').addEventListener('click', () => runImport('folder'));

  /* ---------------- 图床配置档案 ---------------- */
  async function refreshProfiles() {
    const sel = $('profileSelect');
    if (!sel) return;
    try {
      const r = await api('/api/profiles');
      const rows = (r.profiles || []).map((p) => {
        const repo = p.repo || {};
        const desc = [repo.owner && repo.name ? `${repo.owner}/${repo.name}` : '', p.imageRoot || '']
          .filter(Boolean).join(' · ');
        return `<option value="${escapeHtml(p.name)}">${escapeHtml(p.name)}${desc ? ' — ' + escapeHtml(desc) : ''}</option>`;
      });
      sel.innerHTML = rows.join('') || '<option value="">还没有档案</option>';
      if (r.active && (r.profiles || []).some((p) => p.name === r.active)) sel.value = r.active;
    } catch (e) {
      const sel = $('profileSelect');
      if (sel) sel.innerHTML = '<option value="">加载失败</option>';
    }
  }

  if ($('btnSettings')) {
    $('btnSettings').addEventListener('click', () => setTimeout(refreshProfiles, 180));
  }

  if ($('btnProfileSave')) {
    $('btnProfileSave').addEventListener('click', async () => {
      const input = $('profileName');
      const name = (input && input.value || '').trim();
      if (!name) return toast('请先填写档案名称', 'warn');
      try {
        await api('/api/profiles/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name })
        });
        if (input) input.value = '';
        await refreshProfiles();
        toast(`已保存档案：${name}`, 'ok');
      } catch (e) { toast(`保存档案失败：${e.message}`, 'err'); }
    });
  }

  if ($('btnProfileApply')) {
    $('btnProfileApply').addEventListener('click', async () => {
      const name = $('profileSelect') && $('profileSelect').value;
      if (!name) return toast('请先选择一个档案', 'warn');
      if (!window.confirm(`切换到图床档案「${name}」？当前筛选和图片库会重新加载。`)) return;
      try {
        await api('/api/profiles/apply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name })
        });
        toast(`已切换到档案：${name}`, 'ok');
        setTimeout(() => location.reload(), 350);
      } catch (e) { toast(`切换档案失败：${e.message}`, 'err'); }
    });
  }
})();
