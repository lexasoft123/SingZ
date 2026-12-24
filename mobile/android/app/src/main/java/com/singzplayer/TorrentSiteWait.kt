package com.singzplayer

import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener

/*
 * How the Android site browser reaches RuTracker, without any android.* type, so
 * the decisions run as plain JVM tests (TorrentSiteWaitTest).
 *
 *  - SiteSentinels.next(): the pure decision of `load`.
 *  - SiteBrowser: the driver of `load`, `ask` and the sign-in/check sheet. It
 *    talks to a SitePage (the WebView adapter in TorrentModule.kt, or a fake) and
 *    a SiteClock (the main looper, or a virtual clock).
 *  - Request parsing and the assembly of a `filesMany` answer.
 *
 * Every SiteBrowser call, and every callback it makes, happens on one thread
 * (the main looper in the app).
 */

internal object SiteWait {
 const val POLL_MS=400L
 const val SHEET_POLL_MS=500L
 /** A challenge that nobody answers by navigating is reported after this long. */
 const val CHALLENGE_GRACE_MS=15_000L
 /** One page alone takes ~20 s; a solved challenge needs two. */
 const val LOAD_BUDGET_MS=75_000L
 /** Ten topics are two rounds of fetches of up to 45 s each. */
 const val BODY_BUDGET_MS=100_000L
 /** An evaluation whose callback never comes (the page went away) stops blocking the poll. */
 const val EVAL_GUARD_MS=5_000L
 /** The cheap probes (is a usable page held? what is the sheet showing?) answer in milliseconds or not at all. */
 const val PROBE_GUARD_MS=2_000L
 /** `loadUrl` follows the stamp's callback; if that never comes it follows this. */
 const val STAMP_GUARD_MS=500L
 /**
  * onPageCommitVisible may never be delivered to a WebView that is not on screen
  * (decision record section 4, item 13). With the old page stamped, polling is safe
  * without it, so it starts this long after the navigation was requested.
  */
 const val COMMIT_FALLBACK_MS=3_000L
 const val DONE_GUARD_MS=1_500L
 const val MAX_QUERIES=3
 const val MAX_RELEASES=10
 const val MAX_TORRENT_BYTES=16*1024*1024
 /**
  * Where the site browser navigates when it holds no usable page, and after a challenged fetch. Cloudflare gates
  * this path (and login.php), so loading it is what earns the clearance the fetches need.
  */
 const val GATE_URL="https://rutracker.org/forum/tracker.php"
 const val LOGIN_URL="https://rutracker.org/forum/login.php"
 const val WAIT_PREFIX="{\"ok\":false,\"wait\":"
 const val ORIGIN="https://rutracker.org"
 const val MAX_TITLE=80
 // Texts of the app's error table (src/shared/torrent-errors.ts) that only native code can raise.
 const val REDIRECTED="RuTracker redirected to another site."
 const val LOAD_FAILED="Could not load RuTracker. Check your connection and try again."
 const val BUSY="Another RuTracker request is in progress"
 const val TOO_LARGE="RuTracker returned an unexpectedly large torrent file."
 const val BAD_TORRENT="Invalid torrent metadata"
 const val ENGINE_MISSING="The C++ torrent engine could not load"
 const val CLOSED="Torrent browser closed"
 /** What a quiet `verify` answers when the browser holds no RuTracker page: it never navigates. */
 const val QUIET_UNKNOWN="{\"ok\":true,\"data\":{\"connected\":false,\"state\":\"unknown\"}}"
 val TOPIC=Regex("^[1-9][0-9]{0,11}$")
}

internal fun siteFailure(text:String):String=JSONObject().put("ok",false).put("error",text).toString()

internal sealed class SiteStep {
 data class Finish(val value:String):SiteStep()
 data object Poll:SiteStep()
}

/**
 * The two wait sentinels the site scripts return while an answer is not final
 * (generated into assets/singz-torrent/wait-loading.txt and wait-challenge.txt).
 * Native code tells them apart by prefix and never owns their text.
 */
