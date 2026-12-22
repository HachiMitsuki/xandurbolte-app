package com.hachimitsuki.xandurbolte

import android.content.Context
import android.content.pm.PackageManager
import android.hardware.biometrics.BiometricManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import androidx.annotation.RequiresApi
import java.security.InvalidAlgorithmParameterException
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.RSAPublicKey
import java.security.spec.RSAKeyGenParameterSpec

/**
 * 依頼の署名の鍵（docs/request-signing.md §8）。
 * 鍵は Android Keystore の StrongBox（Pixel では Titan M2 の中）に作り、端末の外に出さない。
 * 押すたびに強い生体認証（指紋か、Class 3 の顔）が要る。StrongBox が無い端末では作らない（ふつうの Keystore に落とさない）。
 */
object SigningKey {
  private const val ALIAS = "xandurbolte-request-signer"
  private const val STORE = "AndroidKeyStore"
  // Android 12 以降だけ（鍵が StrongBox の中かを KeyInfo.securityLevel で確かめられる版。Pixel 6 以降はみな 12 以降）。
  const val MIN_SDK = 31

  /** 署名できない理由（できるなら null）。 */
  fun unavailableReason(context: Context): String? {
    if (Build.VERSION.SDK_INT < MIN_SDK) return "この Android では署名できません（Android 12 以降が要ります）。"
    if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)) {
      return "この端末には StrongBox（鍵を守る専用の部品）が無いので、署名の鍵を作れません。"
    }
    return biometricReason(context)
  }

  @RequiresApi(MIN_SDK)
  private fun biometricReason(context: Context): String? {
    val manager = context.getSystemService(BiometricManager::class.java) ?: return "指紋や顔の確認が使えません。"
    return when (manager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)) {
      BiometricManager.BIOMETRIC_SUCCESS -> null
      BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED -> "スマホの設定で指紋（または顔）を登録してから使ってください。"
      else -> "強い生体認証（指紋か、Pixel 8 以降の顔）が使えない端末なので、署名できません。"
    }
  }

  private fun store() = KeyStore.getInstance(STORE).apply { load(null) }

  /** 今ある鍵の見本（無ければ null）。 */
  fun current(): SigningProtocol.SignerKey? {
    val certificate = store().getCertificate(ALIAS) ?: return null
    val key = certificate.publicKey as? RSAPublicKey ?: return null
    return SigningProtocol.signerKey(key.modulus, key.publicExponent)
  }

  /** 鍵を作る（作るときは本人確認は出ない。使うたびに出る）。 */
  @RequiresApi(MIN_SDK)
  fun create(context: Context): SigningProtocol.SignerKey {
    unavailableReason(context)?.let { throw SigningProblem(it) }
    val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
      .setAlgorithmParameterSpec(RSAKeyGenParameterSpec(2048, RSAKeyGenParameterSpec.F4))
      .setDigests(KeyProperties.DIGEST_SHA256)
      .setSignaturePaddings(KeyProperties.SIGNATURE_PADDING_RSA_PKCS1)
      .setUserAuthenticationRequired(true)
      // 0 秒＝押すたびに本人確認（使い回しの猶予なし）。PIN は使わず強い生体認証だけ。
      .setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
      .setInvalidatedByBiometricEnrollment(true)
      .setIsStrongBoxBacked(true)
      .build()
    try {
      KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, STORE).apply { initialize(spec) }.generateKeyPair()
    } catch (_: StrongBoxUnavailableException) {
      throw SigningProblem("この端末の StrongBox で鍵を作れませんでした。")
    } catch (_: InvalidAlgorithmParameterException) {
      throw SigningProblem("鍵を作れませんでした。スマホの設定で画面ロックと指紋（または顔）を登録してから、もう一度お試しください。")
    }
    if (!insideStrongBox()) {
      // 万一 StrongBox の外にできた鍵は使わない。
      store().deleteEntry(ALIAS)
      throw SigningProblem("鍵が StrongBox の中にできなかったので、使いません。")
    }
    return current() ?: throw SigningProblem("鍵を作れませんでした。")
  }

  @RequiresApi(MIN_SDK)
  private fun insideStrongBox(): Boolean {
    val key = store().getKey(ALIAS, null) as? PrivateKey ?: return false
    val info = KeyFactory.getInstance(key.algorithm, STORE).getKeySpec(key, KeyInfo::class.java)
    return info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX
  }

  /** 鍵を消す（作り直すときだけ。消した鍵の署名は、もう受け取り役が受け付けない物と同じになる）。 */
  fun delete() {
    store().deleteEntry(ALIAS)
  }

  /** 本人確認に渡す署名の道具。本人確認が通るまで署名できない。 */
  @RequiresApi(MIN_SDK)
  fun signer(): Signature {
    val key = store().getKey(ALIAS, null) as? PrivateKey
      ?: throw SigningProblem("この端末の鍵がありません。Yuirelay の設定「依頼の署名」から、この端末を登録してください。")
    // 使うたびにも StrongBox の中の鍵かを見直す（作るときの確かめだけに頼らない）。
    if (!insideStrongBox()) throw SigningProblem("この端末の鍵が StrongBox の中にないので、使いません。設定「依頼の署名」で鍵を作り直してください。")
    return try {
      Signature.getInstance("SHA256withRSA").apply { initSign(key) }
    } catch (_: KeyPermanentlyInvalidatedException) {
      throw SigningProblem("指紋か顔の登録が変わったので、この鍵はもう使えません。設定「依頼の署名」で鍵を作り直し、見本を届け直してください。")
    } catch (_: Exception) {
      throw SigningProblem("この端末の鍵を使えませんでした。もう一度お試しください。続くときは設定「依頼の署名」で鍵を作り直してください。")
    }
  }
}
