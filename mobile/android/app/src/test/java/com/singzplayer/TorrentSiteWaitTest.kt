package com.singzplayer

import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The Android site browser's decisions, on a fake page and a virtual clock (decision record 2.9, N1 and
 * N3 to N9). Real RuTracker takes about 20 s to answer a page, so the timelines below are in virtual
 * milliseconds. Each test names the behaviour of the old code it rejects.
 */

/** The generated site scripts, read from where the generator writes them (scripts/sync-torrent-scripts.cjs). */
private fun assetText(name:String):String {
 var dir:File?=File(System.getProperty("user.dir")?:".").absoluteFile
 while(dir!=null){
  val candidate=File(dir,"src/main/assets/singz-torrent/"+name)
  if(candidate.isFile)return candidate.readText()
  dir=dir.parentFile
 }
 throw IllegalStateException(name+" not found above "+System.getProperty("user.dir"))
}
private val WAIT=SiteSentinels(assetText("wait-loading.txt").trim(),assetText("wait-challenge.txt").trim())
private val WAIT_LOADING=WAIT.loading
private val WAIT_CHALLENGE=WAIT.challenge
private const val GATE=SiteWait.GATE_URL
private const val LOGIN=SiteWait.LOGIN_URL
private const val ANCHOR_IN="{\"ok\":true,\"data\":{\"connected\":true,\"state\":\"signed-in\"}}"
private const val ANCHOR_OUT="{\"ok\":true,\"data\":{\"connected\":false,\"state\":\"signed-out\"}}"
private const val EXPIRED="{\"ok\":false,\"error\":\"Your RuTracker session has expired. Sign in again.\"}"
private const val TABLE="{\"ok\":true,\"data\":{\"results\":[]}}"
private const val RESULTS="{\"ok\":true,\"data\":{\"results\":[{\"ok\":true,\"data\":{\"releases\":[1]}}]}}"
private const val SEARCH_URL="https://rutracker.org/forum/tracker.php?nm=bad%20moon&o=10&s=2&start=0"
private val SCRIPTS=SiteScripts("held","anchor","gate","page")

/** Virtual time: nothing runs until [advance]. */
private class FakeClock:SiteClock {
 var t=0L
 private class Task(val at:Long,val order:Int,val run:()->Unit){var cancelled=false}
 private val tasks=ArrayList<Task>()
 private var order=0
 override fun now()=t
 override fun postDelayed(ms:Long,task:()->Unit):()->Unit{val x=Task(t+ms,order++,task);tasks.add(x);return{x.cancelled=true}}
 fun advance(ms:Long){
  val target=t+ms
  while(true){
   val next=tasks.filter{!it.cancelled&&it.at<=target}.minWithOrNull(compareBy<Task>({it.at},{it.order}))?:break
   tasks.remove(next);t=maxOf(t,next.at);next.run()
  }
  t=target
 }
}

/** A document of the fake web view: what each script answers while it is the current one. */
private class FakeDoc(val rutracker:Boolean=false,val challenge:Boolean=false,val answers:MutableMap<String,String> =HashMap()) {
 var stale=false
}

/**
 * The web view. It keeps ONE current document; a navigation changes it only when the test says it
 * commits, so the old document stays readable for the 20 s the real site takes.
 */
private class FakePage(private val clock:FakeClock):SitePage {
 lateinit var browser:SiteBrowser
 var doc=FakeDoc()
 val navigations=ArrayList<String>()
 var stamps=0
 var stampConfirms=true
 var stampSilent=false
 var dropEvaluations=0
 var dropPlainEvaluations=false
 var evaluations=0
 val bodies=ArrayList<AsyncBody>()
 val answers=ArrayDeque<String>()
 var manual=false
 var maxInFlight=0
 /** The path-gated site behind this web view, when a test wants one. */
 var site:GatedSite?=null
 private class Running(val body:AsyncBody,val done:(String?)->Unit)
 private val inFlight=ArrayList<Running>()

 override fun stamp(done:(Boolean)->Unit){
  stamps++
  if(stampSilent)return
  if(stampConfirms)doc.stale=true
  done(stampConfirms)
 }
 override fun navigate(url:String){navigations.add(url);site?.navigated(url)}
 /** With [deferReplies], every evaluation takes its snapshot of the document now and calls back at [deliverReplies]. */
 var deferReplies=false
 private val deferred=ArrayList<()->Unit>()
 private fun reply(value:String?,done:(String?)->Unit){if(deferReplies)deferred.add{done(value)} else done(value)}
 fun deferredCount()=deferred.size
 fun deliverReplies(){val all=deferred.toList();deferred.clear();for(task in all)task()}

 override fun evaluate(script:String,done:(String?)->Unit){
  if(dropPlainEvaluations)return
  if(script=="held")reply(if(doc.rutracker&&!doc.stale&&!doc.challenge)"ok" else "no",done)
  else reply(if(doc.stale)WAIT_LOADING else doc.answers[script],done)
 }
 override fun evaluateFresh(script:String,done:(String?)->Unit){
  evaluations++
  if(dropEvaluations>0){dropEvaluations--;return}
  reply(if(doc.stale)null else doc.answers[script],done)
 }
 /** The page-side origin guard: another origin's document gives no answer, whatever markers it carries. */
 override fun evaluateTrusted(script:String,done:(String?)->Unit){
  evaluations++
  if(dropEvaluations>0){dropEvaluations--;return}
  reply(if(doc.stale||!doc.rutracker)null else doc.answers[script],done)
 }
 override fun runAsync(body:AsyncBody,done:(String?)->Unit):()->Unit{
  bodies.add(body)
  val running=Running(body,done);inFlight.add(running);maxInFlight=maxOf(maxInFlight,inFlight.size)
  if(!manual){inFlight.remove(running);done(site?.fetched(body)?:answers.removeFirstOrNull()?:"{}")}
  return{inFlight.remove(running)}
 }
 override fun abortBodies(){val all=inFlight.toList();inFlight.clear();for(r in all)r.done(null)}
 fun deliver(source:String,answer:String){
  val running=inFlight.first{it.body.source==source};inFlight.remove(running);running.done(answer)
 }
 fun inFlightCount()=inFlight.size

 // What the web view client reports.
 fun start(url:String?=null){browser.onNavigationStart(url)}
 fun commit(next:FakeDoc,url:String?=null){doc=next;browser.onCommit(url)}
 fun swapSilently(next:FakeDoc){doc=next}
 fun finished(url:String?=null){browser.onFinished(url)}
}

private class FakeUi:SheetUi {
 val states=ArrayList<Boolean>()
 override fun loading(on:Boolean){states.add(on)}
}

private class Rig(gateUrl:String=SiteWait.GATE_URL) {
 val clock=FakeClock()
 val page=FakePage(clock)
 val browser=SiteBrowser(page,clock,SCRIPTS,WAIT,gateUrl).also{page.browser=it}
 lateinit var site:GatedSite
 /** Runs the clock in 50 ms steps until [box] has a value (or [limit] passed); returns the virtual time. */
 fun until(box:Box<*>,limit:Long=120_000):Long{
  var spent=0L
  while(box.value==null&&spent<limit){clock.advance(50);spent+=50}
  return clock.t
 }
 fun run(ms:Long){var spent=0L;while(spent<ms){clock.advance(50);spent+=50}}
 fun load(script:String="load"):Box<String>{val box=Box<String>();browser.load(GATE,script){box.value=it};return box}
 fun ask(spec:AskSpec):Box<String>{val box=Box<String>();browser.ask(spec){box.value=it};return box}
}
private class Box<T>{var value:T?=null}

private fun doc(vararg answers:Pair<String,String>,rutracker:Boolean=true,challenge:Boolean=false)=
 FakeDoc(rutracker,challenge,HashMap(answers.toMap()))
private fun pageJson(state:String,stale:Boolean=false,loading:Boolean=false,passed:Boolean=false,path:String=P_INDEX)=
 JSONObject().put("state",state).put("marks",JSONObject().put("stale",stale).put("loading",loading)).put("path",path).put("passed",passed).toString()
private val SPEC=AskSpec(AsyncBody("body","urls","[]"))

private const val SITE="https://rutracker.org"
private const val P_INDEX="/forum/index.php"
private const val P_TRACKER="/forum/tracker.php"
private const val P_LOGIN="/forum/login.php"
private const val P_TOPIC="/forum/viewtopic.php"
/** The paths Cloudflare gates for a guest, which the page script's `passed` accepts (decision record 6.3). */
private val GATED=setOf(P_TRACKER,P_LOGIN,P_TOPIC)

/**
 * A path-gated site (decision record 6.5). The home page is never challenged, whether navigated or fetched, so it
 * cannot earn the clearance. A fetch of a gated path answers the challenge sentinel until the site is cleared. A
 * navigation to tracker.php or login.php while it is not cleared commits a challenge page. In `auto` that page
 * navigates itself 3 s later and the real page commits 20 s after that, clearing the site. In `manual` it stays until
 * the test calls [solve], which does the same. Once cleared, tracker.php lands (after the origin's 20 s) on a signed-in
 * page at its own path, or for a guest on login.php, and login.php on the home page for a signed-in user.
 */
private class GatedSite(private val clock:FakeClock,private val page:FakePage,var signedIn:Boolean,var cleared:Boolean,val auto:Boolean) {
 var challengeAt:Long?=null
 var challengesShown=0
 /** A site that sends the gate somewhere else than the path measured live. */
 var gateLandsOn:String?=null
 private var waiting:String?=null
 val waitingForUser get()=waiting!=null

 private fun pathOf(url:String)=url.removePrefix(SITE).substringBefore('?')

