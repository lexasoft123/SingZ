import {
  TorrentSongFinder,
  type TorrentSongMatch,
  type TorrentSongProgress
} from './torrent-song-search'
export type { TorrentSongMatch, TorrentSongProgress } from './torrent-song-search'
// Enable after the verified metadata catalog and HTTPS service are published.
export const TORRENT_FILENAME_SEARCH_ENABLED = false
/** Torrent transport contracts shared by Electron and the phone bridges. */
export type TorrentRequest =
  | {
      op: 'account' | 'logout' | 'status' | 'queue' | 'pause' | 'resume' | 'cancel'
    }
  /** The sign-in or check sheet. `title` is already translated by the caller (at most 80 characters). */
  | { op: 'connect'; purpose?: TorrentConnectPurpose; title?: string }
  /** One real request to the site that says what state the session is in. A quiet one never navigates and takes no slot. */
  | { op: 'verify'; quiet?: boolean }
  | {
      op: 'search'
      query: string
      offset?: number
      mode?: 'release' | 'filename'
    }
  /** 1 to 3 title queries asked together; answered in the same order. */
  | { op: 'searches'; queries: TorrentSearchQuery[] }
  | { op: 'consume'; release?: string; index?: number }
  | { op: 'remove'; release: string; index: number }
  | { op: 'files'; release: string }
  /** 1 to 10 file lists read together; answered in the same order. */
  | { op: 'filesMany'; releases: string[] }
  | { op: 'start'; release: string; index: number }
export type TorrentResult<T = unknown> = { ok: true; data: T } | { ok: false; error: string }
export type TorrentConnectPurpose = 'signIn' | 'check'
export interface TorrentSearchQuery {
  query: string
  offset?: number
}
/** What the site browser last saw. `checking` is only ever set by TorrentFlow itself. */
export type TorrentSiteState = 'checking' | 'signed-in' | 'signed-out' | 'challenge' | 'unknown'
/** Field diagnostic of a classified page: which markers matched. No query text, no page content. */
export interface TorrentSiteDiag {
  marks: Record<string, boolean>
  path: string
  title: string
}
/** `data` of a `verify` result. */
export interface TorrentVerifyData {
  connected: boolean
  state: TorrentSiteState
  diag?: TorrentSiteDiag
}
/** `data` of a `connect` result. Older site browsers answer `{ connected }` only. */
export interface TorrentConnectData {
  connected: boolean
  state?: TorrentSiteState
  /** Hosts of navigations the sheet refused. */
  blocked?: string[]
}
/** `data` of a `searches` result: one entry per query, in order. */
export interface TorrentSearchesData {
  results: Array<
    { ok: true; data: TorrentSearch } | { ok: false; error: string; diag?: TorrentSiteDiag }
  >
}
/** `data` of a `filesMany` result: one entry per release, in order. */
export interface TorrentFilesManyData {
  results: Array<
    | { release: string; ok: true; data: TorrentFiles }
    | { release: string; ok: false; error: string }
  >
}
export interface TorrentRelease {
  id: string
  title: string
  size: number
  seeders: number
  matches?: TorrentFile[]
  matchCount?: number
  seedersUpdatedAt?: string
}
export interface TorrentFile {
  index: number
  name: string
  path: string
  size: number
}
export interface TorrentFiles {
  name: string
  total: number
  files: TorrentFile[]
}
export interface TorrentJob {
  release: string
  index: number
  name: string
  size: number
  done: number
  speed: number
  state: 'queued' | 'paused' | 'downloading' | 'verifying' | 'complete' | 'error'
  error?: string
}
export interface TorrentQueue {
  paused: boolean
  downloads: TorrentJob[]
}
export interface TorrentCoverage {
  indexedTorrents: number
  indexedFiles: number
  expectedTorrents: number | null
  source: string
  updatedAt: string | null
  complete: boolean
}
export interface TorrentImport {
  path: string
  name: string
  size: number
}
export interface TorrentSearch {
  coverage?: TorrentCoverage
  releases: TorrentRelease[]
  nextOffset: number
  hasMore: boolean
}
export type TorrentTransport = (request: TorrentRequest) => Promise<TorrentResult>
export const RUTRACKER_ORIGIN = 'https://rutracker.org'
/** Cookie presence restores the account UI without a network request. The
 * authenticated page remains authoritative when performing a search. */
export function hasRuTrackerSession(
  cookies: ReadonlyArray<{ name: string; value: string }>
): boolean {
  return cookies.some(
    ({ name, value }) => (name === 'bb_session' || name === 'bb_data') && value.length > 0
  )
}

const releaseId = /^[1-9][0-9]{0,11}$/
const validOffset = (offset: unknown): boolean =>
  offset === undefined || (Number.isInteger(offset) && Number(offset) >= 0 && Number(offset) <= 10000)
