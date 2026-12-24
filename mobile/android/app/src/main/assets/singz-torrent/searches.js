const szO="https://rutracker.org",szWL="{\"ok\":false,\"wait\":\"loading\",\"error\":\"Could not reach RuTracker. Check your connection and try again.\"}",szWC="{\"ok\":false,\"wait\":\"challenge\",\"error\":\"RuTracker is checking the browser. Open the check to continue.\"}";
const szErr=m=>JSON.stringify({ok:false,error:m});
const szDecide=k=>k==='challenge'?szWC:szErr(k==='expired'?"Your RuTracker session has expired. Sign in again.":"RuTracker redirected to another site.");
const szDiag=c=>({marks:c.marks,path:c.path,title:c.title});
function szClassify(d,url){
 const parsed=typeof url==='string',q=s=>!!d.querySelector(s);
 const marks={
  user:q('#logged-in-username'),
  logout:q('a[href*="logout"],[onclick*="logout"],input[name="logout"]'),
  login:q('input[name="login_username"],#top-login-uname,#login-form-quick,input[name="login_password"]'),
  cfForm:q('#challenge-form,#challenge-running,#cf-challenge-running,#challenge-stage,#challenge-error-text'),
  cfOpt:(!parsed&&typeof window._cf_chl_opt!=='undefined')||Array.from(d.querySelectorAll('script')).some(s=>/_cf_chl_opt/.test(s.textContent||'')),
  cfFrame:q('iframe[src*="challenges.cloudflare.com"],.cf-turnstile'),
  table:q('#tor-tbl'),
  stale:!parsed&&!!window.__szStale,
  loading:!parsed&&(d.readyState==='loading'||!!window.__szStale)};
 const state=(marks.user||(marks.logout&&!marks.login))?'signed-in'
  :marks.login?'signed-out'
  :(marks.cfForm||marks.cfOpt||(marks.cfFrame&&!marks.table))?'challenge'
  :'unknown';
 let path='';try{path=new URL(parsed?url:location.href).pathname}catch(e){}
 return {state,marks,path,title:String(d.title||'').slice(0,60)}}
function szParseResults(d,url){
 const seen=new Set(),releases=[];
 for(const row of d.querySelectorAll('#tor-tbl tbody tr')){
  const title=row.querySelector('a.tLink'),download=row.querySelector('a.tr-dl');
  if(!title||!download)continue;
  const id=new URL(title.getAttribute('href'),url).searchParams.get('t');
  if(!/^[1-9][0-9]{0,11}$/.test(id||'')||seen.has(id))continue;
  const seed=row.querySelector('td.seedmed b')||row.querySelector('td:nth-child(7) b');
  const size=row.querySelector('td.tor-size');
  const seeders=Number((seed&&seed.textContent||'0').replace(/[^0-9]/g,''))||0;
  releases.push({id,title:title.textContent.trim(),size:Number(size&&size.getAttribute('data-ts_text'))||0,seeders});
  seen.add(id);
 }
 releases.sort((a,b)=>b.seeders-a.seeders);
 const offset=Number(new URL(url).searchParams.get('start'))||0;
 const hasMore=Array.from(d.querySelectorAll('a[href*="start="]')).some(a=>{
  try{const u=new URL(a.getAttribute('href'),url);return u.pathname.endsWith('/tracker.php')&&Number(u.searchParams.get('start'))>offset}catch(e){return false}
 });
 return {releases,nextOffset:offset+50,hasMore}}
function szJudgeSearch(d,url,c){
 if(c.state==='challenge')return {decide:'challenge'};
 if(c.state==='signed-out')return {decide:'expired'};
 const text=d.body?d.body.textContent:'';
 if(c.marks.table||(c.state==='signed-in'&&/не найден|нет подходящ/i.test(text)))return {item:{ok:true,data:szParseResults(d,url)}};
 return {item:{ok:false,error:"RuTracker returned an unfamiliar search page. Try again later.",diag:szDiag(c)}}}
let szTotal=0;
async function szGet(u,limit){
 const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),45000);
 try{
  const response=await fetch(u,{credentials:'same-origin',signal:ctl.signal});
  const drop=()=>{try{if(response.body)response.body.cancel().catch(()=>{})}catch(e){}};
  if(new URL(response.url||u).origin!==szO){drop();return {decide:'redirect'}}
  if(response.headers.get('cf-mitigated')==='challenge'){drop();return {decide:'challenge'}}
  const chunks=[];let size=0;
  if(response.body){const reader=response.body.getReader();
   try{for(;;){const next=await reader.read();if(next.done)break;size+=next.value.length;
    if(size>limit)throw new Error("RuTracker returned an unexpectedly large torrent file.");
    chunks.push(next.value);
   }}finally{reader.cancel().catch(()=>{});}}
  const bytes=new Uint8Array(size);let at=0;for(const chunk of chunks){bytes.set(chunk,at);at+=chunk.length;}
  return {response,bytes}
 }catch(e){return {error:e&&e.message==="RuTracker returned an unexpectedly large torrent file."?"RuTracker returned an unexpectedly large torrent file.":"Could not reach RuTracker. Check your connection and try again."}}
 finally{clearTimeout(timer)}}
function szDoc(response,bytes,u){
 const m=/charset=["']?([^;"'\s]+)/i.exec(response.headers.get('content-type')||'');
 let dec;try{dec=new TextDecoder(m?m[1]:'windows-1251')}catch(e){dec=new TextDecoder('windows-1251')}
 const url=response.url||u,d=new DOMParser().parseFromString(dec.decode(bytes),'text/html');
 return {d,url,c:szClassify(d,url)}}
function szB64(bytes){let b='';for(let i=0;i<bytes.length;i+=8192)b+=String.fromCharCode.apply(null,bytes.subarray(i,i+8192));return btoa(b)}
async function szSearchOne(u){
 const r=await szGet(u,16777216);
 if(r.decide)return r;
 if(r.error)return {item:{ok:false,error:r.error}};
 const p=szDoc(r.response,r.bytes,u);
 return szJudgeSearch(p.d,p.url,p.c)}
async function szFileOne(topic){
 const u=szO+'/forum/dl.php?t='+topic;
 const r=await szGet(u,16777216);
 if(r.decide)return r;
 if(r.error)return {item:{topic,error:r.error}};
 if(r.response.ok&&r.bytes[0]===100){
  szTotal+=r.bytes.length;
  return szTotal>33554432?{item:{topic,error:"RuTracker returned an unexpectedly large torrent file."}}:{item:{topic,b64:szB64(r.bytes)}}}
 const p=szDoc(r.response,r.bytes,u);
 if(p.c.state==='challenge')return {decide:'challenge'};
 if(p.c.state==='signed-out')return {decide:'expired'};
 return {item:{topic,error:"RuTracker returned a page instead of the torrent file. Try again later."}}}
const szAllUnreachable=items=>items.every(x=>x.error==="Could not reach RuTracker. Check your connection and try again.");
const items=await Promise.all(urls.map(szSearchOne));
const decided=items.find(x=>x.decide);
if(decided)return szDecide(decided.decide);
const results=items.map(x=>x.item);
if(szAllUnreachable(results))return szErr("Could not reach RuTracker. Check your connection and try again.");
return JSON.stringify({ok:true,data:{results}});