 fun docAt(path:String):FakeDoc=FakeDoc(true,false,hashMapOf(
  "anchor" to (if(signedIn)ANCHOR_IN else ANCHOR_OUT),
  "gate" to (if(signedIn)ANCHOR_IN else EXPIRED),
  "page" to pageJson(if(signedIn)"signed-in" else "signed-out",passed=path in GATED,path=path),
  "load" to TABLE))

 private fun challengeDoc(path:String)=FakeDoc(true,true,hashMapOf(
  "anchor" to WAIT_CHALLENGE,"gate" to WAIT_CHALLENGE,"page" to pageJson("challenge",path=path),"load" to WAIT_CHALLENGE))

 /** The web view was told to load [url]. */
 fun navigated(url:String){
  clock.postDelayed(1){page.start(url)}
  if(pathOf(url) in setOf(P_TRACKER,P_LOGIN)&&!cleared)clock.postDelayed(300){showChallenge(url)}
  else clock.postDelayed(20_000){land(url)}
 }

 private fun showChallenge(url:String) {
  challengeAt=clock.t;challengesShown++
  page.commit(challengeDoc(pathOf(url)),url)
  clock.postDelayed(200){page.finished(url)}
  // The Turnstile frame navigates too; Android reports main-frame starts only, so it is no event here.
  if(auto)clock.postDelayed(3_000){passCheck(url)} else waiting=url
 }

 /** The check passed: the page navigates itself, the origin answers 20 s later and Cloudflare has cleared the site. */
 private fun passCheck(url:String) {
  page.start(url)
  clock.postDelayed(20_000){cleared=true;land(url)}
 }

 /** The user filled in the login form and submitted it: the session becomes signed in, and login.php redirects to the index page. */
 fun signIn() {
  signedIn=true
  val url=SITE+P_LOGIN
  clock.postDelayed(1){page.start(url)}
  clock.postDelayed(2_000){land(url)}
 }

 /** The user answered the check on screen (manual mode). */
 fun solve() {
  val url=waiting?:error("no challenge is waiting for the user")
  waiting=null;passCheck(url)
 }

 private fun land(url:String) {
  val path=when(pathOf(url)){
   P_TRACKER->gateLandsOn?:if(signedIn)P_TRACKER else P_LOGIN
   P_LOGIN->if(signedIn)P_INDEX else P_LOGIN
   else->P_INDEX
  }
  page.commit(docAt(path),SITE+path)
  clock.postDelayed(500){page.finished(SITE+path)}
 }

 /** What an in-page fetch answers: null leaves the answer to the test's queue. */
 fun fetched(body:AsyncBody):String? {
  if(!cleared)return WAIT_CHALLENGE // searches, files and the verify body all fetch gated paths
  if(body.source=="verify-body")return if(signedIn)ANCHOR_IN else ANCHOR_OUT
  return if(signedIn)RESULTS else EXPIRED
 }
}

private fun siteRig(signedIn:Boolean=true,cleared:Boolean=false,auto:Boolean=true,held:String?=P_INDEX,gateUrl:String=SiteWait.GATE_URL):Rig {
 val rig=Rig(gateUrl);val site=GatedSite(rig.clock,rig.page,signedIn,cleared,auto)
 rig.page.site=site;rig.site=site
 if(held!=null)rig.page.doc=site.docAt(held)
 return rig
}
private fun pathOfPage(rig:Rig)=JSONObject(rig.page.doc.answers["page"]!!).getString("path")

class TorrentSiteWaitTest {
 // ---- N1: the decision ----
 @Test fun n1_nextFinishesOnAnswersAndWaitsOutChallengesForFifteenSeconds() {
  assertEquals(SiteStep.Finish("done"),WAIT.next("done",0,null,false,75_000))
  assertEquals(SiteStep.Finish("{\"ok\":false,\"error\":\"x\"}"),WAIT.next("{\"ok\":false,\"error\":\"x\"}",0,null,false,75_000))
  assertEquals(SiteStep.Poll,WAIT.next(WAIT_LOADING,1_000,null,false,75_000))
  // a challenge under 15 s polls, and at 15 s finishes with the sentinel
  assertEquals(SiteStep.Poll,WAIT.next(WAIT_CHALLENGE,14_999,0,false,75_000))
  assertEquals(SiteStep.Finish(WAIT_CHALLENGE),WAIT.next(WAIT_CHALLENGE,15_000,0,false,75_000))
  // a navigation that started since means somebody answered it: only the deadline counts
  assertEquals(SiteStep.Poll,WAIT.next(WAIT_CHALLENGE,40_000,0,true,75_000))
  assertEquals(SiteStep.Finish(WAIT_CHALLENGE),WAIT.next(WAIT_CHALLENGE,75_000,0,true,75_000))
  // the deadline returns the last sentinel, or the unreachable failure when there was none
  assertEquals(SiteStep.Poll,WAIT.next(WAIT_LOADING,74_999,null,false,75_000))
  assertEquals(SiteStep.Finish(WAIT_LOADING),WAIT.next(WAIT_LOADING,75_000,null,false,75_000))
  assertEquals(SiteStep.Finish(WAIT.unreachable),WAIT.next(null,75_000,null,false,75_000))
  // an answer that arrives after the deadline is still the answer
  assertEquals(SiteStep.Finish("late"),WAIT.next("late",80_000,null,false,75_000))
 }

 @Test fun n1_theUnreachableFailureIsTheLoadingSentinelWithoutItsWaitField() {
  val failure=JSONObject(WAIT.unreachable)
  assertFalse(failure.optBoolean("ok",true))
  assertFalse(failure.has("wait"))
  assertEquals("Could not reach RuTracker. Check your connection and try again.",failure.getString("error"))
 }

 @Test fun theSentinelsAreTheExactStringsOfTheRecordAndTheScriptsAreWhereNativeCodeLooksForThem() {
  assertEquals("{\"ok\":false,\"wait\":\"loading\",\"error\":\"Could not reach RuTracker. Check your connection and try again.\"}",WAIT_LOADING)
  assertEquals("{\"ok\":false,\"wait\":\"challenge\",\"error\":\"RuTracker is checking the browser. Open the check to continue.\"}",WAIT_CHALLENGE)
  assertTrue(WAIT.isWait(WAIT_LOADING)&&WAIT.isWait(WAIT_CHALLENGE))
  assertTrue(WAIT.isChallenge(WAIT_CHALLENGE));assertFalse(WAIT.isChallenge(WAIT_LOADING))
  // the argument names the module declares are the free variables the generated bodies read
  assertTrue(Regex("\\burls\\b").containsMatchIn(assetText("searches.js")))
  assertTrue(Regex("\\btopics\\b").containsMatchIn(assetText("files.js")))
  for(name in listOf("held","anchor","gate","page","verify"))assertTrue(name,assetText(name+".js").isNotBlank())
 }

 @Test fun theBudgetsAreThoseOfTheDecisionRecord() {
  assertEquals(75_000L,SiteWait.LOAD_BUDGET_MS) // one page alone takes 20 s: the old 40 s cannot hold a challenge, its solution and a reload
  assertEquals(15_000L,SiteWait.CHALLENGE_GRACE_MS)
  assertEquals(100_000L,SiteWait.BODY_BUDGET_MS)
  assertEquals(400L,SiteWait.POLL_MS)
  assertEquals(500L,SiteWait.SHEET_POLL_MS)
}

 // ---- N3: the load resolves from the commit, with no "finished" ever reported ----
 @Test fun n3_loadResolvesAtCommitWithoutAFinishedEvent() {
  val rig=Rig();val result=rig.load()
  assertEquals(listOf(GATE),rig.page.navigations)
  rig.page.start();rig.clock.advance(19_000)
  assertNull(result.value)
  rig.page.commit(doc("load" to TABLE)) // onPageCommitVisible; onPageFinished never comes
  assertEquals(TABLE,result.value)
 }

 @Test fun n3_withoutAnyCommitSignalPollingStartsAfterTheFallbackBecauseTheOldPageIsStamped() {
  val rig=Rig();val result=rig.load()
  rig.page.start();rig.clock.advance(10_000)
  assertNull(result.value)
  rig.page.swapSilently(doc("load" to TABLE)) // the document changed; no callback was delivered
  rig.clock.advance(SiteWait.POLL_MS)
  assertEquals(TABLE,result.value)
 }

 @Test fun n3_aStampThatCannotBeConfirmedNeverAllowsReadingBeforeTheCommit() {
  val rig=Rig();rig.page.stampConfirms=false;rig.page.doc=doc("load" to "OLD PAGE")
  val result=rig.load()
  rig.page.start();rig.clock.advance(30_000)
  assertNull(result.value)
  assertEquals(0,rig.page.evaluations)
  rig.page.commit(doc("load" to TABLE))
  assertEquals(TABLE,result.value)
 }

 @Test fun n3_loadUrlFollowsTheStampAndNeverWaitsForeverForIt() {
  val rig=Rig();rig.page.stampSilent=true
  rig.load()
  rig.clock.advance(SiteWait.STAMP_GUARD_MS-1)
  assertTrue(rig.page.navigations.isEmpty())
  rig.clock.advance(1)
  assertEquals(listOf(GATE),rig.page.navigations)
 }

 @Test fun n3_anEvaluationWhoseCallbackNeverComesDoesNotStopThePolling() {
  val rig=Rig();val result=rig.load()
  rig.page.start();rig.page.dropEvaluations=1
  rig.page.commit(doc("load" to TABLE))
  assertNull(result.value)
  rig.clock.advance(SiteWait.EVAL_GUARD_MS+SiteWait.POLL_MS)
  assertEquals(TABLE,result.value)
 }

