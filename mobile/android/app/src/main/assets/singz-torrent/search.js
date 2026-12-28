(()=>{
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
if(window.__szStale)return szWL;
 if(location.origin!==szO)return szErr("RuTracker redirected to another site.");
const c=szClassify(document);
if(c.marks.loading&&c.state!=='challenge'&&c.state!=='signed-out')return szWL;
const j=szJudgeSearch(document,location.href,c);
return j.decide?szDecide(j.decide):JSON.stringify(j.item)})()