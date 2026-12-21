package com.hachimitsuki.xandurbolte

import android.content.Context
import android.content.Intent
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.text.SpannableStringBuilder
import android.view.View
import android.view.WindowManager
import android.widget.Button
import androidx.annotation.RequiresApi
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import java.io.File
import java.util.UUID
import kotlin.concurrent.thread

/**
 * 署名の画面（docs/request-signing.md §8）。アプリの中の画面で、サーバーからは届けない。
 * 署名待ちの中身をサーバーから取り、宛先・確かめコマンドを先に、全文をその下に出す。
 * 知らせの「署名する」から開き、中身が知らせを出したときと同じで 1 画面に収まるときだけ、すぐ指紋か顔の確認を出す。
 * それ以外（ページから開いた・中身が変わった・長くて収まらない）は、一番下まで送ってから「署名する」を押せる。
 * 署名する文字列はアプリが下書きから自分で組み立てる（見せた中身と署名する中身が同じ）。
 */
class SignActivity : AppCompatActivity() {
  companion object {
    private const val EXTRA_REQUEST = "request_id"
    private const val EXTRA_NOTICE_DIGEST = "notice_digest"

    /**
     * noticeDigest は知らせのボタンから開くときだけ渡す（知らせに出した中身の SigningDraft.shownDigest。ページからは付けられない）。
     * 知らせが中身を出せなかったとき（サーバーの文のまま）は null で、すぐには本人確認を出さない。
     */
    fun intent(context: Context, requestId: String, noticeDigest: String? = null): Intent =
      Intent(context, SignActivity::class.java)
        .putExtra(EXTRA_REQUEST, requestId)
        .putExtra(EXTRA_NOTICE_DIGEST, noticeDigest)
        // 依頼と中身ごとに別の PendingIntent にする（別の依頼の「署名する」や、同じ依頼の前の知らせのボタンの指紋を
        // 新しい知らせが上書きしない。上書きされると、前の中身の知らせから開いても新しい中身で本人確認が出うる）。
        .setData(Uri.fromParts("xandurbolte-sign", requestId, noticeDigest))

    /**
     * 返事の番号の置き場（届いたと分かるまで使い回す。SigningProtocol.kt の ReplyIds・FileStore）。
     * 端末の中だけで使う番号なので、バックアップで別の端末に移らない所に置く。画面の糸からは使わない。
     */
    @RequiresApi(26)
    private fun replyIds(context: Context) =
      ReplyIds(FileStore(File(context.noBackupFilesDir, "signing-reply-ids"))) { UUID.randomUUID().toString() }
  }

