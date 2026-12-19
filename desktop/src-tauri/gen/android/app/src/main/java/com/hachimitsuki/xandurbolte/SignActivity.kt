package com.hachimitsuki.xandurbolte

import android.content.Context
import android.content.Intent
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.view.View
import android.view.WindowManager
import android.widget.Button
import androidx.annotation.RequiresApi
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import java.util.UUID
import kotlin.concurrent.thread

/**
 * 署名の画面（docs/request-signing.md §8）。アプリの中の画面で、サーバーからは届けない。
 * 署名待ちの中身をサーバーから取り、宛先・確かめコマンドを先に、全文をその下に出す。
 * 知らせの「署名する」から開き、中身が 1 画面に収まるときだけ、すぐ指紋か顔の確認を出す。
 * それ以外（ページから開いた・長くて収まらない）は、最後まで読んで「署名する」を押してから出す。
 * 署名する文字列はアプリが下書きから自分で組み立てる（見せた中身と署名する中身が同じ）。
 */
class SignActivity : AppCompatActivity() {
  companion object {
    private const val EXTRA_REQUEST = "request_id"
    private const val EXTRA_FROM_NOTICE = "from_notice"

    /** fromNotice は知らせのボタンから開くときだけ true（ページからは付けられない）。 */
    fun intent(context: Context, requestId: String, fromNotice: Boolean = false): Intent =
      Intent(context, SignActivity::class.java)
        .putExtra(EXTRA_REQUEST, requestId)
        .putExtra(EXTRA_FROM_NOTICE, fromNotice)
        // 依頼ごとに別の PendingIntent にする（別の依頼の「署名する」を上書きしない）。
        .setData(Uri.fromParts("xandurbolte-sign", requestId, null))
  }

