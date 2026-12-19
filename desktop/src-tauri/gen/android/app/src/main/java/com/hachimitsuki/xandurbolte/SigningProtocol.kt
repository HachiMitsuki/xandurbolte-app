package com.hachimitsuki.xandurbolte

import java.math.BigInteger
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

// 依頼の署名（docs/request-signing.md）のうち、端末なしで確かめられる部分。
// パソコン版（desktop/src-tauri/src/sign/protocol.rs）と同じ確かめ方・同じ文字列にする。
// Android の JSON 実装（org.json）は端末なしのテストで動かないので、小さな読み書きを自分で持つ。

class SigningProblem(message: String) : Exception(message)

/** JSON の数（文字のまま持つ。「1」と「1.0」を区別するため）。 */
data class JsonNumber(val text: String)

object Json {
  private class Bad : Exception()

  /** loneSurrogates が true のときは、対のないサロゲート（\ud800 など）も字のまま読む（形の確かめは呼ぶ側）。 */
  private class Reader(private val s: String, private val loneSurrogates: Boolean) {
    var i = 0

    fun ws() {
      while (i < s.length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r')) i++
    }

    fun value(depth: Int): Any? {
      if (depth > 32) throw Bad()
      ws()
      if (i >= s.length) throw Bad()
      return when (s[i]) {
        '{' -> obj(depth)
        '[' -> arr(depth)
        '"' -> str()
        't' -> word("true", true)
        'f' -> word("false", false)
        'n' -> word("null", null)
        else -> num()
      }
    }

    private fun word(text: String, result: Any?): Any? {
      if (!s.startsWith(text, i)) throw Bad()
      i += text.length
      return result
    }

    private fun obj(depth: Int): Map<String, Any?> {
      i++
      val map = LinkedHashMap<String, Any?>()
      ws()
      if (i < s.length && s[i] == '}') { i++; return map }
      while (true) {
        ws()
        if (i >= s.length || s[i] != '"') throw Bad()
        val key = str()
        ws()
        if (i >= s.length || s[i] != ':') throw Bad()
        i++
        // 同じ欄が 2 回あると、どちらを見せてどちらに署名したかが食い違いうるので断る。
        if (map.containsKey(key)) throw Bad()
        map[key] = value(depth + 1)
        ws()
        if (i >= s.length) throw Bad()
        when (s[i]) {
          ',' -> i++
          '}' -> { i++; return map }
          else -> throw Bad()
        }
      }
    }

    private fun arr(depth: Int): List<Any?> {
      i++
      val list = ArrayList<Any?>()
      ws()
      if (i < s.length && s[i] == ']') { i++; return list }
      while (true) {
        list.add(value(depth + 1))
        ws()
        if (i >= s.length) throw Bad()
        when (s[i]) {
          ',' -> i++
          ']' -> { i++; return list }
          else -> throw Bad()
        }
      }
    }

    private fun hex4(): Int {
      if (i + 4 > s.length) throw Bad()
      var v = 0
      repeat(4) {
        // Character.digit は全角の数字も数えるので使わない（パソコン版は ASCII の 16 進だけ）。
        val d = when (val c = s[i++]) {
          in '0'..'9' -> c - '0'
          in 'a'..'f' -> c - 'a' + 10
          in 'A'..'F' -> c - 'A' + 10
          else -> throw Bad()
        }
        v = v * 16 + d
      }
      return v
    }

    private fun str(): String {
      i++
      val out = StringBuilder()
      while (true) {
        if (i >= s.length) throw Bad()
        val c = s[i++]
        when {
          c == '"' -> return out.toString()
          c == '\\' -> {
            if (i >= s.length) throw Bad()
            when (s[i++]) {
              '"' -> out.append('"')
              '\\' -> out.append('\\')
              '/' -> out.append('/')
              'b' -> out.append('\b')
              'f' -> out.append('\u000c')
              'n' -> out.append('\n')
              'r' -> out.append('\r')
              't' -> out.append('\t')
              'u' -> {
                val unit = hex4()
                when {
                  unit in 0xD800..0xDBFF -> {
                    // 対になる後ろ半分が無い文字は、パソコン版（serde_json）と同じく断る。
                    if (i + 6 <= s.length && s[i] == '\\' && s[i + 1] == 'u') {
                      val save = i
                      i += 2
                      val low = hex4()
                      if (low in 0xDC00..0xDFFF) out.append(unit.toChar()).append(low.toChar())
                      else if (loneSurrogates) { i = save; out.append(unit.toChar()) }
                      else throw Bad()
                    } else if (loneSurrogates) out.append(unit.toChar())
                    else throw Bad()
                  }
                  unit in 0xDC00..0xDFFF -> if (loneSurrogates) out.append(unit.toChar()) else throw Bad()
                  else -> out.append(unit.toChar())
                }
              }
              else -> throw Bad()
            }
          }
          c < ' ' -> throw Bad()
          else -> out.append(c)
        }
      }
    }

    private fun num(): JsonNumber {
      val start = i
      if (i < s.length && s[i] == '-') i++
      if (i >= s.length) throw Bad()
      if (s[i] == '0') i++ else if (s[i] in '1'..'9') { while (i < s.length && s[i].isAsciiDigit()) i++ } else throw Bad()
      if (i < s.length && s[i] == '.') {
        i++
        if (i >= s.length || !s[i].isAsciiDigit()) throw Bad()
        while (i < s.length && s[i].isAsciiDigit()) i++
      }
      if (i < s.length && (s[i] == 'e' || s[i] == 'E')) {
        i++
        if (i < s.length && (s[i] == '+' || s[i] == '-')) i++
        if (i >= s.length || !s[i].isAsciiDigit()) throw Bad()
        while (i < s.length && s[i].isAsciiDigit()) i++
      }
      return JsonNumber(s.substring(start, i))
    }

    private fun Char.isAsciiDigit() = this in '0'..'9'
  }

