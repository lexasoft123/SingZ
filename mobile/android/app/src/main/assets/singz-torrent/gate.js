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
if(window.__szStale)return szWL;
 if(location.origin!==szO)return szErr("RuTracker redirected to another site.");
const c=szClassify(document);
if(c.state==='challenge')return szWC;
if(c.marks.loading&&c.state!=='signed-in')return szWL;
if(c.state==='signed-out')return szDecide('expired');
return JSON.stringify({ok:true,data:{connected:c.state==='signed-in',state:c.state,diag:szDiag(c)}})})()