  private lateinit var page: SigningPage
  private lateinit var confirm: Button
  private lateinit var leave: Button
  private var requestId = ""
  private var cookie = ""
  private var draft: SigningDraft? = null
  private var busy = false
  private var cancel: CancellationSignal? = null
  private var autoPrompt = false

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // 画面の写しをほかのアプリに取らせない（依頼文には仕事の中身が入る）。
    window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
    page = SigningPage(this)
    page.attach()
    confirm = page.button("署名する", true) { authenticate() }
    leave = page.button("やめる", false) { finish() }
    confirm.isEnabled = false
    // 自動で本人確認を出すのは、知らせのボタンから開いた最初の 1 回だけ（ページから何度開かれても出さない）。
    autoPrompt = savedInstanceState == null && intent.getBooleanExtra(EXTRA_FROM_NOTICE, false)
    requestId = intent.getStringExtra(EXTRA_REQUEST)?.takeIf(SigningProtocol::isUuid) ?: run {
      page.error("署名する依頼が分かりませんでした。")
      return
    }
    SigningKey.unavailableReason(this)?.let {
      page.error(it)
      return
    }
    load()
  }

  private fun load() {
    page.info("署名する内容を読み込んでいます…")
    cookie = SigningServer.cookie() ?: run {
      page.error(SigningServer.LOGIN)
      return
    }
    val server = SigningServer(cookie)
    thread(name = "xandurbolte-sign-load") {
      val result = runCatching { server.draft(requestId) }
      runOnUiThread {
        if (isDestroyed) return@runOnUiThread
        result.onSuccess { show(it) }.onFailure { failed(it) }
      }
    }
  }

  private fun show(d: SigningDraft) {
    draft = d
    val settings = d.settings()
    val shown = SigningProtocol::visible
    page.heading(SigningProtocol.title(d))
    page.paragraph("宛先と内容を最後まで確かめてください。")
    SigningProtocol.warningText(d)?.let { page.paragraph(it, caution = true, framed = true) }
    // 短くて大事な物（宛先・確かめコマンド・モデル）を先に出す（長い本文の下に隠さない）。
    page.field("宛先のパソコン", shown(SigningProtocol.deviceLabel(d), false))
    settings.checkCommand?.let {
      page.heading("確かめコマンド", 18f)
      page.paragraph("パソコンで直接動くコマンドです。分からないときは「やめる」を選んでください。", caution = true)
      // 見えない字・向きを変える字は [U+202E] の形で見せる（見た目と動く字を食い違わせない）。
      page.paragraph(shown(it, true), caution = true, mono = true, framed = true)
    }
    page.field("モデル", shown(settings.model, false))
    page.field("考える深さ（effort）", settings.effort?.let { shown(it, false) } ?: "指定なし")
    page.field("ゴール名", shown(d.goalTitle, false))
    d.team?.let { page.field("グループ", shown(it.name, false)) }
    if (d.isReply) page.field("元の依頼を出した人", d.originalRequestedBy()?.let { shown(it, false) } ?: "（不明）")
    page.field(if (d.isReply) "返事を書いた人" else "頼んだ人", shown(d.writtenBy, false), caution = !d.fromApp)
    page.field(if (d.isReply) "返事がどこから来たか" else "どこから来たか", SigningProtocol.viaLabel(d.writtenVia), caution = !d.fromApp)
    page.heading(if (d.isReply) "元の依頼文" else "依頼文", 18f)
    // 返事の元の依頼文は、署名済みの元の依頼から取り出す（サーバーの一覧用の文は使わない）。
    page.paragraph(shown((if (d.isReply) d.originalRequestText() else d.text)?.ifEmpty { "（空）" } ?: "（空）", false), framed = true)
    if (d.isReply) {
      page.heading("今回の返事", 18f)
      page.paragraph(shown(d.text.ifEmpty { "（空）" }, false), framed = true)
      page.paragraph("今回署名するのは返事です。元の依頼文・確かめコマンド・モデルは、署名済みの元の依頼の物を出しています。")
    }
    confirm.isEnabled = true
    page.info("")
    // 並べ終えてから、1 画面に収まったかを見る。
    page.body.post {
      if (isDestroyed || draft !== d) return@post
      if (autoPrompt && page.fitsOnScreen()) {
        autoPrompt = false
        authenticate()
      } else {
        autoPrompt = false
        page.info("最後まで読んでから「署名する」を押してください。")
      }
    }
  }

  private fun authenticate() {
    if (Build.VERSION.SDK_INT < 31) return
    val d = draft ?: return
    if (busy) return
    prompt(d)
  }

  /** 本人確認をやめたとき（「やめる」・窓を閉じた・ほかの画面へ移った）。 */
  private fun stopped() {
    cancel = null
    busy = false
    confirm.isEnabled = true
    page.info("署名していません。中身を確かめて、署名するときは「署名する」を押してください。")
  }

  @RequiresApi(31)
  private fun prompt(d: SigningDraft) {
    busy = true
    confirm.isEnabled = false
    try {
      val signature = SigningKey.signer()
      page.info("指紋か顔で本人確認をしてください。")
      val dialog = BiometricPrompt.Builder(this)
        .setTitle(if (d.isReply) "返事に署名する" else "依頼に署名する")
        .setSubtitle(d.goalTitle.take(60))
        .setDescription("後ろの画面で中身を読んでから確かめてください。")
        .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
        // 顔のときも、確かめたあとにもう一度押してもらう（うっかり見ただけで署名しない）。
        .setConfirmationRequired(true)
        .setNegativeButton("やめる", mainExecutor) { _, _ -> stopped() }
        .build()
      val signal = CancellationSignal().also { cancel = it }
      dialog.authenticate(BiometricPrompt.CryptoObject(signature), signal, mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
          cancel = null
          val unlocked = result.cryptoObject?.signature
          if (unlocked == null) {
            failed(SigningProblem("署名できませんでした。もう一度お試しください。"))
            return
          }
          send(d, unlocked)
        }

        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
          stopped()
          val canceled = errorCode == BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED ||
            errorCode == BiometricPrompt.BIOMETRIC_ERROR_CANCELED
          if (!canceled) page.error(errString.toString())
        }
      })
    } catch (problem: Exception) {
      // 鍵が読めない・使えない（登録が変わった など）。落とさずに理由を出す。
      cancel = null
      failed(problem)
    }
  }

  private fun send(d: SigningDraft, unlocked: java.security.Signature) {
    val body = try {
      // 時刻はここで決める（本人確認の窓が長く開いていても、サーバーの「前後 10 分」に入るように）。
      val payload = SigningProtocol.payload(d, SigningProtocol.signedAt(System.currentTimeMillis()), UUID.randomUUID().toString())
      val bytes = unlocked.run { update(payload.toByteArray(Charsets.UTF_8)); sign() }
      val key = SigningKey.current() ?: throw SigningProblem("この端末の鍵がありません。")
      SigningProtocol.signatureBody(payload, bytes, key.keyId)
    } catch (problem: Exception) {
      failed(problem)
      return
    }
    page.info("サーバーに届けています…")
    val server = SigningServer(cookie)
    thread(name = "xandurbolte-sign-send") {
      val result = runCatching { server.sign(d.requestId, body) }
      runOnUiThread {
        if (isDestroyed) return@runOnUiThread
        result.onSuccess { done(it) }.onFailure { failed(it) }
      }
    }
  }

  private fun done(fingerprint: String) {
    busy = false
    page.info(if (fingerprint.isEmpty()) "署名しました。パソコンが受け取ると動きます。" else "署名しました（端末 $fingerprint）。パソコンが受け取ると動きます。")
    confirm.visibility = View.GONE
    leave.text = "閉じる"
    // 済んだ依頼の「署名待ち」の知らせを消す（知らせの名前は依頼ごと）。
    NotificationManagerCompat.from(this).cancel("request-$requestId", 1)
  }

  private fun failed(cause: Throwable) {
    busy = false
    confirm.isEnabled = draft != null
    page.error((cause as? SigningProblem)?.message ?: "署名できませんでした。もう一度お試しください。")
  }

  override fun onDestroy() {
    cancel?.cancel()
    super.onDestroy()
  }
}