const validQuery = (query: unknown): boolean =>
  typeof query === 'string' && query.trim().length > 0 && query.length <= 200

export function validTorrentRequest(input: unknown): input is TorrentRequest {
  if (!input || typeof input !== 'object') return false
  const r = input as Record<string, unknown>
  if (typeof r.op !== 'string') return false
  if (['account', 'logout', 'status', 'queue', 'pause', 'resume', 'cancel'].includes(r.op))
    return true
  if (r.op === 'connect')
    return (
      (r.purpose === undefined || r.purpose === 'signIn' || r.purpose === 'check') &&
      (r.title === undefined || (typeof r.title === 'string' && r.title.length <= 80))
    )
  if (r.op === 'verify') return r.quiet === undefined || typeof r.quiet === 'boolean'
  if (r.op === 'consume' && r.release === undefined && r.index === undefined) return true
  if (r.op === 'search')
    return (
      (r.mode === undefined || r.mode === 'release' || r.mode === 'filename') &&
      validQuery(r.query) &&
      validOffset(r.offset)
    )
  if (r.op === 'searches')
    return (
      Array.isArray(r.queries) &&
      r.queries.length >= 1 &&
      r.queries.length <= 3 &&
      r.queries.every(
        (q: unknown) =>
          !!q &&
          typeof q === 'object' &&
          validQuery((q as Record<string, unknown>).query) &&
          validOffset((q as Record<string, unknown>).offset)
      )
    )
  if (r.op === 'filesMany')
    return (
      Array.isArray(r.releases) &&
      r.releases.length >= 1 &&
      r.releases.length <= 10 &&
      r.releases.every((id: unknown) => typeof id === 'string' && releaseId.test(id))
    )
  if (r.op === 'files' || r.op === 'start' || r.op === 'remove' || r.op === 'consume')
    return (
      typeof r.release === 'string' &&
      releaseId.test(r.release) &&
      (r.op === 'files' ||
        (Number.isInteger(r.index) && Number(r.index) >= 0 && Number(r.index) < 25000))
    )
  return false
}
const cp1251 =
  '\u0402\u0403\u201a\u0453\u201e\u2026\u2020\u2021\u20ac\u2030\u0409\u2039\u040a\u040c\u040b\u040f\u0452\u2018\u2019\u201c\u201d\u2022\u2013\u2014\ufffd\u2122\u0459\u203a\u045a\u045c\u045b\u045f\u00a0\u040e\u045e\u0408\u00a4\u0490\u00a6\u00a7\u0401\u00a9\u0404\u00ab\u00ac\u00ad\u00ae\u0407\u00b0\u00b1\u0406\u0456\u0491\u00b5\u00b6\u00b7\u0451\u2116\u0454\u00bb\u0458\u0405\u0455\u0457\u0410\u0411\u0412\u0413\u0414\u0415\u0416\u0417\u0418\u0419\u041a\u041b\u041c\u041d\u041e\u041f\u0420\u0421\u0422\u0423\u0424\u0425\u0426\u0427\u0428\u0429\u042a\u042b\u042c\u042d\u042e\u042f\u0430\u0431\u0432\u0433\u0434\u0435\u0436\u0437\u0438\u0439\u043a\u043b\u043c\u043d\u043e\u043f\u0440\u0441\u0442\u0443\u0444\u0445\u0446\u0447\u0448\u0449\u044a\u044b\u044c\u044d\u044e\u044f'
export function ruTrackerSearchURL(query: string, offset = 0): string {
  let encoded = ''
  for (const c of query.trim()) {
    const n = c.codePointAt(0)!
    const byte = n < 128 ? n : cp1251.indexOf(c) + 128
    if (n >= 128 && byte === 127)
      throw new Error('RuTracker supports Latin and Cyrillic text. Remove unsupported characters.')
    encoded +=
      byte < 128 && /[A-Za-z0-9._~-]/.test(c)
        ? c
        : '%' + byte.toString(16).toUpperCase().padStart(2, '0')
  }
  return RUTRACKER_ORIGIN + '/forum/tracker.php?nm=' + encoded + '&o=10&s=2&start=' + offset
}
/**
 * The page every recovery navigation, check and verify uses. Cloudflare
 * challenges login.php, tracker.php, viewtopic.php and dl.php for a client
 * without `cf_clearance` and never challenges index.php, so only a gated page
 * can earn the clearance, and only a gated page can say searches will work.
 * Bare tracker.php: no query, the one gated page that also tells the session.
 */
export const RUTRACKER_GATE_URL = 'https://rutracker.org/forum/tracker.php'
/** The navigable paths measured as challenged for a guest. A settled page on one of them proves Cloudflare was passed. */
export const RUTRACKER_GATED_PATHS: readonly string[] = [
  '/forum/tracker.php',
  '/forum/login.php',
  '/forum/viewtopic.php'
]
// ── The scripts that run inside the site browsers ─────────────────────────────
// They run only there, where HTML entities, character encoding and table
// recovery are handled by the browser's actual DOM parser. Native code owns no
// error text: every message below is a literal here, and tests/unit/
// torrent-i18n pins each entry of the error table to one of them.

