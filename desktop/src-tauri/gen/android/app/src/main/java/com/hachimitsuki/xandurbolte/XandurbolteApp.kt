package com.hachimitsuki.xandurbolte

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build
import com.google.firebase.FirebaseApp

const val REQUEST_CHANNEL = "requests"

class XandurbolteApp : Application() {
  override fun onCreate() {
    super.onCreate()
    // 画面が閉じていても受信できるよう、アプリの起動時に準備する。
    if (!PushConfig.configured) return
    FirebaseApp.initializeApp(this, PushConfig.options())
    if (Build.VERSION.SDK_INT >= 26) {
      val channel = NotificationChannel(
        REQUEST_CHANNEL, "依頼の知らせ", NotificationManager.IMPORTANCE_HIGH,
      ).apply {
        description = "Claude への依頼が終わった・返事待ちになった・失敗したときの知らせ"
      }
      getSystemService(NotificationManager::class.java)?.createNotificationChannel(channel)
    }
  }
}
