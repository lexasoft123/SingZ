package com.singzplayer

import android.app.Dialog
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.*
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import com.facebook.react.bridge.*
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

internal object TorrentNative {
 init { System.loadLibrary("singztorrent") }
 @JvmStatic external fun call(root:String,op:String,release:String,index:Int,metadata:ByteArray?):String
 @JvmStatic external fun shutdown(root:String)
 fun root(context:Context)=File(context.filesDir,"torrent-downloads").absolutePath
}
class TorrentModule(private val ctx:ReactApplicationContext):ReactContextBaseJavaModule(ctx){
 override fun getName()="SingzTorrent"
 private val main=Handler(Looper.getMainLooper())
 private val worker=Executors.newCachedThreadPool()
 private var web:WebView?=null
 private var dialog:Dialog?=null
 private var siteBrowser:SiteBrowser?=null
 private var closed=false
 // Bodies running in the page, by one-use key. They overlap: a quiet verify runs beside a search.
 private val outstanding=LinkedHashMap<String,(String?)->Unit>()
 private fun failure(text:String)=JSONObject().put("ok",false).put("error",text).toString()
 private fun connected(value:Boolean)=JSONObject().put("ok",true).put("data",JSONObject().put("connected",value)).toString()
 private fun trusted(url:String):Boolean=try{val u=android.net.Uri.parse(url);u.scheme=="https"&&u.host=="rutracker.org"&&(u.port==-1||u.port==443)}catch(_:Exception){false}
 private fun asset(name:String,extension:String="js")=ctx.assets.open("singz-torrent/$name.$extension").bufferedReader().use{it.readText()}

 /** The web view as the driver sees it (TorrentSiteWait.kt). Every call and callback is on the main thread. */
 private val page=object:SitePage{
  override fun stamp(done:(Boolean)->Unit){browser().evaluateJavascript("window.__szStale=1"){raw->done(decodeEvaluation(raw)=="1")}}
  override fun navigate(url:String){browser().loadUrl(url)}
  override fun evaluate(script:String,done:(String?)->Unit){browser().evaluateJavascript(script){raw->done(decodeEvaluation(raw))}}
  override fun evaluateFresh(script:String,done:(String?)->Unit)=evaluate(staleGuarded(script),done)
  override fun evaluateTrusted(script:String,done:(String?)->Unit)=evaluate(originGuarded(script),done)
  override fun runAsync(body:AsyncBody,done:(String?)->Unit):()->Unit{
   val key=java.util.UUID.randomUUID().toString()
   outstanding[key]=done
   browser().evaluateJavascript(asyncWrapper(key,body),null)
   return{outstanding.remove(key);Unit}
  }
  override fun abortBodies(){
   val all=outstanding.values.toList();outstanding.clear()
   for(callback in all)callback(null)
  }
 }
 private val clock=object:SiteClock{
  override fun now()=SystemClock.elapsedRealtime()
  override fun postDelayed(ms:Long,task:()->Unit):()->Unit{
   val runnable=Runnable{task()};main.postDelayed(runnable,ms)
   return{main.removeCallbacks(runnable)}
  }
 }
 private fun sentinels()=SiteSentinels(asset("wait-loading","txt").trim(),asset("wait-challenge","txt").trim())
 private fun site():SiteBrowser{
  siteBrowser?.let{return it}
  val created=SiteBrowser(page,clock,SiteScripts(asset("held"),asset("anchor"),asset("gate"),asset("page")),sentinels())
  siteBrowser=created;return created
 }
 private fun browser():WebView {
  web?.let{return it}
  val view=WebView(ctx.currentActivity?:ctx)
  view.settings.javaScriptEnabled=true;view.settings.domStorageEnabled=true
  view.settings.allowFileAccess=false;view.settings.allowContentAccess=false
  view.settings.mixedContentMode=WebSettings.MIXED_CONTENT_NEVER_ALLOW
  CookieManager.getInstance().setAcceptCookie(true)
  CookieManager.getInstance().setAcceptThirdPartyCookies(view,false)
  view.setDownloadListener{_,_,_,_,_->} // No default Downloads-folder path.
  view.addJavascriptInterface(object{
   // Called on a bridge thread by the async wrapper (asyncWrapper). The key is unguessable to any other frame.
   @JavascriptInterface fun result(key:String,value:String){
    main.post{outstanding.remove(key)?.invoke(value)}
   }
  },"SingzTorrentResult")
  view.webChromeClient=object:WebChromeClient(){
   override fun onPermissionRequest(request:PermissionRequest){request.deny()}
   override fun onGeolocationPermissionsShowPrompt(origin:String,callback:GeolocationPermissions.Callback){callback.invoke(origin,false,false)}
  }
  view.webViewClient=object:WebViewClient(){
   override fun shouldOverrideUrlLoading(v:WebView,request:WebResourceRequest):Boolean{
    val refuse=request.isForMainFrame&&!trusted(request.url.toString())
    if(refuse)siteBrowser?.onBlocked(request.url.host)
    return refuse
   }
   override fun onPageStarted(v:WebView,url:String,favicon:Bitmap?){
    val driver=siteBrowser?:return
    driver.onNavigationStart(url)
    // shouldOverrideUrlLoading is not asked about a POST, so a form can send this view to another origin
    // without the policy hearing of it. Stop that navigation before it commits.
    if(!isBlankUrl(url)&&!isRutrackerOrigin(url)){v.stopLoading();driver.onNavigationCancelled()}
   }
   // Polling starts here; onPageFinished is only the fallback (a WebView that is not on screen may never paint).
   // Both hand over the address: the driver judges the origin of the document that is really on screen.
   override fun onPageCommitVisible(v:WebView,url:String){siteBrowser?.onCommit(url)}
   override fun onPageFinished(v:WebView,url:String){
    if(url=="about:blank")return
    siteBrowser?.onFinished(url)
   }
   override fun onReceivedError(v:WebView,request:WebResourceRequest,error:WebResourceError){
    if(request.isForMainFrame)siteBrowser?.onNavigationError()
   }
  }
  web=view;return view
 }