/** Raised by the scripts for a person to read; the error table translates them. */
export const RUTRACKER_EXPIRED_MESSAGE = 'Your RuTracker session has expired. Sign in again.'
export const RUTRACKER_CHALLENGE_MESSAGE =
  'RuTracker is checking the browser. Open the check to continue.'
export const REDIRECTED = 'RuTracker redirected to another site.'
const UNFAMILIAR_SEARCH = 'RuTracker returned an unfamiliar search page. Try again later.'
export const PAGE_FOR_TORRENT = 'RuTracker returned a page instead of the torrent file. Try again later.'
const TOO_LARGE = 'RuTracker returned an unexpectedly large torrent file.'
export const UNREACHABLE = 'Could not reach RuTracker. Check your connection and try again.'

/**
 * While the answer is not final a navigation script returns one of these two
 * exact strings and the native side polls again. Each is a valid failed
 * TorrentResult, so a native side that gives up simply resolves the last one.
 */
export const RUTRACKER_WAIT_LOADING = `{"ok":false,"wait":"loading","error":${JSON.stringify(UNREACHABLE)}}`
export const RUTRACKER_WAIT_CHALLENGE = `{"ok":false,"wait":"challenge","error":${JSON.stringify(RUTRACKER_CHALLENGE_MESSAGE)}}`

const js = (value: string): string => JSON.stringify(value)

/**
 * Names every script shares. A "decision" is a fact about the session, not about
 * one release: it settles a whole request.
 */
const SCRIPT_PRELUDE = `const szO=${js(RUTRACKER_ORIGIN)},szWL=${js(RUTRACKER_WAIT_LOADING)},szWC=${js(RUTRACKER_WAIT_CHALLENGE)};
const szErr=m=>JSON.stringify({ok:false,error:m});
const szDecide=k=>k==='challenge'?szWC:szErr(k==='expired'?${js(RUTRACKER_EXPIRED_MESSAGE)}:${js(REDIRECTED)});
const szDiag=c=>({marks:c.marks,path:c.path,title:c.title});`

/**
 * Says what a page is. `d` is the document to look at: the live `document` of a
 * navigated page, or one built with DOMParser from a fetched page (then `url` is
 * the address it was fetched from, `cfOpt` is a text test for `_cf_chl_opt`, and
 * `stale`/`loading` are false). Returns { state, marks, path, title }. A
 * `/cdn-cgi/challenge-platform/` script is deliberately not a challenge marker:
 * Cloudflare injects those into normal pages too. The title is cut to 60
 * characters; nothing here holds query text or page content.
 */
export const RUTRACKER_CLASSIFY = String.raw`function szClassify(d,url){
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
 return {state,marks,path,title:String(d.title||'').slice(0,60)}}`

/** The search-table reader, on a document and the address it came from. The offset and the base for relative links come from that address, never from `location`: a fetched page is not the page the browser holds. */
const RUTRACKER_PARSE_RESULTS = `function szParseResults(d,url){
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
 return {releases,nextOffset:offset+50,hasMore}}`

/** What a classified tracker.php page means. A decision settles the request; an item is that query's answer. */
const RUTRACKER_JUDGE_SEARCH = `function szJudgeSearch(d,url,c){
 if(c.state==='challenge')return {decide:'challenge'};
 if(c.state==='signed-out')return {decide:'expired'};
 const text=d.body?d.body.textContent:'';
 if(c.marks.table||(c.state==='signed-in'&&/не найден|нет подходящ/i.test(text)))return {item:{ok:true,data:szParseResults(d,url)}};
 return {item:{ok:false,error:${js(UNFAMILIAR_SEARCH)},diag:szDiag(c)}}}`

/** The guard of every navigation script: a stamped document is the previous page, and another origin is not RuTracker. */
const NAVIGATION_GUARD = `if(window.__szStale)return szWL;
 if(location.origin!==szO)return szErr(${js(REDIRECTED)});`

/** Fetching from the page the browser holds: bytes with a size cap and a 45 s limit, decoded as the site's charset. */
const RUTRACKER_FETCH = String.raw`let szTotal=0;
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
    if(size>limit)throw new Error(${js(TOO_LARGE)});
    chunks.push(next.value);
   }}finally{reader.cancel().catch(()=>{});}}
  const bytes=new Uint8Array(size);let at=0;for(const chunk of chunks){bytes.set(chunk,at);at+=chunk.length;}
  return {response,bytes}
 }catch(e){return {error:e&&e.message===${js(TOO_LARGE)}?${js(TOO_LARGE)}:${js(UNREACHABLE)}}}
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
  return szTotal>33554432?{item:{topic,error:${js(TOO_LARGE)}}}:{item:{topic,b64:szB64(r.bytes)}}}
 const p=szDoc(r.response,r.bytes,u);
 if(p.c.state==='challenge')return {decide:'challenge'};
 if(p.c.state==='signed-out')return {decide:'expired'};
 return {item:{topic,error:${js(PAGE_FOR_TORRENT)}}}}
const szAllUnreachable=items=>items.every(x=>x.error===${js(UNREACHABLE)});`