 // ---- N4: the second load never returns the first page ----
 @Test fun n4_aSecondLoadNeverReadsTheFirstPagesTableWhileItsCommitIsDelayed() {
  val rig=Rig()
  val first=rig.load();rig.page.start();rig.page.commit(doc("load" to "TABLE OF PAGE 1"))
  assertEquals("TABLE OF PAGE 1",first.value)
  val second=rig.load()
  rig.page.start();rig.clock.advance(19_000) // 20 s time to first byte: the old document is still the current one
  assertNull(second.value)
  assertTrue("the old page was stamped",rig.page.stamps>=2)
  rig.page.commit(doc("load" to "TABLE OF PAGE 2"))
  assertEquals("TABLE OF PAGE 2",second.value)
 }

 // ---- N5: challenges ----
 @Test fun n5_aChallengeThatIsAnsweredByANavigationIsWaitedForUntilItsRealResult() {
  val rig=Rig();val result=rig.load("load")
  rig.page.start();rig.clock.advance(1_000)
  rig.page.commit(doc("load" to WAIT_CHALLENGE,challenge=true)) // the interstitial, first seen at 1 s
  rig.clock.advance(9_000)
  rig.page.start() // within 15 s: the page reloads itself after solving the check
  rig.clock.advance(20_000) // the reload takes 20 s; a flat 15 s budget would have given up
  assertNull(result.value)
  rig.page.commit(doc("load" to ANCHOR_IN))
  assertEquals(ANCHOR_IN,result.value)
 }

 @Test fun n5_aChallengeNobodyAnswersIsTheAnswerFifteenSecondsAfterItAppeared() {
  val rig=Rig();val result=rig.load("load")
  rig.page.start();rig.clock.advance(1_000)
  rig.page.commit(doc("load" to WAIT_CHALLENGE,challenge=true))
  rig.clock.advance(14_900)
  assertNull(result.value)
  rig.clock.advance(1_700)
  assertEquals(WAIT_CHALLENGE,result.value)
 }

 @Test fun n5_aChallengeIsNotTheAnswerOfAFirstEvaluation() {
  val rig=Rig();val result=rig.load("load")
  rig.page.start();rig.page.commit(doc("load" to WAIT_CHALLENGE,challenge=true))
  assertNull(result.value)
 }

 @Test fun n5_aNavigationThatNeverCommitsEndsAtTheDeadlineWithTheLastSentinel() {
  val rig=Rig();val result=rig.load("load")
  rig.page.start();rig.page.commit(doc("load" to WAIT_CHALLENGE,challenge=true))
  rig.clock.advance(4_000);rig.page.start()
  rig.clock.advance(SiteWait.LOAD_BUDGET_MS-4_001)
  assertNull(result.value)
  rig.clock.advance(1)
  assertEquals(WAIT_CHALLENGE,result.value)
 }

 @Test fun n5_aLoadThatNeverCommitsEndsAtTheDeadlineAsUnreachable() {
  val rig=Rig();val result=rig.load("load")
  rig.page.start();rig.clock.advance(SiteWait.LOAD_BUDGET_MS-1)
  assertNull(result.value)
  rig.clock.advance(1)
  assertEquals(WAIT.unreachable,result.value)
 }

 @Test fun loadsAreOneAtATimeAndAnErrorOrARefusedRedirectEndsThem() {
  val rig=Rig();val first=rig.load()
  assertEquals(SiteWait.BUSY,JSONObject(rig.load().value!!).getString("error"))
  rig.browser.onBlocked("evil.test")
  assertEquals(SiteWait.REDIRECTED,JSONObject(first.value!!).getString("error"))
  val second=rig.load();rig.browser.onNavigationError()
  assertEquals(SiteWait.LOAD_FAILED,JSONObject(second.value!!).getString("error"))
  val third=rig.load();rig.browser.onFinished("https://evil.test/landing")
  assertEquals(SiteWait.REDIRECTED,JSONObject(third.value!!).getString("error"))
 }

 // ---- N6: ask navigates only when no usable page is held ----
 @Test fun n6_askOnAHeldRutrackerPageMakesNoNavigation() {
  val rig=Rig();rig.page.doc=doc();rig.page.answers.add("BODY")
  assertEquals("BODY",rig.ask(SPEC).value)
  assertTrue(rig.page.navigations.isEmpty())
  assertEquals(1,rig.page.bodies.size)
 }

 @Test fun n6_askNavigatesToTheGateOnceThenRunsTheBodyWhenNoUsablePageIsHeld() {
  val unusable=mapOf(
   "blank" to FakeDoc(rutracker=false),
   "off-origin" to FakeDoc(rutracker=false,answers=hashMapOf("held" to "ok")),
   "stale" to FakeDoc(rutracker=true).also{it.stale=true},
   "challenge" to FakeDoc(rutracker=true,challenge=true)
  )
  for((name,held) in unusable){
   val rig=Rig();rig.page.doc=held;rig.page.answers.add("BODY")
   val result=rig.ask(SPEC)
   assertEquals(name,listOf(GATE),rig.page.navigations)
   assertNull(name,result.value)
   rig.page.start();rig.page.commit(doc("gate" to ANCHOR_IN))
   assertEquals(name,"BODY",result.value)
   assertEquals(name,listOf(GATE),rig.page.navigations)
   assertEquals(name,1,rig.page.bodies.size)
  }
 }

 @Test fun n6_aSettledSignedOutGatePageAnswersTheScriptsExpiredFailureAtOnceAndRunsNoBody() {
  val rig=Rig();rig.page.answers.add("NEVER")
  val result=rig.ask(SPEC)
  rig.page.commit(doc("anchor" to ANCHOR_OUT,"gate" to EXPIRED))
  assertEquals(EXPIRED,result.value)
  assertTrue("no body after the navigation",rig.page.bodies.isEmpty())
 }

 @Test fun n6_anAnchorThatIsNotAPageIsTheAnswer() {
  val rig=Rig()
  val result=rig.ask(SPEC)
  rig.page.commit(doc("gate" to WAIT_CHALLENGE,challenge=true))
  rig.clock.advance(SiteWait.CHALLENGE_GRACE_MS+SiteWait.POLL_MS*2)
  assertEquals(WAIT_CHALLENGE,result.value)
  assertTrue(rig.page.bodies.isEmpty())
 }

 // ---- N7: a challenged body navigates once and runs again ----
 @Test fun n7_aChallengedBodyNavigatesOnceThenRunsAgain() {
  val rig=Rig();rig.page.doc=doc();rig.page.answers.addAll(listOf(WAIT_CHALLENGE,"REAL"))
  val result=rig.ask(SPEC)
  assertEquals(listOf(GATE),rig.page.navigations)
  assertNull(result.value)
  rig.page.start();rig.page.commit(doc("gate" to ANCHOR_IN))
  assertEquals("REAL",result.value)
  assertEquals(2,rig.page.bodies.size)
  assertEquals(listOf(GATE),rig.page.navigations)
 }

 @Test fun n7_aSecondChallengeIsTheAnswerWithNoThirdAttempt() {
  val rig=Rig();rig.page.doc=doc();rig.page.answers.addAll(listOf(WAIT_CHALLENGE,WAIT_CHALLENGE,"NEVER"))
  val result=rig.ask(SPEC)
  rig.page.start();rig.page.commit(doc("gate" to ANCHOR_IN))
  assertEquals(WAIT_CHALLENGE,result.value)
  assertEquals(2,rig.page.bodies.size)
  assertEquals(listOf(GATE),rig.page.navigations)
 }

 @Test fun n7_aRequestThatAlreadyNavigatedDoesNotNavigateAgainForAChallenge() {
  val rig=Rig();rig.page.answers.add(WAIT_CHALLENGE)
  val result=rig.ask(SPEC)
  rig.page.start();rig.page.commit(doc("gate" to ANCHOR_IN))
  assertEquals(WAIT_CHALLENGE,result.value)
  assertEquals(1,rig.page.bodies.size)
  assertEquals(listOf(GATE),rig.page.navigations)
 }

 // ---- N8: quiet verify and overlapping bodies ----
 @Test fun n8_aQuietVerifyRunsBesideABodyAndBothResolve() {
  val rig=Rig();rig.page.doc=doc();rig.page.manual=true
  val search=rig.ask(searchesSpec("search-body",listOf(SEARCH_URL)))
  val quiet=rig.ask(verifySpec("verify-body",true))
  assertEquals(2,rig.page.maxInFlight)
  rig.page.deliver("verify-body","VERIFIED")
  assertEquals("VERIFIED",quiet.value);assertNull(search.value)
  rig.page.deliver("search-body","FOUND")
  assertEquals("FOUND",search.value)
  assertTrue(rig.page.navigations.isEmpty())
 }

 @Test fun n8_aQuietVerifyWithNoPageHeldIsUnknownAtOnceAndNeverNavigates() {
  val rig=Rig()
  val result=rig.ask(verifySpec("verify-body",true))
  assertEquals(SiteWait.QUIET_UNKNOWN,result.value)
  assertEquals("unknown",JSONObject(result.value!!).getJSONObject("data").getString("state"))
  assertTrue(rig.page.navigations.isEmpty())
  assertEquals(0,rig.page.stamps)
  assertTrue("the navigation slot stays free",rig.browser.canStartSheet())
  // and a search that does need the navigation slot still gets it
  rig.page.answers.add("BODY")
  val search=rig.ask(SPEC);assertEquals(listOf(GATE),rig.page.navigations)
  rig.page.commit(doc("gate" to ANCHOR_IN));assertEquals("BODY",search.value)
 }

 @Test fun n8_aVerifyThatHadToNavigateAnswersWithThePageItReachedAndRunsNoBody() {
  val rig=Rig()
  val result=rig.ask(verifySpec("verify-body",false))
  rig.page.start();rig.page.commit(doc("anchor" to ANCHOR_OUT))
  assertEquals(ANCHOR_OUT,result.value)
  assertTrue(rig.page.bodies.isEmpty())
 }

