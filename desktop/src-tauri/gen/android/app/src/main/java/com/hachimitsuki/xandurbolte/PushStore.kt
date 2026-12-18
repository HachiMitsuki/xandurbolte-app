package com.hachimitsuki.xandurbolte

import android.content.Context

class PushStore(context: Context) {
  private val prefs = context.getSharedPreferences("xandurbolte_push", Context.MODE_PRIVATE)

  var token: String
    get() = prefs.getString("token", "").orEmpty()
    set(value) { prefs.edit().putString("token", value).apply() }

  var asked: Boolean
    get() = prefs.getBoolean("asked", false)
    set(value) { prefs.edit().putBoolean("asked", value).apply() }

  // 画面側と JavaScript 側で別のインスタンスから同時に触る場合も、一度だけ渡す。
  fun saveTarget(json: String) = synchronized(prefs) {
    prefs.edit().putString("target", json).apply()
  }

  fun takeTarget(): String = synchronized(prefs) {
    val json = prefs.getString("target", null) ?: return@synchronized ""
    prefs.edit().remove("target").apply()
    PushPayload.checkTarget(json).orEmpty()
  }
}