const bundle = (...parts: string[]): string => parts.join('\n')

// ── Evaluated on a navigated page ─────────────────────────────────────────────
export const RUTRACKER_ACCOUNT_SCRIPT = 'Boolean(document.querySelector("#logged-in-username"))'

/**
 * For the sign-in and check sheet: the classification of whatever page it shows,
 * stale or not (`marks.stale`), plus `passed`. `passed` is true when the page is
 * signed in or signed out, is neither loading nor stale, and sits on one of
 * RUTRACKER_GATED_PATHS: a page Cloudflare gates, so it was passed to get there.
 * A signed-in index.php is not that proof, and only the check sheet asks for it.
 */
export const RUTRACKER_PAGE_SCRIPT = `(()=>{
${RUTRACKER_CLASSIFY}
const c=szClassify(document);
c.passed=(c.state==='signed-in'||c.state==='signed-out')&&!c.marks.loading&&!c.marks.stale&&${JSON.stringify(RUTRACKER_GATED_PATHS)}.includes(c.path);
return JSON.stringify(c)})()`

/**
 * What a navigation script answers, after the guard: a challenge waits, a page
 * still loading and not signed in waits, anything else is the session's state.
 * `settledSignedOut` is spliced in before that state is returned.
 */
const navigatedAnswer = (settledSignedOut: string): string => `(()=>{
${bundle(SCRIPT_PRELUDE, RUTRACKER_CLASSIFY)}
${NAVIGATION_GUARD}
const c=szClassify(document);
if(c.state==='challenge')return szWC;
if(c.marks.loading&&c.state!=='signed-in')return szWL;${settledSignedOut}
return JSON.stringify({ok:true,data:{connected:c.state==='signed-in',state:c.state,diag:szDiag(c)}})})()`

/**
 * After a navigation to the gate (RUTRACKER_GATE_URL): a challenge waits, a page
 * still loading and not signed in waits, anything else is the session's state.
 * The answer to `verify` when a navigation was needed.
 */
export const RUTRACKER_ANCHOR_SCRIPT = navigatedAnswer('')

/**
 * The anchor script for every request that is not `verify`: the same, except
 * that a settled signed-out page answers the expired failure at once, so no body
 * runs and no native side owns the text.
 */
export const RUTRACKER_GATE_SCRIPT = navigatedAnswer(`\nif(c.state==='signed-out')return szDecide('expired');`)

/** "ok" when the page the browser holds may be fetched from without navigating: on RuTracker, not stamped stale, not a challenge. Anything else: "no". */
export const RUTRACKER_HELD_SCRIPT = `(()=>{
${bundle(SCRIPT_PRELUDE, RUTRACKER_CLASSIFY)}
try{
 if(window.__szStale||location.origin!==szO)return 'no';
 return szClassify(document).state==='challenge'?'no':'ok'
}catch(e){return 'no'}})()`

/** The title-search table on a navigated tracker.php page. Kept for site browsers that still navigate to it. */
export const RUTRACKER_SEARCH_SCRIPT = `(()=>{
${bundle(SCRIPT_PRELUDE, RUTRACKER_CLASSIFY, RUTRACKER_PARSE_RESULTS, RUTRACKER_JUDGE_SEARCH)}
${NAVIGATION_GUARD}
const c=szClassify(document);
if(c.marks.loading&&c.state!=='challenge'&&c.state!=='signed-out')return szWL;
const j=szJudgeSearch(document,location.href,c);
return j.decide?szDecide(j.decide):JSON.stringify(j.item)})()`

// ── Async bodies that fetch from the page the browser holds ───────────────────
// Body for WKWebView.callAsyncJavaScript or an async browser function. The
// argument is supplied by trusted native code after validation.

/** Argument `urls` (1 to 3 tracker.php addresses). Returns `{"ok":true,"data":{"results":[…]}}`, one entry per URL, or a decision or failure for the whole request. */
export const RUTRACKER_SEARCHES_BODY = bundle(
  SCRIPT_PRELUDE,
  RUTRACKER_CLASSIFY,
  RUTRACKER_PARSE_RESULTS,
  RUTRACKER_JUDGE_SEARCH,
  RUTRACKER_FETCH,
  `const items=await Promise.all(urls.map(szSearchOne));
const decided=items.find(x=>x.decide);
if(decided)return szDecide(decided.decide);
const results=items.map(x=>x.item);
if(szAllUnreachable(results))return szErr(${js(UNREACHABLE)});
return JSON.stringify({ok:true,data:{results}});`
)

