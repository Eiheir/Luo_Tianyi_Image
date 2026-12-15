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

  const VIEW_KEY = 'lti.attribution.view';
  const SORT_KEY = 'lti.attribution.sort';
  const META_FIELDS = ['author', 'authorUrl', 'source', 'sourceUrl', 'platform', 'license', 'title', 'description', 'note', 'originalName', 'updatedAt', 'lastPath', 'tagged', 'status'];
  const IDENTITY_FIELDS = ['author', 'authorUrl', 'platform'];
  const FIELD_LABELS = { author: '作者', authorUrl: '作者主页', platform: '平台', source: '来源 / 出处' };
  const SORT_OPTIONS = ['relAsc', 'status', 'mtimeDesc', 'metaDesc', 'sizeDesc', 'authorAsc'];
  const STATUS_RANK = { empty: 0, partial: 1, tagged: 2 };
  /** 默认浏览顺序：横图 → 竖图 → 方形 → 临时 → 表情包（表情包置底） */
  const CATEGORY_RANK = { heng: 0, shu: 1, avatar: 2, temporary: 3, emoticon: 4 };
  const AUTHOR_FACET_LIMIT = 10;
  const PLATFORM_FACET_LIMIT = 10;
  /** 画师 / 平台为空的聚合项，在筛选条和 URL 里用这个固定值表示 */
  const FACET_NONE = '__none__';
  const $ = (id) => document.getElementById(id);

  const state = {
    rows: [],
    filtered: [],
    page: 1,
    pageSize: 60,
    selected: new Set(),
    currentRel: '',
    loading: false,
    authorIndex: null,
    sourceIndex: null,
    assist: null,
    batchAssist: null,
    // 浏览状态：视图 / 排序 / 画师与平台筛选（会写进 URL，刷新和收藏都能还原）
    view: 'table',
    sort: 'relAsc',
    author: '',
    platform: '',
    authorsExpanded: false,
    authorBase: [],
    platformBase: [],
    lightboxRel: '',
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

  /**
   * 外链地址白名单校验：只放行 http/https。
   * 作者主页、来源链接都来自本地手工填写或外部抓取，若夹带 javascript: 协议，
   * 直接写进 href 会在点击时执行脚本；校验失败返回空串，由调用方降级为纯文本。
   */
  function safeHttpUrl(u) {
    const s = String(u || '').trim();
    if (!s) return '';
    try {
      const parsed = new URL(s, location.href);
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? s : '';
    } catch (e) { return ''; }
  }

  /** 请求超时：与服务端交互卡住时不让界面无限等待（与主页面 api() 的 5 分钟上限对齐） */
  const ATTR_API_TIMEOUT_MS = 5 * 60 * 1000;

  // 说明：本工具只在本机自用，已移除访问令牌鉴权，请求不带任何凭据
  async function api(url, options = {}) {
    const opts = { ...options };
    if (!opts.signal && typeof AbortSignal.timeout === 'function') {
      opts.signal = AbortSignal.timeout(ATTR_API_TIMEOUT_MS);
    }
    let res;
    try {
      res = await fetch(url, opts);
    } catch (e) {
      if (e.name === 'TimeoutError' || e.name === 'AbortError') throw new Error('请求超时，请稍后重试');
      throw e;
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

  /**
   * 轻量确认 / 输入弹窗（替代原生 confirm / prompt）。
   * 标注页是独立页面，没有主页面的 confirmDialog，这里用原生 <dialog> 写一份最小实现：
   * 自带遮罩、焦点管理和 Esc 关闭，行为与主页面保持一致。
   * @param {object} opts title / message / input({type,label,placeholder,value,maxLength}) / okText / danger
   * @returns {Promise<{ok: boolean, value: string}>} 取消时 ok=false
   */
  function dialogAsk(opts = {}) {
    const { title = '', message = '', input = null, okText = '确定', danger = false } = opts;
    return new Promise((resolve) => {
      const dlg = document.createElement('dialog');
      dlg.className = 'ask-dialog';
      const head = document.createElement('div');
      head.className = 'ask-head';
      head.textContent = title;
      dlg.appendChild(head);

      const body = document.createElement('div');
      body.className = 'ask-body';
      if (message) {
        const p = document.createElement('p');
        p.textContent = message; // 多行文本用 white-space: pre-wrap 显示换行，不用 innerHTML
        body.appendChild(p);
      }
      let field = null;
      if (input) {
        const wrap = document.createElement('label');
        wrap.className = 'ask-field';
        if (input.label) {
          const lab = document.createElement('span');
          lab.textContent = input.label;
          wrap.appendChild(lab);
        }
        field = document.createElement('input');
        field.type = input.type || 'text';
        field.value = input.value || '';
        field.placeholder = input.placeholder || '';
        field.maxLength = input.maxLength || 300;
        field.autocomplete = 'off';
        wrap.appendChild(field);
        body.appendChild(wrap);
      }
      dlg.appendChild(body);

      const foot = document.createElement('div');
      foot.className = 'ask-foot';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'btn ghost';
      cancel.textContent = '取消';
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = `btn ${danger ? 'danger' : 'primary'}`;
      okBtn.textContent = okText;
      foot.appendChild(cancel);
      foot.appendChild(okBtn);
      dlg.appendChild(foot);
      document.body.appendChild(dlg);

      let done = false;
      const close = (ok) => {
        if (done) return;
        done = true;
        const value = ok && field ? field.value : '';
        if (dlg.open) dlg.close();
        dlg.remove();
        resolve({ ok, value });
      };
      cancel.addEventListener('click', () => close(false));
      okBtn.addEventListener('click', () => close(true));
      // Esc：原生 dialog 会触发 cancel 事件并自行关闭，这里接管成统一出口，保证 Promise 一定落地
      dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(false); });
      if (field) {
        field.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); close(true); }
        });
      }
      dlg.showModal();
      if (field) setTimeout(() => { field.focus(); field.select(); }, 0);
      else okBtn.focus();
    });
  }

  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
  }

  function thumbUrl(rel, width = 160) {
    return `/api/thumb?p=${encodeURIComponent(rel)}&w=${width}`;
  }

  function rawUrl(rel) {
    return `/api/raw?p=${encodeURIComponent(rel)}`;
  }

  function cleanText(v) {
    return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  }

  function authorName(row) {
    return cleanText(row && row.author);
  }

  function platformName(row) {
    return cleanText(row && row.platform);
  }

  /* ---------------- 浏览偏好 / URL 状态 ---------------- */

  function readStored(key) {
    try { return localStorage.getItem(key) || ''; } catch (e) { return ''; }
  }

  function storePref(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* 忽略 */ }
  }

  /** 只接受 select 里存在的值，避免非法参数把筛选变成“什么都不匹配” */
  function setSelectValue(select, value) {
    if (!value) return;
    const ok = Array.from(select.options).some((opt) => opt.value === value);
    if (ok) select.value = value;
  }

  function readHashParams() {
    const out = {};
    const raw = String(window.location.hash || '').replace(/^#/, '');
    if (!raw) return out;
    for (const [key, value] of new URLSearchParams(raw)) out[key] = value;
    return out;
  }

  let hashTimer = 0;
  /** 把当前浏览状态写回地址栏（replaceState，不制造历史记录），刷新/收藏可还原 */
  function syncHash() {
    clearTimeout(hashTimer);
    hashTimer = setTimeout(() => {
      const params = new URLSearchParams();
      const q = $('search').value.trim();
      if (q) params.set('q', q);
      if ($('statusFilter').value !== 'all') params.set('status', $('statusFilter').value);
      if ($('categoryFilter').value !== 'all') params.set('category', $('categoryFilter').value);
      if ($('onlyNoDescription').checked) params.set('nodec', '1');
      if (state.author) params.set('author', state.author);
      if (state.platform) params.set('platform', state.platform);
      if (state.sort !== 'relAsc') params.set('sort', state.sort);
      if (state.view !== 'table') params.set('view', state.view);
      if (state.pageSize !== 60) params.set('size', String(state.pageSize));
      if (state.page > 1) params.set('page', String(state.page));
      const hash = params.toString();
      const base = window.location.href.split('#')[0];
      try { window.history.replaceState(null, '', hash ? `${base}#${hash}` : base); } catch (e) { /* 忽略 */ }
    }, 180);
  }

  /** 首屏还原：URL 优先，其次本机记住的视图 / 排序 */
  function restorePrefs() {
    const hash = readHashParams();
    const storedView = readStored(VIEW_KEY);
    state.view = (hash.view || storedView) === 'gallery' ? 'gallery' : 'table';
    if (!hash.view && !storedView && window.innerWidth < 760) state.view = 'gallery';

    const storedSort = readStored(SORT_KEY);
    const sort = hash.sort || storedSort;
    if (SORT_OPTIONS.includes(sort)) state.sort = sort;

    if (hash.q) $('search').value = hash.q;
    if (hash.nodec === '1') $('onlyNoDescription').checked = true;
    setSelectValue($('statusFilter'), hash.status);
    setSelectValue($('categoryFilter'), hash.category);
    setSelectValue($('sortSel'), state.sort);
    setSelectValue($('pageSize'), hash.size);
    state.pageSize = Number($('pageSize').value) || 60;
    state.author = cleanText(hash.author);
    state.platform = cleanText(hash.platform);
    const page = Number(hash.page);
    if (page > 1) state.page = Math.floor(page);

    for (const btn of document.querySelectorAll('.view-btn')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.view === state.view));
    }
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
      rebuildIndexes();
      applyFilters({ keepPage: true });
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

  function matchesSearch(row) {
    const q = $('search').value.trim().toLowerCase();
    if (!q) return true;
    const hay = [row.rel, row.author, row.source, row.description, row.title, row.note, row.platform]
      .filter(Boolean).join('\n').toLowerCase();
    return hay.includes(q);
  }

  function matchesStatus(row) {
    const st = $('statusFilter').value;
    if (st === 'all') return true;
    const s = statusOf(row);
    return st === 'untagged' ? s === 'empty' : s === st;
  }

  function matchesCategory(row) {
    const cat = $('categoryFilter').value;
    return cat === 'all' || row.category === cat;
  }

  function matchesDescription(row) {
    return !$('onlyNoDescription').checked || !row.description;
  }

  function matchesAuthorFilter(row) {
    if (!state.author) return true;
    const name = authorName(row);
    if (state.author === FACET_NONE) return !name;
    return name.toLowerCase() === state.author.toLowerCase();
  }

  function matchesPlatformFilter(row) {
    if (!state.platform) return true;
    const name = platformName(row);
    if (state.platform === FACET_NONE) return !name;
    return name.toLowerCase() === state.platform.toLowerCase();
  }

  /** skip 用于计算 facet 计数时忽略自己这一维，避免选中后其他选项全部归零 */
  function matchesFilters(row, skip = {}) {
    if (!matchesSearch(row) || !matchesStatus(row) || !matchesCategory(row) || !matchesDescription(row)) return false;
    if (!skip.author && !matchesAuthorFilter(row)) return false;
    if (!skip.platform && !matchesPlatformFilter(row)) return false;
    return true;
  }

  function categoryRank(row) {
    const cat = row && row.category;
    return Object.prototype.hasOwnProperty.call(CATEGORY_RANK, cat) ? CATEGORY_RANK[cat] : 99;
  }

  function relCompare(a, b) {
    // 先按分类排（横 → 竖 → 方 → 临时 → 表情包），同分类内再按路径自然排序；
    // 其他排序并列时也复用这里的顺序作为稳定次序
    const ca = categoryRank(a);
    const cb = categoryRank(b);
    if (ca !== cb) return ca - cb;
    return String(a.rel).localeCompare(String(b.rel), 'zh-Hans-CN', { numeric: true });
  }

  function compareRows(a, b) {
    if (state.sort === 'mtimeDesc') return ((b.mtime || 0) - (a.mtime || 0)) || relCompare(a, b);
    if (state.sort === 'sizeDesc') return ((b.size || 0) - (a.size || 0)) || relCompare(a, b);
    if (state.sort === 'metaDesc') {
      const am = String(a.updatedAt || '');
      const bm = String(b.updatedAt || '');
      if (am && !bm) return -1;
      if (!am && bm) return 1;
      if (am !== bm) return bm.localeCompare(am);
      return relCompare(a, b);
    }
    if (state.sort === 'status') {
      const d = (STATUS_RANK[statusOf(a)] ?? 3) - (STATUS_RANK[statusOf(b)] ?? 3);
      return d || relCompare(a, b);
    }
    if (state.sort === 'authorAsc') {
      const aa = authorName(a).toLowerCase();
      const bb = authorName(b).toLowerCase();
      if (aa && !bb) return -1;
      if (!aa && bb) return 1;
      const d = aa.localeCompare(bb, 'zh-Hans-CN');
      return d || relCompare(a, b);
    }
    return relCompare(a, b);
  }

  /** 按画师 / 平台聚合，返回 [{ key, name, count }] 与空值数量 */
  function collectFacet(rows, field) {
    const map = new Map();
    let none = 0;
    for (const row of rows) {
      const name = cleanText(field === 'author' ? row.author : row.platform);
      if (!name) { none += 1; continue; }
      const key = name.toLowerCase();
      let entry = map.get(key);
      if (!entry) {
        entry = { key, name, count: 0 };
        map.set(key, entry);
      }
      entry.count += 1;
    }
    const list = [...map.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'));
    return { list, none };
  }

  /**
   * 计算并渲染当前列表。
   * keepPage 用于保存标注 / 刷新数据：尽量留在原页，避免编辑完跳回第一页。
   */
  function applyFilters(opts = {}) {
    // facet 计数：作者维度忽略作者筛选，平台维度忽略平台筛选
    state.authorBase = state.rows.filter((row) => matchesFilters(row, { author: true }));
    state.platformBase = state.rows.filter((row) => matchesFilters(row, { platform: true }));
    state.filtered = state.rows.filter((row) => matchesFilters(row)).sort(compareRows);
    if (!opts.keepPage) state.page = 1;
    const pages = pageCount();
    if (state.page > pages) state.page = pages;
    if (state.page < 1) state.page = 1;
    renderFacets();
    renderStats();
    renderList();
  }

  function pageCount() {
    return Math.max(1, Math.ceil(state.filtered.length / state.pageSize));
  }

  /* ---------------- 筛选条 ---------------- */

  function facetChip(kind, value, label, count, active) {
    const countHtml = count == null ? '' : `<b>${count}</b>`;
    return `<button type="button" class="chip${active ? ' active' : ''}" data-facet="${kind}" data-value="${escapeHtml(value)}" aria-pressed="${active}" title="${escapeHtml(label)}"><span>${escapeHtml(label)}</span>${countHtml}</button>`;
  }

  function sameFacetValue(value, key) {
    return String(value).toLowerCase() === String(key).toLowerCase();
  }

  function renderFacets() {
    renderAuthorFacets(state.authorBase);
    renderPlatformFacets(state.platformBase);
  }

  function facetLimit(base) {
    // 手机上一行放不下几个标签，默认少展示一些，点“全部画师”仍可展开
    return window.innerWidth <= 720 ? 5 : base;
  }

  function renderAuthorFacets(rows) {
    const { list, none } = collectFacet(rows, 'author');
    const limit = facetLimit(AUTHOR_FACET_LIMIT);
    const keyword = $('authorSearch').value.trim().toLowerCase();
    const activeKey = state.author === FACET_NONE ? '' : state.author.toLowerCase();
    let visible;
    if (state.authorsExpanded) {
      visible = keyword ? list.filter((e) => e.key.includes(keyword) || e.name.toLowerCase().includes(keyword)) : list;
      visible = visible.slice(0, 400);
    } else {
      visible = list.slice(0, limit);
      // 已选中的画师不在前 N 个时也要出现，否则无法取消
      if (activeKey && !visible.some((e) => e.key === activeKey)) {
        const hit = list.find((e) => e.key === activeKey);
        if (hit) visible = [hit, ...visible];
      }
    }

    const chips = [facetChip('author', '', '全部', rows.length, !state.author)];
    if (none) chips.push(facetChip('author', FACET_NONE, '未署名', none, state.author === FACET_NONE));
    for (const entry of visible) {
      chips.push(facetChip('author', entry.name, entry.name, entry.count, !!activeKey && sameFacetValue(entry.key, activeKey)));
    }
    if (!visible.length && state.authorsExpanded) {
      chips.push('<span class="facet-empty">没有匹配的画师</span>');
    }
    $('authorChips').innerHTML = chips.join('');
    $('authorChips').classList.toggle('expanded', state.authorsExpanded);
    $('authorSearch').hidden = !state.authorsExpanded;
    const more = $('btnMoreAuthors');
    more.hidden = list.length <= limit;
    more.textContent = state.authorsExpanded ? '收起画师' : `全部画师 ${list.length}`;
  }

  function renderPlatformFacets(rows) {
    const { list, none } = collectFacet(rows, 'platform');
    const limit = facetLimit(PLATFORM_FACET_LIMIT);
    const activeKey = state.platform === FACET_NONE ? '' : state.platform.toLowerCase();
    const visible = list.slice(0, limit);
    if (activeKey && !visible.some((e) => e.key === activeKey)) {
      const hit = list.find((e) => e.key === activeKey);
      if (hit) visible.unshift(hit);
    }

    const chips = [facetChip('platform', '', '全部', rows.length, !state.platform)];
    if (none) chips.push(facetChip('platform', FACET_NONE, '未识别', none, state.platform === FACET_NONE));
    for (const entry of visible) {
      chips.push(facetChip('platform', entry.name, entry.name, entry.count, !!activeKey && sameFacetValue(entry.key, activeKey)));
    }
    $('platformChips').innerHTML = chips.join('');
    $('platformRow').hidden = list.length === 0 && none === 0;
  }

  function selectFacet(facet, value) {
    if (facet === 'author') {
      state.author = (state.author && sameFacetValue(state.author, value)) ? '' : value;
    } else if (facet === 'platform') {
      state.platform = (state.platform && sameFacetValue(state.platform, value)) ? '' : value;
    }
    applyFilters();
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

  function renderList() {
    const start = (state.page - 1) * state.pageSize;
    const pageRows = state.filtered.slice(start, start + state.pageSize);
    const empty = pageRows.length === 0;

    if (state.view === 'gallery') {
      $('galleryGrid').innerHTML = empty ? '' : pageRows.map(cardHtml).join('');
    } else {
      $('tbody').innerHTML = empty ? '' : pageRows.map(rowHtml).join('');
    }
    $('tableWrap').hidden = empty || state.view !== 'table';
    $('gallery').hidden = empty || state.view !== 'gallery';
    $('emptyState').hidden = !empty;

    $('pageInfo').textContent = `共 ${state.filtered.length} 张（全库 ${state.rows.length}）`;
    $('pagerText').textContent = `第 ${state.page} / ${pageCount()} 页`;
    $('btnPrev').disabled = state.page <= 1;
    $('btnNext').disabled = state.page >= pageCount();
    updatePageSelectionUi(pageRows);
    updateBatchBar();
    syncHash();
  }

  /** 当前页全选控件：表头复选框 + 工具栏“全选本页 / 取消全选” */
  function updatePageSelectionUi(pageRows) {
    const all = pageRows.length > 0 && pageRows.every((r) => state.selected.has(r.rel));
    $('selectAll').checked = all;
    $('selectAll').indeterminate = !all && pageRows.some((r) => state.selected.has(r.rel));
    const btn = $('btnSelectPage');
    btn.disabled = pageRows.length === 0;
    btn.textContent = all ? '取消全选' : '全选本页';
  }

  /** authorUrl 允许空格 / 逗号 / 分号分隔的多个主页链接 */
  function splitAuthorUrls(value) {
    return String(value || '')
      .split(/[\s,，;；]+/)
      .map((s) => s.trim())
      .filter((s) => /^https?:\/\//i.test(s));
  }

  function authorLinkLabel(url) {
    try {
      const host = new URL(url).hostname.replace(/^www\./i, '').toLowerCase();
      if (host.includes('weibo')) return '微博';
      if (host.includes('bilibili')) return 'B站';
      if (host.includes('pixiv')) return 'Pixiv';
      if (host === 'x.com' || host.includes('twitter')) return 'X';
      if (host.includes('lofter')) return 'LOFTER';
      if (host.includes('e-shuushuu')) return 'e-shuushuu';
      if (host.includes('xiaohongshu')) return '小红书';
      if (host.includes('mihuashi')) return '米画师';
      if (host.includes('bcy.net')) return '半次元';
      return host.replace(/^m\./i, '');
    } catch (e) {
      return '主页';
    }
  }

  function authorLinksHtml(authorUrl, cls) {
    const urls = splitAuthorUrls(authorUrl);
    if (!urls.length) return '';
    const linkCls = cls || 'mini-link';
    return `<span class="author-links">${urls.map((url) =>
      `<a class="${linkCls}" href="${escapeHtml(url)}" target="_blank" rel="noopener" title="打开作者主页：${escapeHtml(url)}">${escapeHtml(authorLinkLabel(url))}</a>`
    ).join('')}</span>`;
  }

  function authorCellHtml(row) {
    const author = authorName(row);
    const platform = platformName(row);
    const authorChip = author
      ? `<button type="button" class="chip author" data-facet="author" data-value="${escapeHtml(author)}" title="只看「${escapeHtml(author)}」的图片">${escapeHtml(author)}</button>`
      : '<span class="placeholder">未署名</span>';
    const platformChip = platform
      ? `<button type="button" class="chip platform" data-facet="platform" data-value="${escapeHtml(platform)}" title="只看 ${escapeHtml(platform)} 的图片">${escapeHtml(platform)}</button>`
      : '';
    const link = authorLinksHtml(row.authorUrl);
    return `<div class="identity">${authorChip}${platformChip}${link}</div>`;
  }

  function rowHtml(row) {
    const status = statusOf(row);
    const dir = row.rel.includes('/') ? row.rel.slice(0, row.rel.lastIndexOf('/')) : '';
    const name = row.rel.split('/').pop();
    const dim = row.w && row.h ? `${row.w}×${row.h}` : '';
    const desc = row.description || row.title || '';
    const source = cleanText(row.source) || cleanText(row.sourceUrl);
    const statusText = status === 'tagged' ? '已标注' : status === 'partial' ? '部分信息' : '未标注';
    return `<tr data-rel="${escapeHtml(row.rel)}" class="${state.selected.has(row.rel) ? 'selected' : ''}">
      <td class="col-check"><input type="checkbox" class="row-check" ${state.selected.has(row.rel) ? 'checked' : ''} /></td>
      <td class="col-thumb"><button class="thumb-btn" type="button" data-zoom="1" title="查看大图" aria-label="查看大图"><img class="thumb" loading="lazy" src="${escapeHtml(thumbUrl(row.rel))}" alt="" /></button></td>
      <td class="col-path"><span class="path">${escapeHtml(dir)}/<b>${escapeHtml(name)}</b></span><br><span class="placeholder">${escapeHtml(dim)} · ${fmtSize(row.size)}</span></td>
      <td class="col-desc"><div class="desc" title="${escapeHtml(desc)}">${desc ? escapeHtml(desc) : '<span class="placeholder">— 无描述 —</span>'}</div></td>
      <td class="col-author">${authorCellHtml(row)}</td>
      <td class="col-source"><div class="source" title="${escapeHtml(source)}">${source ? (row.sourceUrl ? `<a href="${escapeHtml(row.sourceUrl)}" target="_blank" rel="noopener">${escapeHtml(source)}</a>` : escapeHtml(source)) : '<span class="placeholder">—</span>'}</div></td>
      <td class="col-status"><span class="badge ${status}">${statusText}</span></td>
    </tr>`;
  }

  function cardHtml(row) {
    const status = statusOf(row);
    const dir = row.rel.includes('/') ? row.rel.slice(0, row.rel.lastIndexOf('/')) : '';
    const name = row.rel.split('/').pop();
    const dim = row.w && row.h ? `${row.w}×${row.h}` : '';
    const desc = row.description || row.title || '';
    const source = cleanText(row.source) || cleanText(row.sourceUrl);
    const statusText = status === 'tagged' ? '已标注' : status === 'partial' ? '部分信息' : '未标注';
    const sourceHtml = source
      ? `<div class="card-source" title="${escapeHtml(source)}">${row.sourceUrl ? `<a href="${escapeHtml(row.sourceUrl)}" target="_blank" rel="noopener">${escapeHtml(source)}</a>` : escapeHtml(source)}</div>`
      : '';
    return `<article class="card${state.selected.has(row.rel) ? ' selected' : ''}" data-rel="${escapeHtml(row.rel)}" tabindex="0" aria-label="${escapeHtml(name)}">
      <div class="card-thumb">
        <img loading="lazy" src="${escapeHtml(thumbUrl(row.rel, 480))}" alt="" />
        <label class="card-check" title="选择"><input type="checkbox" class="row-check" ${state.selected.has(row.rel) ? 'checked' : ''} /></label>
        <span class="card-badge badge ${status}">${statusText}</span>
        <button class="card-zoom" type="button" data-zoom="1" title="查看大图" aria-label="查看大图">⤢</button>
      </div>
      <div class="card-body">
        <div class="card-desc">${desc ? escapeHtml(desc) : '<span class="placeholder">— 无描述 —</span>'}</div>
        <div class="card-identity">${authorCellHtml(row)}</div>
        ${sourceHtml}
        <div class="card-path">${dir ? `${escapeHtml(dir)}/` : ''}<b>${escapeHtml(name)}</b></div>
        <div class="card-foot"><span>${escapeHtml(dim)}${dim ? ' · ' : ''}${fmtSize(row.size)}</span><button class="card-edit" type="button" data-edit="1">编辑标注</button></div>
      </div>
    </article>`;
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

  /* ---------------- 画师词库 / 同来源分组 ---------------- */

  function rebuildIndexes() {
    if (!window.MetaFill) return;
    state.authorIndex = MetaFill.buildAuthorIndex(state.rows);
    state.sourceIndex = MetaFill.buildSourceIndex(state.rows);
    if (state.assist) state.assist.refresh(state.authorIndex);
    if (state.batchAssist) state.batchAssist.refresh(state.authorIndex);
  }

  function currentRow() {
    return state.rows.find((row) => row.rel === state.currentRel) || null;
  }

  function sameSourceRows(row) {
    if (!row || !row.sourceUrl) return [];
    return state.rows.filter((r) => r.sourceUrl && r.sourceUrl === row.sourceUrl);
  }

  function sameDirRows(row) {
    if (!row) return [];
    const dir = MetaFill.dirname(row.rel);
    return state.rows.filter((r) => MetaFill.dirname(r.rel) === dir);
  }

  function authorRows(author) {
    const name = String(author || '').trim().toLowerCase();
    if (!name) return [];
    return state.rows.filter((r) => String(r.author || '').trim().toLowerCase() === name);
  }

  function prevAuthorRow() {
    const index = state.filtered.findIndex((r) => r.rel === state.currentRel);
    if (index < 0) return null;
    for (let i = index - 1; i >= 0; i -= 1) {
      const row = state.filtered[i];
      if (row.author || row.authorUrl || row.platform) return row;
    }
    return null;
  }

  /** 作者已在词库里时，把空白的主页 / 平台补进表单（不自动保存） */
  function fillFromDictionary() {
    if (!window.MetaFill || !state.authorIndex) return false;
    const author = $('fAuthor').value.trim();
    const entry = author && state.authorIndex.get(author);
    if (!entry) return false;
    let filled = false;
    if (!$('fAuthorUrl').value.trim() && entry.authorUrl) {
      $('fAuthorUrl').value = entry.authorUrl;
      filled = true;
    }
    if (!$('fPlatform').value.trim() && entry.platform) {
      $('fPlatform').value = entry.platform;
      filled = true;
    }
    return filled;
  }

  /** 只从同来源组带出空白字段；不自动保存 */
  function prefillFromSource(row) {
    if (!window.MetaFill || !row || row.author) return false;
    const group = sameSourceRows(row).filter((r) => r.rel !== row.rel);
    if (!group.length) return false;
    const derived = MetaFill.deriveFromGroup(row, group);
    if (!derived.patch.author) return false;
    $('fAuthor').value = derived.patch.author;
    if (derived.patch.authorUrl) $('fAuthorUrl').value = derived.patch.authorUrl;
    if (derived.patch.platform) $('fPlatform').value = derived.patch.platform;
    if (state.assist) state.assist.sync();
    toast(`已从同来源的 ${derived.authorCount} 张带入作者信息（保存后生效）`);
    return true;
  }

  function quickButton(action, text, title) {
    return `<button class="btn small ghost" type="button" data-quick="${action}"${title ? ` title="${escapeHtml(title)}"` : ''}>${text}</button>`;
  }

  function renderQuick(row) {
    const box = $('drawerQuick');
    if (!box) return;
    if (!row || !window.MetaFill) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    const buttons = [];
    const prev = prevAuthorRow();
    if (prev) {
      buttons.push(quickButton('prev', `沿用上一张${prev.author ? `：${escapeHtml(prev.author)}` : ''}`, '只填空白的作者 / 主页 / 平台'));
    }
    const sourceCount = sameSourceRows(row)
      .filter((r) => r.rel !== row.rel && IDENTITY_FIELDS.some((key) => !String(r[key] || '').trim())).length;
    if (sourceCount) {
      buttons.push(quickButton('source', `同来源 ${sourceCount} 张`, '把当前作者 / 主页 / 平台套用到 sourceUrl 相同的图片（只填空白）'));
    }
    if (MetaFill.isThemeDir(row.rel)) {
      const dirCount = sameDirRows(row)
        .filter((r) => r.rel !== row.rel && IDENTITY_FIELDS.some((key) => !String(r[key] || '').trim())).length;
      if (dirCount) {
        buttons.push(quickButton('dir', `本目录 ${dirCount} 张`, '把当前作者 / 主页 / 平台套用到同主题目录（只填空白）'));
      }
    }
    const author = $('fAuthor').value.trim();
    const syncCount = authorRows(author).length;
    if (author && syncCount > 1 && ($('fAuthorUrl').value.trim() || $('fPlatform').value.trim())) {
      buttons.push(quickButton('sync', `同步主页/平台 ${syncCount} 张`, `把「${author}」名下的主页 / 平台统一改成当前值（会覆盖已有值）`));
    }
    if (!buttons.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = `<span class="quick-label">批量</span>${buttons.join('')}`;
  }

  /* ---------------- 抽屉 ---------------- */

  function fillDrawer(row, opts = {}) {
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
    const live = currentRow() || row;
    if (!opts.skipPrefill) {
      prefillFromSource(live);
      fillFromDictionary();
    }
    if (state.assist) state.assist.sync();
    renderQuick(live);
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

  /** 保存 / 批量修改之后：重建词库、按当前筛选与排序刷新列表，尽量留在原页 */
  function refreshAfterMeta() {
    rebuildIndexes();
    applyFilters({ keepPage: true });
    if (state.currentRel) renderQuick(currentRow());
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
      // “下一张”在刷新前定位，避免当前行因筛选 / 排序变化而错位
      const index = state.filtered.findIndex((r) => r.rel === rel);
      const nextRel = next && state.filtered[index + 1] ? state.filtered[index + 1].rel : '';
      refreshAfterMeta();
      toast(`已保存：${rel.split('/').pop()}`);
      if (next) {
        const nextRow = nextRel ? state.filtered.find((r) => r.rel === nextRel) : null;
        if (nextRow) {
          // 让新记录进入当前页，避免“下一张”跨页后表单一闪而过
          state.page = Math.floor(state.filtered.indexOf(nextRow) / state.pageSize) + 1;
          renderList();
          openDrawer(nextRow.rel);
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
      fillDrawer(row || { rel, w: 0, h: 0, size: 0 }, { skipPrefill: true });
      refreshAfterMeta();
      toast('已清除');
    } catch (e) {
      toast(`清除失败：${e.message}`, true);
    }
  }

  function step(delta) {
    if (!state.currentRel) return;
    const index = state.filtered.findIndex((r) => r.rel === state.currentRel);
    if (index < 0) {
      toast('当前图片不在筛选结果中');
      return;
    }
    const next = state.filtered[index + delta];
    if (!next) {
      toast(delta > 0 ? '已经是最后一张' : '已经是第一张');
      return;
    }
    const nextIndex = state.filtered.indexOf(next);
    state.page = Math.floor(nextIndex / state.pageSize) + 1;
    renderList();
    openDrawer(next.rel);
  }

  /* ---------------- 快捷套用 ---------------- */

  function quickInput(key) {
    if (key === 'author') return $('fAuthor');
    if (key === 'authorUrl') return $('fAuthorUrl');
    if (key === 'platform') return $('fPlatform');
    return null;
  }

  function currentIdentityPatch() {
    const patch = {};
    for (const key of IDENTITY_FIELDS) {
      const input = quickInput(key);
      const value = input ? String(input.value || '').trim() : '';
      if (value) patch[key] = value;
    }
    return patch;
  }

  function identityDetail(patch) {
    return Object.entries(patch).map(([key, value]) => `${FIELD_LABELS[key]}：${value}`).join('\n');
  }

  function copyPrevToForm() {
    const prev = prevAuthorRow();
    if (!prev) return;
    let filled = 0;
    for (const key of IDENTITY_FIELDS) {
      const input = quickInput(key);
      if (input && !input.value.trim() && prev[key]) {
        input.value = prev[key];
        filled += 1;
      }
    }
    if (state.assist) state.assist.sync();
    renderQuick(currentRow());
    toast(filled
      ? `已沿用${prev.author ? `「${prev.author}」` : '上一张'}的作者信息（只填空白）`
      : '当前作者 / 主页 / 平台已有内容，未覆盖');
  }

  async function applyCurrentToGroup(kind) {
    const row = currentRow();
    if (!row) return;
    const group = (kind === 'source' ? sameSourceRows(row) : sameDirRows(row))
      .filter((r) => r.rel !== row.rel);
    const targets = group.filter((r) => IDENTITY_FIELDS.some((key) => !String(r[key] || '').trim()));
    if (!targets.length) return toast('同组没有需要补空白的图片');
    const patch = currentIdentityPatch();
    if (!Object.keys(patch).length) return toast('请先填写作者 / 主页 / 平台', true);
    const label = kind === 'source' ? '同来源' : '本目录';
    const confirmApply = await dialogAsk({
      title: `套用到${label}的图片`,
      message: `把以下信息套用到${label}的 ${targets.length} 张图片？\n\n${identityDetail(patch)}\n\n只填充空白字段，不覆盖已有值。`,
      okText: '套用'
    });
    if (!confirmApply.ok) return;

    const btn = document.querySelector(`#drawerQuick button[data-quick="${kind}"]`);
    if (btn) btn.disabled = true;
    try {
      const data = await api('/api/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: targets.map((r) => r.rel), patch, onlyEmpty: true }),
      });
      for (const item of data.items || []) updateRowMeta(item.rel, item);
      refreshAfterMeta();
      toast(`已套用到 ${data.updated} 张${data.skipped ? `，跳过 ${data.skipped} 张（已有值）` : ''}`);
    } catch (e) {
      toast(`套用失败：${e.message}`, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function syncAuthorHomepage() {
    const author = $('fAuthor').value.trim();
    if (!author) return toast('请先填写作者', true);
    const targets = authorRows(author);
    if (targets.length < 2) return toast('该作者名下没有其他图片', true);
    const patch = {};
    const url = $('fAuthorUrl').value.trim();
    const platform = $('fPlatform').value.trim();
    if (url) patch.authorUrl = url;
    if (platform) patch.platform = platform;
    if (!Object.keys(patch).length) return toast('请先填写作者主页或平台', true);
    const confirmOverwrite = await dialogAsk({
      title: `同步「${author}」的资料`,
      message: `把「${author}」名下 ${targets.length} 张图片的以下字段统一改成：\n\n${identityDetail(patch)}\n\n这会覆盖这些图片已有的值。`,
      okText: '覆盖'
    });
    if (!confirmOverwrite.ok) return;

    const btn = document.querySelector('#drawerQuick button[data-quick="sync"]');
    if (btn) btn.disabled = true;
    try {
      const data = await api('/api/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: targets.map((r) => r.rel), patch, onlyEmpty: false }),
      });
      for (const item of data.items || []) updateRowMeta(item.rel, item);
      refreshAfterMeta();
      toast(`已同步「${author}」的 ${data.updated} 张图片`);
    } catch (e) {
      toast(`同步失败：${e.message}`, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* ---------------- 批量 ---------------- */

  async function applyBatch() {
    if (!state.selected.size) return;
    const patch = {};
    const inputs = {
      author: $('batchAuthor'),
      authorUrl: $('batchAuthorUrl'),
      platform: $('batchPlatform'),
      source: $('batchSource'),
      description: $('batchDescription'),
    };
    for (const [key, input] of Object.entries(inputs)) {
      const value = String(input.value || '').trim();
      if (value) patch[key] = value; // 留空 = 不改，避免批量清空已有值
    }
    if (!Object.keys(patch).length) {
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
      refreshAfterMeta();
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

  /* ---------------- 大图预览 ---------------- */

  function lightboxList() {
    if (!state.lightboxRel) return [];
    if (state.filtered.some((r) => r.rel === state.lightboxRel)) return state.filtered;
    const row = state.rows.find((r) => r.rel === state.lightboxRel);
    return row ? [row] : [];
  }

  function lightboxIndex(list = lightboxList()) {
    return list.findIndex((r) => r.rel === state.lightboxRel);
  }

  function openLightbox(rel) {
    if (!rel) return;
    state.lightboxRel = rel;
    if (!lightboxList().length) return;
    renderLightbox();
    $('lightbox').hidden = false;
    document.body.classList.add('lb-open');
    $('lbClose').focus();
  }

  function closeLightbox() {
    if ($('lightbox').hidden) return;
    const rel = state.lightboxRel;
    $('lightbox').hidden = true;
    state.lightboxRel = '';
    document.body.classList.remove('lb-open');
    // 关掉预览后让列表停在刚才看的那张，并闪一下方便定位
    if (rel && $('drawer').hidden) {
      const index = state.filtered.findIndex((r) => r.rel === rel);
      if (index >= 0) {
        const page = Math.floor(index / state.pageSize) + 1;
        if (page !== state.page) {
          state.page = page;
          renderList();
        }
        flashRow(rel);
      }
    }
  }

  function flashRow(rel) {
    const container = state.view === 'gallery' ? $('galleryGrid') : $('tbody');
    const nodes = container.querySelectorAll('[data-rel]');
    for (const node of nodes) {
      if (node.getAttribute('data-rel') !== rel) continue;
      node.classList.remove('flash');
      void node.offsetWidth; // 重启动画
      node.classList.add('flash');
      if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' });
      setTimeout(() => node.classList.remove('flash'), 1400);
      break;
    }
  }

  function renderLightbox() {
    const list = lightboxList();
    const index = lightboxIndex(list);
    const row = list[index];
    if (!row) {
      closeLightbox();
      return;
    }

    $('lbImg').src = thumbUrl(row.rel, 2048);
    $('lbImg').alt = row.description || row.rel;
    $('lbCounter').textContent = `${index + 1} / ${list.length}`;
    $('lbPrev').disabled = index <= 0;
    $('lbNext').disabled = index >= list.length - 1;
    $('lbRaw').href = rawUrl(row.rel);

    $('lbDesc').textContent = row.description || row.title || '— 无描述 —';
    const bits = [];
    if (row.author) bits.push(facetChip('author', row.author, row.author, null, false));
    if (row.platform) bits.push(facetChip('platform', row.platform, row.platform, null, false));
    if (row.authorUrl) {
      const urls = splitAuthorUrls(row.authorUrl);
      if (urls.length) {
        // 逐条做协议校验：非 http/https 地址降级成纯文本，不生成可点击链接
        for (const url of urls) {
          const safe = safeHttpUrl(url);
          bits.push(safe
            ? `<a class="lb-link" href="${escapeHtml(safe)}" target="_blank" rel="noopener">${escapeHtml(authorLinkLabel(url))}主页 ↗</a>`
            : `<span class="lb-plain">${escapeHtml(url)}</span>`);
        }
      } else {
        bits.push(`<span class="lb-plain">${escapeHtml(row.authorUrl)}</span>`);
      }
    }
    if (row.source) {
      const safeSource = safeHttpUrl(row.sourceUrl);
      bits.push(safeSource
        ? `<a class="lb-link" href="${escapeHtml(safeSource)}" target="_blank" rel="noopener">${escapeHtml(row.source)}</a>`
        : `<span class="lb-plain">${escapeHtml(row.source)}</span>`);
    } else if (row.sourceUrl) {
      const safeSource = safeHttpUrl(row.sourceUrl);
      bits.push(safeSource
        ? `<a class="lb-link" href="${escapeHtml(safeSource)}" target="_blank" rel="noopener">来源链接 ↗</a>`
        : `<span class="lb-plain">${escapeHtml(row.sourceUrl)}</span>`);
    }
    if (row.w && row.h) bits.push(`<span class="lb-plain">${row.w}×${row.h}</span>`);
    bits.push(`<span class="lb-plain">${fmtSize(row.size)}</span>`);
    $('lbSub').innerHTML = bits.join('');
    $('lbPath').textContent = row.rel;

    // 预加载相邻两张，连续翻图更跟手
    for (const n of [index - 1, index + 1]) {
      if (list[n]) new Image().src = thumbUrl(list[n].rel, 2048);
    }
  }

  function lightboxStep(delta) {
    const list = lightboxList();
    const index = lightboxIndex(list);
    const next = list[index + delta];
    if (!next) return;
    state.lightboxRel = next.rel;
    if (list === state.filtered) {
      const page = Math.floor((index + delta) / state.pageSize) + 1;
      if (page !== state.page) {
        state.page = page;
        renderList();
      }
    }
    renderLightbox();
  }

  function editFromLightbox() {
    const rel = state.lightboxRel;
    if (!rel) return;
    closeLightbox();
    openDrawer(rel);
  }

  /* ---------------- 事件 ---------------- */

  $('search').addEventListener('input', () => { state.page = 1; applyFilters(); });
  $('statusFilter').addEventListener('change', () => { state.page = 1; applyFilters(); });
  $('categoryFilter').addEventListener('change', () => { state.page = 1; applyFilters(); });
  $('onlyNoDescription').addEventListener('change', () => { state.page = 1; applyFilters(); });
  $('sortSel').addEventListener('change', () => {
    const sort = $('sortSel').value;
    state.sort = SORT_OPTIONS.includes(sort) ? sort : 'relAsc';
    storePref(SORT_KEY, state.sort);
    applyFilters();
  });
  $('pageSize').addEventListener('change', () => {
    state.pageSize = Number($('pageSize').value) || 60;
    state.page = 1;
    renderList();
  });

  function scrollToList() {
    const target = state.view === 'gallery' ? $('gallery') : $('tableWrap');
    if (!target || target.hidden) return;
    const top = target.getBoundingClientRect().top + window.scrollY - 68;
    if (window.scrollY > top) window.scrollTo({ top, behavior: 'smooth' });
  }

  $('btnPrev').addEventListener('click', () => {
    if (state.page > 1) { state.page -= 1; renderList(); scrollToList(); }
  });
  $('btnNext').addEventListener('click', () => {
    if (state.page < pageCount()) { state.page += 1; renderList(); scrollToList(); }
  });
  $('btnReload').addEventListener('click', load);
  $('btnExport').addEventListener('click', (e) => {
    // 导出同样是同源下载链接：鉴权 Cookie 会自动带上，不必再拼 ?token=
    e.currentTarget.href = '/api/meta/export';
  });
  $('csvFile').addEventListener('change', (e) => importCsv(e.target.files && e.target.files[0]));

  /* 视图切换（表格 / 卡片） */
  function setView(view) {
    state.view = view === 'gallery' ? 'gallery' : 'table';
    storePref(VIEW_KEY, state.view);
    for (const btn of document.querySelectorAll('.view-btn')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.view === state.view));
    }
    renderList();
  }
  for (const btn of document.querySelectorAll('.view-btn')) {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  }

  /* 筛选条：画师 / 平台 chip */
  $('facets').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-facet]');
    if (!btn) return;
    selectFacet(btn.dataset.facet, btn.dataset.value);
  });
  $('btnMoreAuthors').addEventListener('click', () => {
    state.authorsExpanded = !state.authorsExpanded;
    if (!state.authorsExpanded) $('authorSearch').value = '';
    renderAuthorFacets(state.authorBase);
  });
  $('authorSearch').addEventListener('input', () => renderAuthorFacets(state.authorBase));

  let facetResizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(facetResizeTimer);
    facetResizeTimer = setTimeout(() => {
      if (state.rows.length) renderFacets();
    }, 200);
  });

  $('btnClearFilters').addEventListener('click', () => {
    $('search').value = '';
    $('statusFilter').value = 'all';
    $('categoryFilter').value = 'all';
    $('onlyNoDescription').checked = false;
    state.author = '';
    state.platform = '';
    state.page = 1;
    applyFilters();
  });

  function toggleSelected(rel) {
    const on = !state.selected.has(rel);
    if (on) state.selected.add(rel);
    else state.selected.delete(rel);
    // 只更新这一行 / 卡片，避免整页重绘导致卡片缩略图闪一下
    const container = state.view === 'gallery' ? $('galleryGrid') : $('tbody');
    for (const node of container.querySelectorAll('[data-rel]')) {
      if (node.getAttribute('data-rel') !== rel) continue;
      node.classList.toggle('selected', on);
      const check = node.querySelector('.row-check');
      if (check) check.checked = on;
      break;
    }
    updatePageSelectionUi(selectedOnPage());
    updateBatchBar();
  }

  $('tbody').addEventListener('click', (e) => {
    if (e.target.closest('a')) return; // 来源 / 作者主页链接走浏览器默认行为
    const tr = e.target.closest('tr[data-rel]');
    if (!tr) return;
    const rel = tr.dataset.rel;
    const facetBtn = e.target.closest('button[data-facet]');
    if (facetBtn) { selectFacet(facetBtn.dataset.facet, facetBtn.dataset.value); return; }
    if (e.target.closest('.row-check')) { toggleSelected(rel); return; }
    if (e.target.closest('[data-zoom]')) { openLightbox(rel); return; }
    openDrawer(rel);
  });

  $('galleryGrid').addEventListener('click', (e) => {
    if (e.target.closest('a')) return; // 来源链接走浏览器默认行为
    const card = e.target.closest('.card[data-rel]');
    if (!card) return;
    const rel = card.dataset.rel;
    const facetBtn = e.target.closest('button[data-facet]');
    if (facetBtn) { selectFacet(facetBtn.dataset.facet, facetBtn.dataset.value); return; }
    if (e.target.closest('.card-check')) {
      e.preventDefault(); // 阻止 label 再次触发 input 的点击
      toggleSelected(rel);
      return;
    }
    if (e.target.closest('[data-edit]')) { openDrawer(rel); return; }
    openLightbox(rel);
  });

  $('galleryGrid').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (/^(INPUT|BUTTON|TEXTAREA|SELECT|A)$/.test((e.target && e.target.tagName) || '')) return;
    const card = e.target.closest('.card[data-rel]');
    if (!card) return;
    e.preventDefault();
    openLightbox(card.dataset.rel);
  });

  $('selectAll').addEventListener('change', (e) => {
    const checked = e.target.checked;
    for (const row of selectedOnPage()) {
      if (checked) state.selected.add(row.rel);
      else state.selected.delete(row.rel);
    }
    renderList();
  });

  $('btnSelectPage').addEventListener('click', () => {
    const pageRows = selectedOnPage();
    if (!pageRows.length) return;
    const allSelected = pageRows.every((r) => state.selected.has(r.rel));
    for (const row of pageRows) {
      if (allSelected) state.selected.delete(row.rel);
      else state.selected.add(row.rel);
    }
    renderList();
    toast(allSelected ? '已取消选择当前页' : `已全选当前页 ${pageRows.length} 张`);
  });

  $('btnBatchApply').addEventListener('click', applyBatch);
  $('btnClearSelection').addEventListener('click', () => {
    state.selected.clear();
    renderList();
  });

  /* 大图预览 */
  $('lbClose').addEventListener('click', closeLightbox);
  $('lbPrev').addEventListener('click', () => lightboxStep(-1));
  $('lbNext').addEventListener('click', () => lightboxStep(1));
  $('lbEdit').addEventListener('click', editFromLightbox);
  $('lightbox').addEventListener('click', (e) => {
    if (e.target === $('lightbox') || e.target === $('lbStage')) closeLightbox();
  });
  $('lbSub').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-facet]');
    if (!btn) return;
    selectFacet(btn.dataset.facet, btn.dataset.value);
    closeLightbox();
  });

  $('drawerQuick').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-quick]');
    if (!btn) return;
    const action = btn.dataset.quick;
    if (action === 'prev') copyPrevToForm();
    else if (action === 'source' || action === 'dir') applyCurrentToGroup(action);
    else if (action === 'sync') syncAuthorHomepage();
  });

  // 作者 / 主页 / 平台变化时刷新快捷按钮（同作者同步、词库命中）
  for (const id of ['fAuthor', 'fAuthorUrl', 'fPlatform']) {
    $(id).addEventListener('input', () => renderQuick(currentRow()));
  }

  $('btnCloseDrawer').addEventListener('click', closeDrawer);
  $('btnSave').addEventListener('click', () => saveCurrent(false));
  $('btnSaveNext').addEventListener('click', () => saveCurrent(true));
  $('btnClearOne').addEventListener('click', clearCurrent);
  $('btnPrevOne').addEventListener('click', () => step(-1));
  $('btnDrawerZoom').addEventListener('click', () => { if (state.currentRel) openLightbox(state.currentRel); });

  document.addEventListener('keydown', (e) => {
    if (!$('lightbox').hidden) {
      if (e.key === 'Escape') { e.preventDefault(); closeLightbox(); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); lightboxStep(-1); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); lightboxStep(1); return; }
      if ((e.key === 'e' || e.key === 'E') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (/^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '')) return;
        e.preventDefault();
        editFromLightbox();
      }
      return;
    }
    if ($('drawer').hidden) {
      // 列表页：按 / 聚焦搜索
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (/^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '')) return;
        e.preventDefault();
        $('search').focus();
        $('search').select();
      }
      return;
    }
    if (e.key === 'Escape') { closeDrawer(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); saveCurrent(true); return; }
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '');
    if (!typing && e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
    if (!typing && e.key === 'ArrowRight') { e.preventDefault(); step(1); }
  });

  if (window.MetaFill) {
    state.authorIndex = MetaFill.buildAuthorIndex([]);
    state.sourceIndex = MetaFill.buildSourceIndex([]);
    state.assist = MetaFill.attachAuthorAssist({
      authorInput: $('fAuthor'),
      authorUrlInput: $('fAuthorUrl'),
      platformInput: $('fPlatform'),
      hintEl: $('authorHint'),
      getIndex: () => state.authorIndex,
    });
    state.batchAssist = MetaFill.attachAuthorAssist({
      authorInput: $('batchAuthor'),
      authorUrlInput: $('batchAuthorUrl'),
      platformInput: $('batchPlatform'),
      getIndex: () => state.authorIndex,
    });
    MetaFill.attachPlatformInference($('fSourceUrl'), $('fPlatform'));
  }

  restorePrefs();
  $('tableWrap').hidden = state.view !== 'table';
  $('gallery').hidden = state.view !== 'gallery';
  load();
})();
