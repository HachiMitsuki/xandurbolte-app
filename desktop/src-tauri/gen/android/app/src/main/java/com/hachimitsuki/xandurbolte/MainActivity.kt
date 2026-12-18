package com.hachimitsuki.xandurbolte

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding
import com.google.firebase.messaging.FirebaseMessaging
import java.lang.ref.WeakReference

private const val SYSTEM_BAR_BACKGROUND_COLOR = "#172A37"

class MainActivity : TauriActivity() {
  private var pushView: WebView? = null
  private val store by lazy { PushStore(applicationContext) }
  private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
    // 許可の状態はページが notificationsEnabled() で読み直す。
  }

  companion object {
    @Volatile private var current = WeakReference<MainActivity>(null)

    fun tokenChanged() {
      current.get()?.dispatch("xandurbolte-token")
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    pushView = webView
    webView.addJavascriptInterface(PushBridge(this), "XandurbolteAndroid")
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    // 帯の下地を紺にするため、上と下の帯のアイコンは白にする。
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
      navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
    )
    super.onCreate(savedInstanceState)

    val content = findViewById<View>(android.R.id.content)
    // Android 15 以降は帯の裏まで広がるので、帯の下地をヘッダーと同じ紺にする。
    content.setBackgroundColor(Color.parseColor(SYSTEM_BAR_BACKGROUND_COLOR))
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val systemBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
      val displayCutout = insets.getInsets(WindowInsetsCompat.Type.displayCutout())
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      // 上と左右は、帯や画面の切り欠きの分を空ける。
      // 下はページ側で帯の分を空けているので、キーボードの分だけ空ける。
      view.updatePadding(
        left = maxOf(systemBars.left, displayCutout.left),
        top = maxOf(systemBars.top, displayCutout.top),
        right = maxOf(systemBars.right, displayCutout.right),
        bottom = ime.bottom,
      )
      // 子の View も下の帯の分を知れるよう、受け取った情報をそのまま返す。
      insets
    }
    ViewCompat.requestApplyInsets(content)

    current = WeakReference(this)
    if (savedInstanceState == null && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) {
      acceptOpen(intent)
    }
    if (!PushConfig.configured) return
    if (!store.asked) askForNotifications()
    val storage = store
    FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
      storage.token = token
      tokenChanged()
    }
  }

  fun askForNotifications() {
    if (!PushConfig.configured || Build.VERSION.SDK_INT < 33) return
    if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
    store.asked = true
    permission.launch(Manifest.permission.POST_NOTIFICATIONS)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    acceptOpen(intent)
  }

  private fun acceptOpen(intent: Intent) {
    if (intent.action != OPEN_REQUEST) return
    val target = PushPayload.checkTarget(intent.getStringExtra(OPEN_TARGET) ?: return) ?: return
    // 初回の読み込み前でもページから後で取り出せるようにする。
    store.saveTarget(target)
    dispatch("xandurbolte-open")
  }

  private fun dispatch(event: String) {
    runOnUiThread {
      pushView?.evaluateJavascript("window.dispatchEvent(new Event('$event'))", null)
    }
  }

  override fun onDestroy() {
    if (current.get() === this) current.clear()
    pushView = null
    super.onDestroy()
  }
}