/** Argument `topics` (1 to 10 release ids), at most 5 fetched at a time. Returns `{"ok":true,"data":{"results":[{topic,b64}|{topic,error}]}}`, or a decision or failure for the whole request. */
export const RUTRACKER_FILES_BODY = bundle(
  SCRIPT_PRELUDE,
  RUTRACKER_CLASSIFY,
  RUTRACKER_FETCH,
  `const items=new Array(topics.length);let at=0,stop=false;
const lane=async()=>{while(!stop&&at<topics.length){const i=at++;const r=await szFileOne(String(topics[i]));items[i]=r;if(r.decide)stop=true}};
await Promise.all(Array.from({length:Math.min(5,topics.length)},lane));
const decided=items.find(x=>x&&x.decide);
if(decided)return szDecide(decided.decide);
const results=items.map(x=>x.item);
if(szAllUnreachable(results))return szErr(${js(UNREACHABLE)});
return JSON.stringify({ok:true,data:{results}});`
)

/**
 * Fetches the gate and says what state the session is in: the same answer as the
 * anchor script. A green answer therefore means both the session and the
 * clearance are good, which is what a search needs.
 */
export const RUTRACKER_VERIFY_BODY = bundle(
  SCRIPT_PRELUDE,
  RUTRACKER_CLASSIFY,
  RUTRACKER_FETCH,
  `const szG=${js(RUTRACKER_GATE_URL)};
const r=await szGet(szG,16777216);
if(r.decide)return szDecide(r.decide);
if(r.error)return szErr(r.error);
const p=szDoc(r.response,r.bytes,szG);
if(p.c.state==='challenge')return szWC;
return JSON.stringify({ok:true,data:{connected:p.c.state==='signed-in',state:p.c.state,diag:szDiag(p.c)}});`
)

/**
 * One release's torrent as base64, or a thrown error: the contract of site
 * browsers that fetch one file at a time. "topic" is supplied by trusted native
 * code after release-ID validation. A challenge and an expired session are
 * thrown with their exact table messages.
 */
export const RUTRACKER_METADATA_BODY = bundle(
  SCRIPT_PRELUDE,
  RUTRACKER_CLASSIFY,
  RUTRACKER_FETCH,
  `const r=await szFileOne(topic);
if(r.decide)throw new Error(r.decide==='challenge'?${js(RUTRACKER_CHALLENGE_MESSAGE)}:r.decide==='expired'?${js(RUTRACKER_EXPIRED_MESSAGE)}:${js(REDIRECTED)});
if(r.item.error)throw new Error(r.item.error);
return r.item.b64;`
)

const RELEASE_CHANGED = 'This release changed. Search for the song again before downloading.'
export type TorrentFormat = 'mp3' | 'all'
export interface TorrentViewState {
  searchKind: 'song' | 'release'
  songArtist: string
  songTitle: string
  songMatches: TorrentSongMatch[]
  songProgress: TorrentSongProgress | null
  format: TorrentFormat
  view: 'account' | 'search' | 'files' | 'download'
  connected: boolean
  /** What the site browser last saw. Cookies say `connected`; this says whether a page proved it. */
  site: TorrentSiteState
  mode: 'release' | 'filename'
  coverage: TorrentCoverage | null
  queue: TorrentQueue
  busy: boolean
  error: string | null
  query: string
  releases: TorrentRelease[]
  release: TorrentRelease | null
  listing: TorrentFiles | null
  selected: number | null
  job: TorrentJob | null
  nextOffset: number
  hasMore: boolean
}
/** Both UIs drive one platform-neutral state machine. Every long response
 * carries a generation so a dismissed or superseded screen cannot adopt it. */