internal class SiteSentinels(val loading:String,val challenge:String) {
 /** The sentinel without its `wait` field: what a load that never answered resolves to. */
 val unreachable:String=JSONObject(loading).apply{remove("wait")}.toString()
 fun isWait(result:String)=result.startsWith(SiteWait.WAIT_PREFIX)
 /** Exact bytes, as on iOS: only the generated sentinel is the challenge; any other `wait` is just a wait. */
 fun isChallenge(result:String)=result==challenge

 /**
  * What `load` does with its latest result. [result] is the newest evaluation, or the last
  * sentinel seen when the newest one produced nothing.
  *  - an answer that is not a sentinel finishes the load, whatever the time;
  *  - the deadline finishes with the last sentinel, or with the unreachable failure;
  *  - a challenge is waited out for CHALLENGE_GRACE_MS from when it was first seen, unless a
  *    navigation started since, which means somebody answered it: then only the deadline counts.
  */
 fun next(result:String?,now:Long,challengeSince:Long?,navigationStartedSince:Boolean,deadline:Long):SiteStep {
  if(result!=null&&!isWait(result))return SiteStep.Finish(result)
  if(now>=deadline)return SiteStep.Finish(result?:unreachable)
  if(result!=null&&isChallenge(result)&&challengeSince!=null&&!navigationStartedSince&&now-challengeSince>=SiteWait.CHALLENGE_GRACE_MS)
   return SiteStep.Finish(result)
  return SiteStep.Poll
 }
}

/** An async function body for the page, with the one argument it reads as a free variable (`urls`, `topics`). */
internal class AsyncBody(val source:String,val argName:String?=null,val argJson:String?=null)

/**
 * One request to the site. [quiet]: never navigates (no page held answers `unknown` at once).
 * [answerFromAnchor]: when the request had to navigate to the gate, that page's classification is
 * the answer and the body is not run (`verify`).
 */
internal class AskSpec(val body:AsyncBody,val quiet:Boolean=false,val answerFromAnchor:Boolean=false)

/**
 * The navigation scripts the driver evaluates itself (generated assets: held, anchor, gate, page).
 * [gate] is [anchor] except that a settled signed-out page answers the expired-session failure.
 */
internal class SiteScripts(val held:String,val anchor:String,val gate:String,val pageState:String)

internal class SheetResult(val connected:Boolean,val state:String,val blocked:List<String>) {
 fun json():String=JSONObject().put("ok",true).put("data",
  JSONObject().put("connected",connected).put("state",state).put("blocked",JSONArray(blocked))).toString()
}

internal interface SheetUi { fun loading(on:Boolean) }

/** The web view, as the driver sees it. Callbacks may run at once or later; a null result means "nothing usable". */
internal interface SitePage {
 /** Marks the current document `window.__szStale=1`; reports whether that ran. */
 fun stamp(done:(Boolean)->Unit)
 fun navigate(url:String)
 fun evaluate(script:String,done:(String?)->Unit)
 /** Like [evaluate] but yields null instead of running on a document that carries the stale stamp. */
 fun evaluateFresh(script:String,done:(String?)->Unit)
 /** Like [evaluateFresh], and null too unless the document's own origin is exactly https://rutracker.org. */
 fun evaluateTrusted(script:String,done:(String?)->Unit)
 /** Runs [body] as an async function in the page. Bodies may overlap. Returns a canceller. */
 fun runAsync(body:AsyncBody,done:(String?)->Unit):()->Unit
 /** Fails every outstanding body with null: their document is going away. */
 fun abortBodies()
}

internal interface SiteClock {
 fun now():Long
 /** Runs [task] later; the result cancels it. */
 fun postDelayed(ms:Long,task:()->Unit):()->Unit
}

/** [passed]: a settled page on a path Cloudflare gates, so Cloudflare was passed to get there. */
internal class PageState(val state:String,val stale:Boolean,val loading:Boolean,val passed:Boolean)

/** Reads the answer of RUTRACKER_PAGE_SCRIPT (`{state,marks:{stale,loading,…},path,title,passed}`). */
internal fun parsePageState(json:String?):PageState? {
 if(json==null)return null
 return try{
  val o=JSONObject(json);val marks=o.optJSONObject("marks")
  PageState(o.optString("state","unknown"),marks?.optBoolean("stale")==true,marks?.optBoolean("loading")==true,o.optBoolean("passed"))
 }catch(_:Exception){null}
}

