package com.hachimitsuki.xandurbolte

import android.Manifest
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

const val OPEN_REQUEST = "com.hachimitsuki.xandurbolte.OPEN_REQUEST"
const val OPEN_TARGET = "open_target"

class PushMessagingService : FirebaseMessagingService() {
  override fun onNewToken(token: String) {
    if (!PushConfig.configured) return
    PushStore(this).token = token
    MainActivity.tokenChanged()
  }

  override fun onMessageReceived(message: RemoteMessage) {
    if (!PushConfig.configured) return
    val push = PushPayload.parse(message.data) ?: return
    if (Build.VERSION.SDK_INT >= 33 &&
      ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
        PackageManager.PERMISSION_GRANTED) return

    val open = Intent(this, MainActivity::class.java).apply {
      action = OPEN_REQUEST
      // ハッシュ値が偶然同じでも、別の依頼の開く先を上書きしない。
      data = android.net.Uri.fromParts("xandurbolte", push.tag, null)
      putExtra(OPEN_TARGET, push.target)
    }
    val tap = PendingIntent.getActivity(
      this, push.tag.hashCode(), open,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    val signing = push.signing && runCatching { SigningKey.unavailableReason(this) == null }.getOrDefault(false)
    // 署名待ちは、書いた人と口・文の頭・確かめコマンドを、署名の画面と同じ下書きから出す（取れなければサーバーの文のまま）。
    val body = if (signing) signingNotice(push.requestId) ?: push.body else push.body
    val builder = NotificationCompat.Builder(this, REQUEST_CHANNEL)
      .setSmallIcon(R.drawable.ic_stat_xandurbolte)
      .setColor(Color.parseColor("#172A37"))
      .setContentTitle(push.title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setContentIntent(tap)
      .setAutoCancel(true)
    if (signing) {
      // ボタン 1 回で署名の画面（全文と確かめコマンド）が開き、1 画面に収まればその上にすぐ指紋か顔の確認が出る。
      // 知らせのボタンだけで署名が終わる形は作らない（確かめコマンドを見ないまま押さないため）。
      val sign = PendingIntent.getActivity(
        this, ("sign-" + push.tag).hashCode(), SignActivity.intent(this, push.requestId, fromNotice = true),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )
      builder.addAction(0, "署名する", sign)
      // ロックしたままの画面には依頼文と確かめコマンドを出さない（署名の画面の写しを禁じているのとそろえる）。
      builder.setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setPublicVersion(
          NotificationCompat.Builder(this, REQUEST_CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_xandurbolte)
            .setColor(Color.parseColor("#172A37"))
            .setContentTitle("署名待ちの依頼があります")
            .setContentText("ロックを外して中身を確かめてください。")
            .build(),
        )
    }
    NotificationManagerCompat.from(this).notify(push.tag, 1, builder.build())
  }

  /** 知らせを出すまでの時間は限られている（FCM はおよそ 20 秒）ので、短く待って、だめならサーバーの文を使う。 */
  private fun signingNotice(requestId: String): String? = try {
    SigningServer.cookie()?.let { cookie ->
      SigningProtocol.noticeText(SigningServer(cookie, timeoutMs = 4_000).draft(requestId)).take(400)
    }
  } catch (_: Exception) {
    null
  }
}
