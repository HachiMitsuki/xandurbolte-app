package com.hachimitsuki.xandurbolte

import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * スマホ版のつなぎ先。アプリはこの住所のページしか開かない（desktop/src-tauri/src/lib.rs の MOBILE_APP_URL）。
 * 署名の窓口も同じ所だけを呼ぶ（ページから住所を受け取らない＝別のサーバーへログインのクッキーを送らない）。
 */
const val APP_ORIGIN = "https://xandurbolte-app.pages.dev"

/**
 * サーバーの署名の窓口（docs §3）を、アプリのログインのクッキーで呼ぶ。
 * 署名する中身はここで取った下書きからアプリが自分で組み立てる（サーバーから画面は受け取らない）。
 */
class SigningServer(private val cookie: String, private val timeoutMs: Int = 20_000) {
  private val origin = APP_ORIGIN

  companion object {
    const val LOGIN = "ログインが切れています。Yuirelay のアプリでログインし直してから、もう一度お試しください。"
    const val NETWORK = "サーバーにつなげませんでした。ネットワークを確かめて、もう一度お試しください。"
    const val OFFER_CUT = "通信が途中で切れたので、見本が届いたか分かりません。Yuirelay のアプリの設定「依頼の署名」で、届いた見本の一覧を確かめてください。"

    /** アプリのログインのクッキー（無ければ null）。WebView のクッキーは画面の糸（UI スレッド）で読む。 */
    fun cookie(): String? {
      if (Looper.myLooper() == Looper.getMainLooper()) return CookieManager.getInstance().getCookie(APP_ORIGIN)?.ifEmpty { null }
      var value: String? = null
      val done = CountDownLatch(1)
      Handler(Looper.getMainLooper()).post {
        try { value = CookieManager.getInstance().getCookie(APP_ORIGIN) } finally { done.countDown() }
      }
      done.await(5, TimeUnit.SECONDS)
      return value?.ifEmpty { null }
    }
  }

  /** cut: 書き込みを送り始めたあとに通信が切れたときの知らせ（届いたか分からないので、窓口ごとに案内を変える）。 */
  private fun call(method: String, path: String, body: String?, cut: () -> SigningProblem = { SigningProblem(NETWORK) }): String {
    val connection = URL(origin + path).openConnection() as HttpURLConnection
    // 書き込みを送り始めたか。送り始めたあとに通信が切れたら、サーバーが受け取ったかどうか分からない。
    var sending = false
    try {
      connection.requestMethod = method
      connection.instanceFollowRedirects = false
      connection.connectTimeout = minOf(timeoutMs, 15_000)
      connection.readTimeout = timeoutMs
      connection.useCaches = false
      connection.setRequestProperty("Cookie", cookie)
      connection.setRequestProperty("Accept", "application/json")
      if (body != null) {
        // サーバーは送信元（Origin）が自分と同じか無いときだけ書き込みを受ける。
        connection.setRequestProperty("Origin", origin)
        connection.setRequestProperty("Content-Type", "application/json")
        connection.doOutput = true
        sending = true
        connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
      }
      val status = connection.responseCode
      val stream = if (status in 200..299) connection.inputStream else connection.errorStream
      val text = stream?.use { it.readBytes().toString(Charsets.UTF_8) }.orEmpty()
      if (status in 200..299) return text
      if (status == 401) throw SigningProblem(LOGIN)
      val message = (Json.parse(text).getOrNull() as? Map<*, *>)?.get("error") as? String
      throw SigningProblem(message?.take(300) ?: "サーバーが受け付けませんでした（$status）。")
    } catch (_: IOException) {
      // 送り始めたあとに切れたときは「やり直せる」と言わない（届いていれば、もう署名は済んでいる）。
      if (sending) throw cut()
      throw SigningProblem(NETWORK)
    } finally {
      connection.disconnect()
    }
  }

  fun draft(requestId: String): SigningDraft = SigningProtocol.findDraft(call("GET", "/api/signing/drafts", null), requestId)

  /** 署名を届ける。答えは端末の指紋（受け取った答えの形でなければ、届いたか分からない扱い）。 */
  fun sign(requestId: String, body: String): String {
    require(SigningProtocol.isUuid(requestId))
    val answer = Json.parse(call("POST", "/api/claude-requests/$requestId/signature", body) { SigningUnsure() }).getOrNull() as? Map<*, *>
    return SigningProtocol.acceptedFingerprint(answer) ?: throw SigningUnsure()
  }

  /** 見本（公開鍵）を届ける。答えは指紋。 */
  fun offer(body: String): String {
    val answer = Json.parse(call("POST", "/api/signer-offers", body) { SigningProblem(OFFER_CUT) }).getOrNull() as? Map<*, *>
    return (answer?.get("offer") as? Map<*, *>)?.get("fingerprint") as? String ?: ""
  }
}
