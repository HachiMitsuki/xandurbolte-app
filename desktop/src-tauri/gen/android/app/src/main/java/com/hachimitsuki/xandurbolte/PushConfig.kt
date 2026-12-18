package com.hachimitsuki.xandurbolte

import com.google.firebase.FirebaseOptions

object PushConfig {
  val configured = listOf(
    BuildConfig.FIREBASE_PROJECT_ID, BuildConfig.FIREBASE_SENDER_ID,
    BuildConfig.FIREBASE_APP_ID, BuildConfig.FIREBASE_API_KEY,
  ).all { it.isNotBlank() }

  fun options(): FirebaseOptions = FirebaseOptions.Builder()
    .setProjectId(BuildConfig.FIREBASE_PROJECT_ID)
    .setGcmSenderId(BuildConfig.FIREBASE_SENDER_ID)
    .setApplicationId(BuildConfig.FIREBASE_APP_ID)
    .setApiKey(BuildConfig.FIREBASE_API_KEY)
    .build()
}