/** The state in an anchor/verify answer `{"ok":true,"data":{"state":…}}`; null when it is not one. */
internal fun anchorState(json:String):String? {
 if(!json.startsWith("{\"ok\":true"))return null
 return try{
  val o=JSONObject(json)
  if(!o.optBoolean("ok"))null else o.optJSONObject("data")?.optString("state")?.takeIf{it.isNotEmpty()}
 }catch(_:Exception){null}
}

/**
 * A check closes only on a page that proves Cloudflare was passed ([passed]: settled, on a gated path); a signed-in
 * index page proves nothing. A sign-in closes on being signed in at any path: it starts at login.php behind the
 * check, so a fresh signed-in page can only come from the origin. [loading] never closes a check.
 */
internal fun sheetShouldClose(purpose:String,state:String,loading:Boolean,passed:Boolean):Boolean=
 if(purpose=="check")passed&&!loading&&(state=="signed-in"||state=="signed-out") else state=="signed-in"

/** `evaluateJavascript` hands back JSON text: a string arrives quoted and escaped, null as `null`. */
internal fun decodeEvaluation(raw:String?):String? {
 if(raw==null||raw.isEmpty()||raw=="null")return null
 return try{
  val value=JSONTokener(raw).nextValue()
  when{value===JSONObject.NULL->null;value is String->value;else->raw}
 }catch(_:Exception){null}
}

/** Evaluates [script] unless the document carries the stale stamp (then null). Scripts are expressions. */
internal fun staleGuarded(script:String):String="(window.__szStale?null:(\n"+script.trim().removeSuffix(";")+"\n))"

/**
 * Like [staleGuarded], and also null unless the document's own origin is exactly https://rutracker.org: the
 * sheet's page script classifies DOM markers, which any other origin can forge.
 */
internal fun originGuarded(script:String):String=
 "(window.__szStale||location.origin!==\""+SiteWait.ORIGIN+"\"?null:(\n"+script.trim().removeSuffix(";")+"\n))"

/** No document: the empty web view, or an aborted load. Never an origin to judge. */
internal fun isBlankUrl(url:String?)=url.isNullOrEmpty()||url=="about:blank"

/**
 * True only for https on rutracker.org's default port with no userinfo. Written by hand rather than with
 * java.net.URI because the web view hands over addresses that URI rejects (a raw `|` in a query) and those
 * must not read as another site. `/`, `?`, `#` and `\` end the authority, as in a browser.
 */
internal fun isRutrackerOrigin(url:String?):Boolean {
 if(url==null||!url.startsWith("https://",ignoreCase=true))return false
 val authority=url.substring(8).takeWhile{it!='/'&&it!='?'&&it!='#'&&it!='\\'}
 if(authority.contains('@'))return false
 val host=authority.substringBefore(':')
 val port=if(authority.contains(':'))authority.substringAfter(':') else ""
 return host.equals("rutracker.org",ignoreCase=true)&&(port.isEmpty()&&!authority.endsWith(":")||port=="443")
}

/** The host of an address, for the sheet's list of refused navigations. Hosts only, never a path or query. */
internal fun navigationHost(url:String):String? {
 if(!url.contains("://"))return null
 val authority=url.substringAfter("://").takeWhile{it!='/'&&it!='?'&&it!='#'&&it!='\\'}.substringAfterLast('@')
 val host=authority.substringBefore(':')
 return host.ifEmpty{null}?.lowercase()
}

/**
 * The sheet's bar title, translated by the screen: trimmed, at most [SiteWait.MAX_TITLE] UTF-16 units, cut
 * between characters (never inside an emoji or an accent pair) like iOS. [fallback] for anything blank or not text.
 */
internal fun clampSheetTitle(value:Any?,fallback:String):String {
 val text=(value as? String)?.trim()
 if(text.isNullOrEmpty())return fallback
 if(text.length<=SiteWait.MAX_TITLE)return text
 val breaks=java.text.BreakIterator.getCharacterInstance()
 breaks.setText(text)
 var end=if(breaks.isBoundary(SiteWait.MAX_TITLE))SiteWait.MAX_TITLE else breaks.preceding(SiteWait.MAX_TITLE)
 if(end<=0)end=SiteWait.MAX_TITLE
 if(Character.isHighSurrogate(text[end-1])&&Character.isLowSurrogate(text[end]))end--
 return text.substring(0,end)
}