 /** Detaches the web view from the sheet and dismisses it. Cookies are flushed so a sign-in survives a process kill. */
 private fun closeSheet(){
  CookieManager.getInstance().flush()
  web?.stopLoading()
  (web?.parent as? ViewGroup)?.removeView(web)
  dialog?.dismiss();dialog=null
 }
 private fun openSheet(purpose:String,title:String,done:(String)->Unit){
  val activity=ctx.currentActivity
  val driver=site()
  if(activity==null){done(SheetResult(false,"unknown",emptyList()).json());return}
  if(!driver.canStartSheet()){done(failure(SiteWait.BUSY));return}
  val view=browser();(view.parent as? ViewGroup)?.removeView(view)
  val density=activity.resources.displayMetrics.density
  val pad=(8*density).toInt()
  val cancel=Button(activity);cancel.setText(android.R.string.cancel)
  val label=TextView(activity);label.text=title;label.gravity=Gravity.CENTER;label.maxLines=1;label.ellipsize=TextUtils.TruncateAt.END
  val spinner=ProgressBar(activity,null,android.R.attr.progressBarStyleSmall);spinner.isIndeterminate=true;spinner.visibility=View.INVISIBLE
  val finish=Button(activity);finish.setText(android.R.string.ok) // Done: closes with whatever the page classifies as
  val bar=LinearLayout(activity);bar.orientation=LinearLayout.HORIZONTAL;bar.gravity=Gravity.CENTER_VERTICAL;bar.setPadding(pad,0,pad,0)
  bar.addView(cancel);bar.addView(label,LinearLayout.LayoutParams(0,ViewGroup.LayoutParams.WRAP_CONTENT,1f))
  bar.addView(spinner,LinearLayout.LayoutParams((24*density).toInt(),(24*density).toInt()));bar.addView(finish)
  val layout=LinearLayout(activity);layout.orientation=LinearLayout.VERTICAL
  layout.addView(bar);layout.addView(view,LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,0,1f))
  cancel.setOnClickListener{driver.sheetCancel()}
  finish.setOnClickListener{driver.sheetDone()}
  val window=Dialog(activity,android.R.style.Theme_Material_Light_NoActionBar)
  window.setContentView(layout);window.setOnCancelListener{driver.sheetCancel()}
  dialog=window;window.show()
  window.window?.setLayout(ViewGroup.LayoutParams.MATCH_PARENT,ViewGroup.LayoutParams.MATCH_PARENT)
  val started=driver.startSheet(purpose,object:SheetUi{
   override fun loading(on:Boolean){spinner.visibility=if(on)View.VISIBLE else View.INVISIBLE}
  }){result->closeSheet();done(result.json())}
  if(!started){closeSheet();done(failure(SiteWait.BUSY))}
 }

 /**
  * One request to the site: a single body in the page (its fetches run concurrently there), then the
  * cookie jar is flushed so a refreshed clearance survives a process kill. [transform] (parsing, torrent
  * inspection) runs on the worker: a file-list answer can be tens of megabytes.
  */
 private fun askSite(promise:Promise,spec:AskSpec,transform:((String)->String)?=null){
  site().ask(spec){answer->
   CookieManager.getInstance().flush()
   if(transform==null)promise.resolve(answer)
   else try{
    worker.execute{promise.resolve(try{transform(answer)}catch(_:Throwable){failure("RuTracker operation failed. Try again.")})}
   }catch(_:Exception){promise.resolve(failure(SiteWait.CLOSED))}
  }
 }
 private fun inspect(release:String,bytes:ByteArray)=TorrentNative.call(TorrentNative.root(ctx),"inspect",release,-1,bytes)
 // Every Add song attempt receives a copy; the verified original remains recoverable.
 private fun consume(release:String,index:Int):String {
  val result=JSONObject(TorrentNative.call(TorrentNative.root(ctx),"consume",release,index,null))
  if(!result.optBoolean("ok"))return result.toString()
  val file=result.getJSONObject("data")
  val source=File(file.getString("path"))
  val dir=File(ctx.filesDir,"singz-projects/imports/"+java.util.UUID.randomUUID())
  try {
   check(dir.mkdirs())
   val destination=File(dir,source.name)
   source.inputStream().use { input -> java.io.FileOutputStream(destination).use { output -> input.copyTo(output);output.fd.sync() } }
   check(destination.length()==file.getLong("size"))
   file.put("path",destination.absolutePath)
   return result.toString()
  }catch(_:Exception){dir.deleteRecursively();return failure("Could not prepare the downloaded song. Check free storage and try again.")}
 }
 @ReactMethod fun request(input:String,promise:Promise){
  if(input.length>8192){promise.resolve(failure("Torrent request is too large"));return}
  val request=try{JSONObject(input)}catch(_:Exception){promise.resolve(failure("Invalid torrent request"));return}
  val op=request.optString("op")
  if(op in listOf("status","queue","remove","start","pause","resume","cancel","consume","capabilities")){
   worker.execute{
    try{
     val result=if(op=="consume") consume(request.optString("release"),request.optInt("index",-1)) else TorrentNative.call(TorrentNative.root(ctx),op,request.optString("release"),request.optInt("index",-1),null)
     val data=JSONObject(result)
     if(op in listOf("start","resume")&&data.optBoolean("ok")&&data.optJSONObject("data")?.optString("state")=="downloading"){
      main.post{
       try{val intent=Intent(ctx,TorrentDownloadService::class.java);if(Build.VERSION.SDK_INT>=26)ctx.startForegroundService(intent)else ctx.startService(intent)}
       catch(_:Exception){worker.execute{TorrentNative.call(TorrentNative.root(ctx),"pause","",-1,null)}}
      }
     }
     promise.resolve(result)
    }catch(_:Throwable){promise.resolve(failure("The C++ torrent engine could not load. Rebuild and install the native app."))}
   };return
  }
  main.post{
   if(closed){promise.resolve(failure("Torrent screen is closed"));return@post}
   try{
    when(op){
     "connect"->{
      val purpose=request.optString("purpose","signIn").ifEmpty{"signIn"}
      if(purpose!="signIn"&&purpose!="check")promise.resolve(failure("Invalid RuTracker request"))
      else openSheet(purpose,clampSheetTitle(request.opt("title"),"RuTracker")){promise.resolve(it)}
     }
     "verify"->askSite(promise,verifySpec(asset("verify"),request.optBoolean("quiet",false)))
     "account"->promise.resolve(connected((CookieManager.getInstance().getCookie("https://rutracker.org/forum/")?:"").split(';').any{val cookie=it.trim();cookie.substringBefore('=') in listOf("bb_session","bb_data")&&cookie.substringAfter('=',"").isNotEmpty()}))
     "logout"->{
      // WebView's CookieManager has no per-host removal API. Expire only
      // this host's cookies, preserving all other app WebView sessions.
      val manager=CookieManager.getInstance()
      val names=(manager.getCookie("https://rutracker.org/forum/")?:"").split(';').map{it.trim().substringBefore('=')}.filter{it.isNotBlank()}
      if(names.isEmpty())promise.resolve(connected(false))
      else {
       val remaining=java.util.concurrent.atomic.AtomicInteger(names.size*6)
       val completed=ValueCallback<Boolean>{if(remaining.decrementAndGet()==0){manager.flush();promise.resolve(connected(false))}}
       for(name in names)for(path in listOf("/","/forum","/forum/")){
        manager.setCookie("https://rutracker.org","$name=; Max-Age=0; Path=$path; Secure",completed)
        manager.setCookie("https://rutracker.org","$name=; Max-Age=0; Path=$path; Domain=.rutracker.org; Secure",completed)
       }
      }
     }
     // search and files are a batch of one; their answer has the shape it always had.
     "search"->{
      val url=request.optString("url")
      if(!trackerSearchUrl(url))promise.resolve(failure("Invalid RuTracker search"))
      else askSite(promise,searchesSpec(asset("searches"),listOf(url))){unwrapOnly(it)}
     }
     "searches"->{
      val urls=parseSearchUrls(request.optJSONArray("queries"))
      if(urls==null)promise.resolve(failure("Invalid RuTracker search"))
      else askSite(promise,searchesSpec(asset("searches"),urls))
     }
     "files"->{
      val topic=request.optString("release")
      if(!SiteWait.TOPIC.matches(topic))promise.resolve(failure("Invalid RuTracker release"))
      else askSite(promise,filesSpec(asset("files"),listOf(topic))){unwrapOnly(assembleFiles(listOf(topic),it,::inspect))}
     }
     "filesMany"->{
      val releases=parseReleases(request.optJSONArray("releases"))
      if(releases==null)promise.resolve(failure("Invalid RuTracker release"))
      else askSite(promise,filesSpec(asset("files"),releases)){assembleFiles(releases,it,::inspect)}
     }
     else->promise.resolve(failure("Unknown torrent command"))
    }
   }catch(_:Exception){promise.resolve(failure("RuTracker operation failed. Try again."))}
  }
 }
 override fun invalidate(){
  closed=true
  main.post{siteBrowser?.release();closeSheet();web?.destroy();web=null}
  // The foreground download service owns active jobs beyond JS reloads.
  worker.shutdown()
  super.invalidate()
 }
}
