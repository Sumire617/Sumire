/* 站点导航模板渲染：[data-chrome="site-head"] 占位符 → 品牌行 + 栏目导航 + 全部章节下拉 */
(function () {
  'use strict';
  var me = document.currentScript;
  if (!me) return;
  var root = new URL('../', me.src).href;
  var BOOK = window.BOOK;
  if (!BOOK || !BOOK.chapters) { console.error('chrome.js: window.BOOK 缺失'); return; }

  var here = decodeURIComponent(location.href).split('#')[0].split('?')[0].replace(/\\/g, '/').toLowerCase();
  function href(f) { return root + f; }
  function isOn(f) { return here === href(f).replace(/\\/g, '/').toLowerCase(); }

  var host = document.querySelector('[data-chrome="site-head"]');
  if (!host) return;

  var nav = BOOK.siteNav.map(function (n) {
    return '<a href="' + href(n.file) + '"' + (isOn(n.file) ? ' class="on"' : '') + '>' + n.label + '</a>';
  }).join('');

  // 全部章节下拉：主领域按 group 分段，其它领域整段追加
  var menu = '';
  (BOOK.domains || []).forEach(function (d, di) {
    var list = d.primary ? BOOK.chapters : d.chapters;
    if (!list || !list.length) return;
    if (di > 0) menu += '<div class="sep"></div>';
    menu += list.map(function (c, i) {
      var sep = (d.primary && i > 0 && c.group !== list[i - 1].group) ? '<div class="sep"></div>' : '';
      var on = isOn(c.file) ? ' class="on"' : '';
      return sep + '<a href="' + href(c.file) + '"' + on + '><span>' + c.no + '</span>' + c.title + '</a>';
    }).join('');
  });

  host.outerHTML =
    '<header class="site-head">' +
    '<a class="brand" href="' + href('index.html') + '"><b>AGENT</b><span>历史 × 工程</span></a>' +
    '<nav class="site-nav">' + nav + '</nav>' +
    '<details class="chapters"><summary>全部章节</summary><div class="chapter-menu">' + menu + '</div></details>' +
    '</header>';
})();