 @Test fun n8_aVerifyOnAHeldPageRunsItsBodyAndAChallengeThereNavigatesOnceForTheAnchor() {
  val rig=Rig();rig.page.doc=doc();rig.page.answers.add(WAIT_CHALLENGE)
  val result=rig.ask(verifySpec("verify-body",false))
  rig.page.start();rig.page.commit(doc("anchor" to ANCHOR_IN))
  assertEquals(ANCHOR_IN,result.value)
  assertEquals(1,rig.page.bodies.size)
 }

 @Test fun aBodyWhosePageIsNavigatedAwayFailsAtOnceAsUnreachableAndOneThatNeverAnswersAtItsBudget() {
  val rig=Rig();rig.page.doc=doc();rig.page.manual=true
  val gone=rig.ask(SPEC)
  rig.browser.onNavigationStart()
  assertEquals(WAIT.unreachable,gone.value)
  val slow=rig.ask(SPEC)
  rig.clock.advance(SiteWait.BODY_BUDGET_MS-1);assertNull(slow.value)
  rig.clock.advance(1);assertEquals(WAIT.unreachable,slow.value)
  assertEquals(0,rig.page.inFlightCount())
 }

 @Test fun oneEvaluationCarriesTheWholeBatchSoThePageFetchesItConcurrently() {
  val rig=Rig();rig.page.doc=doc();rig.page.answers.add(TABLE)
  val urls=listOf(SEARCH_URL,SEARCH_URL+"&x=1",SEARCH_URL+"&x=2")
  rig.ask(searchesSpec("searches-body",urls))
  assertEquals(1,rig.page.bodies.size)
  assertEquals("urls",rig.page.bodies[0].argName)
  assertEquals(urls,(0 until 3).map{JSONArray(rig.page.bodies[0].argJson).getString(it)})
  val topics=(1..10).map{(1000+it).toString()}
  rig.page.answers.add(TABLE)
  rig.ask(filesSpec("files-body",topics))
  assertEquals(2,rig.page.bodies.size)
  assertEquals("topics",rig.page.bodies[1].argName)
  assertEquals(10,JSONArray(rig.page.bodies[1].argJson).length())
 }

 // ---- N9: the file-list answer ----
 private fun b64(text:String)=java.util.Base64.getEncoder().encodeToString(text.toByteArray())
 private fun answer(vararg items:JSONObject)=
  JSONObject().put("ok",true).put("data",JSONObject().put("results",JSONArray(items.toList()))).toString()
 private fun item(topic:String,b64:String)=JSONObject().put("topic",topic).put("b64",b64)
 private fun errorItem(topic:String,text:String)=JSONObject().put("topic",topic).put("error",text)

 @Test fun n9_eachTorrentIsInspectedAndOneThatFailsIsOnlyItsOwnError() {
  val inspected=ArrayList<String>()
  val out=assembleFiles(listOf("1","2","3"),answer(item("1",b64("d1")),item("2",b64("dBAD")),item("3",b64("d3")))){release,bytes->
   inspected.add(release)
   when(String(bytes)){
    "dBAD"->"{\"ok\":false,\"error\":\"Cannot read the torrent file\"}"
    else->"{\"ok\":true,\"data\":{\"name\":\"torrent "+release+"\",\"files\":[]}}"
   }
  }
  assertEquals(listOf("1","2","3"),inspected)
  val results=JSONObject(out).getJSONObject("data").getJSONArray("results")
  assertEquals(3,results.length())
  assertTrue(results.getJSONObject(0).getBoolean("ok"));assertEquals("torrent 1",results.getJSONObject(0).getJSONObject("data").getString("name"))
  assertEquals("2",results.getJSONObject(1).getString("release"));assertFalse(results.getJSONObject(1).getBoolean("ok"))
  assertEquals("Cannot read the torrent file",results.getJSONObject(1).getString("error"))
  assertTrue(results.getJSONObject(2).getBoolean("ok"))
 }

 @Test fun n9_anInspectCrashOrAMissingEngineIsThatReleasesErrorToo() {
  val out=assembleFiles(listOf("1","2","3"),answer(item("1",b64("d1")),item("2",b64("d2")),item("3",b64("d3")))){release,_->
   when(release){"1"->throw IllegalStateException("boom");"2"->throw UnsatisfiedLinkError("no engine");else->"{\"ok\":true,\"data\":{}}"}
  }
  val results=JSONObject(out).getJSONObject("data").getJSONArray("results")
  assertEquals(SiteWait.BAD_TORRENT,results.getJSONObject(0).getString("error"))
  assertEquals(SiteWait.ENGINE_MISSING,results.getJSONObject(1).getString("error"))
  assertTrue(results.getJSONObject(2).getBoolean("ok"))
 }

 @Test fun n9_pageErrorsAndBadBase64AreNotInspected() {
  val calls=ArrayList<String>()
  val out=assembleFiles(listOf("1","2","3"),answer(
   errorItem("1","RuTracker returned a page instead of the torrent file. Try again later."),
   item("2","@@not base64@@"),
   item("3","")
  )){release,_->calls.add(release);"{\"ok\":true,\"data\":{}}"}
  assertTrue(calls.isEmpty())
  val results=JSONObject(out).getJSONObject("data").getJSONArray("results")
  assertEquals("RuTracker returned a page instead of the torrent file. Try again later.",results.getJSONObject(0).getString("error"))
  assertEquals(SiteWait.BAD_TORRENT,results.getJSONObject(1).getString("error"))
  assertEquals(SiteWait.BAD_TORRENT,results.getJSONObject(2).getString("error"))
 }

 @Test fun n9_aTorrentOverSixteenMebibytesIsRefusedWithoutInspection() {
  val big=java.util.Base64.getEncoder().encodeToString(ByteArray(SiteWait.MAX_TORRENT_BYTES+1){'d'.code.toByte()})
  var called=false
  val out=assembleFiles(listOf("1"),answer(item("1",big))){_,_->called=true;"{}"}
  assertFalse(called)
  assertEquals(SiteWait.TOO_LARGE,JSONObject(out).getJSONObject("data").getJSONArray("results").getJSONObject(0).getString("error"))
 }

 @Test fun n9_resultsFollowTheRequestedOrderAndAMissingEntryIsAnError() {
  val out=assembleFiles(listOf("3","1","2"),answer(item("1",b64("d")),item("3",b64("d")))){release,_->"{\"ok\":true,\"data\":{\"id\":\""+release+"\"}}"}
  val results=JSONObject(out).getJSONObject("data").getJSONArray("results")
  assertEquals(listOf("3","1","2"),(0 until 3).map{results.getJSONObject(it).getString("release")})
  assertEquals("3",results.getJSONObject(0).getJSONObject("data").getString("id"))
  assertFalse(results.getJSONObject(2).getBoolean("ok"))
 }

 @Test fun n9_aWholeRequestFailureIsPassedThroughUnchanged() {
  for(whole in listOf(WAIT_CHALLENGE,"{\"ok\":false,\"error\":\"Your RuTracker session has expired. Sign in again.\"}",WAIT.unreachable,"not json")){
   assertEquals(whole,assembleFiles(listOf("1"),whole){_,_->error("must not inspect")})
   assertEquals(whole,unwrapOnly(whole))
  }
 }

 @Test fun singleFilesAndSearchAreABatchOfOneWithTheirOldShape() {
  val files=assembleFiles(listOf("5"),answer(item("5",b64("d")))){_,_->"{\"ok\":true,\"data\":{\"name\":\"x\",\"files\":[1]}}"}
  val one=JSONObject(unwrapOnly(files))
  assertTrue(one.getBoolean("ok"));assertFalse(one.has("release"));assertEquals("x",one.getJSONObject("data").getString("name"))
  val failed=JSONObject(unwrapOnly(assembleFiles(listOf("5"),answer(item("5",b64("d")))){_,_->"{\"ok\":false,\"error\":\"nope\"}"}))
  assertFalse(failed.getBoolean("ok"));assertEquals("nope",failed.getString("error"));assertFalse(failed.has("release"))
  val search=JSONObject(unwrapOnly("{\"ok\":true,\"data\":{\"results\":[{\"ok\":true,\"data\":{\"releases\":[],\"nextOffset\":50,\"hasMore\":false}}]}}"))
  assertTrue(search.getBoolean("ok"));assertEquals(50,search.getJSONObject("data").getInt("nextOffset"))
  val unfamiliar=JSONObject(unwrapOnly("{\"ok\":true,\"data\":{\"results\":[{\"ok\":false,\"error\":\"unfamiliar\"}]}}"))
  assertFalse(unfamiliar.getBoolean("ok"));assertEquals("unfamiliar",unfamiliar.getString("error"))
 }

 // ---- request parsing and the script wrapper ----
 @Test fun searchUrlsMustBeTrackerPhpOnRutrackerOverHttps() {
  assertTrue(trackerSearchUrl(SEARCH_URL))
  assertTrue(trackerSearchUrl("https://rutracker.org:443/forum/tracker.php?nm=%C1"))
  for(bad in listOf("http://rutracker.org/forum/tracker.php","https://evil.test/forum/tracker.php","https://rutracker.org@evil.test/forum/tracker.php",
   "https://rutracker.org:8443/forum/tracker.php","https://rutracker.org/forum/login.php","https://rutracker.org/forum/tracker.php/../x","https://rutracker.org.evil.test/forum/tracker.php","not a url","")){
   assertFalse(bad,trackerSearchUrl(bad))
  }
 }