  /** 読めたかどうかを Result で返す（JSON の null も値なので、読めなかったときと区別するため）。 */
  fun parse(text: String, loneSurrogates: Boolean = false): Result<Any?> = try {
    val reader = Reader(text, loneSurrogates)
    val value = reader.value(0)
    reader.ws()
    if (reader.i != text.length) throw Bad()
    Result.success(value)
  } catch (_: Bad) {
    Result.failure(SigningProblem("JSON の形が正しくありません。"))
  } catch (_: StackOverflowError) {
    Result.failure(SigningProblem("JSON の形が正しくありません。"))
  }

  /** パソコン版（serde_json）と同じ書き方で文字列を引用符に入れる。 */
  fun quote(text: String): String {
    val out = StringBuilder(text.length + 2).append('"')
    for (c in text) {
      when (c) {
        '"' -> out.append("\\\"")
        '\\' -> out.append("\\\\")
        '\n' -> out.append("\\n")
        '\r' -> out.append("\\r")
        '\t' -> out.append("\\t")
        '\b' -> out.append("\\b")
        '\u000c' -> out.append("\\f")
        else -> if (c < ' ') out.append("\\u00").append("0123456789abcdef"[c.code shr 4]).append("0123456789abcdef"[c.code and 15])
          else out.append(c)
      }
    }
    return out.append('"').toString()
  }

