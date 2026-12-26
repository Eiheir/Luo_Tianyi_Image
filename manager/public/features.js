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

  // 搜索框语法提示（具体解析在 app.js；聚焦搜索框可查看完整语法与最近搜索）
  const libHint = $('libHint');
  if (libHint && !libHint.dataset.syntaxHint) {
    libHint.dataset.syntaxHint = '1';
    libHint.insertAdjacentHTML('beforeend',
      '；搜索框支持多条件语法，如 <span class="tag-hint">tag:标签</span>、<span class="tag-hint">author:作者</span>、<span class="tag-hint">size:&gt;5mb</span>、<span class="tag-hint">ratio:16:9</span>、<span class="tag-hint">color:蓝色</span>，多个条件用空格分隔（聚焦搜索框查看全部语法与最近搜索）');
  }

  /* ---------------- 智能集合（筛选方案） ----------------
   * 保存当前全部筛选条件（含搜索语法与多色组合），集合是动态的：
   * 每次打开面板会按当前图库重新计算命中数量，图片增删后自动更新。 */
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
      metaFilter: state.metaFilter,
      colorFilter: state.colorFilter,
      colorCombo: {
        include: [...(state.colorCombo.include || [])],
        exclude: [...(state.colorCombo.exclude || [])],
        mode: state.colorCombo.mode === 'all' ? 'all' : 'any'
      }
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
    if (f.colorFilter) bits.push(`主色:${COLOR_LABELS[f.colorFilter] || f.colorFilter}`);
    const combo = f.colorCombo;
    if (combo && ((combo.include && combo.include.length) || (combo.exclude && combo.exclude.length))) {
      const parts = [];
      if (combo.include && combo.include.length) {
        parts.push(`${combo.mode === 'all' ? '同时' : '任一'} ${combo.include.map((x) => COLOR_LABELS[x] || x).join('+')}`);
      }
      if (combo.exclude && combo.exclude.length) {
        parts.push(`排除 ${combo.exclude.map((x) => COLOR_LABELS[x] || x).join('/')}`);
      }
      bits.push(parts.join(' · '));
    }
    if (!bits.length) return '全部图片';
    return bits.join(' · ');
  }

  /** 按当前图库动态统计一个筛选方案的命中数量（不改动当前 state） */
  function collectionCount(f) {
    let rows = state.libAll.filter((r) => rowMatchesFilters(r, { filter: f }));
    const combo = f.colorCombo;
    const hasCombo = combo && ((combo.include && combo.include.length) || (combo.exclude && combo.exclude.length));
    if (f.colorFilter || hasCombo) rows = rows.filter((r) => rowMatchesColor(r, f));
    return rows.length;
  }

  /** 把集合里的筛选条件恢复到当前 state（缺省字段用默认值，兼容旧版本保存的方案） */
  function applyCollectionFilter(f) {
    const src = f || {};
    state.dir = src.dir || '';
    state.format = src.format || 'all';
    state.keyword = src.keyword || '';
    state.minSize = Number(src.minSize) || 0;
    state.minWidth = Number(src.minWidth) || 0;
    state.month = src.month || '';
    state.sort = src.sort || state.sort;
    state.tagFilter = src.tagFilter || '';
    state.metaFilter = src.metaFilter || '';
    state.colorFilter = src.colorFilter || '';
    const combo = src.colorCombo;
    state.colorCombo = combo && Array.isArray(combo.include)
      ? { include: [...combo.include], exclude: [...(Array.isArray(combo.exclude) ? combo.exclude : [])], mode: combo.mode === 'all' ? 'all' : 'any' }
      : { include: [], exclude: [], mode: 'any' };
    state.pageLimit = PAGE_SIZE;
    renderTree();
    renderCatChips();
    renderFmtOptions();
    applyFilters();
    syncUrlState('replace');
    window.scrollTo(0, 0);
  }

  function renderCollections() {
    const body = $('collectionsBody');
    if (!body) return;
    const rows = state.collections.map((c, i) => {
      const filter = c.filter || {};
      const count = collectionCount(filter);
      return `<div class="collection-row" data-index="${i}">
        <div class="collection-main">
          <div class="collection-name">${escapeHtml(c.name)} <span class="collection-count">${count} 张</span></div>
          <div class="collection-desc">${escapeHtml(snapshotText(filter))}</div>
        </div>
        <span class="flex-sp"></span>
        <button class="btn small primary" type="button" data-apply="${i}">应用</button>
        <button class="btn small ghost" type="button" data-rename="${i}" title="修改集合名称">重命名</button>
        <button class="btn small ghost" type="button" data-update="${i}" title="用当前筛选条件覆盖这个集合">覆盖为当前</button>
        <button class="btn small ghost danger" type="button" data-del="${i}">删除</button>
      </div>`;
    }).join('');
    body.innerHTML = `
      <p class="muted collection-note">集合保存搜索语法与筛选条件，数量按当前图库实时统计；保存后用「覆盖为当前」即可更新规则。</p>
      <div class="collection-list">${rows || '<div class="collection-empty">还没有智能集合。调整好筛选条件后，点下面保存。</div>'}</div>
      <div style="margin-top:14px;display:flex;gap:8px;justify-content:flex-end">
        <button class="btn small primary" type="button" id="btnSaveCollection">保存当前筛选为集合</button>
      </div>`;
    body.querySelector('#btnSaveCollection').addEventListener('click', async () => {
      const { ok, value: name } = await promptDialog({
        title: '保存智能集合',
        label: '集合名称（会动态统计当前图库命中数量）',
        value: '我的筛选',
        maxLength: 30,
        okText: '保存'
      });
      if (!ok || !name.trim()) return;
      state.collections.push({ name: name.trim().slice(0, 30), filter: snapshot() });
      saveCollections();
      renderCollections();
      toast(`智能集合「${name.trim()}」已保存`, 'ok');
    });
    body.querySelectorAll('[data-apply]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = state.collections[Number(btn.dataset.apply)];
        if (!c) return;
        applyCollectionFilter(c.filter);
        closeModal('collectionsPanel');
        toast(`已应用智能集合：${c.name}（${collectionCount(c.filter || {})} 张）`, 'ok');
      });
    });
    body.querySelectorAll('[data-rename]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const c = state.collections[Number(btn.dataset.rename)];
        if (!c) return;
        const { ok, value: name } = await promptDialog({
          title: '重命名智能集合',
          label: '集合名称',
          value: c.name,
          maxLength: 30,
          okText: '保存'
        });
        if (!ok || !name.trim()) return;
        c.name = name.trim().slice(0, 30);
        saveCollections();
        renderCollections();
        toast('集合已重命名', 'ok');
      });
    });
    body.querySelectorAll('[data-update]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const c = state.collections[Number(btn.dataset.update)];
        if (!c) return;
        const ok = await confirmDialog({
          title: '覆盖集合规则',
          message: `用当前筛选条件覆盖智能集合「${c.name}」？`,
          detail: '只更新保存的筛选条件，不影响图片。',
          okText: '覆盖',
          danger: false
        });
        if (!ok) return;
        c.filter = snapshot();
        saveCollections();
        renderCollections();
        toast(`已更新集合「${c.name}」`, 'ok');
      });
    });
    body.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const i = Number(btn.dataset.del);
        const c = state.collections[i];
        if (!c) return;
        // 与主页面其它删除操作一样使用站内确认框（原生 confirm 在移动端样式不统一）
        const delOk = await confirmDialog({
          title: '删除智能集合',
          message: `删除智能集合「${c.name}」？`,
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

  /* ================================================================
   * 新增功能一：全库健康体检
   * ----------------------------------------------------------------
   * 后端只读汇总索引/磁盘一致性、标注缺口、大文件、回收站、缩略图缓存与 Git 状态；
   * 重复/相似扫描耗时较长，由本面板按需触发并复用现有 /api/duplicates/scan 缓存。
   * ================================================================ */
  const healthState = { data: null, dup: null, loading: false };

  /** 生成健康体检顶部统计卡片 HTML（复用维护中心的卡片样式） */
  function healthCard(label, value, sub = '') {
    return `<div class="maint-card">
      <div class="k">${escapeHtml(label)}</div>
      <div class="v">${escapeHtml(String(value))}</div>
      ${sub ? `<div class="s">${escapeHtml(sub)}</div>` : ''}
    </div>`;
  }

  /** 把样例路径渲染成可点击预览的小按钮列表（最多显示前 6 个，其余折叠为计数） */
  function healthSamples(items, labelOf) {
    if (!items || !items.length) return '';
    const shown = items.slice(0, 6);
    const rest = items.length - shown.length;
    return `<div class="health-samples">${shown.map((it) => {
      const rel = typeof it === 'string' ? it : it.rel;
      return `<button class="health-sample" type="button" data-health-preview="${escapeHtml(rel)}"
        title="${escapeHtml(rel)}">${escapeHtml(labelOf ? labelOf(it) : rel)}</button>`;
    }).join('')}${rest > 0 ? `<span class="muted">等共 ${items.length} 项</span>` : ''}</div>`;
  }

  /** 渲染健康体检报告 */
  function renderHealthReport() {
    const d = healthState.data;
    if (!d) {
      $('healthBody').innerHTML = '<div class="empty">暂无体检数据</div>';
      return;
    }
    const s = d.summary;
    const idxOk = s.unindexed === 0 && s.missing === 0;
    const dup = healthState.dup;

    let html = `<div class="maint-grid">
      ${healthCard('图片总数', `${s.images} 张`, `总容量 ${fmtSize(s.totalSize)}`)}
      ${healthCard('索引一致性', idxOk ? '正常' : '需处理', `磁盘 ${d.index.disk} · 索引 ${d.index.indexed} · 未收录 ${s.unindexed} · 缺失 ${s.missing}`)}
      ${healthCard('完全未标注', `${s.emptyMeta} 张`, `缺作者 ${d.meta.noAuthor} · 缺出处 ${d.meta.noSource} · 缺标签 ${d.meta.noTags}`)}
      ${healthCard(`大文件（≥${d.big.thresholdMB}MB）`, `${s.bigCount} 张`, `合计 ${fmtSize(s.bigSize)}`)}
      ${healthCard('回收站', `${s.trashFiles} 个文件`, `${fmtSize(s.trashSize)}${s.expiredTrash ? ` · 过期 ${s.expiredTrash} 个` : ''}`)}
      ${healthCard('缩略图缓存', fmtSize(d.thumbs.size), `${d.thumbs.files} 个文件`)}
    </div>`;

    // 1) 索引与磁盘一致性
    html += `<div class="health-section">
      <div class="health-head"><b>索引与磁盘一致性</b>
        <span class="tag ${idxOk ? 'ok' : 'warn'}">${idxOk ? '正常' : '需处理'}</span></div>`;
    if (!idxOk) {
      if (s.unindexed) {
        html += `<div class="health-row">
          <div class="health-text">磁盘上有 ${s.unindexed} 张图片尚未收录进索引（可能是外部放入或尚未扫描到）：</div>
          <button class="btn small" type="button" data-health-act="reindex">重建索引</button>
        </div>${healthSamples(d.index.unindexed.items, (it) => `${it.rel.split('/').pop()} · ${fmtSize(it.size)}`)}`;
      }
      if (s.missing) {
        html += `<div class="health-row">
          <div class="health-text">索引里有 ${s.missing} 条记录但磁盘文件已不存在（可能被外部删除或移动）：</div>
          <button class="btn small" type="button" data-health-act="reindex">重建索引</button>
        </div>${healthSamples(d.index.missing.items)}`;
      }
    } else {
      html += '<div class="health-row"><div class="health-text muted">磁盘文件与索引完全一致</div></div>';
    }
    html += '</div>';

    // 2) 标注完整度
    html += `<div class="health-section">
      <div class="health-head"><b>标注完整度</b></div>
      <div class="health-row">
        <div class="health-text">缺作者 <b>${d.meta.noAuthor}</b> · 缺出处 <b>${d.meta.noSource}</b> · 缺标签 <b>${d.meta.noTags}</b> ·
          缺描述 <b>${d.meta.noAlt}</b> · 完全未标注 <b>${d.meta.empty}</b></div>
        <span class="flex-sp"></span>
        ${d.meta.empty ? '<button class="btn small ghost" type="button" data-health-filter="untagged">只看未标注</button>' : ''}
      </div>${healthSamples(d.meta.samples || [])}</div>`;

    // 3) 重复与相似（按需触发全库扫描，结果复用既有查重缓存）
    html += `<div class="health-section">
      <div class="health-head"><b>重复与相似图片</b></div>
      <div class="health-row">
        <div class="health-text">${dup
          ? `已扫描 ${dup.scanned} 张 · 完全重复 <b>${dup.exactGroups.length}</b> 组 · 相似 <b>${dup.similarGroups.length}</b> 组`
          : '尚未扫描（首次可能需要几十秒，会建立裁切指纹）'}</div>
        <span class="flex-sp"></span>
        <button class="btn small" type="button" data-health-act="dup-scan" ${healthState.loading ? 'disabled' : ''}>${dup ? '重新扫描' : '开始扫描'}</button>
        ${dup && (dup.exactGroups.length || dup.similarGroups.length)
          ? '<button class="btn small ghost" type="button" data-health-act="dup-open">查看详细结果</button>' : ''}
      </div>
    </div>`;

    // 4) 大文件与可优化格式
    html += `<div class="health-section">
      <div class="health-head"><b>大文件与可优化格式</b></div>
      <div class="health-row">
        <div class="health-text">≥${d.big.thresholdMB}MB：<b>${d.big.count}</b> 张（${fmtSize(d.big.size)}）；
          JPG/PNG 等可转 WebP/AVIF：<b>${d.optimizable.count}</b> 张（${fmtSize(d.optimizable.size)}）</div>
        <span class="flex-sp"></span>
        <button class="btn small ghost" type="button" data-health-filter="sizeDesc">按体积排序查看</button>
      </div>
      ${healthSamples(d.big.items.slice(0, 8), (it) => `${it.rel.split('/').pop()} · ${fmtSize(it.size)}`)}
    </div>`;

    // 5) 回收站
    html += `<div class="health-section">
      <div class="health-head"><b>回收站</b></div>
      <div class="health-row">
        <div class="health-text">${d.trash.batches} 个批次 · ${d.trash.files} 个文件 · ${fmtSize(d.trash.size)}${d.trash.expiredFiles
          ? ` · 已过期 ${d.trash.expiredFiles} 个（保留 ${d.trash.retentionDays} 天，启动或清理时自动清除）`
          : `（保留 ${d.trash.retentionDays} 天）`}</div>
        <span class="flex-sp"></span>
        ${d.trash.files ? '<button class="btn small ghost" type="button" data-health-act="open-trash">打开回收站</button>' : ''}
      </div>
    </div>`;

    // 6) 缩略图缓存
    html += `<div class="health-section">
      <div class="health-head"><b>缩略图缓存</b></div>
      <div class="health-row">
        <div class="health-text">${d.thumbs.files} 个缓存文件 · ${fmtSize(d.thumbs.size)}</div>
        <span class="flex-sp"></span>
        <button class="btn small ghost" type="button" data-health-act="clean-thumbs">清理 30 天前缓存</button>
      </div>
    </div>`;

    // 7) Git 同步状态
    const g = d.git;
    if (g) {
      let gText;
      if (g.enabled === false) gText = '同步功能已在配置中关闭';
      else if (!g.ok) gText = `读取失败：${g.error || '未知错误'}`;
      else {
        gText = `待提交 ${g.count} 项 · 待推送 ${g.ahead} 个提交 · 落后远端 ${g.behind}` +
          `${g.lastCommit ? ` · 最近提交：${g.lastCommit}` : ''}`;
      }
      html += `<div class="health-section">
        <div class="health-head"><b>Git 同步状态</b>
          ${g.ok ? `<span class="tag ${g.count || g.ahead || g.behind ? 'warn' : 'ok'}">${g.count || g.ahead || g.behind ? '有待同步' : '已同步'}</span>` : ''}</div>
        <div class="health-row">
          <div class="health-text">${escapeHtml(gText)}</div>
          <span class="flex-sp"></span>
          ${g.enabled !== false && g.ok ? '<button class="btn small ghost" type="button" data-health-act="open-git">打开同步</button>' : ''}
        </div>
      </div>`;
    }

    $('healthBody').innerHTML = html;
  }

  /** 加载健康体检报告 */
  async function loadHealthReport() {
    healthState.loading = true;
    healthState.dup = null;
    $('healthMeta').textContent = '扫描中…';
    $('healthBody').innerHTML = `<div class="empty">
      <div class="skeleton" style="width:42px;height:42px;border-radius:50%"></div>
      <div>正在汇总本地数据…</div></div>`;
    try {
      const d = await api('/api/maintenance/health', { timeoutMs: 120000 });
      healthState.data = d;
      $('healthMeta').textContent = `${d.summary.images} 张 · ${fmtTime(d.generatedAt)}`;
      renderHealthReport();
    } catch (e) {
      $('healthMeta').textContent = '';
      $('healthBody').innerHTML = `<div class="empty">体检失败：${escapeHtml(e.message)}</div>`;
    } finally {
      healthState.loading = false;
    }
  }

  async function openHealthPanel() {
    if (!state.libAll.length) {
      try { await refreshLibrary(); } catch (e) { /* 加载失败也能体检，继续 */ }
    }
    openModal('healthPanel');
    await loadHealthReport();
  }

  if ($('btnHealth')) $('btnHealth').addEventListener('click', () => openHealthPanel());
  if ($('btnHealthRefresh')) $('btnHealthRefresh').addEventListener('click', () => loadHealthReport());

  if ($('healthBody')) {
    $('healthBody').addEventListener('click', async (e) => {
      // 样例文件名点击 → 灯箱预览
      const previewBtn = e.target.closest('[data-health-preview]');
      if (previewBtn) {
        openLightbox(previewBtn.dataset.healthPreview);
        return;
      }
      // 跳转到图片库并按对应条件筛选
      const filterBtn = e.target.closest('[data-health-filter]');
      if (filterBtn) {
        const kind = filterBtn.dataset.healthFilter;
        closeModal('healthPanel', true);
        switchView('library');
        if (kind === 'untagged') {
          state.metaFilter = 'untagged';
          state.month = '';
        } else if (kind === 'sizeDesc') {
          state.sort = 'sizeDesc';
        }
        updateFilterControls();
        applyFilters();
        window.scrollTo(0, 0);
        return;
      }
      const actBtn = e.target.closest('[data-health-act]');
      if (!actBtn) return;
      const act = actBtn.dataset.healthAct;

      if (act === 'reindex') {
        actBtn.disabled = true;
        try {
          const r = await api('/api/maintenance/reindex', { method: 'POST' });
          toast(`索引已重建：${r.images} 张`, 'ok');
          await refreshLibrary();
          await loadHealthReport();
        } catch (err) { toast(`重建失败：${err.message}`, 'err'); actBtn.disabled = false; }
      } else if (act === 'clean-thumbs') {
        const ok = await confirmDialog({
          title: '清理缩略图缓存',
          message: '删除超过 30 天的缩略图缓存？',
          detail: '只清理模块私有缓存目录，不会影响图库图片；再次预览时按需自动重建。',
          okText: '清理', danger: false
        });
        if (!ok) return;
        actBtn.disabled = true;
        try {
          const r = await api('/api/maintenance/clean-thumbs', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ days: 30 })
          });
          toast(`已清理 ${r.removed} 个过期缓存文件`, 'ok');
          await loadHealthReport();
        } catch (err) { toast(`清理失败：${err.message}`, 'err'); actBtn.disabled = false; }
      } else if (act === 'open-trash') {
        closeModal('healthPanel', true);
        if ($('btnTrash')) $('btnTrash').click();
      } else if (act === 'dup-scan') {
        healthState.loading = true;
        actBtn.disabled = true;
        actBtn.textContent = '扫描中…';
        try {
          const r = await api('/api/duplicates/scan', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deep: true }), timeoutMs: 10 * 60 * 1000
          });
          healthState.dup = r;
          healthState.loading = false;
          renderHealthReport();
          toast(`重复扫描完成：完全重复 ${r.exactGroups.length} 组 · 相似 ${r.similarGroups.length} 组`, 'ok');
          await refreshLibrary();
        } catch (err) {
          healthState.loading = false;
          toast(`扫描失败：${err.message}`, 'err');
          renderHealthReport();
        }
      } else if (act === 'dup-open') {
        closeModal('healthPanel', true);
        if ($('btnDupScan')) $('btnDupScan').click();
      } else if (act === 'open-git') {
        closeModal('healthPanel', true);
        if ($('btnGitSync')) $('btnGitSync').click();
      }
    });
  }

  /* ================================================================
   * 新增功能二：库内找相似
   * ----------------------------------------------------------------
   * 从一张图出发，调用 /api/similar 在全库比对（复用查重同一套指纹与判定），
   * 结果按「完全相同 / 相似图片」展示，支持阈值切换与一键复制链接。
   * ================================================================ */
  let similarState = { rel: '', threshold: 5, target: null, rows: [], cropThreshold: 5 };

  /** 阈值预设下拉：严格 / 标准 / 宽松 / 很宽松，当前值不在预设里时追加一项 */
  function similarThresholdOptions(sel) {
    const list = [[3, '严格（≤3）'], [5, '标准（≤5）'], [8, '宽松（≤8）'], [12, '很宽松（≤12）']];
    if (!list.some(([v]) => v === sel)) list.push([sel, `自定义（≤${sel}）`]);
    return list.sort((a, b) => a[0] - b[0])
      .map(([v, label]) => `<option value="${v}" ${v === sel ? 'selected' : ''}>${label}</option>`).join('');
  }

  /** 把后端返回的匹配方式翻译成中文标签 */
  function similarViaLabel(item) {
    if (item.match === 'exact' || item.via === 'md5') return '完全相同';
    if (item.via === 'dhash') return `感知相似 · 距离 ${item.distance}`;
    if (item.via === 'crop') return `局部裁切 · 距离 ${item.distance}`;
    if (item.via === 'text') return '同图异字 / 局部覆盖';
    if (item.via === 'ncc') return '裁切 / 缩放匹配';
    return '相似';
  }

  function renderSimilarPanel() {
    const t = similarState.target;
    if (!t) { $('similarBody').innerHTML = '<div class="empty">未获取到目标图片</div>'; return; }
    const rows = similarState.rows || [];
    $('similarMeta').textContent = `共 ${rows.length} 张结果`;
    $('btnSimilarCopy').disabled = rows.length === 0;

    // 目标图片信息 + 阈值选择
    const targetHtml = `<div class="sim-target">
      <img src="/api/thumb?p=${encodeURIComponent(t.rel)}&w=360&v=${Math.round(t.mtime || 0)}"
        alt="${escapeHtml(t.name)}" />
      <div class="sim-target-info">
        <div class="sim-target-name">${escapeHtml(t.rel)}</div>
        <div class="muted">${t.w && t.h ? `${t.w}×${t.h} · ` : ''}${escapeHtml(t.sizeText || '')}</div>
        <div class="sim-toolbar">
          <label>相似阈值
            <select id="similarThreshold" class="mini-select">${similarThresholdOptions(similarState.threshold)}</select>
          </label>
          <span class="muted">阈值越小越严格</span>
        </div>
      </div>
    </div>`;

    if (!rows.length) {
      $('similarBody').innerHTML = `${targetHtml}<div class="empty">没有找到与这张图相似的图片</div>`;
      bindSimilarEvents();
      return;
    }

    const groupHtml = (label, list, isExact) => list.length ? `<div class="dup-group">
      <div class="dup-group-title"><span class="tag">${escapeHtml(label)}</span> ${list.length} 张</div>
      <div class="dup-row">${list.map((it) => `
        <div class="dup-item" data-rel="${escapeHtml(it.rel)}">
          <img loading="lazy" src="/api/thumb?p=${encodeURIComponent(it.rel)}&w=264&v=${Math.round(it.mtime || 0)}"
            alt="${escapeHtml(it.name)}" tabindex="0" role="button" title="点击预览大图" />
          <div class="dup-item-actions"><span class="tag ${isExact ? 'ok' : 'dup'}">${escapeHtml(similarViaLabel(it))}</span></div>
          <div class="name" title="${escapeHtml(it.rel)}">${escapeHtml(it.name)}</div>
          <div class="muted">${it.w && it.h ? `${it.w}×${it.h} · ` : ''}${escapeHtml(it.sizeText || '')}</div>
        </div>`).join('')}</div></div>` : '';

    const exact = rows.filter((x) => x.match === 'exact');
    const similar = rows.filter((x) => x.match !== 'exact');
    $('similarBody').innerHTML = targetHtml +
      groupHtml('完全相同（字节级相同）', exact, true) +
      groupHtml('相似图片', similar, false);
    bindSimilarEvents();
  }

  /** 绑定相似面板内图片预览与阈值切换（每次重绘后重新绑定） */
  function bindSimilarEvents() {
    const body = $('similarBody');
    if (!body) return;
    body.querySelectorAll('.dup-item img').forEach((img) => {
      const item = img.closest('.dup-item');
      const rows = similarState.rows.map((r) => ({ ...r, category: r.category || categoryOfRel(r.rel) }));
      const open = () => openLightbox(item.dataset.rel, { rows });
      img.addEventListener('click', open);
      img.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
      });
    });
    const sel = $('similarThreshold');
    if (sel) {
      sel.addEventListener('change', () => {
        similarState.threshold = Number(sel.value) || 5;
        loadSimilar();
      });
    }
  }

  async function loadSimilar() {
    const { rel, threshold } = similarState;
    if (!rel) return;
    $('similarMeta').textContent = '比对中…';
    $('btnSimilarCopy').disabled = true;
    $('similarBody').innerHTML = `<div class="empty">
      <div class="skeleton" style="width:42px;height:42px;border-radius:50%"></div>
      <div>正在与全库指纹比对…</div></div>`;
    try {
      const r = await api('/api/similar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rel, threshold }),
        timeoutMs: 180000
      });
      similarState.target = r.target;
      similarState.rows = [...(r.exact || []), ...(r.similar || [])];
      similarState.cropThreshold = r.cropThreshold;
      renderSimilarPanel();
    } catch (e) {
      $('similarMeta').textContent = '';
      $('similarBody').innerHTML = `<div class="empty">查找失败：${escapeHtml(e.message)}</div>`;
    }
  }

  async function openSimilarPanel(rel, opts = {}) {
    if (!rel) return toast('请先选择图片', 'warn');
    const defaultThreshold = Number(state.cfg && state.cfg.dedup && state.cfg.dedup.hammingThreshold) || 5;
    similarState = { rel, threshold: defaultThreshold, target: null, rows: [], cropThreshold: 5 };
    // 从灯箱打开时盖在灯箱之上（灯箱 z-index 较高）
    $('similarPanel').style.zIndex = opts.fromLightbox ? '135' : '';
    openModal('similarPanel');
    await loadSimilar();
  }

  if ($('lbFindSimilar')) {
    $('lbFindSimilar').addEventListener('click', () => {
      const rel = state.lb.list[state.lb.pos];
      if (rel) openSimilarPanel(rel, { fromLightbox: true });
    });
  }
  window.addEventListener('lti:find-similar', (e) => {
    const rel = e.detail && e.detail.rel;
    if (rel) openSimilarPanel(rel);
  });
  if ($('btnSimilarCopy')) {
    $('btnSimilarCopy').addEventListener('click', async () => {
      const rels = similarState.rows.map((r) => r.rel);
      if (!rels.length) return;
      try {
        const { text } = await api('/api/links/export', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths: rels, linkType: state.linkType, format: 'txt' })
        });
        await copyText(text);
        toast(`已复制 ${rels.length} 条结果链接`, 'ok');
      } catch (e) { toast(e.message, 'err'); }
    });
  }

  /* ================================================================
   * 新增功能：批量以图搜源（SauceNAO）
   * ----------------------------------------------------------------
   * 后端串行限速检索并持久化结果到 manager/.local/reverse-search.json；
   * 前端轮询进度、展示候选，可单条写回或按阈值批量写回标注。
   * ================================================================ */
  let batchSource = { snapshot: null, polling: null, applied: new Set(), applying: false, lastListSig: '' };

  function batchSourcePaths(scope) {
    if (scope === 'selected') return [...state.selected];
    if (scope === 'untagged') return state.lib.filter((r) => !r.status || r.status === 'empty').map((r) => r.rel);
    return state.lib.map((r) => r.rel);
  }

  function refreshBatchSourceScopeLabels(resetDefault) {
    const sel = $('batchSourceScope');
    if (!sel) return;
    const selected = state.selected.size;
    const filtered = state.lib.length;
    const untagged = state.lib.filter((r) => !r.status || r.status === 'empty').length;
    const labels = {
      selected: `选中的图片（${selected}）`,
      filtered: `当前筛选结果（${filtered}）`,
      untagged: `当前筛选中的未标注图片（${untagged}）`
    };
    [...sel.options].forEach((o) => { o.textContent = labels[o.value] || o.textContent; });
    if (resetDefault) sel.value = selected ? 'selected' : 'filtered';
  }

  function stopBatchSourcePolling() {
    if (batchSource.polling) { clearInterval(batchSource.polling); batchSource.polling = null; }
  }

  function startBatchSourcePolling() {
    if (batchSource.polling) return;
    batchSource.polling = setInterval(async () => {
      try {
        const snap = await api('/api/provenance/batch/status');
        renderBatchSourceSnapshot(snap);
        if (!snap.running) stopBatchSourcePolling();
      } catch (e) {
        stopBatchSourcePolling();
      }
    }, 1000);
  }

  function batchSourceRowHtml(it, rowMap) {
    const row = rowMap.get(it.rel) || {};
    const v = row.mtime ? `&v=${Math.round(row.mtime)}` : '';
    const status = it.status;
    const results = Array.isArray(it.results) ? it.results : [];
    let tag = '';
    if (status === 'pending') tag = '<span class="batch-src-status">等待</span>';
    else if (status === 'running') tag = '<span class="batch-src-status run">检索中…</span>';
    else if (status === 'error') tag = `<span class="batch-src-status err" title="${escapeHtml(it.error || '')}">失败</span>`;
    else if (status === 'cached') {
      tag = it.best
        ? `<span class="batch-src-status ok">缓存命中 ${escapeHtml(Number(it.best.similarity || 0).toFixed(1))}%</span>`
        : '<span class="batch-src-status">缓存 · 无结果</span>';
    } else if (status === 'done') {
      tag = it.best
        ? `<span class="batch-src-status ok">命中 ${escapeHtml(Number(it.best.similarity || 0).toFixed(1))}%</span>`
        : '<span class="batch-src-status">无结果</span>';
    }
    let meta = '';
    let actions = '';
    if (results.length) {
      const best = results[0];
      const linkUrl = safeHttpUrl(best.sourceUrl);
      const options = results.map((r, i) =>
        `<option value="${i}">${escapeHtml(Number(r.similarity || 0).toFixed(1))}% · ${escapeHtml(r.creator || '未知作者')} · ${escapeHtml(r.sourceLabel || r.platform || '无来源')}</option>`
      ).join('');
      meta = `<div class="batch-src-meta">
        <span>${escapeHtml(best.creator || '未知作者')}</span>
        ${linkUrl ? `<a class="batch-src-link" href="${escapeHtml(linkUrl)}" target="_blank" rel="noopener">${escapeHtml(best.sourceLabel || linkUrl)}</a>` : ''}
        ${best.title ? `<span title="${escapeHtml(best.title)}">${escapeHtml(String(best.title).slice(0, 60))}</span>` : ''}
        ${best.characters ? `<span>${escapeHtml(String(best.characters).slice(0, 50))}</span>` : ''}
      </div>`;
      const isApplied = batchSource.applied.has(it.rel);
      actions = `<div class="batch-src-actions">
        <select class="mini-select" data-batch-result-select="${escapeHtml(it.rel)}" title="选择要写回的候选结果">${options}</select>
        <button class="btn small primary" type="button" data-batch-apply="${escapeHtml(it.rel)}" ${isApplied || batchSource.applying ? 'disabled' : ''}>${isApplied ? '已写回' : '写回'}</button>
      </div>`;
    } else if (status === 'error') {
      meta = `<div class="batch-src-meta"><span class="batch-src-status err">${escapeHtml(it.error || '检索失败')}</span></div>`;
    }
    return `<div class="batch-src-row" data-rel="${escapeHtml(it.rel)}">
      <img loading="lazy" src="/api/thumb?p=${encodeURIComponent(it.rel)}&w=120${v}" alt="" />
      <div class="batch-src-main">
        <div class="batch-src-name" title="${escapeHtml(it.rel)}">${escapeHtml(row.name || String(it.rel || '').split('/').pop() || it.rel)}</div>
        <div class="batch-src-meta">${tag}${meta ? meta.replace('<div class="batch-src-meta">', '').replace(/<\/div>$/, '') : ''}</div>
      </div>
      ${actions}
    </div>`;
  }

  function renderBatchSourceSnapshot(snap, forceList = false) {
    if (!snap) return;
    batchSource.snapshot = snap;
    const total = Number(snap.total) || 0;
    const done = Number(snap.done) || 0;
    const items = Array.isArray(snap.items) ? snap.items : [];
    $('batchSourceMeta').textContent = total
      ? `${done}/${total} · 命中 ${snap.matched || 0} · 无结果 ${snap.noResult || 0} · 失败 ${snap.failed || 0}${snap.cached ? ` · 缓存 ${snap.cached}` : ''}`
      : '';
    const prog = $('batchSourceProgress');
    if (total) {
      prog.hidden = false;
      $('batchSourceProgressFill').style.width = `${Math.round(done / total * 100)}%`;
      const bits = [snap.phase || ''];
      if (snap.current) bits.push(String(snap.current).split('/').pop());
      if (snap.stopRequested && snap.running) bits.push('停止中…');
      $('batchSourceProgressText').textContent = bits.filter(Boolean).join(' · ');
    } else {
      prog.hidden = true;
    }
    $('btnBatchSourceStart').disabled = !!snap.running || batchSource.applying;
    $('btnBatchSourceStop').hidden = !snap.running;
    $('btnBatchSourceStop').disabled = !!snap.stopRequested;
    const candidates = items.filter((it) => it.best && !batchSource.applied.has(it.rel)).length;
    $('btnBatchSourceApplyAll').hidden = !candidates || !!snap.running || batchSource.applying;
    $('btnBatchSourceApplyAll').textContent = `按阈值写回（${candidates} 张未写回）`;

    const sig = JSON.stringify([
      items.map((it) => [it.rel, it.status, it.best ? it.best.similarity : 0, it.error || '']),
      [...batchSource.applied],
      batchSource.applying
    ]);
    if (!forceList && sig === batchSource.lastListSig) return;
    batchSource.lastListSig = sig;
    const box = $('batchSourceList');
    if (!items.length) {
      box.innerHTML = '<div class="batch-src-empty">选择检索范围后点击「开始检索」。</div>';
      return;
    }
    const rowMap = new Map();
    for (const r of state.libAll) rowMap.set(r.rel, r);
    const prevScroll = box.scrollTop;
    const limit = 400;
    box.innerHTML = items.slice(0, limit).map((it) => batchSourceRowHtml(it, rowMap)).join('') +
      (items.length > limit ? `<div class="batch-src-more">仅显示前 ${limit} 项（共 ${items.length} 项），其余结果仍可批量写回</div>` : '');
    box.scrollTop = prevScroll;
  }

  /** 调服务端写回一组结果（[{rel, index}]），标记已写回并返回统计 */
  async function applyBatchSourceEntries(entries) {
    const r = await api('/api/provenance/batch/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: entries }),
      timeoutMs: 180000
    });
    const resList = r.items || [];
    const failed = [];
    entries.forEach((entry, i) => {
      const item = resList[i];
      if (item && item.ok) batchSource.applied.add(entry.rel);
      else failed.push({ rel: entry.rel, error: item && item.error ? item.error : '写回失败' });
    });
    return { updated: Number(r.updated) || 0, failed };
  }

  async function applyBatchSourceSingle(entries) {
    if (!entries.length || batchSource.applying) return;
    batchSource.applying = true;
    renderBatchSourceSnapshot(batchSource.snapshot, true);
    try {
      const { updated, failed } = await applyBatchSourceEntries(entries);
      if (failed.length) toast(`写回完成：更新 ${updated} 张，失败 ${failed.length} 张（${failed[0].error}）`, 'warn');
      else toast(updated ? `已写回标注 ${updated} 张` : '这些字段已存在，未产生修改', 'ok');
      await refreshLibrary().catch(() => {});
    } catch (e) {
      toast(`写回失败：${e.message}`, 'err');
    } finally {
      batchSource.applying = false;
      renderBatchSourceSnapshot(batchSource.snapshot, true);
    }
  }

  async function startBatchSource() {
    if (!$('batchSourceScope')) return;
    if (!state.libAll.length) await refreshLibrary().catch(() => {});
    const scope = $('batchSourceScope').value;
    const paths = batchSourcePaths(scope);
    if (!paths.length) return toast('所选范围内没有图片', 'warn');
    const delay = Number($('batchSourceDelay').value) || 7500;
    const skipCached = $('batchSourceSkipCached').checked;
    const minutes = Math.max(1, Math.ceil(paths.length * delay / 60000));
    const ok = await confirmDialog({
      title: '开始批量以图搜源',
      message: `将把 ${paths.length} 张图片上传到 SauceNAO 检索（外部服务）。`,
      detail: `匿名接口有频率限制，串行请求约每 ${(delay / 1000).toFixed(delay % 1000 ? 1 : 0)} 秒一张，预计至少 ${minutes} 分钟。可随时停止；已完成的结果会保存，下次自动跳过。`,
      okText: '开始检索',
      danger: false
    });
    if (!ok) return;
    $('btnBatchSourceStart').disabled = true;
    try {
      const r = await api('/api/provenance/batch/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths, skipCached, delay }),
        timeoutMs: 60000
      });
      batchSource.applied.clear();
      batchSource.lastListSig = '';
      renderBatchSourceSnapshot(r, true);
      if (r.running) startBatchSourcePolling();
      toast(r.pending ? `开始检索 ${r.total} 张（缓存 ${r.cached}，待检索 ${r.pending}）` : `全部命中缓存（${r.total} 张）`, 'ok');
    } catch (e) {
      $('btnBatchSourceStart').disabled = false;
      toast(e.message, 'err');
    }
  }

  async function stopBatchSource() {
    try {
      const r = await api('/api/provenance/batch/stop', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
      });
      renderBatchSourceSnapshot(r);
    } catch (e) { toast(e.message, 'err'); }
  }

  async function applyBatchSourceThreshold() {
    const snap = batchSource.snapshot;
    if (!snap) return;
    const min = Number($('batchSourceMin').value) || 85;
    const targets = (snap.items || []).filter((it) =>
      it.best && Number(it.best.similarity || 0) >= min && !batchSource.applied.has(it.rel));
    if (!targets.length) return toast(`没有相似度 ≥ ${min}% 且尚未写回的结果`, 'warn');
    const ok = await confirmDialog({
      title: '按阈值写回标注',
      message: `将把 ${targets.length} 张（相似度 ≥ ${min}%）的检索结果写回标注。`,
      detail: '只补充空白的作者 / 来源 / 平台 / 标题 / 描述，并在备注追加检索证据；已有内容不会被覆盖。',
      okText: '写回',
      danger: false
    });
    if (!ok) return;
    batchSource.applying = true;
    renderBatchSourceSnapshot(snap, true);
    let updated = 0;
    const failed = [];
    try {
      for (let i = 0; i < targets.length; i += 200) {
        const chunk = targets.slice(i, i + 200).map((it) => ({ rel: it.rel, index: 0 }));
        const part = await applyBatchSourceEntries(chunk);
        updated += part.updated;
        failed.push(...part.failed);
      }
      toast(`已写回 ${updated} 张标注${failed.length ? `，失败 ${failed.length} 张` : ''}`, failed.length ? 'warn' : 'ok');
    } catch (e) {
      toast(`写回失败：${e.message}`, 'err');
    } finally {
      batchSource.applying = false;
      await refreshLibrary().catch(() => {});
      renderBatchSourceSnapshot(batchSource.snapshot, true);
    }
  }

  async function openBatchSourcePanel() {
    refreshBatchSourceScopeLabels(true);
    $('batchSourceList').innerHTML = '<div class="batch-src-empty">读取任务状态…</div>';
    $('batchSourceProgress').hidden = true;
    $('batchSourceMeta').textContent = '';
    $('btnBatchSourceStop').hidden = true;
    $('btnBatchSourceStop').disabled = false;
    $('btnBatchSourceApplyAll').hidden = true;
    $('btnBatchSourceStart').disabled = false;
    batchSource.lastListSig = '';
    openModal('batchSourcePanel');
    try {
      const snap = await api('/api/provenance/batch/status');
      renderBatchSourceSnapshot(snap, true);
      if (snap.running) startBatchSourcePolling();
    } catch (e) {
      $('batchSourceList').innerHTML = `<div class="batch-src-empty">读取任务状态失败：${escapeHtml(e.message)}</div>`;
    }
  }

  if ($('btnBatchSource')) {
    $('btnBatchSource').addEventListener('click', () => {
      openBatchSourcePanel().catch((e) => toast(e.message, 'err'));
    });
  }
  if ($('btnBatchSourceStart')) $('btnBatchSourceStart').addEventListener('click', () => startBatchSource());
  if ($('btnBatchSourceStop')) $('btnBatchSourceStop').addEventListener('click', () => stopBatchSource());
  if ($('btnBatchSourceApplyAll')) $('btnBatchSourceApplyAll').addEventListener('click', () => applyBatchSourceThreshold());
  if ($('batchSourceList')) {
    $('batchSourceList').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-batch-apply]');
      if (!btn) return;
      const row = btn.closest('.batch-src-row');
      const sel = row && row.querySelector('[data-batch-result-select]');
      const index = sel ? Number(sel.value) || 0 : 0;
      applyBatchSourceSingle([{ rel: btn.dataset.batchApply, index }]);
    });
  }
  if (typeof onModalClose === 'function') {
    onModalClose('batchSourcePanel', () => stopBatchSourcePolling());
  }

  /* ================================================================
   * 新增功能：反查库内（拖入 / 粘贴 / URL 任意图片找库内重复与相似）
   * ----------------------------------------------------------------
   * 复用查重指纹与判定，由服务端 /api/similar/query 与 /api/similar/query-url 计算；
   * 图片只在本机处理（URL 由本机服务端下载），不发送到外部服务。
   * ================================================================ */
  let queryState = {
    threshold: 5, source: null, previewUrl: '', target: null,
    exact: [], similar: [], busy: false, error: ''
  };

  function queryResultRows() {
    return [...queryState.exact, ...queryState.similar].map((r) => ({
      ...r, category: r.category || categoryOfRel(r.rel)
    }));
  }

  function setQueryPreviewUrl(url) {
    if (queryState.previewUrl && queryState.previewUrl.startsWith('blob:')) {
      try { URL.revokeObjectURL(queryState.previewUrl); } catch (e) { /* 忽略 */ }
    }
    queryState.previewUrl = url || '';
  }

  function queryGroupHtml(label, list, isExact) {
    if (!list.length) return '';
    return `<div class="dup-group">
      <div class="dup-group-title"><span class="tag">${escapeHtml(label)}</span> ${list.length} 张</div>
      <div class="dup-row">${list.map((it) => `
        <div class="dup-item" data-rel="${escapeHtml(it.rel)}">
          <img loading="lazy" src="/api/thumb?p=${encodeURIComponent(it.rel)}&w=264&v=${Math.round(it.mtime || 0)}"
            alt="${escapeHtml(it.name || it.rel)}" tabindex="0" role="button" title="点击预览大图" />
          <div class="dup-item-actions"><span class="tag ${isExact ? 'ok' : 'dup'}">${escapeHtml(similarViaLabel(it))}</span></div>
          <div class="name" title="${escapeHtml(it.rel)}">${escapeHtml(it.name || it.rel)}</div>
          <div class="muted">${it.w && it.h ? `${it.w}×${it.h} · ` : ''}${escapeHtml(it.sizeText || '')}</div>
        </div>`).join('')}</div></div>`;
  }

  function bindQueryResultEvents() {
    const box = $('queryResult');
    if (!box) return;
    const rows = queryResultRows();
    box.querySelectorAll('.dup-item img').forEach((img) => {
      const item = img.closest('.dup-item');
      const open = () => openLightbox(item.dataset.rel, { rows });
      img.addEventListener('click', open);
      img.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
      });
    });
  }

  function renderQueryPanel() {
    const box = $('queryResult');
    if (!box) return;
    const t = queryState.target;
    const total = queryState.exact.length + queryState.similar.length;
    $('queryMeta').textContent = queryState.busy
      ? '反查中…'
      : queryState.error
        ? '反查失败'
        : (t ? `${total} 个结果（完全相同 ${queryState.exact.length} · 相似 ${queryState.similar.length}）` : '');
    $('btnQueryCopy').disabled = queryState.busy || total === 0;

    let html = '';
    if (t || queryState.busy) {
      const target = t || { name: queryState.source && (queryState.source.name || queryState.source.url) || '查询图片' };
      html += `<div class="sim-target">
        ${queryState.previewUrl ? `<img src="${escapeHtml(queryState.previewUrl)}" alt="${escapeHtml(target.name || '')}" />` : ''}
        <div class="sim-target-info">
          <div class="sim-target-name">${escapeHtml(target.name || '查询图片')}</div>
          <div class="muted">${target.w && target.h ? `${target.w}×${target.h} · ` : ''}${escapeHtml(target.sizeText || (target.size ? fmtSize(target.size) : ''))}${target.md5 ? ` · MD5 ${escapeHtml(String(target.md5).slice(0, 8))}…` : ''}</div>
          <div class="muted">${queryState.busy ? '正在计算指纹并与全库比对…' : '比对方式：MD5 完全重复 + 感知哈希 / 局部裁切 / 同图异字'}</div>
        </div>
      </div>`;
    }
    if (queryState.busy) {
      html += '<div class="query-busy"><div class="skeleton" style="width:38px;height:38px;border-radius:50%"></div><span>正在与全库指纹比对…</span></div>';
    } else if (queryState.error) {
      html += `<div class="query-error">反查失败：${escapeHtml(queryState.error)}</div>`;
    } else if (!t) {
      html += '<div class="empty">还没有选择查询图片。拖入图片、粘贴剪贴板图片、选择文件或输入图片 URL 开始反查。</div>';
    } else if (!total) {
      html += '<div class="empty">库内没有找到与这张图完全相同或相似的图片</div>';
    } else {
      html += queryGroupHtml('完全相同（字节级相同）', queryState.exact, true) +
        queryGroupHtml('相似图片', queryState.similar, false);
    }
    box.innerHTML = html;
    bindQueryResultEvents();
  }

  function applyQueryResponse(r) {
    queryState.busy = false;
    queryState.error = '';
    queryState.target = {
      ...(r.target || {}),
      sizeText: (r.target && r.target.sizeText) || ((r.target && r.target.size) ? fmtSize(r.target.size) : '')
    };
    queryState.exact = r.exact || [];
    queryState.similar = r.similar || [];
    renderQueryPanel();
  }

  async function runQueryByFile(file) {
    if (!file) return;
    const okType = (file.type || '').startsWith('image/') ||
      /\.(jpe?g|png|gif|webp|bmp|avif|heic|heif)$/i.test(file.name || '');
    if (!okType) return toast('请选择图片文件（jpg / png / gif / webp / avif 等）', 'warn');
    setQueryPreviewUrl(URL.createObjectURL(file));
    queryState.source = { kind: 'file', file, name: file.name || 'query-image' };
    queryState.busy = true;
    queryState.error = '';
    queryState.exact = [];
    queryState.similar = [];
    queryState.target = {
      name: file.name || 'query-image',
      size: file.size || 0,
      sizeText: file.size ? fmtSize(file.size) : ''
    };
    renderQueryPanel();
    try {
      const fd = new FormData();
      fd.append('file', file, file.name || 'query-image');
      fd.append('threshold', String(queryState.threshold));
      fd.append('name', file.name || 'query-image');
      const r = await api('/api/similar/query', { method: 'POST', body: fd, timeoutMs: 180000 });
      applyQueryResponse(r);
    } catch (e) {
      queryState.busy = false;
      queryState.error = e.message;
      renderQueryPanel();
    }
  }

  async function runQueryByUrl(raw) {
    const url = String(raw || '').trim();
    if (!url) return toast('请输入图片 URL', 'warn');
    let u;
    try { u = new URL(url); } catch (e) { return toast('URL 格式不正确', 'warn'); }
    if (!['http:', 'https:'].includes(u.protocol)) return toast('仅支持 http / https URL', 'warn');
    setQueryPreviewUrl(url);
    queryState.source = { kind: 'url', url, name: 'URL 图片' };
    queryState.busy = true;
    queryState.error = '';
    queryState.exact = [];
    queryState.similar = [];
    queryState.target = { name: 'URL 图片', size: 0, sizeText: '' };
    renderQueryPanel();
    try {
      const r = await api('/api/similar/query-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, threshold: queryState.threshold }),
        timeoutMs: 180000
      });
      applyQueryResponse(r);
    } catch (e) {
      queryState.busy = false;
      queryState.error = e.message;
      renderQueryPanel();
    }
  }

  function openQueryPanel() {
    setQueryPreviewUrl('');
    queryState = {
      threshold: Number(state.cfg && state.cfg.dedup && state.cfg.dedup.hammingThreshold) || 5,
      source: null, previewUrl: '', target: null, exact: [], similar: [], busy: false, error: ''
    };
    if ($('queryThreshold')) $('queryThreshold').innerHTML = similarThresholdOptions(queryState.threshold);
    if ($('queryUrlInput')) $('queryUrlInput').value = '';
    if ($('queryFileInput')) $('queryFileInput').value = '';
    $('queryMeta').textContent = '';
    $('btnQueryCopy').disabled = true;
    renderQueryPanel();
    openModal('queryPanel');
  }

  if ($('btnQueryLibrary')) {
    $('btnQueryLibrary').addEventListener('click', () => openQueryPanel());
  }
  if ($('queryDrop')) {
    const drop = $('queryDrop');
    drop.addEventListener('click', () => $('queryFileInput').click());
    drop.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('queryFileInput').click(); }
    });
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('dragover'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.classList.remove('dragover');
      const files = [...((e.dataTransfer && e.dataTransfer.files) || [])];
      const img = files.find((f) => (f.type || '').startsWith('image/') ||
        /\.(jpe?g|png|gif|webp|bmp|avif|heic|heif)$/i.test(f.name || ''));
      if (img) { runQueryByFile(img); return; }
      const text = [
        e.dataTransfer && e.dataTransfer.getData('text/uri-list'),
        e.dataTransfer && e.dataTransfer.getData('text/plain')
      ].filter(Boolean).join('\n');
      const url = text.split(/\r?\n/).map((x) => x.trim()).find((x) => /^https?:\/\//i.test(x));
      if (url) {
        if ($('queryUrlInput')) $('queryUrlInput').value = url;
        runQueryByUrl(url);
      } else {
        toast('没有识别到图片文件或图片 URL', 'warn');
      }
    });
  }
  if ($('btnQueryPick')) {
    $('btnQueryPick').addEventListener('click', (e) => { e.stopPropagation(); $('queryFileInput').click(); });
  }
  if ($('queryFileInput')) {
    $('queryFileInput').addEventListener('change', () => {
      const f = $('queryFileInput').files && $('queryFileInput').files[0];
      if (f) runQueryByFile(f);
      $('queryFileInput').value = '';
    });
  }
  if ($('btnQueryUrl')) {
    $('btnQueryUrl').addEventListener('click', () => runQueryByUrl($('queryUrlInput') && $('queryUrlInput').value));
  }
  if ($('queryUrlInput')) {
    $('queryUrlInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); runQueryByUrl($('queryUrlInput').value); }
    });
  }
  if ($('queryThreshold')) {
    $('queryThreshold').addEventListener('change', () => {
      queryState.threshold = Number($('queryThreshold').value) || 5;
      if (queryState.source && queryState.source.kind === 'file') runQueryByFile(queryState.source.file);
      else if (queryState.source && queryState.source.kind === 'url') runQueryByUrl(queryState.source.url);
      else renderQueryPanel();
    });
  }
  if ($('btnQueryCopy')) {
    $('btnQueryCopy').addEventListener('click', async () => {
      const rels = queryResultRows().map((r) => r.rel);
      if (!rels.length) return;
      try {
        const { text } = await api('/api/links/export', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths: rels, linkType: state.linkType, format: 'txt' })
        });
        await copyText(text);
        toast(`已复制 ${rels.length} 条结果链接`, 'ok');
      } catch (e) { toast(e.message, 'err'); }
    });
  }
  // 反查面板打开时：Ctrl+V 粘贴剪贴板图片或图片 URL 直接反查
  document.addEventListener('paste', (e) => {
    const panel = $('queryPanel');
    if (!panel || panel.hidden) return;
    if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
    const files = [...((e.clipboardData && e.clipboardData.files) || [])];
    const img = files.find((f) => (f.type || '').startsWith('image/') ||
      /\.(jpe?g|png|gif|webp|bmp|avif|heic|heif)$/i.test(f.name || ''));
    if (img) { e.preventDefault(); runQueryByFile(img); return; }
    const text = ((e.clipboardData && e.clipboardData.getData('text/plain')) || '').trim();
    if (/^https?:\/\/\S+$/i.test(text)) {
      e.preventDefault();
      if ($('queryUrlInput')) $('queryUrlInput').value = text;
      runQueryByUrl(text);
    }
  });
  if (typeof onModalClose === 'function') {
    onModalClose('queryPanel', () => setQueryPreviewUrl(''));
  }

  /* ================================================================
   * 新增功能三：图片原位替换（保持链接不变，旧图可回滚）
   * ================================================================ */
  let replaceState = { rel: '', fromLightbox: false, busy: false, history: [] };

  /** 渲染替换面板中的当前图片信息 */
  function renderReplaceCurrent() {
    const rel = replaceState.rel;
    const row = state.libAll.find((r) => r.rel === rel) || { rel, name: rel.split('/').pop() };
    const v = row.mtime ? `&v=${Math.round(row.mtime)}` : '';
    $('replaceCurrent').innerHTML = `
      <img class="replace-thumb" src="/api/thumb?p=${encodeURIComponent(rel)}&w=360${v}" alt="${escapeHtml(row.name || rel)}" />
      <div class="replace-info">
        <div class="replace-name">${escapeHtml(rel)}</div>
        <div class="muted">${row.w && row.h ? `${row.w}×${row.h} · ` : ''}${row.size ? fmtSize(row.size) : ''}${row.format ? ` · ${escapeHtml(String(row.format).toUpperCase())}` : ''}</div>
        <div class="muted">替换后路径、编号、链接完全不变；外站如启用了 CDN 缓存，需等待缓存刷新。</div>
      </div>`;
  }

  /** 渲染替换历史列表（含回滚按钮） */
  function renderReplaceHistory() {
    const box = $('replaceHistory');
    const items = replaceState.history || [];
    if (!items.length) {
      box.innerHTML = '<div class="muted">这张图还没有替换记录。替换后旧版本会保存在这里，可随时回滚。</div>';
      return;
    }
    box.innerHTML = items.map((it) => {
      const dims = it.oldW && it.oldH && it.newW && it.newH
        ? `${it.oldW}×${it.oldH} → ${it.newW}×${it.newH}` : '';
      const label = it.action === 'rollback' ? '回滚' : '替换';
      return `<div class="replace-hist-row">
        <div class="replace-hist-main">
          <div><b>${label}</b> · ${escapeHtml(fmtTime(it.at))}${it.restoredFrom ? ' · 由回滚产生' : ''}</div>
          <div class="muted">${escapeHtml(fmtSize(it.oldSize))} → ${escapeHtml(fmtSize(it.newSize))}${dims ? ` · ${escapeHtml(dims)}` : ''}</div>
        </div>
        <button class="btn small ghost" type="button" data-replace-rollback="${escapeHtml(it.id)}">回滚到此版本</button>
      </div>`;
    }).join('');
  }

  async function loadReplaceHistory() {
    const box = $('replaceHistory');
    box.innerHTML = '<div class="muted">读取历史…</div>';
    try {
      const r = await api('/api/replace/history?rel=' + encodeURIComponent(replaceState.rel));
      replaceState.history = r.items || [];
      renderReplaceHistory();
    } catch (e) {
      box.innerHTML = `<div class="muted">读取失败：${escapeHtml(e.message)}</div>`;
    }
  }

  /** 替换 / 回滚成功后同步灯箱与图库缓存中的行信息（mtime 决定缩略图缓存键） */
  function syncAfterImageChange() {
    const map = state.lb && state.lb.rows;
    if (map) {
      for (const key of [...map.keys()]) {
        const fresh = state.libAll.find((r) => r.rel === key);
        if (fresh) map.set(key, { ...map.get(key), ...fresh });
      }
    }
    if (!$('lightbox').hidden) renderLightbox();
  }

  async function openReplacePanel(rel, opts = {}) {
    if (!rel) return toast('请先选择图片', 'warn');
    replaceState = { rel, fromLightbox: !!opts.fromLightbox, busy: false, history: [] };
    $('replaceMeta').textContent = rel.split('/').pop();
    $('replaceFile').value = '';
    $('replaceMsg').hidden = true;
    $('replaceMsg').className = 'form-msg';
    $('replaceMsg').textContent = '';
    $('replaceHint').textContent = '';
    $('btnReplaceConfirm').disabled = true;
    $('btnReplaceConfirm').textContent = '开始替换';
    renderReplaceCurrent();
    $('replacePanel').style.zIndex = opts.fromLightbox ? '135' : '';
    openModal('replacePanel');
    await loadReplaceHistory();
  }

  if ($('replaceFile')) {
    $('replaceFile').addEventListener('change', () => {
      const file = $('replaceFile').files && $('replaceFile').files[0];
      $('btnReplaceConfirm').disabled = !file || replaceState.busy;
      $('replaceHint').textContent = file ? `已选择：${file.name}（${fmtSize(file.size)}）` : '';
    });
  }

  if ($('btnReplaceConfirm')) {
    $('btnReplaceConfirm').addEventListener('click', async () => {
      const file = $('replaceFile').files && $('replaceFile').files[0];
      if (!file) return;
      const rel = replaceState.rel;
      const ok = await confirmDialog({
        title: '替换图片',
        message: `用「${file.name}」替换 ${rel}？`,
        detail: '路径、编号与已发出的链接保持不变；旧图会备份到替换历史，可随时回滚。',
        okText: '开始替换', danger: false
      });
      if (!ok) return;
      replaceState.busy = true;
      const btn = $('btnReplaceConfirm');
      btn.disabled = true;
      btn.textContent = '替换中…';
      $('replaceMsg').hidden = true;
      try {
        // FormData 交给浏览器自动设置 multipart 边界，不手动指定 Content-Type
        const fd = new FormData();
        fd.append('rel', rel);
        fd.append('file', file);
        const r = await api('/api/replace', { method: 'POST', body: fd, timeoutMs: 180000 });
        toast(`已替换：${r.name}（${fmtSize(r.oldSize)} → ${fmtSize(r.newSize)}）${r.notice ? ' · ' + r.notice : ''}`, 'ok');
        $('replaceFile').value = '';
        $('replaceHint').textContent = '';
        await refreshLibrary();
        refreshGitStatus();
        syncAfterImageChange();
        if ($('replacePanel') && !$('replacePanel').hidden) {
          renderReplaceCurrent();
          await loadReplaceHistory();
        }
      } catch (e) {
        $('replaceMsg').hidden = false;
        $('replaceMsg').className = 'form-msg err';
        $('replaceMsg').textContent = `替换失败：${e.message}`;
        toast(`替换失败：${e.message}`, 'err');
      } finally {
        replaceState.busy = false;
        btn.textContent = '开始替换';
        const hasFile = $('replaceFile').files && $('replaceFile').files[0];
        btn.disabled = !hasFile;
      }
    });
  }

  if ($('replaceHistory')) {
    $('replaceHistory').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-replace-rollback]');
      if (!btn) return;
      const id = btn.dataset.replaceRollback;
      const ok = await confirmDialog({
        title: '回滚替换',
        message: '把这张图回滚到该历史版本？',
        detail: '当前图片会存入替换历史（之后仍可再切回来），路径与链接保持不变。',
        okText: '回滚', danger: false
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        const r = await api('/api/replace/rollback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rel: replaceState.rel, id }),
          timeoutMs: 180000
        });
        toast(`已回滚：${r.name}（${fmtSize(r.oldSize)} → ${fmtSize(r.newSize)}）`, 'ok');
        await refreshLibrary();
        refreshGitStatus();
        syncAfterImageChange();
        renderReplaceCurrent();
        await loadReplaceHistory();
      } catch (err) {
        toast(`回滚失败：${err.message}`, 'err');
        btn.disabled = false;
      }
    });
  }

  if ($('lbReplace')) {
    $('lbReplace').addEventListener('click', () => {
      const rel = state.lb.list[state.lb.pos];
      if (rel) openReplacePanel(rel, { fromLightbox: true });
    });
  }
  window.addEventListener('lti:replace-image', (e) => {
    const rel = e.detail && e.detail.rel;
    if (rel) openReplacePanel(rel);
  });
  setModalGuard('replacePanel',
    () => replaceState.busy,
    '图片正在替换，关闭面板会丢失进度。',
    '替换请求可能仍在后台执行；建议等待完成。');

  /* ================================================================
   * 新增功能四：搜索历史与语法提示
   * ----------------------------------------------------------------
   * 搜索语法解析在 app.js 的 rowMatchesFilters（多条件 AND、引号、- 排除）；
   * 这里负责：最近搜索持久化到 localStorage、聚焦搜索框展示历史与语法速查、
   * 点击历史快速应用（同时写入 URL，刷新后可恢复）。
   * ================================================================ */
  const SEARCH_HISTORY_KEY = 'lti.searchHistory';
  const SEARCH_HISTORY_MAX = 12;

  function loadSearchHistory() {
    try {
      const arr = JSON.parse(localStorage.getItem(SEARCH_HISTORY_KEY) || '[]');
      return Array.isArray(arr)
        ? arr.filter((x) => typeof x === 'string' && x.trim()).slice(0, SEARCH_HISTORY_MAX)
        : [];
    } catch (e) { return []; }
  }

  function saveSearchHistory(list) {
    try {
      localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify((list || []).slice(0, SEARCH_HISTORY_MAX)));
    } catch (e) { /* localStorage 不可用时仅失去历史记录，不影响搜索 */ }
  }

  function rememberSearch(keyword) {
    const kw = String(keyword || '').trim().slice(0, 200);
    if (!kw) return;
    const list = loadSearchHistory().filter((x) => x !== kw);
    list.unshift(kw);
    saveSearchHistory(list);
    const box = $('searchHistory');
    if (box && !box.hidden) renderSearchHistory(true);
  }

  /** 应用一段搜索词（统计面板点击、历史点击共用）：同步输入框、过滤、URL 与历史 */
  function applySearchKeyword(keyword, opts = {}) {
    const kw = String(keyword || '').trim().slice(0, 200);
    state.keyword = kw;
    if ($('searchBox')) $('searchBox').value = kw;
    applyFilters();
    window.scrollTo(0, 0);
    if (opts.remember !== false) rememberSearch(kw);
  }

  /** 渲染搜索框下拉：最近搜索（按当前输入过滤）+ 语法速查 */
  function renderSearchHistory(show) {
    const box = $('searchHistory');
    const input = $('searchBox');
    if (!box || !input) return;
    if (!show) { box.hidden = true; return; }
    const history = loadSearchHistory();
    const current = input.value.trim();
    const q = current.toLowerCase();
    const filtered = history.filter((kw) => kw !== current && (!q || kw.toLowerCase().includes(q)));

    const histHtml = filtered.length
      ? `<div class="search-hist-head"><span>最近搜索</span>
          <button class="search-hist-clear" type="button" data-search-clear>清空历史</button></div>
        <div class="search-hist-list">${filtered.slice(0, 8).map((kw) =>
          `<button class="search-hist-item" type="button" data-search-kw="${escapeHtml(kw)}" title="${escapeHtml(kw)}">${escapeHtml(kw)}</button>`).join('')}</div>`
      : '';
    const syntaxHtml = `<div class="search-syntax">
      <div class="search-syntax-title">搜索语法（多个条件用空格分隔，同时满足；条件前加 - 表示排除）</div>
      <div class="search-syntax-grid">
        <code>tag:标签</code><code>author:作者</code><code>platform:平台</code><code>source:域名/来源</code>
        <code>dir:目录前缀</code><code>title:标题</code><code>name:文件名</code><code>theme:表情包主题</code>
        <code>size:&gt;5mb</code><code>w:&gt;=1920</code><code>h:&gt;=1080</code>
        <code>ratio:16:9</code><code>ratio:&gt;1.5</code><code>color:蓝色</code><code>color:#66ccff</code>
        <code>month:2026-12</code><code>year:2026</code><code>fmt:png</code><code>is:untagged</code>
        <code>is:no-author</code><code>is:no-description</code><code>-tag:排除词</code><code>"带空格 关键词"</code>
      </div>
    </div>`;
    box.innerHTML = histHtml + syntaxHtml;
    box.hidden = false;
  }

  const searchBoxEl = $('searchBox');
  const searchHistoryEl = $('searchHistory');
  if (searchBoxEl && searchHistoryEl) {
    // mousedown 阻止默认：点在历史项上不让输入框失焦，避免下拉先被 blur 隐藏导致点不到
    searchHistoryEl.addEventListener('mousedown', (e) => e.preventDefault());
    searchHistoryEl.addEventListener('click', (e) => {
      const kwBtn = e.target.closest('[data-search-kw]');
      if (kwBtn) {
        applySearchKeyword(kwBtn.dataset.searchKw, { remember: true });
        renderSearchHistory(false);
        return;
      }
      if (e.target.closest('[data-search-clear]')) {
        saveSearchHistory([]);
        renderSearchHistory(true);
      }
    });
    searchBoxEl.addEventListener('focus', () => renderSearchHistory(true));
    searchBoxEl.addEventListener('input', () => {
      if (document.activeElement === searchBoxEl) renderSearchHistory(true);
    });
    searchBoxEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        rememberSearch(searchBoxEl.value.trim());
        renderSearchHistory(false);
      } else if (e.key === 'Escape') {
        // 仅收起下拉并退出输入框，阻止冒泡以免触发全局 Esc（关灯箱/清选区等）
        e.stopPropagation();
        renderSearchHistory(false);
        searchBoxEl.blur();
      }
    });
    searchBoxEl.addEventListener('change', () => {
      const v = searchBoxEl.value.trim();
      if (v) rememberSearch(v);
    });
    document.addEventListener('mousedown', (e) => {
      if (!e.target.closest('.toolbar-search')) renderSearchHistory(false);
    });
  }

  /* ================================================================
   * 新增功能五：作者 / 平台 / 来源统计与筛选
   * ----------------------------------------------------------------
   * 直接基于已加载的 state.libAll（含每张图的作者/平台/来源/标签/状态）在本地统计，
   * 不新增后端接口；点击任意条目会把对应条件写入搜索框（author:"…" 等），
   * 由搜索语法统一完成筛选，用户还能在搜索框里继续叠加其他条件。
   * ================================================================ */
  let metaStatsFilter = '';

  /** 来源分组：优先提取域名（复用 app.js 的 sourceHostOf），识别不了就用来源原文 */
  function metaSourceGroupOf(row) {
    const host = sourceHostOf(row);
    if (host) return host;
    return String(row.source || row.sourceUrl || '').trim();
  }

  /** 汇总统计：总览 + 作者/平台/来源分组（均按数量降序） */
  function computeMetaStats(rows) {
    const authors = new Map();
    const platforms = new Map();
    const sources = new Map();
    let tagged = 0, partial = 0, untagged = 0;
    let noAuthor = 0, noPlatform = 0, noSource = 0, noTags = 0;

    for (const r of rows) {
      const author = String(r.author || '').trim();
      const platform = String(r.platform || '').trim();
      const source = metaSourceGroupOf(r);
      if (author) authors.set(author, (authors.get(author) || 0) + 1); else noAuthor += 1;
      if (platform) platforms.set(platform, (platforms.get(platform) || 0) + 1); else noPlatform += 1;
      if (source) sources.set(source, (sources.get(source) || 0) + 1); else noSource += 1;
      const tags = Array.isArray(state.tags[r.rel]) ? state.tags[r.rel] : (Array.isArray(r.tags) ? r.tags : []);
      if (!tags.length) noTags += 1;
      const st = r.status || 'empty';
      if (st === 'tagged') tagged += 1;
      else if (st === 'partial') partial += 1;
      else untagged += 1;
    }
    const sortMap = (map) => [...map.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    return {
      total: rows.length,
      tagged, partial, untagged,
      noAuthor, noPlatform, noSource, noTags,
      authors: sortMap(authors),
      platforms: sortMap(platforms),
      sources: sortMap(sources)
    };
  }

  function renderMetaStats() {
    const rows = state.libAll || [];
    const st = computeMetaStats(rows);
    $('metaStatsMeta').textContent =
      `${st.total} 张 · ${st.authors.length} 位作者 · ${st.platforms.length} 个平台 · ${st.sources.length} 个来源`;
    $('metaStatsCards').innerHTML = [
      { k: '图片总数', v: `${st.total} 张`, s: `已标注 ${st.tagged} · 部分 ${st.partial} · 未标注 ${st.untagged}` },
      { k: '作者', v: `${st.authors.length} 位`, s: `缺作者 ${st.noAuthor} 张` },
      { k: '平台', v: `${st.platforms.length} 个`, s: `缺平台 ${st.noPlatform} 张` },
      { k: '来源', v: `${st.sources.length} 个`, s: `缺来源 ${st.noSource} 张 · 缺标签 ${st.noTags} 张` }
    ].map((c) => `<div class="maint-card">
      <div class="k">${escapeHtml(c.k)}</div>
      <div class="v">${escapeHtml(c.v)}</div>
      <div class="s">${escapeHtml(c.s)}</div>
    </div>`).join('');

    const kw = metaStatsFilter.trim().toLowerCase();
    const section = (title, list, kind) => {
      const filtered = kw ? list.filter((x) => x.name.toLowerCase().includes(kw)) : list;
      const max = Math.max(1, ...list.map((x) => x.count));
      return `<div class="meta-stat-section">
        <div class="meta-stat-title"><b>${escapeHtml(title)}</b>
          <span class="muted">${filtered.length}/${list.length}</span></div>
        <div class="meta-stat-list">${filtered.length
          ? filtered.slice(0, 300).map((x) => `
            <button class="meta-stat-row" type="button" data-stat-kind="${kind}"
              data-stat-name="${escapeHtml(x.name)}" title="按「${escapeHtml(x.name)}」筛选图片">
              <span class="meta-stat-name">${escapeHtml(x.name)}</span>
              <span class="meta-stat-bar"><i style="width:${Math.max(4, Math.round(x.count / max * 100))}%"></i></span>
              <span class="meta-stat-count">${x.count}</span>
            </button>`).join('')
          : '<div class="meta-stat-empty">没有匹配的条目</div>'}</div>
      </div>`;
    };
    $('metaStatsGrid').innerHTML =
      section('作者', st.authors, 'author') +
      section('平台', st.platforms, 'platform') +
      section('来源（域名 / 说明）', st.sources, 'source');
  }

  async function openMetaStatsPanel() {
    if (!state.libAll.length) {
      try { await refreshLibrary(); } catch (e) { return toast(`读取图片列表失败：${e.message}`, 'err'); }
    }
    metaStatsFilter = '';
    if ($('metaStatsSearch')) $('metaStatsSearch').value = '';
    renderMetaStats();
    openModal('metaStatsPanel');
  }

  if ($('btnMetaStats')) $('btnMetaStats').addEventListener('click', () => openMetaStatsPanel());
  if ($('metaStatsSearch')) {
    $('metaStatsSearch').addEventListener('input', () => {
      metaStatsFilter = $('metaStatsSearch').value || '';
      renderMetaStats();
    });
  }
  if ($('metaStatsGrid')) {
    $('metaStatsGrid').addEventListener('click', (e) => {
      const row = e.target.closest('.meta-stat-row');
      if (!row) return;
      const kind = row.dataset.statKind;
      const name = row.dataset.statName || '';
      if (!name) return;
      // 转义引号后写入搜索语法：author:"名字" / platform:"平台" / source:"域名或来源"
      const safe = name.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      closeModal('metaStatsPanel', true);
      switchView('library');
      applySearchKeyword(`${kind}:"${safe}"`);
    });
  }

})();