/**
 * The page-side wrapper of an async body. The answer travels to the app through the
 * `SingzTorrentResult` interface under a one-use random [key], so another frame cannot answer for it
 * and bodies can overlap. A body returns text (a JSON document); anything else is stringified.
 */
internal fun asyncWrapper(key:String,body:AsyncBody):String {
 val arg=if(body.argName!=null&&body.argJson!=null)"const "+body.argName+"="+body.argJson+";" else ""
 return "(async()=>{const send=v=>SingzTorrentResult.result("+JSONObject.quote(key)+",typeof v==='string'?v:JSON.stringify(v));"+
  "try{"+arg+"send(await(async()=>{\n"+body.source+"\n})());}"+
  "catch(e){send(JSON.stringify({ok:false,error:String(e&&e.message||e)}));}})()"
}

/** tracker.php on rutracker.org over https, nothing else. */
internal fun trackerSearchUrl(url:String):Boolean=try{
 val u=java.net.URI(url)
 u.scheme=="https"&&u.host=="rutracker.org"&&(u.port==-1||u.port==443)&&u.userInfo==null&&u.rawPath=="/forum/tracker.php"
}catch(_:Exception){false}

/** The `url` of every query of a `searches` request; null when there are not 1 to 3 valid ones. */
internal fun parseSearchUrls(queries:JSONArray?):List<String>? {
 if(queries==null||queries.length()<1||queries.length()>SiteWait.MAX_QUERIES)return null
 val urls=ArrayList<String>()
 for(i in 0 until queries.length()){
  val url=queries.optJSONObject(i)?.opt("url") as? String
  if(url==null||!trackerSearchUrl(url))return null
  urls.add(url)
 }
 return urls
}

/** The release ids of a `filesMany` request; null when there are not 1 to 10 valid ones. */
internal fun parseReleases(releases:JSONArray?):List<String>? {
 if(releases==null||releases.length()<1||releases.length()>SiteWait.MAX_RELEASES)return null
 val ids=ArrayList<String>()
 for(i in 0 until releases.length()){
  val id=releases.opt(i) as? String
  if(id==null||!SiteWait.TOPIC.matches(id))return null
  ids.add(id)
 }
 return ids
}

/** One evaluation carries the whole batch: the page fetches them concurrently (the files body keeps at most 5 in flight). */
internal fun searchesSpec(source:String,urls:List<String>)=AskSpec(AsyncBody(source,"urls",JSONArray(urls).toString()))
internal fun filesSpec(source:String,topics:List<String>)=AskSpec(AsyncBody(source,"topics",JSONArray(topics).toString()))
internal fun verifySpec(source:String,quiet:Boolean)=AskSpec(AsyncBody(source),quiet=quiet,answerFromAnchor=true)

/**
 * Turns the files body's answer into the `filesMany` answer, inspecting every torrent with [inspect]
 * (the engine; its answer is `{ok,data}` or `{ok:false,error}`). A torrent that fails to decode or
 * inspect is that release's error; the others still succeed. Anything that is not a results
 * answer (a challenge, an expired session, unreachable) is returned unchanged: it is about the session.
 * Heavy: call it off the main thread.
 */
internal fun assembleFiles(releases:List<String>,answer:String,inspect:(String,ByteArray)->String):String {
 val results=try{
  val o=JSONObject(answer)
  if(!o.optBoolean("ok"))return answer
  o.getJSONObject("data").getJSONArray("results")
 }catch(_:Exception){return answer}
 val used=BooleanArray(results.length())
 val out=JSONArray()
 for(release in releases){
  var item:JSONObject?=null
  for(i in 0 until results.length()){
   val candidate=results.optJSONObject(i)
   if(!used[i]&&candidate?.optString("topic")==release){used[i]=true;item=candidate;break}
  }
  out.put(fileEntry(release,item,inspect))
 }
 return JSONObject().put("ok",true).put("data",JSONObject().put("results",out)).toString()
}