  fun quoteOrNull(text: String?): String = if (text == null) "null" else quote(text)
}

data class SigningTeam(val id: String, val name: String)

/** サーバーの署名待ちの 1 件（GET /api/signing/drafts の 1 行・docs §3）。 */
data class SigningDraft(
  val requestId: String,
  val kind: String,
  val accountId: String,
  val target: String,
  val machineName: String,
  val goalId: String,
  val goalTitle: String,
  val team: SigningTeam?,
  val requestedBy: String,
  val text: String,
  val checkCommand: String?,
  val model: String,
  val effort: String?,
  val requestText: String?,
  val requestPayload: String?,
  val createdAt: String,
  val writtenBy: String,
  val writtenVia: String,
) {
  val isReply get() = kind == "reply"
  val fromApp get() = writtenVia == "app"

  /** 返事の元の依頼（署名済みの payload）。同じ依頼・同じ持ち主の物だけ。 */
  private fun original(): Map<String, Any?>? {
    val payload = requestPayload ?: return null
    if (payload.codePointCount(0, payload.length) > 20_000) return null
    val value = Json.parse(payload).getOrNull() as? Map<*, *> ?: return null
    if (value["v"] != JsonNumber("1") || value["kind"] != "request" || value["request_id"] != requestId ||
      value["account_id"] != accountId || value["text"] !is String || value["requested_by"] !is String) return null
    @Suppress("UNCHECKED_CAST")
    return value as Map<String, Any?>
  }

  internal fun hasOriginal() = original() != null

  /** 画面に出す元の依頼文（返事のときだけ。サーバーの request_text は使わない）。 */
  fun originalRequestText(): String? = original()?.get("text") as? String

  /** 画面に出す元の依頼を出した人（返事のときだけ。署名済みの元の依頼から出す）。 */
  fun originalRequestedBy(): String? = original()?.get("requested_by") as? String

  data class Settings(val checkCommand: String?, val model: String, val effort: String?)

  /**
   * 受け取り役が実際に使う確かめコマンド・モデル・effort。
   * 返事の署名にはこの 3 つが入らず、受け取り役は署名済みの元の依頼の物を使うので、返事では元の依頼から出す
   * （サーバーの下書きの値を出すと、乗っ取られたサーバーが別のコマンドを見せられるため）。
   */
  fun settings(): Settings {
    if (!isReply) return Settings(checkCommand, model, effort)
    val signed = original()
    return Settings(signed?.get("check_command") as? String, signed?.get("model") as? String ?: "（不明）", signed?.get("effort") as? String)
  }
}

object SigningProtocol {
  const val KEY_PREFIX = "xandurbolte-signer-v1:"
  private val uuid = Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
  private val models = setOf("haiku", "sonnet", "opus", "fable")
  private val efforts = setOf("low", "medium", "high", "xhigh")
  private val requestVias = setOf("app", "ai", "auto")
  private val replyVias = requestVias + "unknown"

  fun isUuid(text: String?) = text != null && uuid.matches(text)

  /** サロゲートがすべて対になっているか。 */
  fun wellFormed(text: String): Boolean {
    var i = 0
    while (i < text.length) {
      val c = text[i]
      if (Character.isHighSurrogate(c)) {
        if (i + 1 >= text.length || !Character.isLowSurrogate(text[i + 1])) return false
        i += 2
      } else if (Character.isLowSurrogate(c)) return false
      else i++
    }
    return true
  }

  private val bidi = setOf(0x061C, 0x200E, 0x200F) + (0x202A..0x202E) + (0x2066..0x2069)

  /**
   * 画面に出すための形。見えない字・向きを変える字を [U+202E] の形にする（署名する字は変えない）。
   * strict（確かめコマンド）は、改行とタブ以外の制御文字・書式の字（幅ゼロの字を含む）・行と段落の区切りを全部見せる。
   * そうでない所（名前・本文）は、絵文字のつなぎ（U+200D）などを残し、制御文字と向きを変える字と区切りだけ見せる。
   */
  fun visible(text: String, strict: Boolean): String {
    val out = StringBuilder(text.length)
    var i = 0
    while (i < text.length) {
      val cp = text.codePointAt(i)
      val type = Character.getType(cp)
      val hidden = when {
        cp == '\n'.code || cp == '\t'.code -> false
        type == Character.CONTROL.toInt() || type == Character.SURROGATE.toInt() -> true
        type == Character.LINE_SEPARATOR.toInt() || type == Character.PARAGRAPH_SEPARATOR.toInt() -> true
        cp in bidi -> true
        strict && type == Character.FORMAT.toInt() -> true
        else -> false
      }
      if (hidden) out.append("[U+").append(String.format(Locale.ROOT, "%04X", cp)).append(']') else out.appendCodePoint(cp)
      i += Character.charCount(cp)
    }
    return out.toString()
  }

  private fun String.points() = codePointCount(0, length)

