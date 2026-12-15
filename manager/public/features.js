/* 标签 / 筛选方案 / 时间线 / 对比 / 幻灯片 / 单图找相似 */
(function () {
  'use strict';

  const COLL_KEY = 'lti.collections';

  function persist(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* 忽略 */ }
  }

  // 收藏功能已移除，清理旧版本残留的收藏数据
  try { localStorage.removeItem('lti.favorites'); } catch (e) { /* 忽略 */ }

  function tagsOf(rel) {
    const v = state.tags[rel];
    return Array.isArray(v) ? v : [];
  }

  function saveCollections() { persist(COLL_KEY, state.collections); }

  async function saveMetaPatch(rel, patch) {
    await api('/api/meta', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [rel], patch })
    });
  }

  /* ---------------- 标签 ---------------- */
  const tagBtn = $('lbTag');
  if (tagBtn) {
    tagBtn.addEventListener('click', async () => {
      const rel = state.lb.list[state.lb.pos];
      if (!rel) return;
      const current = tagsOf(rel).join(', ');
      // 用站内输入弹窗替代原生 prompt（原生不支持多行，移动端长文本输入体验差）
      const { ok, value: raw } = await promptDialog({
        title: '编辑标签',
        label: '标签（用逗号分隔，留空清除）',
        value: current,
        multiline: true,
        maxLength: 300,
        placeholder: '例如：蓝色, 风景',
        okText: '保存标签'
      });
      if (!ok) return;
      const tags = [...new Set(raw.split(/[,，]/).map((s) => s.trim()).filter(Boolean))].slice(0, 30);
      try {
        await saveMetaPatch(rel, { tags });
        if (tags.length) state.tags[rel] = tags;
        else delete state.tags[rel];
        if (state.tagFilter && !tagsOf(rel).includes(state.tagFilter)) applyFilters();
        toast(tags.length ? `已保存标签：${tags.join('、')}` : '已清除标签', 'ok');
      } catch (e) {
        toast(`保存标签失败：${e.message}`, 'err');
      }
    });
  }

  /* ---------------- Alt 替代文本 ---------------- */
  const altBtn = $('lbAlt');
  if (altBtn) {
    altBtn.addEventListener('click', async () => {
      const rel = state.lb.list[state.lb.pos];
      if (!rel) return;
      const { ok, value: raw } = await promptDialog({
        title: '编辑 Alt 替代文本',
        label: '描述图片内容，参与搜索；留空清除',
        value: state.alts[rel] || '',
        multiline: true,
        maxLength: 300,
        okText: '保存 Alt'
      });
      if (!ok) return;
      const alt = raw.replace(/\s+/g, ' ').trim().slice(0, 300);
      try {
        await saveMetaPatch(rel, { alt });
        if (alt) state.alts[rel] = alt;
        else delete state.alts[rel];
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
      } catch (e) {
        toast(`保存 Alt 失败：${e.message}`, 'err');
      }
    });
  }

  /* ---------------- 标签管理 ---------------- */
  let tagListData = [];

  function renderTagList() {
    const kw = ($('tagSearch').value || '').trim().toLowerCase();
    const rows = tagListData.filter((x) => !kw || x.tag.toLowerCase().includes(kw));
    $('tagSearchMeta').textContent = `${rows.length} / ${tagListData.length} 个标签`;
    $('tagList').innerHTML = rows.length
      ? rows.map((x) => `
        <div class="tag-row" data-tag="${escapeHtml(x.tag)}">
          <button class="tag-name" type="button" title="按此标签筛选"># ${escapeHtml(x.tag)}</button>
          <span class="tag-count">${x.count} 张</span>
          <span class="tag-actions">
            <button class="btn small ghost" data-tag-act="rename" type="button">重命名</button>
            <button class="btn small ghost danger" data-tag-act="delete" type="button">删除</button>
          </span>
        </div>`).join('')
      : '<div class="tag-empty">还没有标签；在灯箱里按 # 按钮或选中图片后在这里添加</div>';
  }

  async function loadTagList() {
    const r = await api('/api/meta/tags');
    tagListData = r.items || [];
    $('tagMeta').textContent = `共 ${tagListData.length} 个标签`;
    renderTagList();
  }

  function updateTagSelCount() {
    $('tagSelCount').textContent = String(selRels().length);
  }

  async function afterTagChange() {
    await refreshLibrary();
    await loadTagList();
    updateTagSelCount();
    updateFilterControls();
    renderCatChips();
    applyFilters();
  }

  async function renameTagAction(tag, to) {
    const r = await api('/api/meta/tags/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: tag, to })
    });
    if (state.tagFilter === tag) state.tagFilter = to;
    toast(to ? `已合并/重命名为「${to}」：${r.updated} 张` : `已删除标签「${tag}」：${r.updated} 张`, 'ok');
    await afterTagChange();
  }

  async function openTagPanel() {
    updateTagSelCount();
    openModal('tagPanel');
    try { await loadTagList(); }
    catch (e) { toast(`读取标签失败：${e.message}`, 'err'); }
  }

  if ($('btnTagManager')) $('btnTagManager').addEventListener('click', openTagPanel);
  if ($('tagSearch')) $('tagSearch').addEventListener('input', renderTagList);
  if ($('tagList')) {
    $('tagList').addEventListener('click', async (e) => {
      const row = e.target.closest('.tag-row');
      if (!row) return;
      const tag = row.dataset.tag;
      const nameBtn = e.target.closest('.tag-name');
      if (nameBtn) {
        state.tagFilter = tag;
        closeModal('tagPanel');
        updateFilterControls();
        renderCatChips();
        applyFilters();
        window.scrollTo(0, 0);
        return;
      }
      const act = e.target.closest('[data-tag-act]');
      if (!act) return;
      if (act.dataset.tagAct === 'rename') {
        const { ok, value: raw } = await promptDialog({
          title: '重命名标签',
          label: '新标签名（留空则删除该标签）',
          value: tag,
          maxLength: 40,
          okText: '重命名'
        });
        if (!ok) return;
        const to = raw.replace(/\s+/g, ' ').trim().slice(0, 40);
        if (to === tag) return;
        try { await renameTagAction(tag, to); }
        catch (err) { toast(`操作失败：${err.message}`, 'err'); }
      } else if (act.dataset.tagAct === 'delete') {
        const ok = await confirmDialog({
          title: '删除标签',
          message: `删除标签「${tag}」？`,
          detail: '只会移除这个标签，不影响图片、作者/出处和 Alt 文本。',
          okText: '删除',
          danger: true
        });
        if (!ok) return;
        try { await renameTagAction(tag, ''); }
        catch (err) { toast(`删除失败：${err.message}`, 'err'); }
      }
    });
  }
  const applyTag = async (kind) => {
    const paths = selRels();
    if (!paths.length) return toast('请先在图片库里选择图片', 'warn');
    const raw = $('tagApplyInput').value.trim();
    if (!raw) return toast('请输入标签', 'warn');
    const tag = raw.replace(/\s+/g, ' ').slice(0, 40);
    try {
      const r = await api('/api/meta/tags/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths, [kind === 'add' ? 'add' : 'remove']: [tag] })
      });
      $('tagApplyInput').value = '';
      toast(`${kind === 'add' ? '已添加' : '已移除'}标签「${tag}」：${r.updated} 张`, 'ok');
      await afterTagChange();
    } catch (e) {
      toast(`操作失败：${e.message}`, 'err');
    }
  };
  if ($('btnTagAdd')) $('btnTagAdd').addEventListener('click', () => applyTag('add'));
  if ($('btnTagRemove')) $('btnTagRemove').addEventListener('click', () => applyTag('remove'));
  if ($('tagApplyInput')) {
    $('tagApplyInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); applyTag('add'); }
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
      .replace(/\s+/g, ' ').trim().slice(0, 300);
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

  // 批量描述面板的未保存保护：模板一改、又没点应用就关闭时给出提醒
  let batchAltSnapshot = '';
  setModalGuard('batchAltPanel', () => {
    if ($('batchAltPanel').hidden) return false;
    return $('batchAltTemplate').value !== batchAltSnapshot;
  }, '批量描述还没有应用，关闭后会丢失刚填的模板。');

  function openBatchAltModal() {
    batchAltRows = state.lib.filter((r) => state.selected.has(r.rel));
    if (!batchAltRows.length) return toast('请先选择图片', 'warn');
    let template = '{category} · {stem}';
    try { template = localStorage.getItem(BATCH_ALT_TEMPLATE_KEY) || template; } catch (e) { /* 忽略 */ }
    $('batchAltTemplate').value = template;
    batchAltSnapshot = template; // 记录初值供脏检查比对
    $('batchAltSame').checked = false;
    $('batchAltSkipExisting').checked = true;
    batchAltMsg('');
    renderBatchAltPreview();
    openModal('batchAltPanel');
  }

  async function saveAltBatch(updates) {
    for (let i = 0; i < updates.length; i += 200) {
      await api('/api/meta/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: updates.slice(i, i + 200).map((u) => ({ rel: u.rel, patch: { alt: u.alt } }))
        })
      });
    }
  }

  async function applyBatchAlt() {
    if (!batchAltRows.length) return;
    const same = $('batchAltSame').checked;
    const skipExisting = $('batchAltSkipExisting').checked;
    const template = $('batchAltTemplate').value;
    if (!template.trim()) {
      batchAltMsg('请先填写描述或选择模板；如需清除描述，请使用“清空所选描述”。', true);
      return;
    }
    try { localStorage.setItem(BATCH_ALT_TEMPLATE_KEY, template); } catch (e) { /* 忽略 */ }

    let skipped = 0;
    let empty = 0;
    let unchanged = 0;
    const updates = [];
    batchAltRows.forEach((row, i) => {
      if (skipExisting && state.alts[row.rel]) { skipped += 1; return; }
      const text = same ? template.replace(/\s+/g, ' ').trim().slice(0, 300)
        : altTextFor(row, i, batchAltRows.length, template);
      if (!text) { empty += 1; return; }
      if (state.alts[row.rel] === text) { unchanged += 1; return; }
      updates.push({ rel: row.rel, alt: text });
    });
    if (!updates.length) {
      const reason = empty ? '模板生成了空描述，未写入' : '没有需要更新的图片';
      batchAltMsg(`${reason}${skipped ? `（跳过 ${skipped} 张已有描述）` : ''}。`, true);
      return;
    }
    const btn = $('btnBatchAltApply');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '保存中…';
    try {
      await saveAltBatch(updates);
      for (const u of updates) state.alts[u.rel] = u.alt;
      refreshAltAttrs(updates.map((u) => u.rel));
      if (state.keyword) applyFilters();
      closeModal('batchAltPanel', true);
      toast(`已更新 ${updates.length} 张描述${skipped ? `，跳过 ${skipped} 张已有描述` : ''}${empty ? `，${empty} 张生成空值未写入` : ''}`, 'ok');
    } catch (e) {
      batchAltMsg(`保存失败：${e.message}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  async function clearBatchAlt() {
    const targets = batchAltRows.filter((r) => state.alts[r.rel]);
    if (!targets.length) return toast('选中的图片都没有描述', 'warn');
    const ok = await confirmDialog({
      title: '清空所选描述',
      message: `清除 ${targets.length} 张图片的描述？`,
      detail: '只会清除标注记录，不会修改图片文件或链接。',
      okText: '清空描述',
      danger: true
    });
    if (!ok) return;
    try {
      await saveAltBatch(targets.map((r) => ({ rel: r.rel, alt: '' })));
      for (const r of targets) delete state.alts[r.rel];
      refreshAltAttrs(targets.map((r) => r.rel));
      if (state.keyword) applyFilters();
      closeModal('batchAltPanel', true);
      toast(`已清空 ${targets.length} 张描述`, 'ok');
    } catch (e) {
      batchAltMsg(`保存失败：${e.message}`, true);
    }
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
      tagFilter: state.tagFilter,
      metaFilter: state.metaFilter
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
    if (f.metaFilter === 'tagged') bits.push('已标注作者/出处');
    if (f.metaFilter === 'partial') bits.push('有部分标注信息');
    if (f.metaFilter === 'untagged') bits.push('完全未标注');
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
    body.querySelector('#btnSaveCollection').addEventListener('click', async () => {
      const { ok, value: name } = await promptDialog({
        title: '保存筛选方案',
        label: '方案名称',
        value: '我的筛选',
        maxLength: 30,
        okText: '保存'
      });
      if (!ok || !name.trim()) return;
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
      btn.addEventListener('click', async () => {
        const i = Number(btn.dataset.del);
        const c = state.collections[i];
        if (!c) return;
        // 与主页面其它删除操作一样使用站内确认框（原生 confirm 在移动端样式不统一）
        const delOk = await confirmDialog({
          title: '删除筛选方案',
          message: `删除筛选方案「${c.name}」？`,
          detail: '只会删掉这条保存的筛选条件，不影响图片。',
          okText: '删除',
          danger: true
        });
        if (!delOk) return;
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
  async function openTimeline() {
    // 首次进入/图库还没加载时，先拉取列表，否则时间线会误显示“还没有图片”
    if (!state.libAll.length) {
      try { await refreshLibrary(); }
      catch (e) { return toast(`图片库加载失败：${e.message}`, 'err'); }
    }
    // 按当前其他筛选统计（忽略已选月份），这样卡片数量与点击后的结果一致
    let pool = state.libAll.filter((r) => rowMatchesFilters(r, { ignoreMonth: true }));
    if (colorQueryActive()) {
      pool = pool.filter((r) => rowMatchesColor(r));
    }
    const groups = new Map();
    for (const row of pool) {
      const key = monthKeyOf(row.mtime);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const keys = [...groups.keys()].sort().reverse();
    $('timelineMeta').textContent =
      `当前筛选 ${pool.length} 张 · ${keys.length} 个月 · 按文件修改时间分组`;
    const body = $('timelineBody');
    if (!keys.length) {
      body.innerHTML = '<div class="empty">当前筛选下还没有图片</div>';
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
        renderCatChips();
        closeModal('timelinePanel');
        syncUrlState('replace');
        window.scrollTo(0, 0);
      });
    });
    openModal('timelinePanel');
  }

  const timelineBtn = $('btnTimeline');
  if (timelineBtn) timelineBtn.addEventListener('click', () => {
    openTimeline().catch((e) => toast(e.message, 'err'));
  });

  /* ---------------- 单图查重 ---------------- */
  const similarBtn = $('lbSimilar');
  if (similarBtn) {
    similarBtn.addEventListener('click', () => {
      const rel = state.lb.list[state.lb.pos];
      if (rel) scanDuplicatesFor(rel);
    });
  }

  /* ---------------- 图片对比 ---------------- */
  function openCompare(a, b) {
    let pair = { left: a, right: b };

    const render = () => {
      const { left, right } = pair;
      const url = (row) => `/api/thumb?p=${encodeURIComponent(row.rel)}&w=1600` +
        (row.mtime ? `&v=${Math.round(row.mtime)}` : '');
      $('compareMeta').textContent = `${left.name || left.rel} ↔ ${right.name || right.rel}`;
      $('compareBody').innerHTML = `
        <div class="compare-stage" id="compareStage">
          <img class="compare-left" src="${url(left)}" alt="${escapeHtml(left.name || left.rel)}" />
          <img class="compare-right" id="compareRight" src="${url(right)}" alt="${escapeHtml(right.name || right.rel)}" />
          <div class="compare-line" id="compareLine"></div>
        </div>
        <div class="compare-control">
          <span class="compare-hint">拖动图片或滑块对比</span>
          <input class="compare-range" id="compareRange" type="range" min="0" max="100" value="50" aria-label="对比分割线位置" />
          <span class="compare-percent" id="comparePercent">50%</span>
          <button class="btn small ghost" id="btnCompareSwap" type="button" title="交换左右图片">
            <svg class="icon sm" aria-hidden="true"><use href="#i-swap"></use></svg><span>交换左右</span>
          </button>
        </div>
        <div class="compare-labels">
          <span><b>左：</b>${escapeHtml(left.rel)}</span>
          <span><b>右：</b>${escapeHtml(right.rel)}</span>
        </div>`;
      const stage = $('compareStage');
      const range = $('compareRange');
      const rightImg = $('compareRight');
      const line = $('compareLine');
      const percent = $('comparePercent');
      const update = () => {
        const v = Number(range.value);
        rightImg.style.clipPath = `inset(0 0 0 ${v}%)`;
        line.style.left = `${v}%`;
        percent.textContent = `${Math.round(v)}%`;
      };
      const setFromX = (clientX) => {
        const rect = stage.getBoundingClientRect();
        const v = rect.width ? ((clientX - rect.left) / rect.width) * 100 : 50;
        range.value = String(Math.max(0, Math.min(100, v)));
        update();
      };
      let dragging = false;
      stage.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        dragging = true;
        try { stage.setPointerCapture(e.pointerId); } catch (err) { /* 合成事件/旧浏览器 */ }
        setFromX(e.clientX);
      });
      stage.addEventListener('pointermove', (e) => {
        if (dragging) setFromX(e.clientX);
      });
      const endDrag = (e) => {
        if (!dragging) return;
        dragging = false;
        try { stage.releasePointerCapture(e.pointerId); } catch (err) { /* 已释放 */ }
      };
      stage.addEventListener('pointerup', endDrag);
      stage.addEventListener('pointercancel', endDrag);
      range.addEventListener('input', update);
      $('btnCompareSwap').addEventListener('click', () => {
        pair = { left: pair.right, right: pair.left };
        render();
      });
      update();
    };

    render();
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
  // 灯箱还有别的关闭路径（点遮罩、浏览器后退等），这里用 MutationObserver 统一兜底：
  // 只要灯箱被隐藏就停掉幻灯片定时器，否则定时器会在后台空转、下次打开灯箱还会自动翻页
  const lbBox = $('lightbox');
  if (lbBox) {
    new MutationObserver(() => { if (lbBox.hidden && ssActive) stopSlideshow(); })
      .observe(lbBox, { attributes: true, attributeFilter: ['hidden'] });
  }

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
  const URL_RE = /https?:\/\/[^\s"'<>]+/gi;

  /** 从一段文本里提取链接（支持一次粘贴多个，自动去掉结尾标点） */
  function extractUrls(text) {
    const out = [];
    for (const m of String(text || '').matchAll(URL_RE)) {
      const url = m[0].replace(/[),.;!?，。；！？）】》]+$/u, '');
      if (url && !out.includes(url)) out.push(url);
    }
    return out;
  }

  function urlDisplayName(url, index) {
    try {
      const base = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
      if (base) return base;
    } catch (e) { /* 用默认名 */ }
    return `url-image-${index + 1}`;
  }

  /** 链接导入也放进上传队列：先显示「导入中」，完成后补上归档结果与缩略图 */
  function addUrlQueueItem(url, index) {
    const item = {
      file: { name: urlDisplayName(url, index), size: 0 },
      previewUrl: '',
      remote: true,
      importing: true,
      sourceUrl: url,
      done: false,
      result: null
    };
    state.queue.push(item);
    if (state.queueFilter !== 'all') {
      state.queueFilter = 'all';
      $('queueFilter').value = 'all';
    }
    renderQueue();
    return item;
  }

  function finishUrlQueueItem(item, result) {
    item.importing = false;
    item.done = true;
    const r = result || { status: 'failed', error: '导入没有返回结果' };
    item.result = r;
    if (r.originalName) item.file.name = r.originalName;
    if (Number(r.size) > 0) item.file.size = Number(r.size);
    const i = state.queue.indexOf(item);
    if (i >= 0) renderQueueItem(i);
    updateQueueSummary();
    updateQueueActionState();
  }

  async function importUrls(urls, meta = null) {
    const list = [...new Set(urls)];
    if (!list.length) return toast('没有可导入的链接', 'warn');
    if (list.length > 60) {
      toast(`一次最多导入 60 个链接，已截取前 60 个`, 'warn');
      list.length = 60;
    }
    const buttons = [$('btnImportUrl'), $('btnPasteImport')].filter(Boolean);
    const labels = buttons.map((b) => b.textContent);
    buttons.forEach((b) => { b.disabled = true; });
    const status = $('importStatus');
    const importedRels = [];
    let ok = 0, dup = 0, fail = 0;
    try {
      for (let i = 0; i < list.length; i += 1) {
        const url = list[i];
        buttons.forEach((b) => {
          b.textContent = list.length > 1 ? `导入中 ${i + 1}/${list.length}…` : '导入中…';
        });
        if (status) status.textContent = `正在下载并入库：${url}`;
        const item = addUrlQueueItem(url, i);
        try {
          const r = await api('/api/import/url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(meta && meta.url ? { url, referer: meta.url } : { url }),
            timeoutMs: 10 * 60 * 1000
          });
          const res = (r.results && r.results[0]) || { status: 'failed', error: '导入没有返回结果' };
          finishUrlQueueItem(item, res);
          if (res.status === 'ok' || res.status === 'duplicate') {
            if (res.rel) importedRels.push(res.rel);
          }
          if (res.status === 'ok') ok += 1;
          else if (res.status === 'duplicate') dup += 1;
          else fail += 1;
        } catch (e) {
          finishUrlQueueItem(item, { status: 'failed', error: e.message });
          fail += 1;
        }
      }
      // 网页抓图：把来源页信息写回刚导入的图片（来源/平台覆盖图片直链，作者只补空）
      if (meta && importedRels.length) {
        const sourcePatch = {};
        if (meta.title) sourcePatch.source = String(meta.title).slice(0, 500);
        if (meta.url) sourcePatch.sourceUrl = String(meta.url).slice(0, 1000);
        if (meta.site) sourcePatch.platform = String(meta.site).slice(0, 40);
        try {
          if (Object.keys(sourcePatch).length) {
            await api('/api/meta/batch', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                items: importedRels.map((rel) => ({ rel, patch: sourcePatch }))
              })
            });
          }
          if (meta.author) {
            await api('/api/meta/batch', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                items: importedRels.map((rel) => ({
                  rel, patch: { author: String(meta.author).slice(0, 120) }, onlyEmpty: true
                }))
              })
            });
          }
        } catch (e) {
          toast(`来源信息写入失败：${e.message}`, 'warn');
        }
      }
      const msg = `链接导入完成：成功 ${ok} · 重复 ${dup} · 失败 ${fail}`;
      if (status) status.textContent = msg;
      toast(msg, fail ? 'warn' : 'ok');
      await refreshLibrary();
      refreshGitStatus();
    } finally {
      buttons.forEach((b, k) => { b.disabled = false; b.textContent = labels[k]; });
    }
  }

  async function runImport(kind) {
    if (kind === 'url') {
      const value = ($('importUrl') && $('importUrl').value || '').trim();
      const urls = extractUrls(value);
      if (!urls.length) return toast('请填写图片 URL（支持多个链接）', 'warn');
      await importUrls(urls);
      return;
    }
    const input = $('importFolder');
    const btn = $('btnImportFolder');
    const value = (input && input.value || '').trim();
    if (!value) return toast('请填写服务器文件夹路径', 'warn');
    const status = $('importStatus');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '导入中…';
    if (status) status.textContent = '正在扫描文件夹并入库…';
    try {
      const r = await api('/api/import/folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: value }),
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
  if ($('btnPasteImport')) {
    $('btnPasteImport').addEventListener('click', async () => {
      let text = '';
      try {
        if (!navigator.clipboard || !navigator.clipboard.readText) throw new Error('clipboard unavailable');
        text = await navigator.clipboard.readText();
      } catch (e) {
        if ($('importUrl')) $('importUrl').focus();
        return toast('无法读取剪贴板，请在输入框里按 Ctrl+V 后点「从 URL 导入」', 'warn');
      }
      const urls = extractUrls(text);
      if (!urls.length) {
        if ($('importUrl')) $('importUrl').focus();
        return toast('剪贴板里没有找到图片链接', 'warn');
      }
      if ($('importUrl')) $('importUrl').value = urls[0];
      if (urls.length > 1) toast(`识别到 ${urls.length} 个链接，将依次导入`, 'ok');
      await importUrls(urls);
    });
  }
  if ($('importUrl')) {
    $('importUrl').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); runImport('url'); }
    });
  }
  if ($('btnImportFolder')) $('btnImportFolder').addEventListener('click', () => runImport('folder'));

  // 拖入链接（而不是文件）→ 直接走 URL 导入
  function isUrlDrag(e) {
    const dt = e.dataTransfer;
    if (!dt) return false;
    const types = [...(dt.types || [])];
    if (types.includes('Files')) return false;
    return types.includes('text/uri-list') || types.includes('text/plain');
  }
  window.addEventListener('dragover', (e) => {
    if (!isUrlDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    $('dropOverlay').hidden = false;
  });
  window.addEventListener('drop', (e) => {
    if (!isUrlDrag(e) || (e.dataTransfer.files && e.dataTransfer.files.length)) return;
    const raw = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain') || '';
    const urls = extractUrls(raw);
    if (!urls.length) return;
    e.preventDefault();
    $('dropOverlay').hidden = true;
    activateView('upload');
    if ($('importUrl')) $('importUrl').value = urls[0];
    importUrls(urls);
  });

  /* ---------------- 网页抓图 ---------------- */
  let pageImportData = null;

  function renderPageCandidates() {
    const grid = $('pageCandGrid');
    const list = (pageImportData && pageImportData.images) || [];
    if (!list.length) {
      grid.innerHTML = '<div class="page-cand-empty">没有在页面里找到可导入的图片</div>';
      $('btnPageImportGo').disabled = true;
      return;
    }
    $('btnPageImportGo').disabled = false;
    grid.innerHTML = list.map((img, i) => `
      <label class="page-cand selected" data-i="${i}">
        <input type="checkbox" checked />
        <img loading="lazy" src="${escapeHtml(img.url)}" alt="" />
        <span class="page-cand-meta" title="${escapeHtml(img.name)}">${escapeHtml(img.name)}${img.w ? ` · ${img.w}×${img.h}` : ''}</span>
      </label>`).join('');
    grid.querySelectorAll('.page-cand input').forEach((input) => {
      input.addEventListener('change', () => {
        input.closest('.page-cand').classList.toggle('selected', input.checked);
      });
    });
  }

  async function openPageImport() {
    const url = ($('pageUrl') && $('pageUrl').value || '').trim();
    if (!url) return toast('请填写网页链接', 'warn');
    pageImportData = null;
    $('pageImportMeta').textContent = '抓取中…';
    $('pageImportInfo').textContent = '';
    $('pageCandGrid').innerHTML = '<div class="page-cand-empty">正在抓取页面里的图片…</div>';
    $('btnPageImportGo').disabled = true;
    openModal('pageImportPanel');
    try {
      const r = await api('/api/import/page', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
        timeoutMs: 60000
      });
      pageImportData = r;
      const p = r.page || {};
      $('pageImportMeta').textContent = `${(r.images || []).length} 张候选`;
      $('pageImportInfo').innerHTML =
        `<div><b>${escapeHtml(p.title || '（无标题）')}</b></div>` +
        `<div>${escapeHtml(p.site || '')}${p.author ? ` · 作者：${escapeHtml(p.author)}` : ''}</div>` +
        `<div>${escapeHtml(p.url || url)}</div>`;
      renderPageCandidates();
    } catch (e) {
      $('pageImportMeta').textContent = '';
      $('pageCandGrid').innerHTML = `<div class="page-cand-empty">抓取失败：${escapeHtml(e.message)}</div>`;
      $('btnPageImportGo').disabled = true;
      toast(`抓取失败：${e.message}`, 'err');
    }
  }

  if ($('btnImportPage')) $('btnImportPage').addEventListener('click', openPageImport);
  if ($('pageUrl')) {
    $('pageUrl').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); openPageImport(); }
    });
  }
  if ($('btnPageSelectAll')) {
    $('btnPageSelectAll').addEventListener('click', () => {
      $('pageCandGrid').querySelectorAll('.page-cand input').forEach((i) => {
        i.checked = true; i.closest('.page-cand').classList.add('selected');
      });
    });
  }
  if ($('btnPageSelectNone')) {
    $('btnPageSelectNone').addEventListener('click', () => {
      $('pageCandGrid').querySelectorAll('.page-cand input').forEach((i) => {
        i.checked = false; i.closest('.page-cand').classList.remove('selected');
      });
    });
  }
  if ($('btnPageImportGo')) {
    $('btnPageImportGo').addEventListener('click', async () => {
      if (!pageImportData) return;
      const urls = [...$('pageCandGrid').querySelectorAll('.page-cand')]
        .filter((el) => el.querySelector('input').checked)
        .map((el) => pageImportData.images[Number(el.dataset.i)])
        .filter(Boolean)
        .map((img) => img.url);
      if (!urls.length) return toast('请先勾选要导入的图片', 'warn');
      closeModal('pageImportPanel');
      await importUrls(urls, pageImportData.page);
    });
  }

  /* ---------------- 监听文件夹 ---------------- */
  const WATCH_KEY = 'lti.watchFolder';
  let watchPoll = null;
  let watchLastImported = -1;

  function renderWatchStatus(s) {
    const btn = $('btnWatchToggle');
    const status = $('watchStatus');
    if (!btn || !status) return;
    btn.textContent = s.running ? '停止监听' : '开始监听';
    btn.classList.toggle('danger', !!s.running);
    if (s.running) {
      const err = s.error ? ` · 最近错误：${s.error}` : '';
      status.textContent = `监听中：${s.dir} · 已自动导入 ${s.imported} 张${err}`;
      if ($('watchFolder')) $('watchFolder').disabled = true;
    } else {
      status.textContent = s.dir ? `已停止：${s.dir}` : '';
      if ($('watchFolder')) $('watchFolder').disabled = false;
    }
  }

  async function refreshWatchStatus() {
    let s;
    try { s = await api('/api/watch'); }
    catch (e) { return; }
    if (s.running && watchLastImported >= 0 && s.imported > watchLastImported) {
      toast(`监听文件夹已自动导入 ${s.imported - watchLastImported} 张`, 'ok');
      refreshLibrary();
    }
    if (s.running) watchLastImported = s.imported;
    else watchLastImported = -1;
    renderWatchStatus(s);
    if (s.running && !watchPoll) {
      watchPoll = setInterval(() => {
        // 页面切到后台时不发请求：定时器依然会触发，但这里直接跳过，避免无意义的轮询
        if (document.hidden) return;
        refreshWatchStatus();
      }, 8000);
    } else if (!s.running && watchPoll) {
      clearInterval(watchPoll);
      watchPoll = null;
    }
  }

  if ($('btnWatchToggle')) {
    $('btnWatchToggle').addEventListener('click', async () => {
      const btn = $('btnWatchToggle');
      const label = btn.textContent;
      btn.disabled = true;
      try {
        const current = await api('/api/watch');
        if (current.running) {
          await api('/api/watch/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
          toast('已停止监听文件夹', 'ok');
        } else {
          const dir = ($('watchFolder') && $('watchFolder').value || '').trim();
          if (!dir) return toast('请填写要监听的文件夹路径', 'warn');
          const r = await api('/api/watch/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: dir })
          });
          try { localStorage.setItem(WATCH_KEY, r.dir || dir); } catch (e) { /* 忽略 */ }
          toast(`已开始监听（忽略现有 ${r.seeded || 0} 个文件，只导入之后新增的图片）`, 'ok');
        }
        await refreshWatchStatus();
      } catch (e) {
        toast(`操作失败：${e.message}`, 'err');
      } finally {
        btn.disabled = false;
      }
    });
  }
  if ($('watchFolder')) {
    try {
      const saved = localStorage.getItem(WATCH_KEY);
      if (saved) $('watchFolder').value = saved;
    } catch (e) { /* 忽略 */ }
    refreshWatchStatus();
  }
  // 从后台切回前台时立刻刷新一次监听状态，弥补后台期间被跳过的轮询
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && watchPoll) refreshWatchStatus();
  });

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
      const switchOk = await confirmDialog({
        title: '切换图床档案',
        message: `切换到图床档案「${name}」？`,
        detail: '当前筛选和图片库会重新加载。',
        okText: '切换',
        danger: false
      });
      if (!switchOk) return;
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
  /* ---------------- 作者 / 出处标注 ---------------- */
  const META_KEYS = ['author', 'authorUrl', 'source', 'platform', 'license', 'title', 'description', 'note'];
  let metaRows = [];
  let metaHistoryRel = '';
  let metaHistoryMd5 = '';
  let metaAuthorIndex = null;
  let metaAssist = null;

  function metaRowOf(rel) {
    return state.libAll.find((r) => r.rel === rel)
      || (state.lb.rows && state.lb.rows.get(rel))
      || null;
  }

  function metaInputOf(key) {
    return $('meta' + key.charAt(0).toUpperCase() + key.slice(1));
  }

  function commonMetaValue(rows, key) {
    const values = new Set(rows.map((r) => String(r[key] || '').trim()));
    return values.size === 1 ? [...values][0] : '';
  }

  function metaCoverageText() {
    const total = state.libAll.length;
    const tagged = state.libAll.filter((r) => r.status === 'tagged').length;
    const partial = state.libAll.filter((r) => r.status === 'partial').length;
    const untagged = Math.max(0, total - tagged - partial);
    const pct = total ? Math.round((tagged / total) * 100) : 0;
    return `全库：已标注 ${tagged} / ${total}（${pct}%）· 部分信息 ${partial} · 完全未标注 ${untagged}`;
  }

  function renderMetaTarget() {
    const box = $('metaTarget');
    if (!box) return;
    if (!metaRows.length) { box.innerHTML = ''; return; }
    if (metaRows.length === 1) {
      const row = metaRows[0];
      const stateText = row.status === 'tagged' ? '已标注' : row.status === 'partial' ? '有部分信息' : '未标注作者 / 出处';
      box.innerHTML = `
        <img src="/api/thumb?p=${encodeURIComponent(row.rel)}&w=160&v=${Math.round(row.mtime || 0)}" alt="" />
        <div class="meta-target-copy">
          <div class="meta-target-name">${escapeHtml(row.name || row.rel)}</div>
          <div class="meta-target-path">${escapeHtml(row.rel)}</div>
          <div class="meta-target-state ${row.status === 'tagged' ? 'ok' : ''}">${stateText}</div>
        </div>`;
      return;
    }
    const sample = metaRows.slice(0, 6).map((row) =>
      `<img src="/api/thumb?p=${encodeURIComponent(row.rel)}&w=96&v=${Math.round(row.mtime || 0)}" alt="" title="${escapeHtml(row.rel)}" />`
    ).join('');
    box.innerHTML = `
      <div class="meta-target-thumbs">${sample}${metaRows.length > 6 ? `<span class="meta-target-more">+${metaRows.length - 6}</span>` : ''}</div>
      <div class="meta-target-copy">
        <div class="meta-target-name">批量标注 ${metaRows.length} 张</div>
        <div class="meta-target-path">留空的字段不会修改；勾选下方选项可只填补空白。</div>
      </div>`;
  }

  function renderMetaProvenance() {
    const box = $('metaProvenance');
    if (!box) return;
    const row = metaRows.length === 1 ? metaRows[0] : null;
    if (!row || (!row.originalName && !row.sourceUrl)) { box.hidden = true; return; }
    box.hidden = false;
    const bits = [];
    if (row.originalName) bits.push(`原始文件名：${escapeHtml(row.originalName)}`);
    if (row.sourceUrl) bits.push(`原始链接：${escapeHtml(row.sourceUrl)}`);
    box.innerHTML = bits.map((t) => `<div>${t}</div>`).join('');
  }

  /* ---------------- 画师词库 / 快捷套用 ---------------- */

  function rebuildMetaIndex() {
    if (!window.MetaFill) return;
    metaAuthorIndex = MetaFill.buildAuthorIndex(state.libAll);
    if (metaAssist) metaAssist.refresh(metaAuthorIndex);
  }

  /** 作者已在词库里时，把空白的主页 / 平台补进表单（不自动保存） */
  function fillMetaFromDictionary(list, single) {
    if (!window.MetaFill || !metaAuthorIndex) return false;
    const author = String(single ? (list[0].author || '') : commonMetaValue(list, 'author')).trim();
    if (!author) return false;
    const entry = metaAuthorIndex.get(author);
    if (!entry) return false;
    let filled = false;
    if (!$('metaAuthorUrl').value.trim() && entry.authorUrl) {
      $('metaAuthorUrl').value = entry.authorUrl;
      filled = true;
    }
    if (!$('metaPlatform').value.trim() && entry.platform) {
      $('metaPlatform').value = entry.platform;
      filled = true;
    }
    return filled;
  }

  function metaSourceRows(row) {
    if (!row || !row.sourceUrl) return [];
    return state.libAll.filter((r) => r.sourceUrl && r.sourceUrl === row.sourceUrl);
  }

  function metaDirRows(row) {
    if (!row || !window.MetaFill) return [];
    const dir = MetaFill.dirname(row.rel);
    return state.libAll.filter((r) => MetaFill.dirname(r.rel) === dir);
  }

  function metaAuthorRows(author) {
    const name = String(author || '').trim().toLowerCase();
    if (!name) return [];
    return state.libAll.filter((r) => String(r.author || '').trim().toLowerCase() === name);
  }

  function metaQuickButton(action, text, title) {
    return `<button class="btn small ghost" type="button" data-meta-quick="${action}"${title ? ` title="${escapeHtml(title)}"` : ''}>${text}</button>`;
  }

  function renderMetaQuick() {
    const box = $('metaQuick');
    if (!box) return;
    const row = metaRows.length === 1 ? metaRows[0] : null;
    if (!row) { box.hidden = true; box.innerHTML = ''; return; }
    const buttons = [];

    const needsFill = (r) => ['author', 'authorUrl', 'platform'].some((key) => !String(r[key] || '').trim());
    const sourceCount = metaSourceRows(row).filter((r) => r.rel !== row.rel && needsFill(r)).length;
    if (sourceCount) {
      buttons.push(metaQuickButton('source', `同来源 ${sourceCount} 张`, '把当前作者 / 主页 / 平台套用到 sourceUrl 相同的图片（只填空白）'));
    }
    if (window.MetaFill && MetaFill.isThemeDir(row.rel)) {
      const dirCount = metaDirRows(row).filter((r) => r.rel !== row.rel && needsFill(r)).length;
      if (dirCount) {
        buttons.push(metaQuickButton('dir', `本目录 ${dirCount} 张`, '把当前作者 / 主页 / 平台套用到同主题目录（只填空白）'));
      }
    }
    const author = $('metaAuthor').value.trim();
    const authorCount = metaAuthorRows(author).length;
    if (author && authorCount > 1 && ($('metaAuthorUrl').value.trim() || $('metaPlatform').value.trim())) {
      buttons.push(metaQuickButton('sync', `同步主页/平台 ${authorCount} 张`, `把「${author}」名下的主页 / 平台统一改成当前值（会覆盖已有值）`));
    }

    if (!buttons.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = `<span class="quick-label">快捷</span>${buttons.join('')}`;
  }

  function metaPatchDetail(patch) {
    const labels = { author: '作者', authorUrl: '作者主页', platform: '平台' };
    return Object.entries(patch).map(([key, value]) => `${labels[key] || key}：${value}`).join(' · ');
  }

  async function applyMetaQuick(kind) {
    const row = metaRows.length === 1 ? metaRows[0] : null;
    if (!row) return;
    let targets = [];
    let patch = {};
    let onlyEmpty = true;
    let title = '';
    let detail = '';

    if (kind === 'sync') {
      const author = $('metaAuthor').value.trim();
      if (!author) return metaMsg('请先填写作者', true);
      targets = metaAuthorRows(author);
      if (targets.length < 2) return metaMsg('该作者名下没有其他图片', true);
      for (const key of ['authorUrl', 'platform']) {
        const value = metaInputOf(key).value.trim();
        if (value) patch[key] = value;
      }
      if (!Object.keys(patch).length) return metaMsg('请先填写作者主页或平台', true);
      onlyEmpty = false;
      title = `同步「${author}」的主页 / 平台`;
      detail = metaPatchDetail(patch);
    } else {
      targets = (kind === 'source' ? metaSourceRows(row) : metaDirRows(row))
        .filter((r) => r.rel !== row.rel)
        .filter((r) => ['author', 'authorUrl', 'platform'].some((key) => !String(r[key] || '').trim()));
      for (const key of ['author', 'authorUrl', 'platform']) {
        const value = metaInputOf(key).value.trim();
        if (value) patch[key] = value;
      }
      if (!Object.keys(patch).length) return metaMsg('请先填写作者 / 主页 / 平台', true);
      title = kind === 'source' ? '套用到同来源' : '套用到本目录';
      detail = metaPatchDetail(patch);
    }

    if (!targets.length) return metaMsg('没有需要处理的图片', true);
    const ok = await confirmDialog({
      title,
      message: `将应用到 ${targets.length} 张图片${onlyEmpty ? '（只填充空白字段）' : '（会覆盖已有值）'}。`,
      detail,
      okText: onlyEmpty ? '套用' : '覆盖同步',
      danger: !onlyEmpty
    });
    if (!ok) return;

    try {
      const r = await api('/api/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: targets.map((t) => t.rel), patch, onlyEmpty })
      });
      mergeMetaItems(r.items);
      rebuildMetaIndex();
      applyFilters();
      renderMetaQuick();
      if (!$('lightbox').hidden) renderLightbox();
      toast(`已更新 ${r.updated} 张${r.skipped ? `（${r.skipped} 张无需修改）` : ''}`, 'ok');
    } catch (e) {
      metaMsg(`操作失败：${e.message}`, true);
    }
  }

  // 未保存修改保护：打开面板时记录各输入框的初值，关闭时与当前值比对。
  // 原来标注面板没有注册脏检查，填了作者/出处后误点关闭会直接丢失。
  let metaSnapshot = '';
  function metaFormSnapshot() {
    return JSON.stringify(META_KEYS.map((k) => { const el = metaInputOf(k); return el ? el.value : ''; }));
  }
  setModalGuard('metaPanel', () => {
    if ($('metaPanel').hidden) return false;
    return metaFormSnapshot() !== metaSnapshot;
  }, '作者/出处标注还没有保存，关闭后会丢失刚填写的内容。');

  function openMetaPanel(rows, scope) {
    const list = (Array.isArray(rows) ? rows : []).filter((r) => r && r.rel);
    if (!list.length) return toast('没有可标注的图片', 'warn');
    metaRows = list;
    const single = list.length === 1;
    metaHistoryRel = single ? list[0].rel : '';
    metaHistoryMd5 = single ? (list[0].md5 || '') : '';
    if ($('btnMetaHistory')) $('btnMetaHistory').hidden = !single;
    $('metaScope').textContent = scope || (single ? '单张' : `批量 ${list.length} 张`);
    $('metaCoverage').textContent = metaCoverageText();
    for (const key of META_KEYS) {
      const input = metaInputOf(key);
      if (input) input.value = single ? (list[0][key] || '') : commonMetaValue(list, key);
    }
    rebuildMetaIndex();
    fillMetaFromDictionary(list, single);
    if (metaAssist) metaAssist.sync();
    $('metaOnlyEmpty').checked = true;
    const onlyEmptyRow = document.querySelector('.meta-only-empty');
    if (onlyEmptyRow) onlyEmptyRow.hidden = single;
    $('metaMsg').hidden = true;
    renderMetaTarget();
    renderMetaProvenance();
    renderMetaQuick();
    // 自动填值（词典匹配、智能提示）完成之后再取快照，避免把程序自动填写误判成“用户改过”
    metaSnapshot = metaFormSnapshot();
    openModal('metaPanel');
  }

  function metaMsg(text, isError) {
    const box = $('metaMsg');
    if (!box) return;
    box.hidden = !text;
    box.className = `form-msg${isError ? ' err' : ''}`;
    box.textContent = text || '';
  }

  /* ---------------- 标注历史 ---------------- */
  const HISTORY_FIELDS = ['author', 'authorUrl', 'source', 'sourceUrl', 'platform', 'license', 'title', 'description', 'note', 'tags', 'alt'];
  const HISTORY_LABELS = {
    author: '作者', authorUrl: '作者主页', source: '来源', sourceUrl: '来源链接',
    platform: '平台', license: '许可', title: '标题', description: '描述',
    note: '备注', tags: '标签', alt: 'Alt'
  };
  const HISTORY_OP_LABELS = {
    set: '保存标注', copy: '旋转/转换迁移', remove: '删除标注', merge: '去重合并',
    'tag-rename': '标签重命名', restore: '恢复历史', clear: '清空标注'
  };

  function historyValue(v) {
    if (v == null) return '（空）';
    if (Array.isArray(v)) return v.length ? v.join('、') : '（空）';
    return String(v);
  }

  function renderMetaHistory(r) {
    const items = r.items || [];
    $('metaHistoryMeta').textContent = `${r.rel || r.md5.slice(0, 8)} · ${items.length} 条记录`;
    if (!items.length) {
      $('metaHistoryList').innerHTML = '<div class="meta-history-empty">还没有修改记录</div>';
      return;
    }
    $('metaHistoryList').innerHTML = items.map((rec) => {
      const before = rec.before || null;
      const after = rec.after || null;
      const bits = [];
      if (!before) bits.push('新建标注');
      else if (!after) bits.push('删除标注');
      else {
        for (const field of HISTORY_FIELDS) {
          if (JSON.stringify(before[field]) === JSON.stringify(after[field])) continue;
          bits.push(`<div><b>${HISTORY_LABELS[field] || field}</b>：${escapeHtml(historyValue(before[field]))} → ${escapeHtml(historyValue(after[field]))}</div>`);
        }
      }
      const when = rec.ts ? new Date(rec.ts).toLocaleString('zh-CN', { hour12: false }) : '';
      const source = rec.source ? ` · ${escapeHtml(rec.source)}` : '';
      const actions = [];
      if (after) actions.push(`<button class="btn small ghost" type="button" data-history-restore="${escapeHtml(rec.id)}" data-history-side="after">恢复到此版本</button>`);
      if (before) actions.push(`<button class="btn small ghost" type="button" data-history-restore="${escapeHtml(rec.id)}" data-history-side="before">${after ? '改回修改前' : '恢复被删除的标注'}</button>`);
      return `<div class="meta-history-row">
        <div class="meta-history-head">
          <span class="meta-history-op">${HISTORY_OP_LABELS[rec.op] || rec.op || '修改'}</span>
          <span class="meta-history-time">${escapeHtml(when)}${source}</span>
        </div>
        ${bits.length ? `<div class="meta-history-diff">${bits.join('')}</div>` : '<div class="meta-history-diff">仅路径/时间变化</div>'}
        <div class="meta-history-actions">${actions.join('')}</div>
      </div>`;
    }).join('');
  }

  async function openMetaHistory(rel, md5, opts = {}) {
    metaHistoryRel = rel || '';
    metaHistoryMd5 = md5 || '';
    $('metaHistoryMeta').textContent = '读取中…';
    $('metaHistoryList').innerHTML = '<div class="meta-history-empty">正在读取历史…</div>';
    if (!opts.keepOpen) openModal('metaHistoryPanel');
    try {
      const params = new URLSearchParams();
      if (metaHistoryRel) params.set('rel', metaHistoryRel);
      if (metaHistoryMd5) params.set('md5', metaHistoryMd5);
      const r = await api('/api/meta/history?' + params.toString());
      metaHistoryRel = r.rel || metaHistoryRel;
      metaHistoryMd5 = r.md5 || metaHistoryMd5;
      renderMetaHistory(r);
    } catch (e) {
      $('metaHistoryMeta').textContent = '';
      $('metaHistoryList').innerHTML = `<div class="meta-history-empty">读取失败：${escapeHtml(e.message)}</div>`;
    }
  }

  if ($('btnMetaHistory')) {
    $('btnMetaHistory').addEventListener('click', () => {
      if (metaHistoryRel || metaHistoryMd5) openMetaHistory(metaHistoryRel, metaHistoryMd5);
    });
  }
  if ($('metaHistoryList')) {
    $('metaHistoryList').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-history-restore]');
      if (!btn) return;
      btn.disabled = true;
      try {
        const r = await api('/api/meta/history/restore', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            rel: metaHistoryRel, md5: metaHistoryMd5,
            id: btn.dataset.historyRestore, side: btn.dataset.historySide
          })
        });
        toast('已恢复标注历史', 'ok');
        await refreshLibrary();
        const nextRel = r.rel || metaHistoryRel;
        const row = nextRel ? state.libAll.find((x) => x.rel === nextRel) : null;
        if (row && !$('metaPanel').hidden) {
          closeModal('metaHistoryPanel');
          openMetaPanel([row], '当前图片');
        } else {
          openMetaHistory(nextRel, r.md5, { keepOpen: true });
        }
      } catch (err) {
        toast(`恢复失败：${err.message}`, 'err');
        btn.disabled = false;
      }
    });
  }

  function mergeMetaItems(items) {
    const byRel = new Map((items || []).map((item) => [item.rel, item]));
    const targets = new Set([...state.libAll, ...(state.lb.rows ? state.lb.rows.values() : [])]);
    for (const row of targets) {
      const item = byRel.get(row.rel);
      if (!item) continue;
      for (const key of [...META_KEYS, 'tagged', 'status', 'updatedAt', 'lastPath', 'md5']) delete row[key];
      Object.assign(row, item);
    }
  }

  async function saveMeta() {
    if (!metaRows.length) return;
    const single = metaRows.length === 1;
    const patch = {};
    for (const key of META_KEYS) {
      const input = metaInputOf(key);
      if (!input) continue;
      const value = input.value.trim();
      if (single || value) patch[key] = value;
    }
    if (!single && !Object.keys(patch).length) {
      return metaMsg('请至少填写一个字段；如需清除，请使用“清空标注”。', true);
    }
    const btn = $('btnMetaSave');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '保存中…';
    try {
      const r = await api('/api/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paths: metaRows.map((row) => row.rel),
          patch,
          onlyEmpty: !single && $('metaOnlyEmpty').checked
        })
      });
      mergeMetaItems(r.items);
      rebuildMetaIndex();
      applyFilters();
      if (!$('lightbox').hidden) renderLightbox();
      closeModal('metaPanel', true);
      toast(`已保存 ${r.updated} 张的作者/出处${r.skipped ? `（${r.skipped} 张无需修改）` : ''}`, 'ok');
    } catch (e) {
      metaMsg(`保存失败：${e.message}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  async function clearMeta() {
    if (!metaRows.length) return;
    const ok = await confirmDialog({
      title: '清空标注',
      message: `清除这 ${metaRows.length} 张图片的作者、出处、许可与备注？`,
      detail: '只删除本地标注记录，不会修改图片文件；无法自动恢复。',
      okText: '清空标注',
      danger: true
    });
    if (!ok) return;
    try {
      const r = await api('/api/meta/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: metaRows.map((row) => row.rel) })
      });
      for (const row of metaRows) {
        for (const key of [...META_KEYS, 'tagged', 'status', 'updatedAt', 'lastPath']) delete row[key];
        row.tagged = false;
        row.status = 'empty';
      }
      applyFilters();
      if (!$('lightbox').hidden) renderLightbox();
      closeModal('metaPanel', true);
      toast(`已清空 ${r.cleared} 张标注`, 'ok');
    } catch (e) { toast(`清空失败：${e.message}`, 'err'); }
  }

  async function exportMetaCsv() {
    try {
      // 导出返回的是二进制文件流，不能走 api() 的 JSON 封装；但同样需要超时保护
      const res = await fetch('/api/meta/export', {
        signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(2 * 60 * 1000) : undefined
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `gallery-metadata-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      toast('已导出标注 CSV，可在 Excel 中补录后导入', 'ok');
    } catch (e) { toast(`导出失败：${e.message}`, 'err'); }
  }

  async function importMetaCsv(file) {
    if (!file) return;
    try {
      const csv = await file.text();
      const r = await api('/api/meta/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csv }),
        timeoutMs: 120000
      });
      await refreshLibrary();
      closeModal('metaPanel', true);
      toast(
        `CSV 导入完成：更新 ${r.updated} 张` +
        `${r.unmatched ? ` · 未匹配 ${r.unmatched}` : ''}${r.cleared ? ` · 清除 ${r.cleared}` : ''}`,
        r.unmatched ? 'warn' : 'ok'
      );
    } catch (e) { toast(`导入失败：${e.message}`, 'err'); }
  }

  if (window.MetaFill && $('metaAuthor')) {
    metaAuthorIndex = MetaFill.buildAuthorIndex(state.libAll);
    metaAssist = MetaFill.attachAuthorAssist({
      authorInput: $('metaAuthor'),
      authorUrlInput: $('metaAuthorUrl'),
      platformInput: $('metaPlatform'),
      hintEl: $('metaAuthorHint'),
      getIndex: () => metaAuthorIndex
    });
    MetaFill.attachPlatformInference($('metaSource'), $('metaPlatform'));
  }
  if ($('metaQuick')) {
    $('metaQuick').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-meta-quick]');
      if (btn) applyMetaQuick(btn.dataset.metaQuick);
    });
  }
  for (const id of ['metaAuthor', 'metaAuthorUrl', 'metaPlatform']) {
    if ($(id)) $(id).addEventListener('input', () => renderMetaQuick());
  }

  if ($('btnMeta')) {
    $('btnMeta').addEventListener('click', () => {
      const selected = selRels();
      const rows = selected.length
        ? selected.map((rel) => metaRowOf(rel)).filter(Boolean)
        : state.lib.slice();
      openMetaPanel(rows, selected.length ? `已选 ${rows.length} 张` : `当前筛选 ${rows.length} 张`);
    });
  }
  if ($('btnMetaSel')) {
    $('btnMetaSel').addEventListener('click', () => {
      const rows = selRels().map((rel) => metaRowOf(rel)).filter(Boolean);
      openMetaPanel(rows, `已选 ${rows.length} 张`);
    });
  }
  if ($('lbMetaBtn')) {
    $('lbMetaBtn').addEventListener('click', () => {
      const rel = state.lb.list[state.lb.pos];
      const row = rel && metaRowOf(rel);
      if (row) openMetaPanel([row], '当前图片');
    });
  }
  if ($('btnMetaSave')) $('btnMetaSave').addEventListener('click', () => saveMeta());
  if ($('btnMetaClear')) $('btnMetaClear').addEventListener('click', () => clearMeta().catch((e) => toast(e.message, 'err')));
  if ($('btnMetaExport')) $('btnMetaExport').addEventListener('click', () => exportMetaCsv());
  if ($('btnMetaImport')) $('btnMetaImport').addEventListener('click', () => $('metaCsvInput').click());
  if ($('metaCsvInput')) {
    $('metaCsvInput').addEventListener('change', () => {
      const file = $('metaCsvInput').files && $('metaCsvInput').files[0];
      $('metaCsvInput').value = '';
      if (file) importMetaCsv(file);
    });
  }
  // 灯箱内按 M 打开当前图的标注面板（输入框聚焦时不拦截）
  document.addEventListener('keydown', (e) => {
    if ($('lightbox').hidden || ($('metaPanel') && !$('metaPanel').hidden)) return;
    if (e.key !== 'm' && e.key !== 'M') return;
    if (isTypingTarget(e.target)) return;
    e.preventDefault();
    const rel = state.lb.list[state.lb.pos];
    const row = rel && metaRowOf(rel);
    if (row) openMetaPanel([row], '当前图片');
  });

})();
