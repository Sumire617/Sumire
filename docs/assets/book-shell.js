/* 通用阅读壳 —— 支持任意多个领域，数据源是 book-data.js 的 BOOK.domains。
   层级：根扉页(index.html) → 领域目录页(agent/index.html · mysql/index.html) → 章节页
   顶栏品牌 = 回到上一级；侧栏按领域折叠成下拉；上一节/下一节只在当前领域内走。 */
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
  function readSetOf(k) { try { return JSON.parse(localStorage.getItem(k) || '[]'); } catch (e) { return []; } }
  function markRead(k, n) {
    var r = readSetOf(k);
    if (n > 0 && r.indexOf(n) < 0) { r.push(n); try { localStorage.setItem(k, JSON.stringify(r)); } catch (e) {} }
  }
  function nowPath() { return decodeURIComponent(location.pathname).replace(/\\/g, '/').toLowerCase(); }
  function isFile(path, file) { return path.endsWith('/' + String(file).toLowerCase()); }
  function no2(no) { var s = String(no); return s.length > 1 ? s : s.padStart(2, '0'); }
  function cn(n) { return ['零','一','两','三','四','五','六','七','八','九'][n] || String(n); }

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
  function sidebarHtml(activeKey) {
    return DOMAINS.map(function (d) {
      var items = d.chapters.map(function (c, i) {
        var ok = done(d, i);
        return '<a href="' + root + c.file + '"' + (ok ? ' class="read"' : '') +
          '><i>' + (ok ? '✓' : no2(c.no)) + '</i><span>' + esc(c.title) + '</span></a>';
      }).join('');
      var extra = (d.extra || []).map(function (x) {
        return '<a href="' + root + x.file + '" class="extra"><i>·</i><span>' + esc(x.label) + '</span></a>';
      }).join('');
      return '<details class="domain"' + (d.key === activeKey ? ' open' : '') + '>' +
        '<summary><b>' + esc(d.label) + '</b><span>' + doneCount(d) + '/' + d.chapters.length + '</span></summary>' +
        items + extra + '</details>';
    }).join('');
  }

  /* ---------- 根扉页：多领域目录 ---------- */
  // 接着读：优先上次读到的章节，其次第一篇没读的；都没有就返回 null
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
    for (var k2 = 0; k2 < DOMAINS.length; k2++) {
      var d2 = DOMAINS[k2];
      for (var i2 = 0; i2 < d2.chapters.length; i2++) {
        if (!done(d2, i2)) return { d: d2, c: d2.chapters[i2], last: false };
      }
    }
    return null;
  }

  function hub() {
    var host = document.getElementById('book-home');
    if (!host) return false;
    var total = 0, readTotal = 0;
    DOMAINS.forEach(function (d) { total += d.chapters.length; readTotal += doneCount(d); });
    var cards = DOMAINS.map(function (d) {
      var items = d.chapters.map(function (c, i) {
        var ok = done(d, i);
        return '<a href="' + root + c.file + '"' + (ok ? ' class="read"' : '') +
          '><i>' + esc(c.no) + '</i><span>' + esc(c.title) + '</span></a>';
      }).join('');
      var extra = (d.extra || []).map(function (x) {
        return '<a href="' + root + x.file + '">' + esc(x.label) + ' →</a>';
      }).join('');
      var pct = d.chapters.length ? Math.round(doneCount(d) / d.chapters.length * 100) : 0;
      return '<article class="book-domain" data-domain="' + d.key + '">' +
        '<header><b>' + esc(d.label) + '</b><span>' + esc(d.title) + '</span>' +
        '<em>已读 ' + doneCount(d) + ' / ' + d.chapters.length + '</em></header>' +
        '<div class="dom-bar"><i style="width:' + pct + '%"></i></div>' +
        '<p class="dom-desc">' + esc(d.desc) + '</p>' +
        '<div class="dom-grid">' + (items || '<span class="dom-empty">暂无章节</span>') + '</div>' +
        (extra ? '<footer>' + extra + '</footer>' : '') + '</article>';
    }).join('');
    var next = nextRead();
    var nextHtml = next
      ? '<a class="read-next" href="' + root + next.c.file + '">' +
          '<span class="rn-k">' + (next.last ? '上次读到' : '接着读') + '</span>' +
          '<span class="rn-t">' + esc(next.d.label) + ' · ' + esc(next.c.title) + '</span>' +
          '<span class="rn-go">→</span></a>'
      : '';
    host.className = 'agent-book-home';
    document.body.classList.add('agent-book-home-enabled');
    host.innerHTML =
      '<aside id="agent-book-sidebar"><div class="sidebar-heading"><b>全部章节</b><span>' +
        total + ' 节 · ' + DOMAINS.length + ' 领域</span></div><nav>' + sidebarHtml(DOMAINS[0] ? DOMAINS[0].key : '') + '</nav></aside>' +
      '<button type="button" id="agent-book-scrim" aria-label="关闭章节目录"></button>' +
      '<header id="agent-book-top"><button type="button" id="agent-book-toggle" aria-expanded="false" ' +
        'aria-controls="agent-book-sidebar" aria-label="打开章节目录">☰</button>' +
        '<span class="brand">读书</span><span class="current">' +
        DOMAINS.map(function (d) { return esc(d.label); }).join(' · ') + '</span>' +
        '<span class="position">已读 ' + readTotal + ' / ' + total + '</span></header>' +
      '<main class="book-reading-home">' +
        '<p class="eyebrow">READING · ' + DOMAINS.length + ' 个领域 · ' + total + ' 章</p>' +
        nextHtml +
        '<div class="read-progress"><i style="width:' + (total ? Math.round(readTotal / total * 100) : 0) + '%"></i></div>' +
        '<p class="read-count">已读 ' + readTotal + ' / ' + total + ' 章</p>' +
        '<section class="book-domains">' + cards + '</section>' +
        '<section class="book-home-links"><h2>相关内容</h2>' +
          '<a href="agent/History.html">发展史</a><a href="agent/Glossary.html">术语表</a>' +
          '<a href="projects/index.html">独立项目</a></section>' +
      '</main>';
    wireSidebar();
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
    var n = d.chapters.length;
    var parent = (isChapter || isExtra) ? root + d.home : root + 'index.html';
    var parentLabel = isChapter || isExtra ? '' : '全部领域';

    var head, bottom;
    if (isChapter) {
      head = '<a class="brand" href="' + parent + '">' + esc(d.label) + '</a>' +
        '<span class="current">' + esc(c.title) + '</span>' +
        '<span class="position">' + (loc.index + 1) + ' / ' + n + '</span>';
      var prev = loc.index > 0 ? root + d.chapters[loc.index - 1].file : null;
      var next = loc.index < n - 1 ? root + d.chapters[loc.index + 1].file : root + d.home;
      bottom = (prev ? '<a href="' + prev + '">← 上一节</a>' : '<span></span>') +
        '<span class="bottom-position">' + (loc.index + 1) + ' / ' + n + '</span>' +
        '<a href="' + next + '">' + (loc.index < n - 1 ? '下一节 →' : '回领域目录 →') + '</a>';
    } else if (isExtra) {
      var x = d.extra[loc.index];
      head = '<a class="brand" href="' + parent + '">' + esc(d.label) + '</a>' +
        '<span class="current">' + esc(x.label) + '</span><span class="position">附录</span>';
      bottom = '<a href="' + root + 'index.html">← 全部领域</a>' +
        '<span class="bottom-position">附录</span>' +
        '<a href="' + root + d.home + '">回领域目录 →</a>';
    } else {
      head = '<a class="brand" href="' + parent + '">' + esc(d.label) + '</a>' +
        '<span class="current">' + esc(d.title) + '</span>' +
        '<span class="position">' + n + ' 章</span>';
      var first = d.chapters.length ? root + d.chapters[0].file : null;
      bottom = '<a href="' + root + 'index.html">← ' + (parentLabel || '全部领域') + '</a>' +
        '<span class="bottom-position">' + n + ' 章</span>' +
        (first ? '<a href="' + first + '">开始阅读 →</a>' : '<span></span>');
    }

    var bar = document.createElement('div');
    bar.id = 'agent-book-top';
    bar.innerHTML =
      '<button type="button" id="agent-book-toggle" aria-expanded="false" aria-controls="agent-book-sidebar" ' +
        'aria-label="打开章节目录">☰</button>' + head;
    document.body.appendChild(bar);

    var sidebar = document.createElement('aside');
    sidebar.id = 'agent-book-sidebar';
    sidebar.innerHTML =
      '<div class="sidebar-heading"><b>全部章节</b><span>' + n + ' 节 · ' + DOMAINS.length + ' 领域</span></div>' +
      '<div class="read-bar"><i style="width:' + (n ? Math.round(doneCount(d) / n * 100) : 0) + '%"></i></div>' +
      '<nav>' + sidebarHtml(d.key) + '</nav>';
    document.body.appendChild(sidebar);

    var scrim = document.createElement('button');
    scrim.type = 'button'; scrim.id = 'agent-book-scrim'; scrim.setAttribute('aria-label', '关闭章节目录');
    document.body.appendChild(scrim);

    var progress = document.createElement('div');
    progress.id = 'agent-book-progress';
    progress.innerHTML = '<i style="width:' + (isChapter ? Math.round((loc.index + 1) / n * 100) : 0) + '%"></i>';
    document.body.appendChild(progress);

    var bottomEl = document.createElement('div');
    bottomEl.id = 'agent-book-bottom';
    bottomEl.innerHTML = bottom;
    document.body.appendChild(bottomEl);

    var style = document.createElement('link');
    style.rel = 'stylesheet'; style.href = root + 'assets/agent-book.css';
    document.head.appendChild(style);
    document.body.classList.add('agent-book-enabled');

    wireSidebar();
    if (isChapter) {
      markRead(d.readKey, loc.index + 1);
      try { localStorage.setItem('book-last', JSON.stringify({ file: c.file })); } catch (e) {}
      restoreScroll(d, loc.index);
      document.addEventListener('keydown', function (e) {
        if (e.target && /INPUT|TEXTAREA/.test(e.target.tagName)) return;
        if (e.key === 'ArrowLeft' && loc.index > 0) location.href = root + d.chapters[loc.index - 1].file;
        if (e.key === 'ArrowRight' && loc.index < n - 1) location.href = root + d.chapters[loc.index + 1].file;
      });
    }
    return true;
  }

  function wireSidebar() {
    var toggle = document.getElementById('agent-book-toggle');
    var scrim = document.getElementById('agent-book-scrim');
    if (!toggle || !scrim) return;
    function setSidebar(open) {
      document.body.classList.toggle('agent-book-sidebar-open', open);
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', open ? '关闭章节目录' : '打开章节目录');
      var sb = document.getElementById('agent-book-sidebar');
      if (open) { var fl = sb && sb.querySelector('nav a'); if (fl) fl.focus(); }
      else if (sb && sb.contains(document.activeElement)) toggle.focus();
    }
    toggle.addEventListener('click', function () {
      setSidebar(!document.body.classList.contains('agent-book-sidebar-open'));
    });
    scrim.addEventListener('click', function () { setSidebar(false); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') setSidebar(false);
    });
    var sb = document.getElementById('agent-book-sidebar');
    if (sb) sb.querySelectorAll('nav a').forEach(function (link) {
      link.addEventListener('click', function () { setSidebar(false); });
    });
  }

  /* ---------- 每域的滚动位置记忆 ---------- */
  function scrollables() {
    return Array.prototype.slice.call(document.querySelectorAll('body *')).filter(function (el) {
      var s = getComputedStyle(el);
      return (s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 4;
    });
  }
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
    try { states = JSON.parse(localStorage.getItem(key) || '{}'); } catch (e) { states = {}; }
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