 @Test fun searchesTakeOneToThreeValidQueriesAndFilesManyOneToTenValidReleases() {
  fun queries(n:Int,url:String=SEARCH_URL)=JSONArray((1..n).map{JSONObject().put("query","q"+it).put("url",url)})
  assertEquals(3,parseSearchUrls(queries(3))!!.size)
  assertNull(parseSearchUrls(queries(0)));assertNull(parseSearchUrls(queries(4)));assertNull(parseSearchUrls(null))
  assertNull(parseSearchUrls(queries(2,"https://evil.test/forum/tracker.php")))
  assertNull(parseSearchUrls(JSONArray().put(JSONObject().put("query","q"))))
  assertEquals((1..10).map{it.toString()},parseReleases(JSONArray((1..10).map{it.toString()})))
  assertNull(parseReleases(JSONArray()));assertNull(parseReleases(JSONArray((1..11).map{it.toString()})));assertNull(parseReleases(null))
  assertNull(parseReleases(JSONArray(listOf("1","01"))));assertNull(parseReleases(JSONArray(listOf("1","../2"))))
  assertNull(parseReleases(JSONArray().put(7)))
 }

 @Test fun anEvaluationResultIsDecodedFromJsonBeforeAnyTest() {
  assertEquals("ok",decodeEvaluation("\"ok\""))
  assertNull(decodeEvaluation("null"));assertNull(decodeEvaluation(null));assertNull(decodeEvaluation(""))
  val quoted=JSONObject.quote(WAIT_CHALLENGE)
  assertEquals(WAIT_CHALLENGE,decodeEvaluation(quoted))
  assertTrue(WAIT.isChallenge(decodeEvaluation(quoted)!!))
  assertEquals("1",decodeEvaluation("1"))
 }

 @Test fun theAsyncWrapperHandsTheAnswerBackUnderItsKeyAndDeclaresTheArgument() {
  val script=asyncWrapper("k-1",AsyncBody("return 'x';","urls","[\"https://rutracker.org/forum/tracker.php?nm=a\"]"))
  assertTrue(script.contains("SingzTorrentResult.result(\"k-1\""))
  assertTrue(script.contains("const urls=[\"https://rutracker.org/forum/tracker.php?nm=a\"];"))
  assertTrue(script.contains("return 'x';"))
  assertFalse(asyncWrapper("k",AsyncBody("return 1;")).contains("const "+"urls"))
  assertEquals("(window.__szStale?null:(\n(()=>1)()\n))",staleGuarded("(()=>1)();\n"))
 }

 // ---- the sheet takes a verdict only from RuTracker's own document ----
 private val RT="https://rutracker.org/forum/login.php"
 private val EVIL="https://evil.test/forum/tracker.php"

 @Test fun aPostToAnotherOriginCannotCloseTheSheetWithAForgedSignedInMarker() {
  val rig=Rig();var result:SheetResult?=null
  rig.browser.startSheet("signIn",FakeUi()){result=it}
  rig.page.start(RT);rig.page.commit(doc("page" to pageJson("signed-out")),RT)
  // the login form POSTs to another site: no policy callback, a started and a committed address
  rig.page.start(EVIL)
  // The document that arrives carries the marker. The page-side origin guard is switched off for this
  // test (rutracker=true) so that only the callbacks' address stands in the way.
  rig.page.commit(doc("page" to pageJson("signed-in")),EVIL);rig.page.finished(EVIL)
  rig.clock.advance(5_000)
  assertNull("no verdict from another origin",result)
  rig.browser.sheetDone()
  assertEquals("unknown",result!!.state);assertFalse(result!!.connected)
  assertEquals(listOf("evil.test"),result!!.blocked)
 }

 @Test fun theDocumentsOwnOriginIsCheckedInThePageForEveryVerdictEvenWhenNoCallbackSaidAnything() {
  val rig=Rig();var result:SheetResult?=null
  rig.browser.startSheet("signIn",FakeUi()){result=it}
  rig.page.start();rig.page.commit(doc("page" to pageJson("signed-in"),rutracker=false)) // no address reported
  rig.clock.advance(5_000)
  assertNull(result)
  rig.browser.sheetDone()
  assertEquals("unknown",result!!.state);assertFalse(result!!.connected)
 }

 @Test fun theSheetAcceptsVerdictsAgainOnceTheOffOriginNavigationWasStopped() {
  val rig=Rig();var result:SheetResult?=null
  rig.browser.startSheet("signIn",FakeUi()){result=it}
  rig.page.start(RT);rig.page.commit(doc("page" to pageJson("signed-out")),RT)
  rig.page.start(EVIL) // the adapter stops it before it commits
  rig.browser.onNavigationCancelled()
  rig.page.doc.answers["page"]=pageJson("signed-in")
  rig.clock.advance(SiteWait.SHEET_POLL_MS)
  assertEquals("signed-in",result!!.state);assertTrue(result!!.connected);assertEquals(listOf("evil.test"),result!!.blocked)
 }

 @Test fun anOffOriginNavigationOrDocumentFailsALoadAsARedirectButAnOwnOriginOneDoesNot() {
  for(address in listOf(EVIL,"https://rutracker.org.evil.test/","https://rutracker.org@evil.test/","http://rutracker.org/forum/tracker.php","https://rutracker.org:8443/")){
   val started=Rig();val a=started.load();started.page.start(address)
   assertEquals(address,SiteWait.REDIRECTED,JSONObject(a.value!!).getString("error"))
   val committed=Rig();val b=committed.load();committed.page.start(GATE);committed.page.commit(doc("load" to TABLE),address)
   assertEquals(address,SiteWait.REDIRECTED,JSONObject(b.value!!).getString("error"))
  }
  val fine=Rig();val ok=fine.load()
  fine.page.start(GATE);assertNull(ok.value)
  fine.page.commit(doc("load" to TABLE),GATE);assertEquals(TABLE,ok.value)
  val blank=Rig();val waiting=blank.load();blank.page.start("about:blank");blank.page.finished("about:blank");assertNull(waiting.value)
 }

 @Test fun aRefusedAddressNeverLeaksMoreThanItsHostAndEarlierDocumentsStayFine() {
  assertEquals("evil.test",navigationHost("https://User:pw@Evil.TEST:8443/secret/path?q=1#x"))
  assertNull(navigationHost("about:blank"));assertNull(navigationHost("https:///x"))
  val rig=Rig();var result:SheetResult?=null
  rig.browser.startSheet("signIn",FakeUi()){result=it}
  rig.page.start("https://Evil.test/a?token=1");rig.page.start("https://evil.test/b")
  rig.browser.sheetCancel()
  assertEquals(listOf("evil.test"),result!!.blocked)
 }

 @Test fun onlyHttpsRutrackerOrgOnTheDefaultPortWithoutUserinfoIsTheOrigin() {
  for(good in listOf("https://rutracker.org","https://rutracker.org/","https://rutracker.org/forum/viewtopic.php?t=1|2","https://rutracker.org:443/x","HTTPS://RUTRACKER.ORG/x","https://rutracker.org?x#y"))
   assertTrue(good,isRutrackerOrigin(good))
  for(bad in listOf(null,"","about:blank","http://rutracker.org/","https://rutracker.org.evil.test/","https://evil.test/rutracker.org","https://rutracker.org@evil.test/",
   "https://user@rutracker.org/","https://rutracker.org:8443/","https://rutracker.org:/","https://xrutracker.org/","https://rutracker.org./","chrome-error://chromewebdata/","blob:https://rutracker.org/x","file:///x"))
   assertFalse(bad.toString(),isRutrackerOrigin(bad))
  assertTrue(isBlankUrl(null));assertTrue(isBlankUrl(""));assertTrue(isBlankUrl("about:blank"));assertFalse(isBlankUrl(EVIL))
  assertEquals("(window.__szStale||location.origin!==\"https://rutracker.org\"?null:(\n(()=>1)()\n))",originGuarded("(()=>1)();"))
 }

 // ---- the challenge is the exact generated sentinel ----
 @Test fun onlyTheExactChallengeSentinelIsAChallengeTheRestOfTheWaitFamilyJustWaits() {
  assertEquals(WAIT_CHALLENGE,assetText("wait-challenge.txt").trim())
  val lookalike="{\"ok\":false,\"wait\":\"challenge\",\"error\":\"something else entirely\"}"
  assertTrue(WAIT.isWait(lookalike));assertFalse(WAIT.isChallenge(lookalike))
  assertFalse(WAIT.isChallenge(WAIT_CHALLENGE+" "));assertFalse(WAIT.isChallenge(WAIT_CHALLENGE.dropLast(1)))
  // not final at 15 s: it is only a wait, so the deadline decides
  assertEquals(SiteStep.Poll,WAIT.next(lookalike,15_000,0,false,75_000))
  assertEquals(SiteStep.Finish(lookalike),WAIT.next(lookalike,75_000,0,false,75_000))
  // and a body that answers with it does not trigger the challenge retry
  val rig=Rig();rig.page.doc=doc();rig.page.answers.add(lookalike)
  assertEquals(lookalike,rig.ask(SPEC).value)
  assertTrue(rig.page.navigations.isEmpty());assertEquals(1,rig.page.bodies.size)
 }