  /** パソコン版の parse_draft と同じ確かめ。形が違えば null。 */
  fun parseDraft(value: Any?): SigningDraft? {
    val map = value as? Map<*, *> ?: return null
    // 対のないサロゲートがある下書きは断る（パソコン版の serde_json と同じ。一覧はほかの行のために緩く読む）。
    val strings = map.values + ((map["team"] as? Map<*, *>)?.values ?: emptyList())
    if (strings.any { it is String && !wellFormed(it) }) return null
    fun text(key: String): String? = map[key] as? String
    // 欄が無いのは null と同じ扱い（serde の Option と同じ）。文字以外は断る。
    fun optional(key: String): Result<String?> {
      val v = map[key]
      return if (v == null || v is String) Result.success(v as String?) else Result.failure(SigningProblem(key))
    }
    val kind = text("kind")?.takeIf { it == "request" || it == "reply" } ?: return null
    if (!map.containsKey("team")) return null
    val team = when (val t = map["team"]) {
      null -> null
      is Map<*, *> -> SigningTeam(t["id"] as? String ?: return null, t["name"] as? String ?: return null)
      else -> return null
    }
    val draft = SigningDraft(
      requestId = text("request_id") ?: return null,
      kind = kind,
      accountId = text("account_id") ?: return null,
      target = text("target") ?: return null,
      machineName = text("machine_name") ?: return null,
      goalId = text("goal_id") ?: return null,
      goalTitle = text("goal_title") ?: return null,
      team = team,
      requestedBy = text("requested_by") ?: return null,
      text = text("text") ?: return null,
      checkCommand = optional("check_command").getOrElse { return null },
      model = text("model") ?: return null,
      effort = optional("effort").getOrElse { return null },
      requestText = optional("request_text").getOrElse { return null },
      requestPayload = optional("request_payload").getOrElse { return null },
      createdAt = text("created_at") ?: return null,
      writtenBy = text("written_by") ?: return null,
      writtenVia = text("written_via") ?: return null,
    )
    val reply = draft.isReply
    val valid = isUuid(draft.requestId) && isUuid(draft.accountId) && isUuid(draft.goalId) &&
      (draft.team == null || isUuid(draft.team.id)) &&
      (isUuid(draft.target) || (!reply && draft.target == "any")) &&
      draft.text.points() <= 4000 &&
      (if (draft.requestText != null) draft.requestText.points() <= 4000 else !reply) &&
      (if (reply) draft.hasOriginal() else draft.requestPayload == null) &&
      draft.writtenBy.points() in 1..64 &&
      // 依頼で署名に入るのは requested_by。画面に出す名前が署名する名前と違う下書きは断る。
      (if (reply) draft.writtenVia in replyVias else draft.writtenBy == draft.requestedBy && draft.writtenVia in requestVias) &&
      (draft.checkCommand == null || draft.checkCommand.points() in 1..500) &&
      draft.model in models &&
      (draft.effort == null || draft.effort in efforts)
    return if (valid) draft else null
  }

  /** GET /api/signing/drafts の答えから、その依頼の 1 件を取り出す（形が決まりと違えば断る）。 */
  fun findDraft(body: String, requestId: String): SigningDraft {
    // 1 件の壊れた字（対のないサロゲート）で、ほかの署名待ちまで読めなくならないよう緩く読み、その 1 件だけ断る。
    val root = Json.parse(body, loneSurrogates = true).getOrNull() as? Map<*, *> ?: throw SigningProblem("署名待ちの一覧を読めませんでした。")
    val rows = root["drafts"] as? List<*> ?: throw SigningProblem("署名待ちの一覧を読めませんでした。")
    val row = rows.firstOrNull { (it as? Map<*, *>)?.get("request_id") == requestId }
      ?: throw SigningProblem("署名待ちの一覧にありません。取り消されたか、ほかの端末で署名が済んでいます。")
    return parseDraft(row)
      ?: throw SigningProblem("署名待ちの中身が決まりの形と違うので、署名できません。アプリを新しくしてから、もう一度お試しください。")
  }

  /** 署名の時刻（パソコン版と同じ「2026-12-19T06:00:00.000Z」の形）。 */
  fun signedAt(millis: Long): String = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
    timeZone = TimeZone.getTimeZone("UTC")
  }.format(Date(millis))

