package com.hachimitsuki.xandurbolte

import android.graphics.Color
import android.os.Bundle
import android.view.View
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding

private const val SYSTEM_BAR_BACKGROUND_COLOR = "#172A37"

class MainActivity : TauriActivity() {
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
  }
}