 // ---- the sheet's title ----
 @Test fun theSheetTitleIsTrimmedAndCutBetweenCharactersLikeOnIos() {
  assertEquals("RuTracker check",clampSheetTitle("  RuTracker check \n","RuTracker"))
  assertEquals("RuTracker",clampSheetTitle("   ","RuTracker"));assertEquals("RuTracker",clampSheetTitle("","RuTracker"))
  assertEquals("RuTracker",clampSheetTitle(null,"RuTracker"));assertEquals("RuTracker",clampSheetTitle(42,"RuTracker"))
  val exact="a".repeat(80);assertEquals(exact,clampSheetTitle(exact,"x"))
  assertEquals(exact,clampSheetTitle("a".repeat(120),"x"))
  val emoji="\uD83D\uDE00" // one character, two UTF-16 units
  // the emoji straddles unit 80: it goes whole or not at all
  val straddling="a".repeat(79)+emoji+"tail"
  assertEquals("a".repeat(79),clampSheetTitle(straddling,"x"))
  // an emoji that ends exactly at the limit stays
  val fitting="a".repeat(78)+emoji+"tail"
  assertEquals("a".repeat(78)+emoji,clampSheetTitle(fitting,"x"))
  assertEquals(80,clampSheetTitle(fitting,"x").length)
  // an accent pair is not torn apart either
  val accented="a".repeat(79)+"e\u0301"+"tail"
  assertEquals("a".repeat(79),clampSheetTitle(accented,"x"))
  for(title in listOf(straddling,fitting,accented,emoji.repeat(60))){
   val out=clampSheetTitle(title,"x")
   assertTrue(out.length<=SiteWait.MAX_TITLE)
   assertFalse(out.isNotEmpty()&&Character.isHighSurrogate(out.last()))
  }
 }

 // ---- the sheet ----
 @Test fun theSheetClosesOnTheRightVerdicts() {
  // a check closes only on a page that proves Cloudflare was passed
  assertTrue(sheetShouldClose("check","signed-in",false,true))
  assertTrue(sheetShouldClose("check","signed-out",false,true))
  assertFalse("a signed-in page off the gated paths proves nothing",sheetShouldClose("check","signed-in",false,false))
  assertFalse(sheetShouldClose("check","signed-out",false,false))
  assertFalse(sheetShouldClose("check","signed-out",true,true))
  assertFalse(sheetShouldClose("check","challenge",false,true))
  assertFalse(sheetShouldClose("check","unknown",false,true))
  // a sign-in closes on being signed in at any path, and never on a signed-out page
  assertTrue(sheetShouldClose("signIn","signed-in",false,false))
  assertTrue(sheetShouldClose("signIn","signed-in",false,true))
  assertFalse(sheetShouldClose("signIn","signed-out",false,true))
  assertFalse(sheetShouldClose("signIn","challenge",false,true))
 }

 @Test fun thePageStateCarriesPassedAndAMissingFieldIsNotPassed() {
  assertTrue(parsePageState(pageJson("signed-in",passed=true,path=P_TRACKER))!!.passed)
  assertFalse(parsePageState(pageJson("signed-in"))!!.passed)
  assertFalse(parsePageState("{\"state\":\"signed-in\",\"marks\":{}}")!!.passed)
  assertNull(parsePageState(null));assertNull(parsePageState("not json"))
 }

 @Test fun theFakeSitesExpiredFailureIsTheTextTheGateScriptCarriesAndThePageScriptReportsPassed() {
  assertTrue("gate",assetText("gate.js").contains(JSONObject(EXPIRED).getString("error")))
  assertTrue("page",Regex("\\bpassed\\b").containsMatchIn(assetText("page.js")))
 }

 @Test fun signInLoadsTheLoginPageAndClosesOnceSignedIn() {
  val rig=Rig();val ui=FakeUi();var result:SheetResult?=null
  assertTrue(rig.browser.startSheet("signIn",ui){result=it})
  assertEquals(listOf(LOGIN),rig.page.navigations)
  assertEquals(listOf(true),ui.states)
  rig.page.start();rig.page.commit(doc("page" to pageJson("signed-out")));rig.page.finished()
  rig.clock.advance(3_000);assertNull(result)
  rig.page.start();rig.page.commit(doc("page" to pageJson("signed-in")))
  assertTrue(result!!.connected);assertEquals("signed-in",result!!.state)
  assertEquals(false,ui.states.last())
  assertTrue(rig.browser.canStartSheet())
 }

 @Test fun theSheetIgnoresAResultThatIsTheStampedPreviousPage() {
  val rig=Rig();var result:SheetResult?=null
  rig.page.doc=doc("page" to pageJson("signed-in",stale=true))
  rig.browser.startSheet("signIn",FakeUi()){result=it}
  rig.page.start();rig.clock.advance(5_000)
  assertNull(result)
  rig.page.commit(doc("page" to pageJson("signed-in",stale=true)));assertNull(result)
  rig.page.commit(doc("page" to pageJson("signed-in")));assertNotNull(result)
 }

 @Test fun aCheckKeepsAChallengePageAndClosesWhenItsSolved() {
  val rig=Rig();val ui=FakeUi();var result:SheetResult?=null
  rig.page.doc=doc("page" to pageJson("challenge"),challenge=true)
  rig.browser.startSheet("check",ui){result=it}
  assertTrue("the user solves the very challenge that stopped the request",rig.page.navigations.isEmpty())
  rig.clock.advance(5_000);assertNull(result)
  rig.page.start();assertEquals(true,ui.states.last())
  rig.page.commit(doc("page" to pageJson("signed-in",passed=true,path=P_TRACKER)));rig.page.finished()
  assertEquals("signed-in",result!!.state);assertTrue(result!!.connected)
 }

 @Test fun aCheckWithoutAChallengePageLoadsTheGateAndWaitsForTheLoadToEnd() {
  val rig=Rig();var result:SheetResult?=null
  val answers=hashMapOf("page" to pageJson("signed-out",loading=true,path=P_LOGIN))
  rig.browser.startSheet("check",FakeUi()){result=it}
  assertEquals(listOf(GATE),rig.page.navigations)
  rig.page.start();rig.page.commit(FakeDoc(true,false,answers))
  rig.clock.advance(2_000);assertNull(result)
  answers["page"]=pageJson("signed-out",passed=true,path=P_LOGIN)
  rig.clock.advance(SiteWait.SHEET_POLL_MS)
  assertEquals("signed-out",result!!.state);assertFalse(result!!.connected)
 }

 @Test fun doneClosesWithWhateverThePageClassifiesAsAndCancelWithoutAVerdict() {
  val rig=Rig();var result:SheetResult?=null
  rig.page.doc=doc("page" to pageJson("challenge"),challenge=true)
  rig.browser.startSheet("check",FakeUi()){result=it}
  rig.clock.advance(1_000)
  rig.browser.sheetDone()
  assertEquals("challenge",result!!.state);assertFalse(result!!.connected)

  val other=Rig();var cancelled:SheetResult?=null
  other.browser.startSheet("signIn",FakeUi()){cancelled=it}
  other.page.start();other.page.commit(doc("page" to pageJson("signed-out")))
  other.browser.sheetCancel()
  assertEquals("signed-out",cancelled!!.state);assertFalse(cancelled!!.connected)

  val blank=Rig();var untouched:SheetResult?=null
  blank.browser.startSheet("signIn",FakeUi()){untouched=it}
  blank.browser.sheetCancel()
  assertEquals("unknown",untouched!!.state)
 }

 @Test fun doneClosesEvenWhenThePageNeverAnswers() {
  val rig=Rig();var result:SheetResult?=null
  rig.browser.startSheet("signIn",FakeUi()){result=it}
  rig.page.dropEvaluations=5
  rig.browser.sheetDone()
  assertNull(result)
  rig.clock.advance(SiteWait.DONE_GUARD_MS)
  assertEquals("unknown",result!!.state)
 }

 @Test fun refusedNavigationsAreListedByHostAndDoNotCloseTheSheet() {
  val rig=Rig();var result:SheetResult?=null
  rig.browser.startSheet("signIn",FakeUi()){result=it}
  rig.browser.onBlocked("evil.test");rig.browser.onBlocked("evil.test");rig.browser.onBlocked("other.test");rig.browser.onBlocked(null)
  assertNull(result)
  rig.browser.sheetDone()
  assertEquals(listOf("evil.test","other.test"),result!!.blocked)
  assertEquals(listOf("evil.test","other.test"),(0 until 2).map{JSONObject(result!!.json()).getJSONObject("data").getJSONArray("blocked").getString(it)})
 }

 @Test fun theSheetAndALoadExcludeEachOtherAndAFailedNavigationClosesTheSheet() {
  val rig=Rig();rig.load()
  assertFalse(rig.browser.startSheet("signIn",FakeUi()){})
  rig.browser.onBlocked("x")
  var result:SheetResult?=null
  assertTrue(rig.browser.startSheet("signIn",FakeUi()){result=it})
  assertEquals(SiteWait.BUSY,JSONObject(rig.load().value!!).getString("error"))
  rig.browser.onNavigationError()
  assertEquals("unknown",result!!.state)
 }

 @Test fun releasingTheBrowserEndsEverythingInFlightAndLaterRequestsFailWithoutTouchingThePage() {
  val rig=Rig();val load=rig.load();rig.browser.release()
  assertEquals(SiteWait.CLOSED,JSONObject(load.value!!).getString("error"))
  val sheetRig=Rig();var result:SheetResult?=null
  sheetRig.browser.startSheet("signIn",FakeUi()){result=it};sheetRig.browser.release()
  assertNotNull(result)
  // a probe that was already waiting when the browser went away must not wake a new web view
  val late=Rig();late.page.dropPlainEvaluations=true
  val pending=late.ask(SPEC)
  late.browser.release()
  late.clock.advance(SiteWait.PROBE_GUARD_MS)
  assertEquals(SiteWait.CLOSED,JSONObject(pending.value!!).getString("error"))
  assertEquals(SiteWait.CLOSED,JSONObject(late.ask(SPEC).value!!).getString("error"))
  assertEquals(SiteWait.CLOSED,JSONObject(late.load().value!!).getString("error"))
  assertFalse(late.browser.canStartSheet())
  assertEquals(0,late.page.stamps)
  assertTrue(late.page.navigations.isEmpty())
  assertTrue(late.page.bodies.isEmpty())
 }

 // ---- path-scoped Cloudflare (decision record 6): G1 to G6 on a path-gated fake site ----
 private val SEARCHES=searchesSpec("searches-body",listOf(SEARCH_URL))
 private val FILES=filesSpec("files-body",listOf("101","102"))