  fun sha256Hex(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it.toInt() and 0xff) }

  /** docs §2 の順で、署名する文字列を書き出す。表示用の欄やサーバーが足した欄は混ぜない。 */
  fun payload(draft: SigningDraft, signedAt: String, replyId: String): String {
    val q = Json::quote
    val json = if (draft.isReply) {
      val original = draft.requestPayload ?: throw SigningProblem("元の依頼の署名がありません。")
      require(isUuid(replyId))
      "{\"v\":1,\"kind\":\"reply\",\"request_id\":${q(draft.requestId)},\"reply_id\":${q(replyId)}," +
        "\"account_id\":${q(draft.accountId)},\"target\":${q(draft.target)}," +
        "\"request_sha256\":${q(sha256Hex(original.toByteArray(Charsets.UTF_8)))},\"text\":${q(draft.text)}," +
        "\"signed_at\":${q(signedAt)}}"
    } else {
      val team = draft.team?.let { "{\"id\":${q(it.id)},\"name\":${q(it.name)}}" } ?: "null"
      "{\"v\":1,\"kind\":\"request\",\"request_id\":${q(draft.requestId)},\"account_id\":${q(draft.accountId)}," +
        "\"target\":${q(draft.target)},\"machine_name\":${q(draft.machineName)},\"goal_id\":${q(draft.goalId)}," +
        "\"goal_title\":${q(draft.goalTitle)},\"team\":$team,\"requested_by\":${q(draft.requestedBy)}," +
        "\"text\":${q(draft.text)},\"check_command\":${Json.quoteOrNull(draft.checkCommand)}," +
        "\"model\":${q(draft.model)},\"effort\":${Json.quoteOrNull(draft.effort)},\"signed_at\":${q(signedAt)}}"
    }
    if (json.points() > 20_000) throw SigningProblem("署名する内容が長すぎます。サンダーボルトに戻って短くしてください。")
    return json
  }

  /** = を付けない base64url（docs §1）。 */
  fun base64Url(bytes: ByteArray): String {
    val table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    val out = StringBuilder((bytes.size * 4 + 2) / 3)
    var i = 0
    while (i + 3 <= bytes.size) {
      val v = (bytes[i].toInt() and 0xff shl 16) or (bytes[i + 1].toInt() and 0xff shl 8) or (bytes[i + 2].toInt() and 0xff)
      out.append(table[v shr 18 and 63]).append(table[v shr 12 and 63]).append(table[v shr 6 and 63]).append(table[v and 63])
      i += 3
    }
    when (bytes.size - i) {
      1 -> {
        val v = bytes[i].toInt() and 0xff shl 16
        out.append(table[v shr 18 and 63]).append(table[v shr 12 and 63])
      }
      2 -> {
        val v = (bytes[i].toInt() and 0xff shl 16) or (bytes[i + 1].toInt() and 0xff shl 8)
        out.append(table[v shr 18 and 63]).append(table[v shr 12 and 63]).append(table[v shr 6 and 63])
      }
    }
    return out.toString()
  }

  /** 大きい方が先のバイト列で、先頭の 0 のバイトは付けない（docs §1）。 */
  fun unsigned(value: BigInteger): ByteArray {
    require(value.signum() > 0)
    val bytes = value.toByteArray()
    var start = 0
    while (start < bytes.size - 1 && bytes[start] == 0.toByte()) start++
    return bytes.copyOfRange(start, bytes.size)
  }

  data class SignerKey(val n: String, val e: String, val keyId: String) {
    val fingerprint get() = fingerprint(keyId)
  }

  /** 公開鍵の n と e から、docs §1 の見本と key_id を作る。e は 65537 だけ（3 者とも同じ決まり）。 */
  fun signerKey(modulus: BigInteger, exponent: BigInteger): SignerKey {
    val n = unsigned(modulus)
    if (n.size !in 256..512 || exponent != BigInteger.valueOf(65537)) throw SigningProblem("署名の鍵の形が決まりと違います。")
    val nText = base64Url(n)
    val eText = base64Url(unsigned(exponent))
    return SignerKey(nText, eText, keyId(nText, eText))
  }

  fun keyId(n: String, e: String) = sha256Hex("$KEY_PREFIX$n:$e".toByteArray(Charsets.US_ASCII))

  fun fingerprint(keyId: String) = (0 until 20 step 4).joinToString("-") { keyId.substring(it, it + 4).uppercase(Locale.ROOT) }

  /** POST /api/claude-requests/:id/signature に送る形（docs §2 の運ぶ形）。 */
  fun signatureBody(payload: String, signature: ByteArray, keyId: String) =
    "{\"payload\":${Json.quote(payload)},\"signature\":${Json.quote(base64Url(signature))},\"key_id\":${Json.quote(keyId)}}"

  /** POST /api/signer-offers に送る形（docs §3）。名前は 60 字まで。 */
  fun offerBody(name: String, key: SignerKey): String {
    val trimmed = name.trim().ifEmpty { "Android 版" }
    val short = if (trimmed.points() <= 60) trimmed else trimmed.substring(0, trimmed.offsetByCodePoints(0, 60))
    return "{\"name\":${Json.quote(short)},\"kty\":\"RSA\",\"n\":${Json.quote(key.n)},\"e\":${Json.quote(key.e)}}"
  }

  // ここから下は画面と知らせの文（パソコン版の desktop/dist/sign.js と同じ言葉）。

  /** 今回署名する文がどの口から来たか（名前は自由に付けられるので、名前でなく口で見分ける）。 */
  fun viaLabel(via: String) = when (via) {
    "app" -> "アプリの画面（本人がログインして書いた）"
    "ai" -> "AI の鍵（MCP）から。上の名前は鍵に付けた名前です"
    "auto" -> "サンダーボルトが決まった文で自動で作った（パソコンとつなぐテスト）"
    else -> "記録がありません"
  }

  private fun shortVia(via: String) = when (via) {
    "app" -> "アプリの画面"
    "ai" -> "AI の鍵"
    "auto" -> "自動"
    else -> "記録なし"
  }

  /** 口が app でないときの注意。app なら null。 */
  fun warningText(draft: SigningDraft): String? {
    if (draft.fromApp) return null
    val subject = if (draft.isReply) "この返事" else "この依頼文"
    return when (draft.writtenVia) {
      "ai" -> "${subject}は AI が書きました。あなたが書いた文ではありません。最後まで読み、自分の意図と合っているときだけ署名してください。"
      "auto" -> "${subject}はサンダーボルトが自動で作りました。あなたが書いた文ではありません。中身を確かめてから署名してください。"
      else -> "${subject}を誰がどこで書いたか記録がありません。あなたが書いた文として扱わず、最後まで読んでから署名してください。"
    }
  }

  fun title(draft: SigningDraft): String {
    // 見出しの「誰が書いたか」。記録の無い物を AI と言い切らない。
    val whose = if (draft.writtenVia == "unknown") "書いた人の記録が無い" else "AI などが書いた"
    val what = if (draft.isReply) "返事に署名する前に" else "依頼に署名する前に"
    return if (draft.fromApp) what else whose + what
  }

  fun deviceLabel(draft: SigningDraft) =
    if (draft.target == "any") "どのパソコンでもよい（サーバーが乗っ取られると、信頼したパソコンそれぞれで 1 回ずつ動くことがあります）"
    else draft.machineName

  private fun head(text: String, max: Int): String =
    if (text.points() <= max) text else text.substring(0, text.offsetByCodePoints(0, max)) + "…"

  /** 署名待ちの知らせの本文（書いた人と口・文の頭・確かめコマンド）。AI の文なら頭に出す。 */
  fun noticeText(draft: SigningDraft): String {
    val lines = ArrayList<String>()
    if (draft.writtenVia == "ai") lines.add("AI が書いた${if (draft.isReply) "返事" else "依頼"}です。")
    lines.add("${if (draft.isReply) "返事を書いた人" else "頼んだ人"}: ${visible(draft.writtenBy, false)}（${shortVia(draft.writtenVia)}）")
    lines.add("${if (draft.isReply) "返事" else "依頼"}: ${head(visible(draft.text.ifEmpty { "（空）" }, false), 120)}")
    draft.settings().checkCommand?.let { lines.add("確かめコマンド: ${head(visible(it, true), 120)}") }
    lines.add("宛先: ${if (draft.target == "any") "どのパソコンでもよい" else visible(draft.machineName, false)}")
    return lines.joinToString("\n")
  }
}
