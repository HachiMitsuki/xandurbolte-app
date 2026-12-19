package com.hachimitsuki.xandurbolte

import android.app.Activity
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.util.TypedValue
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding

// 署名の画面と端末の登録の画面で使う、小さな部品（アプリの中で組み立て、サーバーからは受け取らない）。
internal const val CAUTION_COLOR = "#B3261E"

internal fun Activity.dp(value: Int) =
  TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

internal class SigningPage(private val activity: Activity) {
  val body = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
  val buttons = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
  val status = TextView(activity).apply {
    setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
    setPadding(0, activity.dp(12), 0, activity.dp(8))
    accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
  }

  private val scroll = ScrollView(activity)

  /** 中身が送らずに全部見えているか（並べ終えたあとに呼ぶ）。 */
  fun fitsOnScreen() = scroll.height > 0 && body.height <= scroll.height

  /** 画面全体（上は文・下はボタン）。帯（時計・戻る）の分を空ける。 */
  fun attach() {
    val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
    // isFillViewport は使わない（使うと中身が短くても高さが画面いっぱいになり、収まったかを測れない）。
    scroll.addView(body)
    val pad = activity.dp(16)
    body.setPadding(pad, pad, pad, pad)
    buttons.setPadding(pad, 0, pad, pad)
    root.addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
    root.addView(status.also { it.setPadding(pad, activity.dp(8), pad, activity.dp(4)) })
    root.addView(buttons)
    ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      view.updatePadding(left = bars.left, top = bars.top, right = bars.right, bottom = bars.bottom)
      insets
    }
    activity.setContentView(root)
  }

  fun heading(text: String, size: Float = 22f): TextView = TextView(activity).apply {
    this.text = text
    setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
    setTypeface(typeface, Typeface.BOLD)
    setPadding(0, activity.dp(8), 0, activity.dp(6))
    body.addView(this)
  }

  /** サーバー由来の文も、文字として出す（HTML などとして読まない）。 */
  fun paragraph(text: String, caution: Boolean = false, mono: Boolean = false, framed: Boolean = false): TextView =
    TextView(activity).apply {
      this.text = text
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
      setTextIsSelectable(true)
      if (caution) setTextColor(Color.parseColor(CAUTION_COLOR))
      if (mono) typeface = Typeface.MONOSPACE
      if (framed) {
        val pad = activity.dp(10)
        setPadding(pad, pad, pad, pad)
        background = GradientDrawable().apply {
          cornerRadius = activity.dp(8).toFloat()
          setStroke(activity.dp(1), Color.parseColor(if (caution) CAUTION_COLOR else "#8A9AA5"))
        }
      } else {
        setPadding(0, activity.dp(2), 0, activity.dp(6))
      }
      body.addView(this, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
        bottomMargin = activity.dp(6)
      })
    }

  fun field(label: String, value: String, caution: Boolean = false) {
    TextView(activity).apply {
      text = label
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
      alpha = 0.75f
      body.addView(this)
    }
    paragraph(value, caution)
  }

  fun button(label: String, primary: Boolean, action: () -> Unit): Button = Button(activity).apply {
    text = label
    isAllCaps = false
    // ほかのアプリの窓が上に重なっているときは押せない（重ねた窓で押させる手口を防ぐ）。
    filterTouchesWhenObscured = true
    if (!primary) alpha = 0.85f
    setOnClickListener { action() }
    buttons.addView(this, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
  }

  fun error(message: String) {
    status.text = message
    status.setTextColor(Color.parseColor(CAUTION_COLOR))
  }

  private val normalColor = status.textColors

  fun info(message: String) {
    status.text = message
    status.setTextColor(normalColor)
  }
}