export class TorrentFlow {
  private finder: TorrentSongFinder | null = null
  private listeners = new Set<() => void>()
  private generation = 0
  private disposed = false
  private polling = false
  private verifying = 0
  private timer: ReturnType<typeof setInterval> | null = null
  state: TorrentViewState = {
    view: 'search',
    searchKind: 'song',
    songArtist: '',
    songTitle: '',
    songMatches: [],
    songProgress: null,
    format: 'all',
    connected: false,
    site: 'unknown',
    mode: 'release',
    coverage: null,
    queue: { paused: false, downloads: [] },
    busy: true,
    error: null,
    query: '',
    releases: [],
    release: null,
    listing: null,
    selected: null,
    job: null,
    nextOffset: 0,
    hasMore: false
  }
  constructor(
    private transport: TorrentTransport,
    format: TorrentFormat = 'all'
  ) {
    this.state.format = format
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private update(next: Partial<TorrentViewState>): void {
    if (this.disposed) return
    this.state = { ...this.state, ...next }
    this.listeners.forEach((f) => f())
  }
  private async call<T>(request: TorrentRequest): Promise<T> {
    const result = await this.transport(request)
    if (!result.ok) throw new Error(result.error)
    return result.data as T
  }
  async initialize(): Promise<void> {
    if (this.disposed) return
    const seq = ++this.generation
    if (!this.timer)
      this.timer = setInterval(() => {
        void this.poll()
      }, 1000)
    try {
      const job = await this.call<TorrentJob | null>({ op: 'status' })
      if (seq !== this.generation || this.disposed) return
      if (job) this.update({ job, view: 'download', busy: false })
      const queue = await this.call<TorrentQueue | null>({ op: 'queue' })
      if (seq !== this.generation || this.disposed) return
      if (queue) this.update({ queue })
      const account = await this.call<{ connected: boolean }>({
        op: 'account'
      })
      if (seq !== this.generation || this.disposed) return
      this.update({
        connected: account.connected,
        job,
        view: job ? 'download' : account.connected ? 'search' : 'account',
        busy: false
      })
      if (!this.timer)
        this.timer = setInterval(() => {
          void this.poll()
        }, 1000)
    } catch (error) {
      if (seq === this.generation) {
        this.update({
          error: String(error instanceof Error ? error.message : error),
          busy: false
        })
        if (this.state.job && !this.timer)
          this.timer = setInterval(() => {
            void this.poll()
          }, 1000)
      }
    }
  }
  private async poll(): Promise<void> {
    if (this.polling || this.disposed || this.state.busy) return
    this.polling = true
    const seq = this.generation
    try {
      const job = await this.call<TorrentJob | null>({ op: 'status' })
      const queue = await this.call<TorrentQueue | null>({ op: 'queue' })
      if (seq === this.generation) this.update({ job, ...(queue ? { queue } : {}) })
    } catch (error) {
      if (seq === this.generation)
        this.update({
          error: String(error instanceof Error ? error.message : error)
        })
    } finally {
      this.polling = false
    }
  }
  private async run(action: () => Promise<Partial<TorrentViewState>>): Promise<void> {
    if (this.state.busy || this.disposed) return
    const seq = ++this.generation
    this.update({ busy: true, error: null })
    try {
      const next = await action()
      if (seq === this.generation) this.update({ ...next, busy: false })
    } catch (error) {
      if (seq === this.generation)
        this.update({
          error: String(error instanceof Error ? error.message : error),
          busy: false
        })
    }
  }
  /**
   * Opens the site browser's sheet. `signIn` (the default) shows the sign-in page;
   * `check` shows the check RuTracker asked for. A check that ends on a challenge
   * or an unconfirmed page leaves `connected` as it was.
   */
  connect = (purpose?: TorrentConnectPurpose, title?: string): Promise<void> =>
    this.run(async () => {
      // A press handler may hand this its event: only the two purposes and a text title go out.
      const request: TorrentRequest = {
        op: 'connect',
        ...(purpose === 'signIn' || purpose === 'check' ? { purpose } : {}),
        ...(typeof title === 'string' && title ? { title: title.slice(0, 80) } : {})
      }
      const account = await this.call<TorrentConnectData>(request)
      const unsure = account.state === 'challenge' || account.state === 'unknown'
      const connected = unsure ? this.state.connected : account.connected
      const site: TorrentSiteState =
        account.state && account.state !== 'checking'
          ? account.state
          : account.connected
            ? 'signed-in'
            : this.state.site
      this.verifying++
      return {
        connected,
        site,
        view: this.state.job ? 'download' : connected ? 'search' : 'account'
      }
    })
  logout = (): Promise<void> =>
    this.run(async () => {
      await this.call({ op: 'logout' })
      this.verifying++
      return { connected: false, site: 'signed-out', view: 'account', releases: [] }
    })
  /**
   * Asks the site, with one real request, what state the session is in. It owns
   * its own token and never takes the busy lock, so it can run beside a search.
   * A quiet check never moves the dot to "checking" and never downgrades a
   * proven session to "unknown".
   */
  verify = async (quiet = false): Promise<void> => {
    if (this.disposed) return
    const token = ++this.verifying
    if (!quiet && this.state.site === 'unknown') this.update({ site: 'checking' })
    const current = (): boolean => token === this.verifying && !this.disposed
    const unconfirmed = (): void => {
      if (!quiet || this.state.site === 'checking') this.update({ site: 'unknown' })
    }
    try {
      const result = await this.call<TorrentVerifyData>({
        op: 'verify',
        ...(quiet ? { quiet: true } : {})
      })
      if (!current()) return
      if (result.state === 'signed-in') this.update({ site: 'signed-in', connected: true })
      else if (result.state === 'signed-out') this.signedOut()
      else if (result.state === 'challenge')
        this.update({ site: 'challenge', error: RUTRACKER_CHALLENGE_MESSAGE })
      else unconfirmed()
    } catch (error) {
      if (!current()) return
      const message = String(error instanceof Error ? error.message : error)
      if (message === RUTRACKER_CHALLENGE_MESSAGE)
        this.update({ site: 'challenge', error: RUTRACKER_CHALLENGE_MESSAGE })
      else if (message === RUTRACKER_EXPIRED_MESSAGE) this.signedOut()
      else unconfirmed()
    }
  }
  private signedOut(): void {
    this.update({
      site: 'signed-out',
      connected: false,
      view: this.state.view === 'search' ? 'account' : this.state.view
    })
  }
  /** A request that succeeded proves the session more recently than any check still in flight. */
  markSite = (site: TorrentSiteState): void => {
    this.verifying++
    this.update({ site })
  }
  /** The state a request that read the site successfully leaves behind. */
  private proved(): Pick<TorrentViewState, 'site'> {
    this.verifying++
    return { site: 'signed-in' }
  }
  setSearchKind = (searchKind: 'song' | 'release'): void => {
    if (!this.state.busy && searchKind !== this.state.searchKind)
      this.update({
        searchKind,
        view: 'search',
        error: null,
        release: null,
        listing: null,
        selected: null
      })
  }
  searchSong = (artist: string, title: string, more = false): Promise<void> =>
    this.run(async () => {
      let finder = this.finder
      if (!more || !finder || finder.artist !== artist.trim() || finder.title !== title.trim()) {
        finder = new TorrentSongFinder(
          this.transport,
          artist.trim(),
          title.trim(),
          this.state.format
        )
        this.finder = finder
        this.update({
          songArtist: artist.trim(),
          songTitle: title.trim(),
          songMatches: [],
          songProgress: null
        })
      }
      const current = finder
      const result = await current.next((result) => {
        if (this.finder === current && !this.disposed)
          this.update({ songMatches: result.matches, songProgress: result.progress })
      })
      return { songMatches: result.matches, songProgress: result.progress, view: 'search', ...this.proved() }
    })
  cancelSongSearch = (): void => {
    this.finder?.cancel()
  }
  queueSong = (match: TorrentSongMatch): Promise<void> =>
    this.run(async () => {
      // Reinspect before queueing: another lookup or an edited release must
      // never turn a remembered file index into a different song.
      const fresh = await this.call<TorrentFiles>({ op: 'files', release: match.release.id })
      const file = fresh.files.find(
        (file) =>
          file.index === match.file.index &&
          file.path === match.file.path &&
          file.name === match.file.name &&
          file.size === match.file.size
      )
      if (!file)
        throw new Error(RELEASE_CHANGED)
      const job = await this.call<TorrentJob>({
        op: 'start',
        release: match.release.id,
        index: file.index
      })
      const queue = await this.call<TorrentQueue>({ op: 'queue' })
      return { job, queue, view: 'download', ...this.proved() }
    })
  /**
   * Adds one found file to the queue without the busy lock, so polling, Pause,
   * Remove and other adds stay live while a search runs. The engine stored the
   * release's torrent when its file list was read, so `start` makes no site
   * request. A remembered index must still be the same song: the entry the
   * engine queued is read back from the queue and compared with the file list the
   * match came from, and an entry that differs is removed again.
   *
   * The entry is looked up in the queue, not taken from `start`'s answer: that
   * answer is the engine's current job, which is another download whenever one is
   * already running, and removing it would cancel the wrong song.
   */
  addMatch = async (match: { release: TorrentRelease; file: TorrentFile }): Promise<boolean> => {
    if (this.disposed) return false
    try {
      let job = await this.call<TorrentJob | null>({
        op: 'start',
        release: match.release.id,
        index: match.file.index
      })
      let queue = await this.call<TorrentQueue | null>({ op: 'queue' })
      const added = queue?.downloads.find(
        (entry) => entry.release === match.release.id && entry.index === match.file.index
      )
      const changed = !added || added.name !== match.file.name || added.size !== match.file.size
      if (added && changed) {
        job = await this.call<TorrentJob | null>({
          op: 'remove',
          release: added.release,
          index: added.index
        })
        queue = await this.call<TorrentQueue | null>({ op: 'queue' })
      }
      this.update({
        job,
        ...(queue ? { queue } : {}),
        ...(changed ? { error: RELEASE_CHANGED } : {})
      })
      return !changed
    } catch (error) {
      this.update({ error: String(error instanceof Error ? error.message : error) })
      return false
    }
  }
  /** Opens the file picker from a file list the caller already holds: no site request. */
  openListing = (release: TorrentRelease, listing: TorrentFiles): void => {
    this.update({ release, listing, selected: null, view: 'files' })
  }
  search = (query: string, more = false): Promise<void> =>
    this.run(async () => {
      if (this.state.format === 'mp3' && query.trim().length > 195)
        throw new Error('Shorten the search to 195 characters when searching for MP3 releases.')
      const result = await this.call<TorrentSearch>({
        op: 'search',
        query:
          this.state.format === 'mp3'
            ? query.trim() + (this.state.mode === 'filename' ? ' .mp3' : ' mp3')
            : query,
        mode: this.state.mode,
        offset: more ? this.state.nextOffset : 0
      })
      const byId = new Map((more ? this.state.releases : []).map((r) => [r.id, r]))
      result.releases.forEach((r) => byId.set(r.id, r))
      return {
        query,
        coverage: result.coverage ?? null,
        releases: [...byId.values()].sort((a, b) => b.seeders - a.seeders),
        view: 'search',
        release: null,
        listing: null,
        selected: null,
        nextOffset: result.nextOffset,
        hasMore: result.hasMore,
        // the filename index is not RuTracker: only a release search reads the site
        ...(this.state.mode === 'filename' ? {} : this.proved())
      }
    })
  choose = (release: TorrentRelease): Promise<void> =>
    this.run(async () => {
      const listing = await this.call<TorrentFiles>({
        op: 'files',
        release: release.id
      })
      const files =
        this.state.format === 'mp3'
          ? listing.files.filter((file) => /\.mp3$/i.test(file.name))
          : listing.files
      if (!files.length && this.state.format === 'mp3')
        throw new Error(
          'This release has no MP3 files. Choose another release or switch to All formats.'
        )
      return { release, listing: { ...listing, files }, selected: null, view: 'files', ...this.proved() }
    })
  browse = (): void => {
    if (!this.state.busy)
      this.update({
        view: this.state.connected ? 'search' : 'account',
        error: null
      })
  }
  downloads = (): void => {
    if (!this.state.busy) this.update({ view: 'download', error: null })
  }
  setFormat = (format: TorrentFormat): void => {
    if (!this.state.busy && format !== this.state.format) {
      this.finder = null
      this.update({
        format,
        songMatches: [],
        songProgress: null,
        view: 'search',
        releases: [],
        release: null,
        listing: null,
        selected: null,
        coverage: null,
        nextOffset: 0,
        hasMore: false,
        error: null
      })
    }
  }
  setMode = (mode: 'release' | 'filename'): void => {
    if (!this.state.busy && mode !== this.state.mode)
      this.update({
        mode,
        releases: [],
        query: '',
        coverage: null,
        nextOffset: 0,
        hasMore: false
      })
  }
  remove = (job: TorrentJob): Promise<void> =>
    this.run(async () => {
      const current = await this.call<TorrentJob | null>({
        op: 'remove',
        release: job.release,
        index: job.index
      })
      const queue = await this.call<TorrentQueue>({ op: 'queue' })
      return { job: current, queue }
    })
  select = (index: number): void => {
    if (this.state.listing?.files.some((f) => f.index === index)) this.update({ selected: index })
  }
  back = (): void => {
    if (!this.state.busy)
      this.update({
        view: this.state.job ? 'download' : this.state.connected ? 'search' : 'account',
        error: null
      })
  }
  account = (): void => {
    if (!this.state.busy) this.update({ view: 'account', error: null })
  }
  download = (): Promise<void> =>
    this.run(async () => {
      if (!this.state.release || this.state.selected === null) throw new Error('Select one song')
      const job = await this.call<TorrentJob>({
        op: 'start',
        release: this.state.release.id,
        index: this.state.selected
      })
      const queue = await this.call<TorrentQueue | null>({ op: 'queue' })
      return { job, view: 'download', ...(queue ? { queue } : {}) }
    })
  control = (op: 'pause' | 'resume' | 'cancel'): Promise<void> =>
    this.run(async () => {
      const job = await this.call<TorrentJob | null>({ op })
      const queue = await this.call<TorrentQueue | null>({ op: 'queue' })
      return { job, view: 'download', ...(queue ? { queue } : {}) }
    })
  async consume(job?: TorrentJob): Promise<TorrentImport | null> {
    if (this.state.busy || this.disposed) return null
    const seq = ++this.generation
    this.update({ busy: true, error: null })
    try {
      const file = await this.call<TorrentImport>({
        op: 'consume',
        ...(job ? { release: job.release, index: job.index } : {})
      })
      if (seq !== this.generation || this.disposed) return null
      this.update({ busy: false })
      return file
    } catch (error) {
      if (seq === this.generation)
        this.update({
          busy: false,
          error: String(error instanceof Error ? error.message : error)
        })
      return null
    }
  }
  dispose(): void {
    this.finder?.cancel()
    this.disposed = true
    ++this.generation
    if (this.timer) clearInterval(this.timer)
    this.listeners.clear()
  }
}
