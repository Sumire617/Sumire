(async function () {
const fs=require('node:fs/promises'), http=require('node:http'), path=require('node:path'), os=require('node:os'), assert=require('node:assert/strict'), cp=require('node:child_process');
const root=path.resolve(__dirname, '../../..'), prefix='/Sumire/';
const chrome=process.env.CHROME_PATH || (process.platform === 'win32'
  ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  : 'chromium');

const server=http.createServer(async(req,res)=>{
  try{
    const u=new URL(req.url,'http://localhost');
    if(!u.pathname.startsWith(prefix)){res.writeHead(404).end();return;}
    let rel=decodeURIComponent(u.pathname.slice(prefix.length));
    if(!rel||rel.endsWith('/')) rel+='index.html';
    const file=path.resolve(root,rel);
    if(path.relative(root,file).startsWith('..') || path.isAbsolute(path.relative(root,file))){res.writeHead(403).end();return;}
    const ext=path.extname(file);
    const types={'.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.json':'application/json','.png':'image/png','.woff2':'font/woff2','.jpeg':'image/jpeg','.jpg':'image/jpeg','.webp':'image/webp'};
    const data=await fs.readFile(file);
    res.writeHead(200,{'content-type': (types[ext]||'application/octet-stream')+'; charset=utf-8'}).end(data);
  }catch(e){res.writeHead(404).end();}
});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function eventually(fn,label){for(let i=0;i<100;i++){try{let v=await fn();if(v)return v;}catch(e){} await pause(60);}throw Error(label);}
const profile=await fs.mkdtemp(path.join(os.tmpdir(),'sumire-chrome-'));
let child, socket;
try {
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+server.address().port;
  child=cp.spawn(chrome,['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{windowsHide:true,stdio:'ignore'});
  const port=(await eventually(()=>fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8'),'Chrome startup')).split('\n')[0].trim();
  const targets=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
  socket=new WebSocket(targets.find(t=>t.type==='page').webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  let seq=0, requests=new Map(), errs=[], badAssets=[];
  socket.addEventListener('message', ev=>{
    const m=JSON.parse(ev.data);
    if(m.id&&requests.has(m.id)){let [resolve,reject]=requests.get(m.id);requests.delete(m.id);m.error?reject(Error(m.error.message)):resolve(m.result);}
    if(m.method==='Runtime.exceptionThrown') errs.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);
    if(m.method==='Network.responseReceived' && m.params.response.status>=400 && m.params.response.url.startsWith(origin)) badAssets.push(m.params.response.url);
  });
  function cdp(method,params={}){return new Promise((resolve,reject)=>{const id=++seq;requests.set(id,[resolve,reject]);socket.send(JSON.stringify({id,method,params}));});}
  async function get(s){const r=await cdp('Runtime.evaluate',{expression:s,returnByValue:true,awaitPromise:true}); if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text); return r.result.value;}
  await cdp('Network.enable'); await cdp('Network.setBlockedURLs',{urls:['https://*']}); await cdp('Page.enable'); await cdp('Runtime.enable');
  async function go(rel){let url=origin+prefix+rel;await cdp('Page.navigate',{url});await eventually(()=>get('location.href === '+JSON.stringify(url)+' && document.readyState === "complete"'),'Page load '+rel);}
  const clip=()=>get('({width:document.documentElement.clientWidth,scrollWidth:document.documentElement.scrollWidth})');


  const {pathToFileURL}=require('node:url');
  const guide='projects/arknights/';
  const viewport=(width,height=844)=>cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<500});
  const $=(selector)=>'document.querySelector('+JSON.stringify(selector)+')';
  const shown=(selector)=>get('!!'+$ (selector)+'?.getClientRects().length');
  const content=(selector)=>get($ (selector)+'?.textContent.trim()');
  const attribute=(selector,name)=>get($ (selector)+'.getAttribute('+JSON.stringify(name)+')');
  const count=(selector)=>get('document.querySelectorAll('+JSON.stringify(selector)+').length');
  const check=(expression,value)=>eventually(async()=>await get(expression)===value,expression+' should equal '+JSON.stringify(value));
  const focus=selector=>get($ (selector)+'.focus();true');
  const click=selector=>get($ (selector)+'.click();true');
  const input=(selector,value)=>get('(()=>{const input='+$ (selector)+';input.value='+JSON.stringify(value)+';input.dispatchEvent(new Event("input",{bubbles:true}));return true})()');
  const key=async(key,code,virtual)=>{
    const params={key,code,windowsVirtualKeyCode:virtual,nativeVirtualKeyCode:virtual};
    await cdp('Input.dispatchKeyEvent',{type:'keyDown',...params,...(key==='Enter'?{text:'\r',unmodifiedText:'\r'}:{})});
    await cdp('Input.dispatchKeyEvent',{type:'keyUp',...params});
  };
  const noOverflow=async(label)=>{
    const {width,scrollWidth}=await clip();
    assert.ok(scrollWidth<=width+1,label+' overflows '+width+'px viewport by '+(scrollWidth-width)+'px');
  };
  const slot=(n)=>'.slot[data-op="'+n+'"]';
  const adjust=(n,act)=>click(slot(n)+' [data-act="'+act+'"]');
  const add=(n)=>click('.pool-add[data-op="'+n+'"]');
  const search='#filters input';
  const poolRows='.poolop:not([hidden])';
  const catalogRows='.op:not([hidden])';
  const snapshot=()=>get('JSON.parse(localStorage.getItem("sg_comp_v1")||"[]")');
  const saves=()=>get('JSON.parse(localStorage.getItem("sg_comp_saves_v1")||"[]")');

  await cdp('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  for(const width of [320, 390, 768, 870, 871, 1024, 1440]){
    await viewport(width);
    for(const page of ['index','comp','operators','pacts','strategies','bosses']){
      await go(guide+page+'.html');
      await noOverflow(page);
      assert.equal(await shown('.nav-toggle'),width<=870);
      assert.equal(await count('#guide-nav [aria-current=page]'),1);
    }
    await go('projects/index.html');
    await noOverflow('project list');
  }
  console.log('Verified the project entrance and six guide pages at seven viewport widths.');

  const paneIds=['pool','lineup','pact'];
  const paneOffsets=()=>get('['+paneIds.map(id=>$ ('#'+id+'-scroll')+'.scrollTop').join(',')+']');
  const topOf=selector=>get($ (selector)+'.getBoundingClientRect().top');
  const fullyInView=selector=>get('(()=>{const box='+$ (selector)+'.getBoundingClientRect();return box.top>=0&&box.bottom<=innerHeight+1})()');
  for(const [width,height] of [[1440,900],[1024,640],[861,640],[860,640],[390,844],[320,568],[740,360]]){
    await viewport(width,height);
    await go(guide+'comp.html');
    assert.equal(await shown('.build-switch'),width<=860);
    assert.equal(await shown('#lineup-panel'),width>860);
    assert.equal(await shown('#pact-panel'),width>860);
    assert.ok(await get('document.documentElement.scrollHeight<=innerHeight+1'),width+'×'+height+' fits the screen');
    assert.ok(await get($ ('#pool-scroll')+'.clientHeight>=100'),width+'×'+height+' leaves room for the list');
    for(const selector of ['.buildbar','#filters','#pool-scroll']) assert.ok(await fullyInView(selector),selector);
  }

  const fillLineup=()=>get('localStorage.setItem("sg_comp_v1", JSON.stringify(OPS.slice(0,30).map((op,i)=>({n:op.n,cnt:1,field:i<20}))));true');
  const wheel=async(selector,deltaY)=>{
    const {x,y}=await get('(()=>{const box='+$ (selector)+'.getBoundingClientRect();return {x:Math.round(box.left+box.width/2),y:Math.round(box.top+box.height/2)}})()');
    await cdp('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:0,deltaY});
  };
  await fillLineup();
  await viewport(1024,640);
  await go(guide+'comp.html');
  const searchTop=await topOf(search), barTop=await topOf('.buildbar');
  for(const [index,id] of paneIds.entries()){
    const before=await paneOffsets();
    await wheel('#'+id+'-scroll',210);
    await eventually(async()=>(await paneOffsets())[index]>before[index],id+' responds to wheel');
    (await paneOffsets()).forEach((top,i)=>{if(i!==index)assert.equal(top,before[i]);});
  }
  assert.equal(await topOf(search),searchTop);
  assert.equal(await topOf('.buildbar'),barTop);
  assert.equal(await get('window.scrollY'),0);

  await viewport(390,640);
  await go(guide+'comp.html');
  const poolHeight=await get($ ('#pool-scroll')+'.clientHeight');
  await focus('.filter-advanced');
  await key('Enter','Enter',13);
  assert.equal(await shown('#filterDialog'),true);
  await click('#filterDialog button[data-value="谢拉格"]');
  assert.ok(await count(poolRows)>0 && await count(poolRows)<144);
  assert.equal(await get($ ('#pool-scroll')+'.clientHeight'),poolHeight);
  await key('Escape','Escape',27);
  assert.equal(await shown('#filterDialog'),false);
  assert.equal(await get('document.activeElement.classList.contains("filter-advanced")'),true);
  await click('.filter-reset');
  assert.equal(await count(poolRows),144);
  await get($ ('#pool-scroll')+'.scrollTop=395;true');
  const [poolTop]=await paneOffsets();
  assert.ok(poolTop>0);
  await focus('#pool-tab');
  await key('ArrowRight','ArrowRight',39);
  assert.equal(await get('document.activeElement.id'),'lineup-tab');
  assert.equal(await attribute('#lineup-tab','aria-selected'),'true');
  await key('End','End',35);
  assert.equal(await get('document.activeElement.id'),'pact-tab');
  await key('Home','Home',36);
  assert.equal(await get('document.activeElement.id'),'pool-tab');
  assert.equal((await paneOffsets())[0],poolTop);
  await key('ArrowRight','ArrowRight',39);
  const firstOp=await get($ ('.slot')+'.dataset.op');
  await adjust(firstOp,'inc');
  assert.equal(await get('document.activeElement.dataset.act'),'inc');
  await adjust(firstOp,'field');
  assert.equal(await get('document.activeElement.dataset.act'),'field');
  assert.equal(await get('document.activeElement.textContent'),'派上场');
  assert.ok(await get('(()=>{const box=document.activeElement.getBoundingClientRect(), pane='+$ ('#lineup-scroll')+'.getBoundingClientRect();return box.top>=pane.top && box.bottom<=pane.bottom})()'));
  assert.equal(await get('window.scrollY'),0);
  await get('localStorage.removeItem("sg_comp_v1");true');
  console.log('Verified one-screen layout, independent wheel scrolling, filter modal, narrow-screen tabs and editing focus.');

  await viewport(390);
  await go(guide+'index.html');
  assert.equal(await shown('#guide-nav'),false);
  await focus('.nav-toggle');
  await key('Enter','Enter',13);
  assert.equal(await shown('#guide-nav'),true);
  assert.equal(await attribute('.nav-toggle','aria-expanded'),'true');
  await key('Tab','Tab',9);
  assert.equal(await get('document.activeElement.getAttribute("href")'),'index.html');
  await key('Escape','Escape',27);
  assert.equal(await shown('#guide-nav'),false);
  assert.equal(await get('document.activeElement.className'),'nav-toggle');
  await focus('.skip-guide');
  await key('Enter','Enter',13);
  assert.equal(await get('document.activeElement.id'),'main');

  await go(guide+'pacts.html#xielage');
  assert.equal(await shown('#xielage'),true);
  assert.equal(await shown('#yan'),false);
  assert.equal(await attribute('.pcard[href="#xielage"]','aria-current'),'location');
  const coreLink='#xielage a[href^="operators.html?pact="]';
  await click(coreLink);
  await check('location.pathname.endsWith("/operators.html") && document.readyState==="complete"',true);
  assert.equal(await count('.op:not([hidden])[data-p]:not([data-p~="谢拉格"])'),0);
  assert.ok(await count(catalogRows)>0);
  assert.equal(await count('button[data-value="绝技"]'),0);
  await click('.filter-reset');
  assert.equal(await count(catalogRows),144);
  await input(search,'周围八格');
  assert.ok(await shown('.op[data-n="余"]'));
  await input(search,'没有这么一个干员');
  assert.equal(await shown('#catalog-empty'),true);
  await click('#catalog-empty button');
  assert.equal(await count(catalogRows),144);
  assert.equal(await get('document.activeElement.type'),'search');
  await go(guide+'operators.html?pact='+encodeURIComponent('炎')+'&pact='+encodeURIComponent('精准')+'&match=and');
  const andCount=await count(catalogRows);
  assert.ok(andCount>0);
  await click('button[data-value=or]');
  assert.ok(await count(catalogRows)>andCount);
  assert.equal(await get('new URL(location.href).searchParams.get("match")'),'or');
  await go(guide+'operators.html?op='+encodeURIComponent('星极'));
  assert.equal(await count(catalogRows),1);
  assert.deepEqual(errs,[],JSON.stringify(errs));
  await click('.op[data-n="星极"] .catalog-add');
  await check('location.pathname.endsWith("/comp.html") && document.readyState==="complete"',true);
  assert.equal(await count(poolRows),1);
  assert.equal(await content('#cntField'),'0');
  assert.deepEqual(await snapshot(),[]);
  await add('星极');
  assert.equal(await content('#cntField'),'1');
  assert.equal(await attribute('.pool-add[data-op="星极"]','aria-disabled'),'true');
  assert.deepEqual(await snapshot(),[{n:'星极',cnt:1,field:true}]);
  await click('.build-switch [data-target=lineup-panel]');
  assert.equal(await shown('#pool-panel'),false);
  assert.equal(await shown('#lineup-panel'),true);
  await adjust('星极','inc');
  assert.equal(await content(slot('星极')+' .step-amount'),'2 / 2');
  assert.equal(await content(slot('星极')+' .elite-tag'),'精锐');
  assert.equal(await get('document.activeElement.dataset.act'),'inc');
  await adjust('星极','inc');
  assert.equal((await snapshot())[0].cnt,2);
  await adjust('星极','dec');
  assert.equal(await content(slot('星极')+' .step-amount'),'1 / 2');
  await adjust('星极','inc');
  await adjust('星极','field');
  assert.equal(await content('#cntField'),'0');
  assert.equal(await content('#cntBench'),'1');
  assert.equal(await get('document.activeElement.textContent'),'派上场');
  await adjust('星极','field');
  assert.equal(await content('#cntField'),'1');
  await click('.build-switch [data-target=pool-panel]');
  await input(search,'拜松');
  await add('拜松');
  await click('.build-switch [data-target=lineup-panel]');
  await adjust('拜松','inc');
  await adjust('拜松','inc');
  await click('#pact-tab');
  assert.ok((await content('#pstats')).includes('绝技激活'));
  await click('#pstats a[href="pacts.html#minor-%E7%BB%9D%E6%8A%80"]');
  await check('document.querySelector(":target")?.id','minor-绝技');
  assert.equal(await shown('#minor-绝技'),true);
  await go(guide+'comp.html');
  await click('.build-switch [data-target=lineup-panel]');
  assert.equal(await content('#cntField'),'2');
  assert.equal(await content(slot('星极')+' .step-amount'),'2 / 2');
  await get('localStorage.setItem("sg_comp_v1", JSON.stringify([{n:"星极",cnt:3,field:true},{n:"拜松",cnt:3,field:true}]));true');
  await viewport(1440,1000);
  await go(guide+'comp.html?legacy=1');
  assert.equal(await shown('#pool-panel'),true);
  assert.equal(await shown('#lineup-panel'),true);
  assert.equal(await content(slot('星极')+' .step-amount'),'2 / 2');
  assert.ok((await content('#pstats')).includes('绝技激活'));
  console.log('Verified keyboard navigation, search, pact links, operator handoff, editing, and legacy elite counts.');

  await focus('#saveBtn');
  await click('#saveBtn');
  assert.equal(await shown('#saveDialog'),true);
  await input('#saveDialog input','谢拉格速查');
  await get('document.getElementById("saveForm").requestSubmit();true');
  assert.equal(await shown('#saveDialog'),false);
  assert.equal(await get('document.activeElement.id'),'saveBtn');
  assert.equal((await saves())[0].name,'谢拉格速查');
  assert.equal((await saves())[0].data.length,2);
  await get('window.confirm=()=>false;true');
  await click('#clearBtn');
  assert.equal(await content('#cntField'),'2');
  await get('window.confirm=()=>true;true');
  await click('#clearBtn');
  assert.equal(await content('#cntField'),'0');
  assert.equal((await saves()).length,1);
  await click('#savesBtn');
  assert.equal(await shown('#savesDialog'),true);
  await click('#saves [data-act=load]');
  assert.equal(await shown('#savesDialog'),false);
  assert.equal(await content('#cntField'),'2');
  await adjust('拜松','del');
  assert.equal(await content('#cntField'),'1');
  await get('window.confirm=()=>false;true');
  await click('#savesBtn');
  await click('#saves [data-act=replace]');
  assert.equal((await saves())[0].data.length,2);
  await get('window.confirm=()=>true;true');
  await click('#saves [data-act=replace]');
  assert.equal((await saves())[0].data.length,1);
  await click('#savesDialog [data-close]');
  await click('#saveBtn');
  await input('#saveDialog input','谢拉格速查');
  await get('document.getElementById("saveForm").requestSubmit();true');
  assert.equal((await saves()).length,1);
  await click('#savesBtn');
  await click('#saves [data-act=del]');
  await click('#savesDialog [data-close]');
  assert.deepEqual(await saves(),[]);

  await get('Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async (text)=>{window.copiedText=text}}});true');
  await click('#copyBtn');
  await check('document.getElementById("buildMessage").textContent','已复制阵容文本');
  assert.ok((await get('window.copiedText')).includes('星极×2（精锐）'));
  await get('Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async()=>{throw new Error("Clipboard denied")}}});true');
  await click('#copyBtn');
  assert.equal(await shown('#copyDialog'),true);
  assert.ok((await get('document.querySelector("#copyDialog textarea").value')).includes('星极×2（精锐）'));
  assert.ok(await get('document.querySelector("#copyDialog textarea").selectionEnd>0'));
  await key('Escape','Escape',27);
  assert.equal(await shown('#copyDialog'),false);
  await get('Storage.prototype.setItem=function(){throw new DOMException("Denied","QuotaExceededError")};true');
  await adjust('星极','dec');
  assert.ok((await content('#draftState')).includes('未能写入'));
  assert.equal((await snapshot())[0].cnt,2);
  await click('#saveBtn');
  await input('#saveDialog input','存储故障');
  await get('document.getElementById("saveForm").requestSubmit();true');
  assert.equal(await shown('#saveError'),true);
  assert.ok((await content('#saveError')).includes('保存失败'));
  assert.equal((await saves()).length,0);
  console.log('Verified named saves, confirmations, copy fallback, and storage write errors.');

  await viewport(320);
  const minorHref=guide+'pacts.html#minor-'+encodeURIComponent('绝技');
  await go(minorHref);
  await check('document.querySelector(":target")?.id','minor-绝技');
  assert.equal(await shown('#minor-绝技'),true);
  assert.equal(await get('getComputedStyle(document.querySelector("#minor-绝技")).display'),'grid');
  assert.equal(await shown('#minor-绝技 .minor-label'),true);
  await check('(()=>{const h=document.querySelector("#minor-绝技 th").getBoundingClientRect(), nav=document.querySelector(".topnav");return h.top>=Math.max(0,nav?.getBoundingClientRect().bottom||0) && h.bottom<=innerHeight})()',true);
  await noOverflow('pacts card deep link');
  await go(guide+'strategies.html');
  const allStrategies=await count('tbody tr');
  const strategyInput='#strategy-search input';
  await input(strategyInput,'完全不存在的策略');
  assert.equal(await shown('#strategy-empty'),true);
  assert.equal(await content('#strategy-count'),'0 / '+allStrategies+' 项策略');
  await click('#strategy-empty button');
  assert.equal(await content('#strategy-count'),allStrategies+' / '+allStrategies+' 项策略');
  const sample=await content('tbody tr:first-child td:first-child');
  await input(strategyInput,sample);
  assert.ok(await count('tbody tr:not([hidden])')<allStrategies);
  assert.ok(await count('tbody tr:not([hidden])')>=1);
  await noOverflow('strategy filter');
  await go(guide+'bosses.html');
  await click('.boss-index a');
  assert.ok(await get('document.querySelector(":target")?.classList.contains("boss")'));
  assert.ok(await shown('.boss:target .boss-portraits'));
  await cdp('Emulation.setScriptExecutionDisabled',{value:true});
  await go(guide+'pacts.html#xielage?noscript');
  assert.equal(await shown('#guide-nav'),true);
  await click('.pcard[href="#xielage"]');
  assert.equal(await shown('#xielage'),true);
  await go(guide+'comp.html');
  assert.equal(await shown('noscript .callout'),true);
  await cdp('Emulation.setScriptExecutionDisabled',{value:false});

  const file=pathToFileURL(path.join(root,guide,'comp.html')).href+'?op='+encodeURIComponent('星极');
  await cdp('Page.navigate',{url:file});
  await eventually(()=>get('location.protocol==="file:" && document.readyState==="complete"'),'Offline local page');
  assert.equal(await count(poolRows),1);
  await add('星极');
  assert.equal(await content('#cntField'),'1');
  assert.deepEqual([...new Set(errs)],[],'Uncaught browser exceptions');
  assert.deepEqual([...new Set(badAssets)],[],'Missing local assets');
  console.log('Verified strategy search, boss links, script-free reading, and local offline use.');
} finally{
  socket?.close();
  if(child&&child.exitCode===null){child.kill();await Promise.race([new Promise(r=>child.once('exit',r)),pause(3000)]);}
  server.close();
  await fs.rm(profile,{recursive:true,force:true,maxRetries:6,retryDelay:200}).catch(()=>{});
}
})().catch(e=>{console.error(e);process.exitCode=1;});