private fun fileEntry(release:String,item:JSONObject?,inspect:(String,ByteArray)->String):JSONObject {
 fun fail(text:String)=JSONObject().put("release",release).put("ok",false).put("error",text)
 if(item==null)return fail(SiteWait.BAD_TORRENT)
 val error=item.optString("error")
 if(error.isNotEmpty())return fail(error)
 val bytes=try{java.util.Base64.getDecoder().decode(item.getString("b64"))}catch(_:Exception){return fail(SiteWait.BAD_TORRENT)}
 if(bytes.isEmpty())return fail(SiteWait.BAD_TORRENT)
 if(bytes.size>SiteWait.MAX_TORRENT_BYTES)return fail(SiteWait.TOO_LARGE)
 return try{
  val inspected=JSONObject(inspect(release,bytes))
  if(inspected.optBoolean("ok"))JSONObject().put("release",release).put("ok",true).put("data",inspected.get("data"))
  else fail(inspected.optString("error").ifEmpty{SiteWait.BAD_TORRENT})
 }catch(_:Exception){fail(SiteWait.BAD_TORRENT)}
 catch(_:LinkageError){fail(SiteWait.ENGINE_MISSING)}
}

/**
 * `search` and `files` are a batch of one. This gives their answer the old shape: the single
 * entry of a results answer, or the answer itself when it is about the whole request.
 */
internal fun unwrapOnly(answer:String):String {
 return try{
  val o=JSONObject(answer)
  if(!o.optBoolean("ok"))return answer
  val results=o.optJSONObject("data")?.optJSONArray("results")
  val first=results?.optJSONObject(0)?:return answer
  first.remove("release")
  first.toString()
 }catch(_:Exception){answer}
}

