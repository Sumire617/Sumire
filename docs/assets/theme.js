/* vibecoding 主题切换 · head 同步应用（避免闪色）+ 右下角切换器 */
(function () {
  'use strict';
  var KEY = 'site-theme';
  var THEMES = [
    { id: 'coral-noir', name: '珊瑚暗夜 · 默认', dot: '#f0883e', bg: '#0b0f14' },
    { id: 'phosphor',   name: '磷光终端',       dot: '#4ade80', bg: '#070a07' },
    { id: 'blueprint',  name: '蓝图',           dot: '#f2c14e', bg: '#0c1526' },
    { id: 'ink-paper',  name: '纸墨朱批',       dot: '#c23c1f', bg: '#f2efe8' },
    { id: 'glacier',    name: '冰川',           dot: '#0d7f8f', bg: '#edf1f5' }
  ];
  function current() {
    try { return localStorage.getItem(KEY) || 'coral-noir'; } catch (e) { return 'coral-noir'; }
  }
  function apply(id) {
    if (id === 'coral-noir') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = id;
    try { localStorage.setItem(KEY, id); } catch (e) {}
    var panel = document.getElementById('theme-switch-panel');
    if (panel) panel.querySelectorAll('button').forEach(function (b) {
      var on = b.dataset.id === id;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
  }
  apply(current());

  function build() {
    if (document.getElementById('theme-switch-btn')) return;
    var btn = document.createElement('button');
    btn.id = 'theme-switch-btn'; btn.type = 'button';
    btn.setAttribute('aria-label', '更换主题'); btn.title = '更换主题';
    btn.setAttribute('aria-expanded', 'false'); btn.textContent = '◐';
    var panel = document.createElement('div');
    panel.id = 'theme-switch-panel'; panel.setAttribute('role', 'menu');
    panel.innerHTML = '<div class="ts-title">THEME · 主题</div>' + THEMES.map(function (t) {
      return '<button type="button" role="menuitemradio" aria-checked="false" data-id="' + t.id + '">' +
        '<i style="background:' + t.dot + ';box-shadow:inset 0 0 0 2px ' + t.bg + '"></i>' +
        '<span>' + t.name + '</span></button>';
    }).join('');
    document.body.appendChild(panel);
    document.body.appendChild(btn);
    panel.querySelectorAll('button').forEach(function (b) {
      b.classList.toggle('on', b.dataset.id === current());
      b.addEventListener('click', function () { apply(b.dataset.id); });
    });
    btn.addEventListener('click', function () {
      panel.classList.toggle('open');
      btn.setAttribute('aria-expanded', String(panel.classList.contains('open')));
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') panel.classList.remove('open');
    });
    document.addEventListener('click', function (e) {
      if (!panel.classList.contains('open')) return;
      if (!panel.contains(e.target) && !btn.contains(e.target)) panel.classList.remove('open');
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
  else build();
})();
