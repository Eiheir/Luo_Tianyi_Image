/* 作者 / 主页填写辅助（主界面弹窗与独立标注工作台共用）
 *
 * 只做本地聚合，不联网：
 *  - buildAuthorIndex(rows)  画师词库：名字 → 使用次数 / 常用主页 / 平台
 *  - buildSourceIndex(rows)  同来源分组：sourceUrl → 同组图片、多数作者信息
 *  - inferPlatform(url)      从链接域名推断平台（保留库里已有的写法）
 *  - attachAuthorAssist(...) 作者输入联想 + 只补空白的主页 / 平台
 *  - deriveFromGroup(...)    从同来源 / 同目录组里生成“只填空白字段”的补丁
 *
 * 浏览器里挂到 window.MetaFill；Node 里可以 require，方便单测纯函数。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MetaFill = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* 平台写法沿用图库现有数据（Bilibili / 微博 / Twitter / yande.re …），避免产生新变体 */
  const PLATFORM_RULES = [
    [/pixiv\.net$/i, 'Pixiv'],
    [/(^|\.)bilibili\.com$|(^|\.)b23\.tv$|(^|\.)bili2233\.cn$/i, 'Bilibili'],
    [/(^|\.)weibo\.(com|cn)$/i, '微博'],
    [/(^|\.)x\.com$|(^|\.)twitter\.com$/i, 'Twitter'],
    [/(^|\.)lofter\.com$/i, 'LOFTER'],
    [/(^|\.)xiaohongshu\.com$|(^|\.)xhslink\.com$|(^|\.)xhscdn\.com$/i, '小红书'],
    [/(^|\.)missevan\.com$/i, '米画师'],
    [/(^|\.)zerochan\.net$/i, 'Zerochan'],
    [/(^|\.)e-shuushuu\.net$/i, 'e-shuushuu'],
    [/(^|\.)konachan\.(com|net)$/i, 'Konachan'],
    [/(^|\.)yande\.re$/i, 'yande.re'],
    [/(^|\.)danbooru\.donmai\.us$/i, 'Danbooru'],
    [/(^|\.)sankakucomplex\.com$|(^|\.)sankaku\.app$/i, 'Sankaku'],
    [/(^|\.)bcy\.net$/i, '半次元'],
    [/(^|\.)huaban\.com$/i, '花瓣'],
    [/(^|\.)artstation\.com$/i, 'ArtStation'],
    [/(^|\.)deviantart\.com$/i, 'DeviantArt'],
    [/(^|\.)instagram\.com$/i, 'Instagram'],
    [/(^|\.)facebook\.com$/i, 'Facebook'],
    [/(^|\.)douyin\.com$|(^|\.)iesdouyin\.com$/i, '抖音'],
    [/(^|\.)kuaishou\.com$/i, '快手'],
    [/(^|\.)mp\.weixin\.qq\.com$/i, '微信公众号'],
    [/(^|\.)nicovideo\.jp$|(^|\.)nico\.ms$/i, 'niconico'],
    [/(^|\.)tumblr\.com$/i, 'Tumblr'],
    [/(^|\.)pinterest\.[a-z.]+$/i, 'Pinterest']
  ];

  const IDENTITY_FIELDS = ['author', 'authorUrl', 'platform'];
  const CATEGORY_DIRS = ['heng', 'shu', 'avatar', 'temporary', 'emoticon'];

  function clean(v) {
    return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  }

  function cleanUrl(v) {
    return String(v == null ? '' : v).trim();
  }

  function keyOf(v) {
    return clean(v).toLowerCase();
  }

  function isHttpUrl(v) {
    return /^https?:\/\//i.test(cleanUrl(v));
  }

  /** 从 URL 或裸域名取 host；普通说明文字返回空串 */
  function hostOf(input) {
    let raw = cleanUrl(input);
    if (!raw) return '';
    // 作者主页可能是多个空格/逗号分隔的链接，取第一个可用的 URL
    const parts = raw.split(/[\s,，;；]+/).filter(Boolean);
    raw = parts.find((part) => /^https?:\/\//i.test(part)) || parts[0] || '';
    if (!raw) return '';
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !raw.includes('.')) return '';
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
      return url.hostname.replace(/^www\./i, '').toLowerCase();
    } catch (e) {
      return '';
    }
  }

  /** 本地域名映射；识别不了就返回空串，不猜 */
  function inferPlatform(input) {
    const host = hostOf(input);
    if (!host) return '';
    for (const [re, label] of PLATFORM_RULES) {
      if (re.test(host)) return label;
    }
    return '';
  }

  function bump(map, value) {
    if (value) map.set(value, (map.get(value) || 0) + 1);
  }

  /** 取出现次数最多的值；并列时保留先出现的，保证结果稳定 */
  function pickTop(map) {
    let best = '';
    let bestCount = 0;
    for (const [value, count] of map) {
      if (count > bestCount) { best = value; bestCount = count; }
    }
    return best;
  }

  function sortedEntries(map) {
    return [...map.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value, 'zh-Hans-CN'));
  }

  /** 画师词库：忽略空作者，同名（忽略大小写）合并；常用主页 / 平台取多数 */
  function buildAuthorIndex(rows) {
    const map = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      const name = clean(row && row.author);
      if (!name) continue;
      const key = keyOf(name);
      let entry = map.get(key);
      if (!entry) {
        entry = { key, names: new Map(), urls: new Map(), platforms: new Map(), count: 0, rels: [] };
        map.set(key, entry);
      }
      entry.count += 1;
      bump(entry.names, name);
      bump(entry.urls, cleanUrl(row.authorUrl));
      bump(entry.platforms, clean(row.platform));
      if (row.rel) entry.rels.push(row.rel);
    }

    const list = [];
    for (const entry of map.values()) {
      const authorUrl = pickTop(entry.urls);
      list.push({
        name: pickTop(entry.names) || entry.key,
        key: entry.key,
        count: entry.count,
        authorUrl,
        // 画师平台以主页域名为准（Pixiv / Bilibili…），避免把 Konachan 等图站当成平台
        platform: inferPlatform(authorUrl) || pickTop(entry.platforms),
        urls: sortedEntries(entry.urls),
        platforms: sortedEntries(entry.platforms),
        rels: entry.rels.slice()
      });
    }
    list.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'));

    const byKey = new Map(list.map((entry) => [entry.key, entry]));
    return {
      list,
      byKey,
      get(name) { return byKey.get(keyOf(name)) || null; }
    };
  }

  /** 同来源分组：只收 http(s) 的 sourceUrl；同组内取多数作者 / 主页 / 平台 */
  function buildSourceIndex(rows) {
    const map = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      const sourceUrl = cleanUrl(row && row.sourceUrl);
      if (!isHttpUrl(sourceUrl)) continue;
      let entry = map.get(sourceUrl);
      if (!entry) {
        entry = { sourceUrl, count: 0, authors: new Map(), urls: new Map(), platforms: new Map(), rels: [] };
        map.set(sourceUrl, entry);
      }
      entry.count += 1;
      bump(entry.authors, clean(row.author));
      bump(entry.urls, cleanUrl(row.authorUrl));
      bump(entry.platforms, clean(row.platform));
      if (row.rel) entry.rels.push(row.rel);
    }

    const list = [];
    for (const entry of map.values()) {
      list.push({
        sourceUrl: entry.sourceUrl,
        count: entry.count,
        author: pickTop(entry.authors),
        authorUrl: pickTop(entry.urls),
        platform: pickTop(entry.platforms),
        rels: entry.rels.slice()
      });
    }
    list.sort((a, b) => b.count - a.count || a.sourceUrl.localeCompare(b.sourceUrl));

    const byKey = new Map(list.map((entry) => [entry.sourceUrl, entry]));
    return {
      list,
      byKey,
      get(sourceUrl) { return byKey.get(cleanUrl(sourceUrl)) || null; }
    };
  }

  /** 目录名（不含文件名）；没有目录返回空串 */
  function dirname(rel) {
    const value = String(rel == null ? '' : rel).replace(/\\/g, '/');
    const at = value.lastIndexOf('/');
    return at > 0 ? value.slice(0, at) : '';
  }

  /** 主题子目录才适合按目录套用；heng / shu / avatar / temporary / emoticon 分类根目录不算 */
  function isThemeDir(rel) {
    const dir = dirname(rel);
    if (!dir) return false;
    const base = dir.split('/').pop();
    return !CATEGORY_DIRS.includes(base);
  }

  /**
   * 从同来源 / 同目录组生成补丁：只填 row 为空的字段，绝不覆盖已有值。
   * 若 row 已有作者且与组内多数作者不同，则不填主页 / 平台，避免张冠李戴。
   */
  function deriveFromGroup(row, groupRows, fields) {
    const target = row || {};
    const keys = Array.isArray(fields) ? fields : IDENTITY_FIELDS;
    const others = (Array.isArray(groupRows) ? groupRows : []).filter((r) => r && r.rel !== target.rel);
    const ownAuthor = clean(target.author);

    // 先确定组内多数作者，再用“同作者”的行提供主页 / 平台，避免混入别人的链接
    const authorMap = new Map();
    for (const r of others) bump(authorMap, clean(r.author));
    const groupAuthor = pickTop(authorMap);

    const urlMap = new Map();
    const platformMap = new Map();
    let authorCount = 0;
    for (const r of others) {
      const name = clean(r.author);
      if (!name) continue;
      const same = ownAuthor
        ? keyOf(name) === keyOf(ownAuthor)
        : keyOf(name) === keyOf(groupAuthor);
      if (!same) continue;
      authorCount += 1;
      bump(urlMap, cleanUrl(r.authorUrl));
      bump(platformMap, clean(r.platform));
    }

    const patch = {};
    if (keys.includes('author') && !ownAuthor && groupAuthor) patch.author = groupAuthor;

    const effectiveAuthor = ownAuthor || patch.author;
    const sameAuthor = !groupAuthor || !effectiveAuthor || keyOf(effectiveAuthor) === keyOf(groupAuthor);
    if (sameAuthor) {
      if (keys.includes('authorUrl') && !cleanUrl(target.authorUrl)) {
        const url = pickTop(urlMap);
        if (url) patch.authorUrl = url;
      }
      if (keys.includes('platform') && !clean(target.platform)) {
        const platform = pickTop(platformMap);
        if (platform) patch.platform = platform;
      }
    }

    return { patch, groupCount: others.length, authorCount };
  }

  /* ---------------- DOM 绑定（浏览器专用） ---------------- */

  let datalistSeq = 0;

  function ensureDatalist(id) {
    if (typeof document === 'undefined') return null;
    let list = document.getElementById(id);
    if (!list) {
      list = document.createElement('datalist');
      list.id = id;
      document.body.appendChild(list);
    }
    return list;
  }

  function buildHintBox(hintEl) {
    if (!hintEl) return null;
    hintEl.textContent = '';
    hintEl.hidden = true;
    hintEl.setAttribute('aria-live', 'polite');
    const text = document.createElement('span');
    text.className = 'hint-text';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'hint-btn';
    btn.hidden = true;
    hintEl.append(text, btn);
    return { text, btn };
  }

  /**
   * 作者输入联想：
   *  - 作者精确命中词库时，只把空白的作者主页 / 平台补上；
   *  - 已有不同的主页时，在 hint 里提供一个“改用词库主页”的按钮；
   *  - URL 输入失焦时按域名补平台（仅当平台为空）。
   */
  function attachAuthorAssist(opts) {
    const options = opts || {};
    const authorInput = options.authorInput;
    if (typeof document === 'undefined' || !authorInput) {
      return { refresh() {}, sync() {}, index: buildAuthorIndex([]) };
    }

    const authorUrlInput = options.authorUrlInput || null;
    const platformInput = options.platformInput || null;
    const hintEl = options.hintEl || null;
    const getIndex = typeof options.getIndex === 'function' ? options.getIndex : () => buildAuthorIndex([]);
    const datalistId = options.datalistId || 'authorSuggest';
    const list = ensureDatalist(datalistId);
    let current = { list: [], byKey: new Map(), get() { return null; } };
    const hint = buildHintBox(hintEl);

    if (list && authorInput.getAttribute('list') !== datalistId) {
      authorInput.setAttribute('list', datalistId);
    }
    if (!authorInput.getAttribute('autocomplete')) authorInput.setAttribute('autocomplete', 'off');

    function entryOf() {
      return current.get(authorInput.value);
    }

    function applyEntry(entry, forceUrl) {
      if (!entry) return;
      if (authorUrlInput && entry.authorUrl && (forceUrl || !cleanUrl(authorUrlInput.value))) {
        authorUrlInput.value = entry.authorUrl;
      }
      if (platformInput && entry.platform && !clean(platformInput.value)) {
        platformInput.value = entry.platform;
      }
      updateHint();
    }

    function updateHint() {
      if (!hint) return;
      const entry = entryOf();
      if (!entry) {
        hint.text.hidden = true;
        hint.btn.hidden = true;
        hintEl.hidden = true;
        return;
      }
      hintEl.hidden = false;
      hint.text.hidden = false;
      const bits = [`词库：${entry.count} 张`];
      if (entry.platform) bits.push(entry.platform);
      if (entry.authorUrl) bits.push('已记录主页');
      hint.text.textContent = bits.join(' · ');

      const currentUrl = authorUrlInput ? cleanUrl(authorUrlInput.value) : '';
      const mismatch = !!(entry.authorUrl && currentUrl && currentUrl !== entry.authorUrl);
      hint.btn.hidden = !mismatch;
      if (mismatch) {
        hint.btn.textContent = '改用词库主页';
        hint.btn.title = entry.authorUrl;
      }
    }

    function onAuthorChange() {
      const entry = entryOf();
      if (entry) applyEntry(entry, false);
      else updateHint();
    }

    // 只在 change（失焦 / 从 datalist 选中）时自动带出，避免逐字输入时命中短名字
    authorInput.addEventListener('change', onAuthorChange);
    if (authorUrlInput) authorUrlInput.addEventListener('input', updateHint);
    if (hint && hint.btn) {
      hint.btn.addEventListener('click', () => {
        const entry = entryOf();
        if (entry) applyEntry(entry, true);
      });
    }
    if (authorUrlInput) attachPlatformInference(authorUrlInput, platformInput);

    function refresh(nextIndex) {
      current = nextIndex || getIndex() || buildAuthorIndex([]);
      if (list) {
        const frag = document.createDocumentFragment();
        for (const entry of current.list.slice(0, 400)) {
          const option = document.createElement('option');
          option.value = entry.name;
          option.label = `${entry.count} 张${entry.platform ? ` · ${entry.platform}` : ''}`;
          frag.appendChild(option);
        }
        list.replaceChildren(frag);
      }
      updateHint();
    }

    refresh();
    return { refresh, sync: updateHint, index: () => current };
  }

  /** URL 失焦 / 粘贴后，平台为空则按域名补上 */
  function attachPlatformInference(urlInput, platformInput) {
    if (typeof document === 'undefined' || !urlInput || !platformInput) return;
    const apply = () => {
      if (clean(platformInput.value)) return;
      const platform = inferPlatform(urlInput.value);
      if (platform) platformInput.value = platform;
    };
    urlInput.addEventListener('change', apply);
    urlInput.addEventListener('blur', apply);
    urlInput.addEventListener('paste', () => setTimeout(apply, 0));
  }

  return {
    PLATFORM_RULES,
    IDENTITY_FIELDS,
    clean,
    cleanUrl,
    keyOf,
    hostOf,
    inferPlatform,
    buildAuthorIndex,
    buildSourceIndex,
    deriveFromGroup,
    dirname,
    isThemeDir,
    attachAuthorAssist,
    attachPlatformInference
  };
});
