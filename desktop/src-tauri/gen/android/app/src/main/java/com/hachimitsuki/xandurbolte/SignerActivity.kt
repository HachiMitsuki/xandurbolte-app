package com.hachimitsuki.xandurbolte

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.View
import android.widget.Button
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import kotlin.concurrent.thread

/**
 * 署名の端末の登録（docs/request-signing.md §6・§8）。パソコン版のトレイの「依頼の署名」と同じ役目。
 * 鍵を作り、見本（公開鍵）をサーバーに届ける。各パソコンでは本人が指紋を見比べて許可する（--trust-signers）。
 */
class SignerActivity : AppCompatActivity() {
  companion object {
    fun intent(context: Context) = Intent(context, SignerActivity::class.java)
  }

  private lateinit var page: SigningPage
  private lateinit var state: TextView
  private lateinit var create: Button
  private lateinit var offer: Button
  private lateinit var recreate: Button
  private var busy = false

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    page = SigningPage(this)
    page.attach()
    page.heading("依頼の署名（この端末）")
    page.paragraph("この端末で依頼と返事に署名できるようにします。鍵はこの端末の StrongBox（鍵を守る専用の部品）の中に作り、外に出しません。署名するたびに指紋か顔で本人確認をします。")
    state = page.paragraph("", framed = true)
    page.paragraph("見本を届けたら、受け取る各パソコンで受け取り役の --trust-signers を打ち、この画面の指紋と見比べて、最後の 8 字を入れてください（事務所PC → 自宅PC → MacBook）。")
    create = page.button("この端末で署名できるようにする", true) { run("鍵を作っています…") { createKey() } }
    offer = page.button("見本をサーバーに届ける", true) { run("サーバーに届けています…") { sendOffer() } }
    recreate = page.button("鍵を作り直す", false) { confirmRecreate() }
    page.button("閉じる", false) { finish() }
    refresh()
  }

  private fun refresh(message: String? = null) {
    val reason = SigningKey.unavailableReason(this)
    val key = if (reason == null) runCatching { SigningKey.current() }.getOrNull() else null
    state.text = when {
      reason != null -> reason
      key == null -> "鍵: まだありません"
      else -> "鍵: あります\n指紋: ${key.fingerprint}\n（パソコンで打つのは最後の 8 字 ${key.fingerprint.takeLast(9).replace("-", "")}）"
    }
    create.visibility = if (reason == null && key == null) View.VISIBLE else View.GONE
    offer.visibility = if (key != null) View.VISIBLE else View.GONE
    recreate.visibility = if (key != null) View.VISIBLE else View.GONE
    listOf(create, offer, recreate).forEach { it.isEnabled = !busy }
    if (message != null) page.info(message)
  }

  private fun run(working: String, work: () -> String) {
    if (busy) return
    busy = true
    refresh()
    page.info(working)
    thread(name = "xandurbolte-signer") {
      val result = runCatching(work)
      runOnUiThread {
        if (isDestroyed) return@runOnUiThread
        busy = false
        result.onSuccess { refresh(it) }.onFailure {
          refresh()
          page.error((it as? SigningProblem)?.message ?: "うまくいきませんでした。もう一度お試しください。")
        }
      }
    }
  }

  private fun createKey(): String {
    val key = if (Build.VERSION.SDK_INT >= 31) SigningKey.create(this)
    else throw SigningProblem("この Android では署名できません（Android 12 以降が要ります）。")
    return "鍵を作りました（指紋 ${key.fingerprint}）。次に「見本をサーバーに届ける」を押してください。"
  }

  private fun sendOffer(): String {
    val key = SigningKey.current() ?: throw SigningProblem("鍵がありません。")
    val cookie = SigningServer.cookie() ?: throw SigningProblem(SigningServer.LOGIN)
    val fingerprint = SigningServer(cookie).offer(SigningProtocol.offerBody("${Build.MODEL} の Android 版", key))
    if (fingerprint.isNotEmpty() && fingerprint != key.fingerprint) {
      throw SigningProblem("サーバーが返した指紋（$fingerprint）がこの端末の鍵と違います。見本を消して、やり直してください。")
    }
    return "見本を届けました（指紋 ${key.fingerprint}）。見本は 24 時間で消えるので、その間に各パソコンで許可してください。"
  }

  private fun confirmRecreate() {
    AlertDialog.Builder(this)
      .setTitle("鍵を作り直しますか？")
      .setMessage("今の鍵を消して新しい鍵を作ります。各パソコンで今の鍵を外し（--untrust-signer）、新しい見本を許可し直すまで、この端末の署名では動きません。")
      .setNegativeButton("やめる", null)
      .setPositiveButton("作り直す") { _, _ ->
        run("鍵を作り直しています…") {
          SigningKey.delete()
          createKey()
        }
      }
      .show()
  }
}