/** A `load` or sheet navigation, the primitives `ask` is made of. See SiteBrowser. */
internal class SiteBrowser(
 private val page:SitePage,
 private val clock:SiteClock,
 private val scripts:SiteScripts,
 private val sentinels:SiteSentinels,
 /** Where a request with no usable page, a challenged fetch or a check sheet navigates. Only a test points it elsewhere. */
 private val gateUrl:String=SiteWait.GATE_URL
) {
 private var loadWatch:LoadWatch?=null
 private var sheetWatch:SheetWatch?=null
 private var released=false
 /**
  * The document generation. A main-frame navigation start and a release each begin a new one. A reply to anything
  * evaluated in an older generation (a held probe, a Done read, a poll) was computed in the document that is
  * leaving, so it is dropped as "no answer": the page-side stale and origin guards cannot see a navigation that
  * starts after the snapshot was taken and before its callback runs.
  */
 private var epoch=0

 // ---- events of the web view ----
 // The address of a main-frame navigation is judged here, not only by the policy callback: that is not
 // called for a POST, so a form can take the sheet to another origin without being asked about it.
 private var committedUrl:String?=null // the document on screen, from the commit and finish callbacks
 private var pendingUrl:String?=null // a navigation that started and has not committed

 private fun untrustedDocument()=
  (committedUrl!=null&&!isRutrackerOrigin(committedUrl))||(pendingUrl!=null&&!isRutrackerOrigin(pendingUrl))

 /** Another origin is, or is about to be, the main document: a request fails, the sheet records the host and stays open. */
 private fun rejectOrigin(url:String){
  loadWatch?.fail(SiteWait.REDIRECTED)
  sheetWatch?.blocked(navigationHost(url))
 }

 private fun documentArrived(url:String?){
  if(isBlankUrl(url))return
  committedUrl=url;pendingUrl=null
  if(!isRutrackerOrigin(url))rejectOrigin(url!!)
 }

 /** A main-frame navigation began (onPageStarted) toward [url]. Whatever ran in the old document is lost. */
 fun onNavigationStart(url:String?=null){
  epoch++
  page.abortBodies()
  loadWatch?.invalidateRead();sheetWatch?.invalidateRead()
  if(!isBlankUrl(url))pendingUrl=url
  loadWatch?.navigationStarted();sheetWatch?.navigationStarted()
  if(!isBlankUrl(url)&&!isRutrackerOrigin(url))rejectOrigin(url!!)
 }
 /** The adapter stopped that navigation: the old document is still the one on screen. */
 fun onNavigationCancelled(){pendingUrl=null}
 /** The new document is on screen (onPageCommitVisible). */
 fun onCommit(url:String?=null){documentArrived(url);loadWatch?.commit();sheetWatch?.commit()}
 /** The navigation finished (onPageFinished): also a reason to look, and the loading indicator stops. */
 fun onFinished(url:String?=null){documentArrived(url);loadWatch?.commit();sheetWatch?.finished()}
 fun onNavigationError(){loadWatch?.fail(SiteWait.LOAD_FAILED);sheetWatch?.failed()}
 /** The policy refused a main-frame navigation to [host]. A request is ended by it; the sheet records it and stays open. */
 fun onBlocked(host:String?){
  val watch=loadWatch
  if(watch!=null)watch.fail(SiteWait.REDIRECTED) else sheetWatch?.blocked(host)
 }

 /** Fails the request in flight and closes the sheet: the browser is going away. Later requests fail the same way. */
 fun release(){
  released=true
  epoch++
  loadWatch?.fail(SiteWait.CLOSED)
  sheetWatch?.cancel()
  page.abortBodies()
 }

 // ---- load ----
 /**
  * Navigates to [url] and evaluates [script] until it gives an answer. See [SiteSentinels.next]. One at a
  * time, and not while the sheet is open.
  */
 fun load(url:String,script:String,done:(String)->Unit){
  if(released){done(siteFailure(SiteWait.CLOSED));return}
  if(loadWatch!=null||sheetWatch!=null){done(siteFailure(SiteWait.BUSY));return}
  val watch=LoadWatch(script,done);loadWatch=watch;watch.begin(url)
 }

 // ---- ask ----
 /**
  * Runs [spec]'s body in the page the browser holds, without navigating. Only when no usable page is held
  * (blank, off-origin, stamped stale, or a challenge) does it navigate to the gate first, once; and when
  * the body answers with a challenge it navigates once more and runs the body again. A second challenge is the answer.
  */
 fun ask(spec:AskSpec,done:(String)->Unit){
  if(released){done(siteFailure(SiteWait.CLOSED));return}
  probe(Probe.PLAIN,scripts.held,SiteWait.PROBE_GUARD_MS){held->
   when{
    held=="ok"->runBody(spec,false,done)
    spec.quiet->done(SiteWait.QUIET_UNKNOWN)
    else->navigateThenRun(spec,done)
   }
  }
 }

 private fun navigateThenRun(spec:AskSpec,done:(String)->Unit){
  // `verify` answers from the page it reached; any other request loads with the gate script, which fails a
  // settled signed-out page with the expired-session text the scripts own. That failure is a load result
  // like any other, so no body runs for it and native code carries no text of it.
  load(gateUrl,if(spec.answerFromAnchor)scripts.anchor else scripts.gate){answer->
   when(anchorState(answer)){
    null->done(answer) // a wait sentinel at the deadline, a failure, or the challenge
    "challenge"->done(sentinels.challenge)
    else->if(spec.answerFromAnchor)done(answer) else runBody(spec,true,done)
   }
  }
 }

 private fun runBody(spec:AskSpec,navigated:Boolean,done:(String)->Unit){
  if(released){done(siteFailure(SiteWait.CLOSED));return}
  var settled=false
  var release:(()->Unit)?=null
  val cancelBudget=clock.postDelayed(SiteWait.BODY_BUDGET_MS){
   if(!settled){settled=true;release?.invoke();done(sentinels.unreachable)}
  }
  release=try{
   page.runAsync(spec.body){result->
    if(!settled){
     settled=true;cancelBudget()
     val answer=result?:sentinels.unreachable
     if(sentinels.isChallenge(answer)&&!navigated&&!spec.quiet)navigateThenRun(spec,done) else done(answer)
    }
   }
  }catch(_:Exception){
   if(!settled){settled=true;cancelBudget();done(sentinels.unreachable)}
   null
  }
 }

 // ---- the sheet ----
 fun canStartSheet()=!released&&loadWatch==null&&sheetWatch==null

 /**
  * Opens the sign-in or check sheet's page logic. `signIn` loads login.php and closes once signed in. `check`
  * keeps the page the browser holds when that is a challenge (the user solves the very challenge that stopped
  * the request), otherwise loads the gate, and closes only on a page that proves Cloudflare was passed.
  */
 fun startSheet(purpose:String,ui:SheetUi,done:(SheetResult)->Unit):Boolean {
  if(!canStartSheet())return false
  val watch=SheetWatch(purpose,ui,done);sheetWatch=watch
  if(purpose=="check"){
   probe(Probe.TRUSTED,scripts.pageState,SiteWait.PROBE_GUARD_MS){json->
    if(!watch.isEnded()){
     if(parsePageState(json)?.state=="challenge")watch.begin(null)
     else{ui.loading(true);watch.begin(gateUrl)}
    }
   }
  }else{ui.loading(true);watch.begin(SiteWait.LOGIN_URL)}
  return true
 }

 /** Done: closes with whatever the page classifies as now. */
 fun sheetDone(){
  val watch=sheetWatch?:return
  // No verdict from a document that is not RuTracker's: closing is all Done can do then.
  if(untrustedDocument()){watch.close("unknown",connected=false);return}
  probe(Probe.TRUSTED,scripts.pageState,SiteWait.DONE_GUARD_MS){json->
   val seen=parsePageState(json)
   if(untrustedDocument())watch.close("unknown",connected=false)
   else watch.close(if(seen!=null&&!seen.stale)watch.reported(seen.state,seen.passed) else watch.lastKnownState())
  }
 }

 /** Cancel, or the sheet dismissed: closes without a verdict of its own. */
 fun sheetCancel(){sheetWatch?.cancel()}

 // ---- machinery ----
 /** One evaluation that cannot hang the caller: [done] runs once, with null if no answer came in [guardMs]. */
 private enum class Probe{PLAIN,TRUSTED}
 private fun probe(how:Probe,script:String,guardMs:Long,done:(String?)->Unit) {
  var settled=false
  var cancel:(()->Unit)?=null
  val born=epoch
  val settle={result:String?->if(!settled){settled=true;cancel?.invoke();done(if(epoch==born)result else null)}}
  cancel=clock.postDelayed(guardMs){settle(null)}
  try{if(how==Probe.TRUSTED)page.evaluateTrusted(script,settle) else page.evaluate(script,settle)}catch(_:Exception){settle(null)}
 }

 /**
  * Navigate-and-poll, shared by `load` and the sheet. Stamps the old document, navigates, and evaluates the
  * script every `period` ms from the first commit signal (onPageCommitVisible or onPageFinished), and at once on each.
  * Evaluations never read a stamped document, so the previous page cannot be taken for the new one.
  * Without a commit signal, polling starts COMMIT_FALLBACK_MS after the navigation was requested, but only if the
  * stamp is known to be in place.
  */
 private abstract inner class Watch(private val script:String,private val period:Long,private val trustedOnly:Boolean=false) {
  var ended=false
   private set
  private var polling=false
  private var evaluating=false
  private var again=false
  private var stamped=false
  private var seq=0
  private var cancelTick:(()->Unit)?=null
  private var cancelFallback:(()->Unit)?=null
  private var cancelGuard:(()->Unit)?=null

  /** Handles an evaluation; true to keep polling. */
  protected abstract fun evaluated(result:String?):Boolean
  protected abstract fun navigationFailed()

  fun isEnded()=ended

  /** [url] null keeps the page the browser holds. */
  fun begin(url:String?){
   if(url==null){polling=true;tick();return}
   var went=false
   var cancelWait:(()->Unit)?=null
   fun go(){
    if(went||ended)return
    went=true;cancelWait?.invoke()
    try{page.navigate(url)}catch(_:Exception){navigationFailed();return}
    cancelFallback=clock.postDelayed(SiteWait.COMMIT_FALLBACK_MS){if(!ended&&!polling&&stamped){polling=true;tick()}}
   }
   cancelWait=clock.postDelayed(SiteWait.STAMP_GUARD_MS){go()}
   try{page.stamp{ok->stamped=ok;go()}}catch(_:Exception){go()}
  }

  fun commit(){
   if(ended)return
   cancelFallback?.invoke();cancelFallback=null
   polling=true
   if(evaluating)again=true else tick()
  }

  private fun tick(){
   if(ended||!polling||evaluating)return
   cancelTick?.invoke();cancelTick=null
   evaluating=true;again=false
   val mine=++seq
   var settled=false
   val settle={result:String?->
    if(!settled&&mine==seq){
     settled=true;cancelGuard?.invoke();evaluating=false
     if(!ended&&evaluated(result)&&!ended)schedule()
    }
   }
   cancelGuard=clock.postDelayed(SiteWait.EVAL_GUARD_MS){settle(null)}
   try{if(trustedOnly)page.evaluateTrusted(script,settle) else page.evaluateFresh(script,settle)}catch(_:Exception){settle(null)}
  }

  private fun schedule(){
   if(again)tick() else cancelTick=clock.postDelayed(period){tick()}
  }

  /**
   * A main-frame navigation began: a read still in flight was taken in the document that is leaving, so its reply
   * is dropped. Polling goes on: the timer is re-armed, and the commit that follows reads straight away.
   */
  fun invalidateRead(){
   if(ended)return
   seq++
   cancelGuard?.invoke();cancelGuard=null
   evaluating=false;again=false
   if(polling){cancelTick?.invoke();cancelTick=clock.postDelayed(period){tick()}}
  }

  fun end(){
   ended=true
   cancelTick?.invoke();cancelTick=null
   cancelFallback?.invoke();cancelFallback=null
   cancelGuard?.invoke();cancelGuard=null
  }
 }

 private inner class LoadWatch(script:String,private val done:(String)->Unit):Watch(script,SiteWait.POLL_MS) {
  private val deadline=clock.now()+SiteWait.LOAD_BUDGET_MS
  private var last:String?=null
  private var challengeSince:Long?=null
  private var navigatedSinceChallenge=false
  private val cancelDeadline=clock.postDelayed(SiteWait.LOAD_BUDGET_MS){finish(last?:sentinels.unreachable)}

  fun navigationStarted(){if(challengeSince!=null)navigatedSinceChallenge=true}

  override fun evaluated(result:String?):Boolean {
   if(result!=null&&sentinels.isWait(result)){
    last=result
    if(sentinels.isChallenge(result)&&challengeSince==null)challengeSince=clock.now()
   }
   return when(val step=sentinels.next(result?:last,clock.now(),challengeSince,navigatedSinceChallenge,deadline)){
    is SiteStep.Finish->{finish(step.value);false}
    SiteStep.Poll->true
   }
  }

  override fun navigationFailed(){fail(SiteWait.LOAD_FAILED)}
  fun fail(text:String){finish(siteFailure(text))}

  private fun finish(value:String){
   if(ended)return
   end();cancelDeadline()
   if(loadWatch===this)loadWatch=null
   done(value)
  }
 }

 private inner class SheetWatch(private val purpose:String,private val ui:SheetUi,private val done:(SheetResult)->Unit):Watch(scripts.pageState,SiteWait.SHEET_POLL_MS,true) {
  private var lastState:String?=null
  private val hosts=LinkedHashSet<String>()

  fun lastKnownState()=lastState?:"unknown"
  /** A check on a signed-in page that proves nothing about Cloudflare ends unfinished, not connected. */
  fun reported(state:String,passed:Boolean)=if(purpose=="check"&&state=="signed-in"&&!passed)"unknown" else state
  fun navigationStarted(){ui.loading(true)}
  fun finished(){commit();ui.loading(false)}
  fun failed(){close(lastKnownState())}
  fun blocked(host:String?){if(!host.isNullOrEmpty())hosts.add(host)}
  fun cancel(){close(lastKnownState(),connected=false)}
  override fun navigationFailed(){close(lastKnownState())}

  override fun evaluated(result:String?):Boolean {
   val seen=parsePageState(result)?:return true
   if(seen.stale)return true // the page the sheet replaced
   if(untrustedDocument())return true // never a verdict from another origin
   lastState=reported(seen.state,seen.passed)
   if(sheetShouldClose(purpose,seen.state,seen.loading,seen.passed)){close(seen.state);return false}
   return true
  }

  fun close(state:String,connected:Boolean=state=="signed-in") {
   if(ended)return
   end()
   if(sheetWatch===this)sheetWatch=null
   ui.loading(false)
   done(SheetResult(connected,state,hosts.toList()))
  }
 }
}