 @Test fun g1_aChallengedFetchOnAHeldIndexPageNavigatesOnceToTheGateWhoseCheckSolvesItselfThenTheBodyRunsAgain() {
  val rig=siteRig(signedIn=true,cleared=false,auto=true)
  val result=rig.ask(SEARCHES)
  val at=rig.until(result)
  assertEquals(RESULTS,result.value)
  assertEquals("exactly one navigation, to the gate and to nothing else",listOf(GATE),rig.page.navigations)
  assertEquals("the challenged fetch and the one after the gate loaded",2,rig.page.bodies.size)
  assertEquals(1,rig.site.challengesShown)
  assertTrue(rig.site.cleared)
  // The page started its own main-frame navigation 3 s into the challenge. That lifts the 15 s grace, so the
  // origin's 20 s are waited out (a flat 15 s would have answered the sentinel). A Turnstile sub-frame start is no
  // event on Android: onPageStarted is a main-frame callback.
  assertTrue("results after the 20 s reload, inside the load budget: "+at,at>=23_000&&at<SiteWait.LOAD_BUDGET_MS)
 }

 /** What the user lived through: ask, and while the answer is the challenge open the check and tap it, then ask again. */
 private class Rounds(val results:String?,val sheetsClosed:List<Boolean>,val clearedWhenClosed:List<Boolean>)

 private fun askCheckAsk(rig:Rig,rounds:Int):Rounds {
  val closedFlags=ArrayList<Boolean>();val clearedFlags=ArrayList<Boolean>()
  for(round in 1..rounds){
   val ask=rig.ask(SEARCHES);rig.until(ask)
   if(ask.value==RESULTS)return Rounds(ask.value,closedFlags,clearedFlags)
   assertEquals("round "+round+" gave up on the challenge",WAIT_CHALLENGE,ask.value)
   var closed:SheetResult?=null
   assertTrue(rig.browser.startSheet("check",FakeUi()){closed=it})
   var waited=0L
   while(closed==null&&waited<120_000){
    if(rig.site.waitingForUser)rig.site.solve() // the user taps the check, when there is one on screen
    rig.run(500);waited+=500
   }
   closedFlags.add(closed!=null);clearedFlags.add(rig.site.cleared)
   if(closed==null)rig.browser.sheetCancel() // the user gives up on a sheet that never ends
  }
  return Rounds(null,closedFlags,clearedFlags)
 }

 @Test fun g1_aSignedInUserWithNoClearanceGetsResultsWithinThreeRoundsOfAskCheckAskBecauseTheGateEarnsTheClearance() {
  val outcome=askCheckAsk(siteRig(signedIn=true,cleared=false,auto=false),3)
  assertEquals("results within three rounds",RESULTS,outcome.results)
  assertEquals("one check was needed",1,outcome.sheetsClosed.size)
  assertTrue("every sheet that closed ended with Cloudflare passed",outcome.sheetsClosed.all{it}&&outcome.clearedWhenClosed.all{it})
 }

 // The named negative control `index-loop`: the same driver and the same site, its recovery URL the index page.
 // That page is never challenged, so nothing in the flow can earn the clearance and the user loops. The test
 // pins the site model: it is what makes G1 able to fail.
 @Test fun g1_controlIndexLoop_aDriverThatRecoversOnTheIndexPageNeverGetsResultsHoweverOftenTheUserChecks() {
  val rig=siteRig(signedIn=true,cleared=false,auto=false,gateUrl=SITE+P_INDEX)
  val outcome=askCheckAsk(rig,3)
  assertNull("three rounds and still no results",outcome.results)
  assertFalse("the site was never cleared",rig.site.cleared)
  assertEquals("the check never showed a challenge to answer",0,rig.site.challengesShown)
  assertTrue("every navigation went to the index page: "+rig.page.navigations,rig.page.navigations.isNotEmpty()&&rig.page.navigations.all{it==SITE+P_INDEX})
  assertTrue("the sheet cannot close on a page that proves nothing",outcome.sheetsClosed.none{it})
 }

 @Test fun g2_aCheckNobodySolvesAnswersTheSentinelFifteenSecondsAfterItAppearedThenTheSheetKeepsThatPageAndTheNextAskNeedsNoNavigation() {
  val rig=siteRig(signedIn=true,cleared=false,auto=false)
  val result=rig.ask(SEARCHES)
  val at=rig.until(result)
  assertEquals(WAIT_CHALLENGE,result.value)
  val waited=at-rig.site.challengeAt!!
  assertTrue("15 s after the challenge page committed, not before: "+waited,waited>=SiteWait.CHALLENGE_GRACE_MS&&waited<=SiteWait.CHALLENGE_GRACE_MS+SiteWait.POLL_MS+100)
  assertEquals(listOf(GATE),rig.page.navigations)
  assertEquals(1,rig.page.bodies.size)

  var closed:SheetResult?=null;val ui=FakeUi()
  assertTrue(rig.browser.startSheet("check",ui){closed=it})
  rig.run(30_000)
  assertNull("the sheet waits on the challenge",closed)
  assertEquals("it keeps the page it holds and navigates nowhere",listOf(GATE),rig.page.navigations)
  rig.site.solve()
  rig.run(21_000)
  assertEquals("signed-in",closed!!.state);assertTrue(closed!!.connected)
  assertEquals(P_TRACKER,pathOfPage(rig))

  val again=rig.ask(SEARCHES)
  assertEquals(RESULTS,again.value)
  assertEquals("the clearance is in the jar and the held page is the gate: no navigation",listOf(GATE),rig.page.navigations)
  assertEquals(2,rig.page.bodies.size)
 }

 @Test fun g3_aCheckSheetOnAHeldSignedInIndexPageLoadsTheGateAndStaysOpenThroughTheChallengeUntilItIsPassed() {
  val rig=siteRig(signedIn=true,cleared=false,auto=false)
  var closed:SheetResult?=null
  assertTrue(rig.browser.startSheet("check",FakeUi()){closed=it})
  assertEquals("never skipped because the held page looks fine",listOf(GATE),rig.page.navigations)
  rig.run(60_000)
  assertNull("the signed-in index page it replaced proves nothing",closed)
  rig.site.solve();rig.run(21_000)
  assertEquals("signed-in",closed!!.state);assertTrue(closed!!.connected)
 }

 @Test fun g3_aSignedInIndexPageProvesNothingSoItNeverClosesACheckAndDoneOnItAnswersUnknown() {
  val rig=siteRig(signedIn=true,cleared=true,auto=true);rig.site.gateLandsOn=P_INDEX
  var closed:SheetResult?=null
  rig.browser.startSheet("check",FakeUi()){closed=it}
  rig.run(25_000)
  assertEquals(P_INDEX,pathOfPage(rig))
  assertNull("a signed-in index page does not close a check",closed)
  rig.browser.sheetDone()
  assertEquals("unknown",closed!!.state);assertFalse(closed!!.connected)

  // Cancel after such a page was seen reports the same, not the state it was in
  val other=siteRig(signedIn=true,cleared=true,auto=true);other.site.gateLandsOn=P_INDEX
  var cancelled:SheetResult?=null
  other.browser.startSheet("check",FakeUi()){cancelled=it}
  other.run(25_000);other.browser.sheetCancel()
  assertEquals("unknown",cancelled!!.state);assertFalse(cancelled!!.connected)
 }

 @Test fun g3_aGatePageThatCloudflareLetThroughClosesTheCheckAsSignedInAndAGuestsAsSignedOut() {
  val member=siteRig(signedIn=true,cleared=true,auto=true,held=null)
  var in1:SheetResult?=null
  member.browser.startSheet("check",FakeUi()){in1=it};member.run(21_000)
  assertEquals("signed-in",in1!!.state);assertTrue(in1!!.connected)

  val guest=siteRig(signedIn=false,cleared=false,auto=true)
  var out:SheetResult?=null
  guest.browser.startSheet("check",FakeUi()){out=it};guest.run(30_000)
  assertEquals("a guest's gate load ends on login.php, which is gated",P_LOGIN,pathOfPage(guest))
  assertEquals("signed-out",out!!.state);assertFalse(out!!.connected)
 }

 @Test fun g4_aGuestsSearchesAndFilesAnswerExactlyTheExpiredFailureAndNoBodyRunsAfterTheNavigation() {
  for((name,spec) in listOf("searches" to SEARCHES,"files" to FILES)){
   val none=siteRig(signedIn=false,held=null)
   val a=none.ask(spec);none.until(a)
   assertEquals(name,EXPIRED,a.value)
   assertEquals(name,listOf(GATE),none.page.navigations)
   assertEquals(name+": no body at all",0,none.page.bodies.size)

   val held=siteRig(signedIn=false) // a guest page left from before
   val b=held.ask(spec);held.until(b)
   assertEquals(name,EXPIRED,b.value)
   assertEquals(name,listOf(GATE),held.page.navigations)
   assertEquals(name+": only the fetch that was challenged, none after the navigation",1,held.page.bodies.size)
  }
 }

 @Test fun g4_aGuestsVerifyAnswersSignedOutFromThePageItReached() {
  for(held in listOf(null,P_INDEX)){
   val rig=siteRig(signedIn=false,held=held)
   val result=rig.ask(verifySpec("verify-body",false));rig.until(result)
   val data=JSONObject(result.value!!).getJSONObject("data")
   assertFalse(held.toString(),data.getBoolean("connected"));assertEquals(held.toString(),"signed-out",data.getString("state"))
   assertEquals(held.toString(),listOf(GATE),rig.page.navigations)
   assertEquals(held.toString(),if(held==null)0 else 1,rig.page.bodies.size)
  }
 }

