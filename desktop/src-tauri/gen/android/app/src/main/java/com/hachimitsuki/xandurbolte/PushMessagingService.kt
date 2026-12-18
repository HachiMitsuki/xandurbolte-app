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
    val notification = NotificationCompat.Builder(this, REQUEST_CHANNEL)
      .setSmallIcon(R.drawable.ic_stat_xandurbolte)
      .setColor(Color.parseColor("#172A37"))
      .setContentTitle(push.title)
      .setContentText(push.body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(push.body))
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setContentIntent(tap)
      .setAutoCancel(true)
      .build()
    NotificationManagerCompat.from(this).notify(push.tag, 1, notification)
  }
}