  private lateinit var page: SigningPage
  private lateinit var confirm: Button
  private lateinit var leave: Button
  private var requestId = ""
  private var cookie = ""
  private var draft: SigningDraft? = null
  private var busy = false
  private var cancel: CancellationSignal? = null
  private var noticeDigest: String? = null
  // 一番下まで送ったか（長い依頼文を読まずに署名へ進ませない）。
  private var readToEnd = false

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
    noticeDigest = if (savedInstanceState == null) intent.getStringExtra(EXTRA_NOTICE_DIGEST) else null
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
    val goal = d.goal()
    val changed = noticeDigest != null && noticeDigest != d.shownDigest()
    page.heading(SigningProtocol.title(d))
    page.paragraph("宛先と内容を最後まで確かめてください。")
    SigningProtocol.warningText(d)?.let { page.paragraph(it, caution = true, framed = true) }
    if (changed) page.paragraph("知らせを出したあとで、署名する中身が変わりました。知らせの文でなく、この画面の中身を最後まで確かめてください。", caution = true, framed = true)
    // 見えない字があったときの知らせ（並べ終えてから出すかを決める。場所は上）。
    val hiddenNotice = page.paragraph(SpannableStringBuilder().apply {
      append("見えない字（文字の向きを変える字・幅ゼロの字など）が入っていたので、")
      page.mark(this, "[U+202E]")
      append(" のような色の枠の印にして出しています。枠の無い「[U+202E]」は、元から書かれた普通の字です。印の所を確かめ、心当たりが無ければ「やめる」を選んでください。")
    }, caution = true, framed = true).apply { visibility = View.GONE }
    // 短くて大事な物（宛先・確かめコマンド・モデル）を先に出す（長い本文の下に隠さない）。
    // 「どのパソコンでもよい」のパソコン名は決まった名前のときだけ署名するので、名前は出さず決まった説明を出す。
    page.field("宛先のパソコン", if (d.target == "any") SigningProtocol.deviceLabel(d) else page.shown(d.machineName))
    settings.checkCommand?.let {
      page.heading("確かめコマンド", 18f)
      page.paragraph("パソコンで直接動くコマンドです。分からないときは「やめる」を選んでください。", caution = true)
      // 見えない字・向きを変える字は色の枠の [U+202E] の印で見せる（見た目と動く字を食い違わせない）。
      page.paragraph(page.shown(it, strict = true), caution = true, mono = true, framed = true)
    }
    page.field("モデル", page.shown(settings.model))
    page.field("考える深さ（effort）", page.shown(settings.effort.orEmpty(), empty = "指定なし"))
    // ゴール名・グループは、受け取り役が依頼文に入れる物（返事なら署名済みの元の依頼の物。下書きの値は出さない）。
    page.field("ゴール名", page.shown(goal.title))
    goal.teamName?.let { page.field("グループ", page.shown(it)) }
    if (d.isReply) page.field("元の依頼を出した人", page.shown(d.originalRequestedBy().orEmpty(), empty = "（不明）"))
    page.field(if (d.isReply) "返事を書いた人" else "頼んだ人", page.shown(d.writtenBy), caution = !d.fromApp)
    page.field(if (d.isReply) "返事がどこから来たか" else "どこから来たか", SigningProtocol.viaLabel(d.writtenVia), caution = !d.fromApp)
    page.heading(if (d.isReply) "元の依頼文" else "依頼文", 18f)
    // 返事の元の依頼文は、署名済みの元の依頼から取り出す（サーバーの一覧用の文は使わない）。
    // 空なら受け取り役は決まった文で動くので、「空」とだけ出さずにその文を見せる。
    val prompt = (if (d.isReply) d.originalRequestText() else d.text).orEmpty()
    page.paragraph(page.shown(prompt, empty = SigningProtocol.EMPTY_REQUEST_TEXT), framed = true)
    if (d.isReply) {
      page.heading("今回の返事", 18f)
      page.paragraph(page.shown(d.text, empty = "（空）"), framed = true)
      page.paragraph("今回署名するのは返事です。元の依頼文・ゴール名・グループ・確かめコマンド・モデルは、署名済みの元の依頼の物を出しています。")
    }
    if (page.marked) hiddenNotice.visibility = View.VISIBLE
    page.info("")
    // 並べ終えてから、1 画面に収まったかを見る。
    page.body.post {
      if (isDestroyed || draft !== d) return@post
      // すぐ本人確認を出すのは、知らせのボタンから開き、中身が知らせを出したときと同じで、1 画面に収まったときだけ。
      val auto = noticeDigest != null && !changed && page.fitsOnScreen()
      noticeDigest = null
      page.whenReadToEnd {
        if (isDestroyed || draft !== d) return@whenReadToEnd
        readToEnd = true
        if (!busy) {
          confirm.isEnabled = true
          if (!auto) page.info("")
        }
      }
      if (auto) authenticate()
      else if (!readToEnd) page.info("一番下まで送って読むと「署名する」を押せます。")
    }
  }

  private fun authenticate() {
    if (Build.VERSION.SDK_INT < 31) return
    val d = draft ?: return
    if (busy || !readToEnd) return
    if (!d.isReply) {
      prompt(d)
      return
    }
    // 前の返事が届いたか分からないまま署名し直せない間は、本人確認を出さずに理由を出す（置き場は画面の糸の外で読む）。
    busy = true
    confirm.isEnabled = false
    val ids = replyIds(applicationContext)
    thread(name = "xandurbolte-sign-check") {
      val next = runCatching { ids.check(d.requestId, System.currentTimeMillis()) }
      runOnUiThread {
        if (isDestroyed || draft !== d) return@runOnUiThread
        busy = false
        val wait = next.getOrNull() as? ReplyIds.Next.Wait
        when {
          next.isFailure -> failed(next.exceptionOrNull()!!)
          wait != null -> failed(SigningProblem(SigningProtocol.replyWaitText(wait.untilMs)))
          Build.VERSION.SDK_INT >= 31 -> prompt(d)
          else -> Unit
        }
      }
    }
  }

  /** 本人確認をやめたとき（「やめる」・窓を閉じた・ほかの画面へ移った）。 */
  private fun stopped() {
    cancel = null
    busy = false
    confirm.isEnabled = readToEnd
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
        // ゴール名は受け取り役が使う物（返事なら元の依頼の物）を、見えない字を印にして出す。
        .setSubtitle(SigningProtocol.promptSubtitle(d))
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

  @RequiresApi(31)
  private fun send(d: SigningDraft, unlocked: java.security.Signature) {
    page.info("サーバーに届けています…")
    val server = SigningServer(cookie)
    val ids = replyIds(applicationContext)
    // 番号の書き込み・署名・送信は画面の糸でしない（書き込みや StrongBox が遅くても画面が固まらないように）。
    thread(name = "xandurbolte-sign-send") {
      var replyId: String? = null
      val result = runCatching {
        // 時刻はここで決める（本人確認の窓が長く開いていても、サーバーの「前後 10 分」に入るように）。
        val now = System.currentTimeMillis()
        // 返事の番号は、届いたと分かるまで同じ依頼で使い回す（署名し直しても受け取り役で 2 回動かない）。書けなければ送らない。
        // 依頼の署名には番号が入らない。
        replyId = if (d.isReply) ids.take(d.requestId, now, SigningProtocol::replyWaitText) else null
        val payload = SigningProtocol.payload(d, SigningProtocol.signedAt(now), replyId ?: UUID.randomUUID().toString())
        val bytes = unlocked.run { update(payload.toByteArray(Charsets.UTF_8)); sign() }
        val key = SigningKey.current() ?: throw SigningProblem("この端末の鍵がありません。")
        server.sign(d.requestId, SigningProtocol.signatureBody(payload, bytes, key.keyId))
      }
      // サーバーが受け取ったと答えたら、次の返事は新しい番号にする（画面が閉じていても忘れる。送った番号のときだけ）。
      val forgot = !result.isSuccess || replyId?.let { ids.delivered(d.requestId, it) } ?: true
      runOnUiThread {
        if (isDestroyed) return@runOnUiThread
        result.onSuccess { done(it, forgot) }.onFailure { failed(it) }
      }
    }
  }

  private fun done(fingerprint: String, forgot: Boolean) {
    busy = false
    val message = "署名しました（端末 $fingerprint）。パソコンが受け取ると動きます。"
    // 返事の番号を消せなかったときは、次の返事が動かないことがあると知らせる。
    if (forgot) page.info(message) else page.error(message + FORGET_FAILED)
    confirm.visibility = View.GONE
    leave.text = "閉じる"
    // 済んだ依頼の「署名待ち」の知らせを消す（知らせの名前は依頼ごと）。
    NotificationManagerCompat.from(this).cancel("request-$requestId", 1)
  }

  private fun failed(cause: Throwable) {
    busy = false
    confirm.isEnabled = draft != null && readToEnd
    page.error((cause as? SigningProblem)?.message ?: "署名できませんでした。もう一度お試しください。")
  }

  override fun onDestroy() {
    cancel?.cancel()
    super.onDestroy()
  }
}
