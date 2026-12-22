package com.hachimitsuki.xandurbolte

import android.app.NotificationManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.webkit.JavascriptInterface
import androidx.core.app.NotificationManagerCompat
import java.lang.ref.WeakReference

class PushBridge(activity: MainActivity) {
  private val owner = WeakReference(activity)
  private val context = activity.applicationContext
  private val store = PushStore(context)

  @JavascriptInterface
  fun pushToken(): String = if (PushConfig.configured) store.token else ""

  @JavascriptInterface
  fun pushConfigured(): Boolean = PushConfig.configured

  @JavascriptInterface
  fun notificationsEnabled(): Boolean {
    if (!PushConfig.configured || !NotificationManagerCompat.from(context).areNotificationsEnabled()) return false
    return Build.VERSION.SDK_INT < 26 ||
      context.getSystemService(NotificationManager::class.java)
        ?.getNotificationChannel(REQUEST_CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE
  }

  @JavascriptInterface
  fun requestNotificationPermission() = onScreen { askForNotifications() }

  @JavascriptInterface
  fun openNotificationSettings() = onScreen {
    val settings = if (Build.VERSION.SDK_INT >= 26) {
      Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
    } else {
      Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
    }
    startActivity(settings)
  }

  @JavascriptInterface
  fun takeOpenTarget(): String = store.takeTarget()

  /**
   * 依頼の署名ができるか: ready（鍵あり）／nokey（鍵を作れば署名できる）／unavailable（この端末ではできない）。
   * 中身や鍵そのものはページに渡さない。署名はアプリの中の画面（SignActivity）だけが行う。
   */
  @JavascriptInterface
  fun signingState(): String = when {
    runCatching { SigningKey.unavailableReason(context) != null }.getOrDefault(true) -> "unavailable"
    runCatching { SigningKey.current() }.getOrNull() != null -> "ready"
    else -> "nokey"
  }

  /**
   * 署名の画面を開く。中身はその画面がサーバーから取り直す（ページの文は使わない）。
   * ページから開いたときは本人確認を自動で出さない（本人が「署名する」を押してから）。
   */
  @JavascriptInterface
  fun openSign(requestId: String) {
    if (!SigningProtocol.isUuid(requestId)) return
    onScreen { startActivity(SignActivity.intent(this, requestId)) }
  }

  /** この端末の登録（鍵を作る・見本を届ける）の画面を開く。 */
  @JavascriptInterface
  fun openSigner() = onScreen { startActivity(SignerActivity.intent(this)) }

  // WebView の呼び出し元は UI スレッドとは限らない。
  private fun onScreen(action: MainActivity.() -> Unit) {
    owner.get()?.runOnUiThread {
      owner.get()?.takeUnless { it.isDestroyed || it.isFinishing }?.action()
    }
  }
}
