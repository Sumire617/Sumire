/* 通用阅读壳 —— 支持任意多个领域，数据源是 book-data.js 的 BOOK.domains。
   层级：根扉页(index.html) → 领域目录页(agent/index.html · mysql/index.html) → 章节页
   顶栏品牌回到站点首页；侧栏按领域折叠成下拉；上一节/下一节只在当前领域内走。 */
(function () {
  'use strict';
  var BOOK = window.BOOK || {};
  var DOMAINS = BOOK.domains || [];
  if (!DOMAINS.length) return;

  var script = document.currentScript;
  var root = new URL('../', script.src).href;

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c];
    });
  }
  function readSetOf(k) { try { var value = JSON.parse(localStorage.getItem(k) || '[]'); return Array.isArray(value) ? value : []; } catch (e) { return []; } }
  function markRead(k, n) {
    var r = readSetOf(k);
    if (n > 0 && r.indexOf(n) < 0) { r.push(n); try { localStorage.setItem(k, JSON.stringify(r)); } catch (e) {} }
  }
  function nowPath() { return decodeURIComponent(location.pathname).replace(/\\/g, '/').toLowerCase(); }
  function isFile(path, file) {
    var target = '/' + String(file).toLowerCase();
    return path.endsWith(target) || (target.endsWith('/index.html') && path.endsWith(target.slice(0, -10)));
  }
  function chapterCount() {
    return DOMAINS.reduce(function (n, d) { return n + d.chapters.length; }, 0);
  }

  function chapterGroups(d) {
    var groups = [];
    d.chapters.forEach(function (c, i) {
      var label = (d.groups && d.groups[c.group]) || '';
      var previous = groups[groups.length - 1];
      if (!previous || previous.label !== label) {
        previous = { label: label, items: [] };
        groups.push(previous);
      }
      previous.items.push({ chapter: c, index: i });
    });
    return groups;
  }

  // 当前落在哪个领域、哪个章节
  function locate() {
    var path = nowPath();
    for (var k = 0; k < DOMAINS.length; k++) {
      var d = DOMAINS[k];
      for (var i = 0; i < d.chapters.length; i++) {
        if (isFile(path, d.chapters[i].file)) return { domain: d, index: i, kind: 'chapter' };
      }
      if (d.home && isFile(path, d.home)) return { domain: d, index: -1, kind: 'home' };
      var ex = d.extra || [];
      for (var e = 0; e < ex.length; e++) {
        if (isFile(path, ex[e].file)) return { domain: d, index: e, kind: 'extra' };
      }
    }
    return null;
  }

  function done(d, i) { return readSetOf(d.readKey).indexOf(i + 1) >= 0; }
  function doneCount(d) {
    var r = readSetOf(d.readKey), n = 0;
    d.chapters.forEach(function (c, i) { if (r.indexOf(i + 1) >= 0) n++; });
    return n;
  }

  /* ---------- 侧栏：按领域折叠 ---------- */
  function sidebarHeading() {
    return '<div class="sidebar-heading"><b>章节目录</b><span>' + chapterCount() + ' 章</span></div>';
  }

  function sidebarHtml(activeKey, activeFile) {
    return DOMAINS.map(function (d) {
      var items = chapterGroups(d).map(function (group) {
        var label = group.label ? '<div class="domain-label">' + esc(group.label) + '</div>' : '';
        return label + group.items.map(function (item) {
          var c = item.chapter, ok = done(d, item.index) || c.file === activeFile;
          return '<a href="' + root + c.file + '"' + (ok ? ' class="read"' : '') +
            (c.file === activeFile ? ' aria-current="page"' : '') +
            '><i>' + esc(c.no) + '</i><span>' + esc(c.title) +
            (ok ? '<span class="book-visually-hidden">（已读）</span>' : '') + '</span>' +
            (ok ? icon('check') : '') + '</a>';
        }).join('');
      }).join('');
      var home = d.home ? '<a href="' + root + d.home + '" class="extra"' +
        (d.home === activeFile ? ' aria-current="page"' : '') + '><i>' + icon('diagonal') + '</i><span>栏目目录</span></a>' : '';
      var extra = (d.extra || []).map(function (x) {
        return '<a href="' + root + x.file + '" class="extra"' + (x.file === activeFile ? ' aria-current="page"' : '') +
          '><i>' + icon('diagonal') + '</i><span>' + esc(x.label) + '</span></a>';
      }).join('');
      return '<details class="domain" data-domain="' + esc(d.key) + '"' + (d.key === activeKey ? ' open' : '') + '>' +
        '<summary>' + icon('chevron') + '<b>' + esc(d.nav || d.label) + '</b><span>' + doneCount(d) + '/' + d.chapters.length + '</span></summary>' +
        home + items + extra + '</details>';
    }).join('');
  }

  /* ---------- 根扉页：多领域目录 ---------- */
  // 优先上次读到的章节。首次访问从栏目推荐的章节开始。
  function nextRead() {
    var last = null;
    try { last = JSON.parse(localStorage.getItem('book-last') || 'null'); } catch (e) {}
    if (last && last.file) {
      for (var k = 0; k < DOMAINS.length; k++) {
        var d = DOMAINS[k];
        for (var i = 0; i < d.chapters.length; i++) {
          if (d.chapters[i].file === last.file) return { d: d, c: d.chapters[i], last: true };
        }
      }
    }
    if (DOMAINS.every(function (d) { return doneCount(d) === 0; })) {
      var firstDomain = DOMAINS[0];
      var start = firstDomain.chapters.find(function (c) { return c.file === firstDomain.start; }) || firstDomain.chapters[0];
      if (start) return { d: firstDomain, c: start, first: true };
    }
    for (var k2 = 0; k2 < DOMAINS.length; k2++) {
      var d2 = DOMAINS[k2];
      for (var i2 = 0; i2 < d2.chapters.length; i2++) {
        if (!done(d2, i2)) return { d: d2, c: d2.chapters[i2], last: false };
      }
    }
    return null;
  }

  function icon(name) {
    var paths = {
      menu: '<path d="M4 6h12M4 10h12M4 14h12"/>',
      arrow: '<path d="M4 10h11m-4-4 4 4-4 4"/>',
      diagonal: '<path d="M5 15 15 5M7 5h8v8"/>',
      back: '<path d="m8 5-5 5 5 5m-5-5h13"/>',
      chevron: '<path d="m8 6 4 4-4 4"/>',
      check: '<path d="m4 10 4 4 8-8"/>',
      agent: '<circle cx="10" cy="4" r="2"/><circle cx="4" cy="15" r="2"/><circle cx="16" cy="15" r="2"/><path d="m9 6-4 7m6-7 4 7M6 15h8"/>',
      mysql: '<ellipse cx="10" cy="5" rx="6" ry="2.5"/><path d="M4 5v10c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5V5M4 10c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5"/>',
      snippets: '<path d="m7 5-5 5 5 5m6-10 5 5-5 5m-2-12-2 14"/>',
      java: '<path d="M5 7 10 4l5 3-5 3-5-3Zm0 0v6l5 3 5-3V7m-5 3v6"/>'
    };
    return '<svg class="book-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + paths[name] + '</svg>';
  }

  function mark() {
    return '<svg class="book-mark" viewBox="0 0 32 32" aria-hidden="true" focusable="false">' +
      '<circle cx="16" cy="16" r="10" fill="none" stroke="currentColor" stroke-width="1.6"/>' +
      '<circle cx="23" cy="9" r="3" fill="currentColor"/></svg>';
  }

  function orbit() {
    return '<svg class="book-orbit" viewBox="0 0 390 250" fill="none" aria-hidden="true" focusable="false">' +
      '<defs><pattern id="book-orbit-dots" x="8" y="9" width="16" height="16" patternUnits="userSpaceOnUse">' +
      '<circle cx="1" cy="1" r=".8" fill="currentColor"/></pattern></defs>' +
      '<rect x="0" y="0" width="390" height="250" fill="url(#book-orbit-dots)" opacity=".18"/>' +
      '<g class="orbit-grid" stroke="currentColor" stroke-width="1"><path d="M20 126h350M198 12v226" stroke-dasharray="3 5"/>' +
      '<circle cx="198" cy="126" r="91"/><circle cx="198" cy="126" r="62"/><circle cx="198" cy="126" r="33"/>' +
      '<path d="M34 126h12m-6-6v12m308-6h12m-6-6v12M192 19h12m-6-6v12m-6 208h12m-6-6v12"/></g>' +
      '<ellipse class="orbit-track" cx="198" cy="126" rx="134" ry="48" transform="rotate(-25 198 126)" stroke="currentColor" stroke-width="1"/>' +
      '<g class="orbit-nodes" stroke="currentColor" stroke-width="1.6"><circle cx="198" cy="126" r="14"/>' +
      '<circle cx="198" cy="126" r="2.5" fill="currentColor"/><circle cx="261" cy="61" r="5" fill="currentColor"/>' +
      '<circle cx="107" cy="126" r="4"/><circle cx="198" cy="188" r="3.5"/><circle cx="227" cy="142" r="3.5"/></g></svg>';
  }

  function menuButton() {
    return '<button type="button" id="agent-book-toggle" aria-expanded="false" aria-controls="agent-book-sidebar" ' +
      'aria-label="打开章节目录">' + icon('menu') + '</button>';
  }

  function skipLink() {
    return '<a class="book-skip" href="#book-main">跳到正文</a>';
  }

  function topBar(content, position) {
    return menuButton() + '<a class="book-brand" href="' + root + 'index.html">' + mark() + '<span>Sumire</span></a>' +
      '<nav class="book-crumbs" aria-label="当前位置">' + content + '</nav>' +
      '<span class="position">' + position + '</span>';
  }

  function hub() {
    var host = document.getElementById('book-home');
    if (!host) return false;
    var total = chapterCount();
    var readTotal = 0;
    var directory = DOMAINS.map(function (d) {
      var read = doneCount(d);
      readTotal += read;
      return { domain: d, read: read, title: esc(d.nav || d.label) };
    });
    var links = directory.map(function (entry) {
      var d = entry.domain;
      return '<a class="book-shelf-link" href="' + root + d.home + '" data-domain="' + esc(d.key) + '">' +
        '<span class="shelf-sign">' + icon(['agent', 'mysql', 'snippets', 'java'].indexOf(d.key) >= 0 ? d.key : 'chevron') + '</span>' +
        '<span class="shelf-copy"><strong>' + entry.title + '</strong><span>' + esc(d.title) + '</span></span>' +
        '<span class="shelf-count" aria-label="已读 ' + entry.read + ' 章，共 ' + d.chapters.length + ' 章">' +
        (entry.read ? entry.read + ' / ' + d.chapters.length : d.chapters.length + ' 章') + '</span>' + icon('arrow') + '</a>';
    }).join('');
    var index = directory.map(function (entry) {
      var d = entry.domain;
      var items = chapterGroups(d).map(function (group) {
        var chapterLinks = group.items.map(function (item) {
          var c = item.chapter, ok = done(d, item.index);
          return '<a href="' + root + c.file + '"' + (ok ? ' class="read"' : '') + '><i>' + esc(c.no) + '</i>' +
            '<span>' + esc(c.title) + (ok ? '<span class="book-visually-hidden">（已读）</span>' : '') + '</span>' + '</a>';
        }).join('');
        var list = '<div class="dom-grid">' + chapterLinks + '</div>';
        return group.label ? '<section class="dom-group"><h4>' + esc(group.label) + '</h4>' + list + '</section>' : list;
      }).join('');
      var extra = (d.extra || []).map(function (x) {
        return '<a href="' + root + x.file + '">' + esc(x.label) + icon('diagonal') + '</a>';
      }).join('');
      return '<article class="book-domain" data-domain="' + esc(d.key) + '">' +
        '<header><h3><a href="' + root + d.home + '">' + entry.title + icon('diagonal') + '</a></h3>' +
        '<span>' + d.chapters.length + ' 章</span></header>' +
        '<p class="dom-desc">' + esc(d.desc) + '</p>' +
        '<div class="dom-index">' + (items || '<span class="dom-empty">暂无章节</span>') + '</div>' +
        (extra ? '<footer>' + extra + '</footer>' : '') + '</article>';
    }).join('');
    var next = nextRead();
    var readPath = next ? '<a class="read-next" href="' + root + next.c.file + '">' +
      '<span class="rn-copy"><span class="rn-k">' + (next.last ? '上次读到' : next.first ? '推荐入门' : '接着读') + '</span>' +
      '<span class="rn-t">' + esc(next.d.nav || next.d.label) + ' · ' + esc(next.c.title) + '</span></span>' +
      '<span class="rn-go">' + icon('arrow') + '</span></a>' : '';
    host.className = 'agent-book-home';
    document.body.classList.add('agent-book-home-enabled');
    host.innerHTML = skipLink() +
      '<header id="agent-book-top">' + topBar('<span class="current" aria-current="page">阅读目录</span>', '已读 ' + readTotal + ' / ' + total) + '</header>' +
      '<aside id="agent-book-sidebar">' + sidebarHeading() + '<nav aria-label="章节目录">' +
      sidebarHtml() + '</nav><a class="sidebar-projects" href="' + root + 'projects/index.html">独立项目' + icon('diagonal') + '</a></aside>' +
      '<button type="button" id="agent-book-scrim" tabindex="-1" aria-label="关闭章节目录"></button>' +
      '<main class="book-reading-home" id="book-main" tabindex="-1">' +
      '<header class="book-hero"><div class="book-hero-copy"><h1>阅读目录</h1>' +
      '<p class="eyebrow">' + DOMAINS.length + ' 个栏目 · ' + total + ' 章</p>' + readPath + '</div>' + orbit() + '</header>' +
      '<section class="book-shelf" aria-labelledby="book-shelf-title"><div class="book-section-heading">' +
      '<h2 id="book-shelf-title">按栏目阅读</h2><a href="#book-chapter-index">查看全部章节' + icon('chevron') + '</a></div>' +
      '<div class="book-shelf-links">' + links + '</div></section>' +
      '<section id="book-chapter-index" aria-labelledby="book-index-title"><div class="book-section-heading">' +
      '<h2 id="book-index-title">全部章节</h2><span class="read-count">已读 ' + readTotal + ' / ' + total + ' 章</span></div>' +
      '<div class="book-domains">' + index + '</div></section>' +
      '<footer class="book-home-links"><div><h2>独立项目</h2><p>浏览单独维护的小项目。</p></div>' +
      '<a href="' + root + 'projects/index.html">查看项目目录' + icon('diagonal') + '</a></footer></main>';
    wireSidebar();
    mountTheme();
    return true;
  }

  /* ---------- 章节页 / 领域目录页：阅读壳 ---------- */
  function shell() {
    var loc = locate();
    if (!loc) return false;
    var d = loc.domain;
    var isChapter = loc.kind === 'chapter';
    var isExtra = loc.kind === 'extra';
    var c = isChapter ? d.chapters[loc.index] : null;
    var current = isChapter ? c.title : isExtra ? d.extra[loc.index].label : (d.nav || d.label) + ' 目录';
    var n = d.chapters.length;
    var activeFile = isChapter ? c.file : isExtra ? d.extra[loc.index].file : d.home;
    var label = esc(d.nav || d.label);
    var position = isChapter ? (loc.index + 1) + ' / ' + n : isExtra ? '附录' : n + ' 章';
    var homeLink = '<a href="' + root + d.home + '">' + label + '</a>';
    var crumb = '<span class="current" aria-current="page">' + esc(current) + '</span>';
    if (isChapter || isExtra) crumb = homeLink + icon('chevron') + crumb;
    if (isChapter) {
      markRead(d.readKey, loc.index + 1);
      try { localStorage.setItem('book-last', JSON.stringify({ file: c.file })); } catch (e) {}
    }

    var prev = isChapter && loc.index > 0 ? d.chapters[loc.index - 1].file : null;
    var next = isChapter && loc.index < n - 1 ? d.chapters[loc.index + 1].file : null;
    var first = d.start || (d.chapters[0] && d.chapters[0].file);
    var left = isChapter ? (prev ? '<a href="' + root + prev + '">' + icon('back') + '上一节</a>' : '<span></span>')
      : '<a href="' + root + 'index.html">' + icon('back') + '全部栏目</a>';
    var right = isChapter || isExtra ? '<a href="' + root + (next || d.home) + '">' + (next ? '下一节' : '回栏目目录') +
      icon('arrow') + '</a>' : first ? '<a href="' + root + first + '">开始阅读' + icon('arrow') + '</a>' : '<span></span>';

    var main = document.querySelector('main, [role=main]') || document.querySelector('h1');
    var skip;
    if (main) {
      if (!main.id) main.id = 'book-main';
      if (!main.hasAttribute('tabindex')) main.tabIndex = -1;
      skip = document.createElement('a');
      skip.className = 'book-skip';
      skip.href = '#' + main.id;
      skip.textContent = '跳到正文';
    }

    var bar = document.createElement('header');
    bar.id = 'agent-book-top';
    bar.innerHTML = topBar(crumb, position);

    var sidebar = document.createElement('aside');
    sidebar.id = 'agent-book-sidebar';
    sidebar.innerHTML = sidebarHeading() + '<nav aria-label="章节目录">' + sidebarHtml(d.key, activeFile) +
      '</nav><a class="sidebar-projects" href="' + root + 'projects/index.html">独立项目' + icon('diagonal') + '</a>';
    var selectedLink = sidebar.querySelector('[aria-current="page"]');

    var scrim = document.createElement('button');
    scrim.type = 'button';
    scrim.id = 'agent-book-scrim';
    scrim.tabIndex = -1;
    scrim.setAttribute('aria-label', '关闭章节目录');
    document.body.prepend(bar, sidebar, scrim);
    if (skip) document.body.prepend(skip);

    if (isChapter) {
      var progress = document.createElement('div');
      progress.id = 'agent-book-progress';
      progress.setAttribute('aria-hidden', 'true');
      progress.innerHTML = '<i style="width:' + Math.round((loc.index + 1) / n * 100) + '%"></i>';
      bar.appendChild(progress);
    }

    var bottom = document.createElement('nav');
    bottom.id = 'agent-book-bottom';
    bottom.setAttribute('aria-label', '阅读导航');
    bottom.innerHTML = left + '<span class="bottom-position">' + position + '</span>' + right;
    document.body.appendChild(bottom);

    var styleUrl = new URL('assets/agent-book.css', root);
    var assetVersion = new URL(script.src).searchParams.get('v');
    if (assetVersion) styleUrl.searchParams.set('v', assetVersion);
    if (!Array.prototype.some.call(document.querySelectorAll('link[rel="stylesheet"]'), function (link) { return link.href === styleUrl.href; })) {
      var style = document.createElement('link');
      style.rel = 'stylesheet';
      style.href = styleUrl.href;
      document.head.appendChild(style);
    }
    document.body.classList.add('agent-book-enabled');
    function revealChapter() {
      if (!selectedLink || !sidebar.clientHeight) return;
      var top = selectedLink.getBoundingClientRect().top - sidebar.getBoundingClientRect().top;
      if (top < 0 || top > sidebar.clientHeight - 64) sidebar.scrollTop += top - 94;
    }
    requestAnimationFrame(revealChapter);
    if (style) style.addEventListener('load', revealChapter, { once: true });

    wireSidebar();
    mountTheme();
    if (isChapter) {
      restoreScroll(d, loc.index);
      document.addEventListener('keydown', function (e) {
        if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey ||
          (e.target && e.target.closest('input, textarea, select, button, summary, a, [contenteditable]'))) return;
        if (e.key === 'ArrowLeft' && prev) location.href = root + prev;
        if (e.key === 'ArrowRight' && next) location.href = root + next;
      });
    }
    return true;
  }

  function mountTheme() {
    var button = document.getElementById('theme-switch-btn');
    var panel = document.getElementById('theme-switch-panel');
    var top = document.getElementById('agent-book-top');
    if (!button || !panel || !top) return;
    var actions = document.createElement('div');
    actions.className = 'book-theme';
    button.innerHTML = '<svg class="book-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">' +
      '<circle cx="10" cy="10" r="6.5"/><path d="M10 3.5a6.5 6.5 0 0 1 0 13Z" fill="currentColor"/></svg>';
    button.setAttribute('aria-controls', panel.id);
    actions.append(button, panel);
    top.appendChild(actions);
    button.setAttribute('aria-haspopup', 'menu');
    var options = Array.from(panel.querySelectorAll('button'));
    options.forEach(function (option) {
      option.setAttribute('aria-checked', String(option.classList.contains('on')));
      option.tabIndex = -1;
      option.addEventListener('click', function () {
        button.focus();
        panel.classList.remove('open');
      });
    });
    function focusOption(which) { (options[which] || options[0]).focus(); }
    button.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      panel.classList.add('open');
      focusOption(e.key === 'ArrowUp' ? options.length - 1 : 0);
    });
    panel.addEventListener('keydown', function (e) {
      var i = options.indexOf(document.activeElement);
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        button.focus();
        panel.classList.remove('open');
        return;
      }
      if (e.key === 'Tab') { button.focus(); panel.classList.remove('open'); return; }
      var destinations = { ArrowDown: (i + 1) % options.length,
        ArrowUp: (i + options.length - 1) % options.length, Home: 0, End: options.length - 1 };
      if (!Object.prototype.hasOwnProperty.call(destinations, e.key)) return;
      e.preventDefault();
      focusOption(destinations[e.key]);
    });
    actions.addEventListener('focusout', function (e) {
      if (e.relatedTarget && !actions.contains(e.relatedTarget)) panel.classList.remove('open');
    });
    button.addEventListener('click', function () {
      if (panel.classList.contains('open')) (panel.querySelector('.on') || options[0]).focus();
    });
    new MutationObserver(function () {
      button.setAttribute('aria-expanded', String(panel.classList.contains('open')));
    }).observe(panel, { attributes: true, attributeFilter: ['class'] });
  }

  function wireSidebar() {
    var toggle = document.getElementById('agent-book-toggle');
    var scrim = document.getElementById('agent-book-scrim');
    var sidebar = document.getElementById('agent-book-sidebar');
    if (!toggle || !scrim || !sidebar) return;
    var narrow = window.matchMedia('(max-width: 960px)');
    var openClass = 'agent-book-sidebar-open';
    function setSidebar(open, returnFocus) {
      document.body.classList.toggle(openClass, open);
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', open ? '关闭章节目录' : '打开章节目录');
      sidebar.inert = narrow.matches && !open;
      if (open) {
        var first = sidebar.querySelector('[aria-current="page"]') || sidebar.querySelector('summary');
        if (first) requestAnimationFrame(function () {
          if (document.body.classList.contains(openClass)) first.focus();
        });
      } else if (returnFocus) {
        toggle.focus();
      }
    }
    setSidebar(false, false);
    narrow.addEventListener('change', function () { setSidebar(false, false); });
    toggle.addEventListener('click', function () {
      var open = document.body.classList.contains(openClass);
      setSidebar(!open, open);
    });
    scrim.addEventListener('click', function () { setSidebar(false, true); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && document.body.classList.contains(openClass)) setSidebar(false, true);
    });
    document.addEventListener('focusin', function (e) {
      if (document.body.classList.contains(openClass) && e.target !== toggle && !sidebar.contains(e.target)) {
        setSidebar(false, false);
      }
    });
    sidebar.addEventListener('click', function (e) {
      if (narrow.matches && e.target.closest('a')) setSidebar(false, false);
    });
  }

  /* ---------- 每域的滚动位置记忆 ---------- */
  function restoreScroll(d, i) {
    var key = d.stateKey || 'book-reading-state';
    var state;
    try { state = JSON.parse(localStorage.getItem(key) || '{}')[String(i + 1)]; } catch (e) { state = null; }
    if (!state) return;
    var attempts = 0;
    function apply() {
      var sb = document.getElementById('agent-book-sidebar');
      if (sb && getComputedStyle(sb).position !== 'fixed' && attempts++ < 60) { requestAnimationFrame(apply); return; }
      if (state.windowY) window.scrollTo(state.windowX || 0, state.windowY);
    }
    requestAnimationFrame(apply);
  }
  function persistScroll(d, i) {
    var key = d.stateKey || 'book-reading-state';
    var states;
    try { states = JSON.parse(localStorage.getItem(key) || '{}'); } catch (e) {}
    if (!states || typeof states !== 'object' || Array.isArray(states)) states = {};
    states[String(i + 1)] = { windowX: window.scrollX || 0, windowY: window.scrollY || document.documentElement.scrollTop || 0 };
    try { localStorage.setItem(key, JSON.stringify(states)); } catch (e) {}
  }

  function init() {
    if (!hub()) {
      var loc = locate();
      if (loc) {
        shell();
        if (loc.kind === 'chapter') {
          var timer;
          function save() { clearTimeout(timer); timer = setTimeout(function () { persistScroll(loc.domain, loc.index); }, 200); }
          window.addEventListener('scroll', save, { passive: true });
          window.addEventListener('pagehide', function () { persistScroll(loc.domain, loc.index); });
        }
      }
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
