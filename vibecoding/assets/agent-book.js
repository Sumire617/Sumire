(function () {
  'use strict';
  var chapters = (window.BOOK && window.BOOK.chapters ? window.BOOK.chapters : [])
    .filter(function (c) { return !c.ancillary; })
    .map(function (c, i) { return { title: c.title, target: c.file, no: i + 1 }; });
  var KEY='agent-book-last-chapter', STATE_KEY='agent-book-reading-state', KEY_READ='agent-book-read';
  function storeGet(){try{return Number(localStorage.getItem(KEY)||0)}catch(_){return 0}}
  function storeSet(n){try{localStorage.setItem(KEY,String(n))}catch(_){}}
  function readStates(){try{return JSON.parse(localStorage.getItem(STATE_KEY)||'{}')}catch(_){return {}}}
  function readSet(){try{return JSON.parse(localStorage.getItem(KEY_READ)||'[]')}catch(_){return []}}
  function markRead(n){var r=readSet(); if(n>0 && r.indexOf(n)<0){r.push(n); try{localStorage.setItem(KEY_READ,JSON.stringify(r))}catch(_){}}}
  function scrollables(){return Array.prototype.slice.call(document.querySelectorAll('body *')).filter(function(el){var s=getComputedStyle(el);return (s.overflowY==='auto'||s.overflowY==='scroll')&&el.scrollHeight>el.clientHeight+4})}
  var script=document.currentScript, root=new URL('../',script.src).href;
  function chapterUrl(i){return root+chapters[i].target;}
  function esc(s){return String(s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
  function home(){
    var host=document.getElementById('agent-book-home'); if(!host)return false;
    var saved=storeGet(), rd=readSet(), menu=chapters.map(function(c,i){var done=rd.indexOf(i+1)>=0;var num=done?'✓':String(i+1).padStart(2,'0');return '<a href="'+chapterUrl(i)+'"'+(done?' class="read"':'')+'><i>'+num+'</i><span>'+esc(c.title)+'</span></a>'}).join('');
    host.className='agent-book-home';
    document.body.classList.add('agent-book-home-enabled');
    host.innerHTML='<aside id="agent-book-sidebar"><div class="sidebar-heading"><b>全书目录</b><span>'+chapters.length+' 节</span></div><nav>'+menu+'</nav></aside><button type="button" id="agent-book-scrim" aria-label="关闭章节目录"></button><header id="agent-book-top"><button type="button" id="agent-book-toggle" aria-expanded="false" aria-controls="agent-book-sidebar" aria-label="打开章节目录">☰</button><span class="brand">AGENT</span><span class="current">从语言模型到会行动的 Agent</span><span class="position">连续阅读</span></header><main class="book-reading-home"><p class="eyebrow">AGENT · 连续阅读</p><h1>从语言模型<br>到会行动的 Agent</h1><p class="lead">沿着 '+chapters.length+' 节，从能力演进读到运行机制与工程实践。选择左侧目录中的章节即可开始；阅读进度保存在当前浏览器。</p>'+'<div class="read-progress"><i style="width:'+Math.round(rd.length/chapters.length*100)+'%"></i></div><p class="read-count">已读 '+rd.length+' / '+chapters.length+' 节</p>'+(saved?'<p class="saved-progress">上次读到第 '+Math.min(chapters.length,Math.max(1,saved))+' 节。可直接从侧边目录选择章节继续。</p>':'')+'<section class="book-home-links"><h2>相关内容</h2><a href="agent/index.html">工程原页</a><a href="agent/Glossary.html">术语表</a><a href="projects/index.html">独立项目</a></section></main>';
    var toggle=document.getElementById('agent-book-toggle'),scrim=document.getElementById('agent-book-scrim');
    function setSidebar(open){document.body.classList.toggle('agent-book-sidebar-open',open);toggle.setAttribute('aria-expanded',String(open));toggle.setAttribute('aria-label',open?'关闭章节目录':'打开章节目录');var sb=document.getElementById('agent-book-sidebar');if(open){var fl=sb&&sb.querySelector('nav a');if(fl)fl.focus()}else if(sb&&sb.contains(document.activeElement)){toggle.focus()}}
    toggle.addEventListener('click',function(){setSidebar(!document.body.classList.contains('agent-book-sidebar-open'))});
    scrim.addEventListener('click',function(){setSidebar(false)});
    document.addEventListener('keydown',function(e){if(e.key==='Escape')setSidebar(false)});


    return true;
  }
  function persistReading(i, elements){
    var states=readStates();
    states[String(i+1)]={version:4,windowX:window.scrollX||0,windowY:window.scrollY||document.documentElement.scrollTop||0,containers:elements.map(function(el){return {top:el.scrollTop||0,left:el.scrollLeft||0}})};
    try{localStorage.setItem(STATE_KEY,JSON.stringify(states))}catch(_){}
  }
  function restoreReading(i, elements){
    var state=readStates()[String(i+1)], attempts=0;
    function applyWhenReady(){
      var sidebar=document.getElementById('agent-book-sidebar');
      if(sidebar&&getComputedStyle(sidebar).position!=='fixed'&&attempts++<60){requestAnimationFrame(applyWhenReady);return}
      if(state)window.scrollTo(state.windowX||0,state.windowY||0);
      if(state&&state.version===4)(state.containers||[]).forEach(function(pos,n){if(elements[n]){elements[n].scrollTop=pos.top||0;elements[n].scrollLeft=pos.left||0}});
      if(sidebar){var active=sidebar.querySelector('[aria-current="page"]');if(active){if(!state||state.version!==4)sidebar.scrollTop=Math.max(0,active.offsetTop-sidebar.clientHeight/2);var sr=sidebar.getBoundingClientRect(),ar=active.getBoundingClientRect(),visibleTop=sr.top+58,visibleBottom=sr.bottom-8;if(ar.top<visibleTop)sidebar.scrollTop-=visibleTop-ar.top;else if(ar.bottom>visibleBottom)sidebar.scrollTop+=ar.bottom-visibleBottom}}
    }
    requestAnimationFrame(applyWhenReady);
  }
  function current(){
    var path=decodeURIComponent(location.pathname).replace(/\\/g,'/'), match=path.match(/agent\/History\.html$/i), i=-1;
    if(match){return 0;}
    chapters.forEach(function(c,j){if(path.toLowerCase().endsWith('/'+c.target.split('?')[0].toLowerCase()))i=j});
    return i;
  }
  function attach(){
    var i=current();if(i<0)return;
    storeSet(i+1);markRead(i+1);document.body.classList.add('agent-book-enabled');
    var style=document.createElement('link');style.rel='stylesheet';style.href=root+'assets/agent-book.css';document.head.appendChild(style);
    var rd=readSet(); var menu=chapters.map(function(c,j){var done=rd.indexOf(j+1)>=0;var num=done&&j!==i?'✓':String(j+1).padStart(2,'0');return '<a href="'+chapterUrl(j)+'"'+(done?' class="read"':'')+(j===i?' aria-current="page"':'')+'><i>'+num+'</i><span>'+esc(c.title)+'</span></a>'}).join('');
    var sidebar=document.createElement('aside');sidebar.id='agent-book-sidebar';sidebar.innerHTML='<div class="sidebar-heading"><b>全书目录</b><span>已读 '+rd.length+' / '+chapters.length+'</span></div><div class="read-bar"><i style="width:'+(chapters.length?Math.round(rd.length/chapters.length*100):0)+'%"></i></div><nav>'+menu+'</nav>';
    var scrim=document.createElement('button');scrim.type='button';scrim.id='agent-book-scrim';scrim.setAttribute('aria-label','关闭章节目录');
    var bar=document.createElement('div');bar.id='agent-book-top';bar.innerHTML='<button type="button" id="agent-book-toggle" aria-expanded="false" aria-controls="agent-book-sidebar" aria-label="打开章节目录">☰</button><a class="brand" href="'+root+'index.html">AGENT</a><span class="current">'+esc(chapters[i].title)+'</span><span class="position">'+(i+1)+' / '+chapters.length+'</span>';
    var progress=document.createElement('div');progress.id='agent-book-progress';progress.innerHTML='<i style="width:'+((i+1)/chapters.length*100)+'%"></i>';
    var bottom=document.createElement('div');bottom.id='agent-book-bottom';bottom.innerHTML=(i?'<a href="'+chapterUrl(i-1)+'">← 上一节</a>':'<span></span>')+'<span class="bottom-position">'+(i+1)+' / '+chapters.length+'</span>'+(i<chapters.length-1?'<a href="'+chapterUrl(i+1)+'">下一节 →</a>':'<a href="'+root+'index.html">回扉页</a>');
    document.body.appendChild(sidebar);document.body.appendChild(scrim);document.body.appendChild(bar);document.body.appendChild(progress);document.body.appendChild(bottom);
    var toggle=bar.querySelector('#agent-book-toggle');
    function setSidebar(open){document.body.classList.toggle('agent-book-sidebar-open',open);toggle.setAttribute('aria-expanded',String(open));toggle.setAttribute('aria-label',open?'关闭章节目录':'打开章节目录');var sb=document.getElementById('agent-book-sidebar');if(open){var fl=sb&&sb.querySelector('nav a');if(fl)fl.focus()}else if(sb&&sb.contains(document.activeElement)){toggle.focus()}}
    toggle.addEventListener('click',function(){setSidebar(!document.body.classList.contains('agent-book-sidebar-open'))});
    scrim.addEventListener('click',function(){setSidebar(false)});
    sidebar.querySelectorAll('nav a').forEach(function(link){link.addEventListener('click',function(){setSidebar(false)})});
    var elements=[], timer, styleAttempts=0;
    function queueSave(){clearTimeout(timer);timer=setTimeout(function(){persistReading(i,elements)},140)}
    window.addEventListener('scroll',queueSave,{passive:true});
    window.addEventListener('pagehide',function(){clearTimeout(timer);persistReading(i,elements)});
    function bindScrollables(){
      if(getComputedStyle(sidebar).position!=='fixed'&&styleAttempts++<60){requestAnimationFrame(bindScrollables);return}
      elements=scrollables();
      elements.forEach(function(el){el.addEventListener('scroll',queueSave,{passive:true})});
      restoreReading(i,elements);
    }
    requestAnimationFrame(bindScrollables);
    document.addEventListener('keydown',function(e){if(e.key==='Escape'){setSidebar(false);return}if(e.target&&/INPUT|TEXTAREA/.test(e.target.tagName))return;if(e.key==='ArrowLeft'&&i>0)location.href=chapterUrl(i-1);if(e.key==='ArrowRight'&&i<chapters.length-1)location.href=chapterUrl(i+1)});
  }
  if(!home())attach();
}());