 @Test fun g5_aVerifyWithNoPageHeldNavigatesToTheGateAndAnswersFromThatPage() {
  for(cleared in listOf(false,true)){
   val rig=siteRig(signedIn=true,cleared=cleared,held=null)
   val result=rig.ask(verifySpec("verify-body",false));rig.until(result)
   assertEquals("cleared="+cleared,ANCHOR_IN,result.value)
   assertEquals(listOf(GATE),rig.page.navigations)
   assertEquals("the page is the answer: no body",0,rig.page.bodies.size)
  }
 }

 @Test fun g5_aVerifyOnAHeldPageWhoseFetchIsChallengedNavigatesOnceAndAnswersFromThatPageWithNoSecondBodyRun() {
  val rig=siteRig(signedIn=true,cleared=false)
  val result=rig.ask(verifySpec("verify-body",false));rig.until(result)
  assertEquals(ANCHOR_IN,result.value)
  assertEquals(listOf(GATE),rig.page.navigations)
  assertEquals(1,rig.page.bodies.size)
 }

 @Test fun g5_aQuietVerifyThatIsChallengedAnswersTheSentinelAndNeverNavigates() {
  val rig=siteRig(signedIn=true,cleared=false)
  val result=rig.ask(verifySpec("verify-body",true));rig.run(60_000)
  assertEquals(WAIT_CHALLENGE,result.value)
  assertTrue(rig.page.navigations.isEmpty())
  assertEquals(0,rig.page.stamps)
  assertEquals(1,rig.page.bodies.size)
  assertTrue("the navigation slot stays free for the check",rig.browser.canStartSheet())
 }

 @Test fun g6_theSignInSheetStartsAtLoginAndClosesAsConnectedOnTheIndexPageAfterTheChallenge() {
  for(auto in listOf(true,false)){
   val rig=siteRig(signedIn=true,cleared=false,auto=auto,held=null)
   var closed:SheetResult?=null
   assertTrue(rig.browser.startSheet("signIn",FakeUi()){closed=it})
   assertEquals(listOf(LOGIN),rig.page.navigations)
   if(!auto){rig.run(30_000);assertNull("the challenge on screen is no verdict",closed);rig.site.solve()}
   rig.run(25_000)
   assertEquals("auto="+auto,"signed-in",closed!!.state);assertTrue(closed!!.connected)
   assertEquals("it closed on the index page, where the check rule would not have",P_INDEX,pathOfPage(rig))
  }
 }

 @Test fun g6_aSignInSheetNeverClosesOnAGuestsLoginPageWhichIsGatedButIsNoSignIn() {
  val rig=siteRig(signedIn=false,cleared=true,auto=true,held=null)
  var closed:SheetResult?=null
  rig.browser.startSheet("signIn",FakeUi()){closed=it}
  rig.run(60_000)
  assertEquals(P_LOGIN,pathOfPage(rig))
  assertNull(closed)
  rig.browser.sheetDone()
  assertEquals("signed-out",closed!!.state);assertFalse(closed!!.connected)
 }

 @Test fun g6_theOrdinaryGuestSignInPassesTheChallengeThenTheLoginFormThenCloses_onlyOnTheSignedInIndexPage() {
  for(auto in listOf(true,false)){
   val rig=siteRig(signedIn=false,cleared=false,auto=auto,held=null)
   var closed:SheetResult?=null
   assertTrue(rig.browser.startSheet("signIn",FakeUi()){closed=it})
   assertEquals(listOf(LOGIN),rig.page.navigations)
   if(!auto){rig.run(30_000);assertNull("the challenge is no verdict",closed);rig.site.solve()}
   rig.run(25_000)
   assertEquals("auto="+auto+": the guest login form is on screen",P_LOGIN,pathOfPage(rig))
   rig.run(60_000)
   assertNull("auto="+auto+": a guest's login page, gated and signed-out, does not close a sign-in",closed)
   rig.site.signIn() // the credentials are posted: the session is signed in from here on
   rig.run(3_000)
   assertEquals("auto="+auto,"signed-in",closed!!.state);assertTrue(closed!!.connected)
   assertEquals(P_INDEX,pathOfPage(rig))
  }
 }

 // ---- a reply computed in a document that is already leaving is no answer ----
 @Test fun e1_aHeldProbeAnsweredAfterANavigationStartedNeverStartsABodyInTheDepartingDocument() {
  val quietRig=siteRig(signedIn=true,cleared=false)
  quietRig.page.deferReplies=true
  val quiet=quietRig.ask(verifySpec("verify-body",true))
  assertEquals("the probe took its snapshot (ok) and has not called back",1,quietRig.page.deferredCount())
  quietRig.page.start(GATE) // a search's challenged fetch started the recovery navigation
  quietRig.page.deliverReplies()
  assertEquals(SiteWait.QUIET_UNKNOWN,quiet.value)
  assertTrue("no body in the leaving document",quietRig.page.bodies.isEmpty())

  val rig=siteRig(signedIn=true,cleared=true)
  rig.page.deferReplies=true
  rig.ask(SEARCHES)
  rig.page.start(GATE)
  rig.page.deliverReplies()
  assertTrue("nor for a request that may navigate",rig.page.bodies.isEmpty())
 }

 @Test fun e2_aPassedSnapshotTakenBeforeANavigationStartedNeverClosesTheCheckAfterIt() {
  val rig=Rig();var closed:SheetResult?=null
  val challenge=doc("page" to pageJson("challenge"),challenge=true)
  rig.page.doc=challenge
  rig.browser.startSheet("check",FakeUi()){closed=it} // keeps the challenge page and polls it
  challenge.answers["page"]=pageJson("signed-in",passed=true,path=P_TRACKER) // the page has just passed
  rig.page.deferReplies=true
  rig.clock.advance(SiteWait.SHEET_POLL_MS) // the poll takes its snapshot: passed, not delivered yet
  assertEquals(1,rig.page.deferredCount())
  rig.page.start(SITE+P_TRACKER) // a newer main-frame navigation, to the same origin
  rig.page.commit(doc("page" to pageJson("challenge"),challenge=true),SITE+P_TRACKER) // and it replaced the page
  rig.page.deliverReplies()
  assertNull("the old snapshot describes a document that is gone",closed)
  rig.page.deferReplies=false
  rig.clock.advance(5_000)
  assertNull("polling went on and reads the new page",closed)
  rig.page.commit(doc("page" to pageJson("signed-in",passed=true,path=P_TRACKER)),SITE+P_TRACKER)
  assertEquals("signed-in",closed!!.state);assertTrue(closed!!.connected)
 }

 @Test fun e2_aNavigationThatNeverCommitsLeavesTheSheetPollingTheDocumentItStillHolds() {
  val rig=Rig();var closed:SheetResult?=null
  val challenge=doc("page" to pageJson("challenge"),challenge=true)
  rig.page.doc=challenge
  rig.browser.startSheet("check",FakeUi()){closed=it}
  rig.page.deferReplies=true
  rig.clock.advance(SiteWait.SHEET_POLL_MS) // a poll is in flight when the navigation starts
  rig.page.start(SITE+P_TRACKER);rig.page.deliverReplies() // its reply is dropped
  rig.page.deferReplies=false
  rig.browser.onNavigationCancelled() // the navigation is stopped before it commits: no commit will restart the poll
  challenge.answers["page"]=pageJson("signed-in",passed=true,path=P_TRACKER)
  rig.clock.advance(2*SiteWait.SHEET_POLL_MS)
  assertEquals("the timer was kept running","signed-in",closed?.state)
 }

 @Test fun e3_aDoneReadTakenBeforeANavigationStartedIsNotAcceptedAfterIt() {
  val rig=Rig();var closed:SheetResult?=null
  val challenge=doc("page" to pageJson("challenge"),challenge=true)
  rig.page.doc=challenge
  rig.browser.startSheet("check",FakeUi()){closed=it}
  challenge.answers["page"]=pageJson("signed-in",passed=true,path=P_TRACKER)
  rig.page.deferReplies=true
  rig.browser.sheetDone() // reads the page: passed, not delivered yet
  rig.page.start(SITE+P_TRACKER)
  rig.page.deliverReplies()
  assertNotNull(closed)
  assertEquals("Done closes with what was known, not with the earlier page","challenge",closed!!.state)
  assertFalse(closed!!.connected)
 }

 @Test fun e4_callbacksThatArriveAfterTheBrowserWasReleasedStartNothingAndAnswerOnce() {
  val rig=siteRig(signedIn=true,cleared=true)
  rig.page.deferReplies=true
  val ask=rig.ask(SEARCHES)
  var closed=0
  val sheetRig=siteRig(signedIn=true,cleared=true)
  sheetRig.page.deferReplies=true
  assertTrue(sheetRig.browser.startSheet("check",FakeUi()){closed++})
  rig.browser.release();sheetRig.browser.release()
  assertEquals(1,closed)
  rig.page.deliverReplies();sheetRig.page.deliverReplies()
  assertEquals(SiteWait.CLOSED,JSONObject(ask.value!!).getString("error"))
  assertTrue(rig.page.bodies.isEmpty()&&rig.page.navigations.isEmpty())
  assertEquals("the sheet answered once, and its late probe began no navigation",1,closed)
  assertTrue(sheetRig.page.navigations.isEmpty())
  assertEquals(0,rig.page.stamps+sheetRig.page.stamps)

  // a quiet verify whose probe is still out answers unknown: the old "ok" does not reach a body
  val quietRig=siteRig(signedIn=true,cleared=true)
  quietRig.page.deferReplies=true
  val quiet=quietRig.ask(verifySpec("verify-body",true))
  quietRig.browser.release();quietRig.page.deliverReplies()
  assertEquals(SiteWait.QUIET_UNKNOWN,quiet.value)
  assertTrue(quietRig.page.bodies.isEmpty())
 }
}
