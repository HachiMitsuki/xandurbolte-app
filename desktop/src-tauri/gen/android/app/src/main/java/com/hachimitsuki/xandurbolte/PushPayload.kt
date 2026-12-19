package com.hachimitsuki.xandurbolte

// Android の JSON 実装を使わず、端末なしでも検証できるようにする。
object PushPayload {
  private const val UUID = "[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}"
  private val uuid = Regex(UUID)
  private val number = Regex("[0-9]{1,15}")
  private val tagPattern = Regex("test|request-$UUID")

  private val kindPattern = Regex("[a-z_]{1,20}")

  /** kind は知らせの種類（signing＝署名待ちなど）。古いサーバーは送らないので空でもよい。 */
  data class Notice(
    val title: String, val body: String, val tag: String, val target: String,
    val type: String = "", val kind: String = "", val requestId: String = "",
  ) {
    /** 「署名する」のボタンを付ける知らせか（署名待ちの知らせで、依頼の ID がある物だけ）。 */
    val signing get() = type == "request_event" && kind == "signing" && uuid.matches(requestId)
  }

  fun parse(data: Map<String, String>): Notice? {
    val target = openTarget(data) ?: return null
    val tag = data["tag"]?.takeIf(tagPattern::matches) ?: return null
    val title = data["title"]?.takeIf { it.isNotBlank() } ?: return null
    val body = data["body"]?.takeIf { it.isNotBlank() } ?: return null
    // 知らない種類は、ふつうの知らせとして出す（ボタンは付けない）。
    val kind = data["kind"]?.takeIf(kindPattern::matches).orEmpty()
    return Notice(title.limit(100), body.limit(400), tag, target, data["type"].orEmpty(), kind, data["request_id"].orEmpty())
  }

  private fun String.limit(max: Int): String =
    if (codePointCount(0, length) <= max) this else substring(0, offsetByCodePoints(0, max))

  // 英数字、ハイフン、下線だけを許し、外から受けた文字列をそのまま JSON に入れない。
  fun openTarget(data: Map<String, String>): String? {
    val type = data["type"] ?: return null
    val request = data["request_id"] ?: return null
    val goal = data["goal_id"] ?: return null
    val team = data["team_id"] ?: return null
    val seq = data["seq"] ?: return null
    if (type != "request_event" && type != "reminder" && type != "test") return null
    // 試しの通知（test）は依頼が無いので、依頼とゴールの ID が空でもよい（押してもアプリが開くだけ）。
    val idsOptional = type == "test" && request.isEmpty() && goal.isEmpty()
    if (!idsOptional && (!uuid.matches(request) || !uuid.matches(goal))) return null
    if (team.isNotEmpty() && !uuid.matches(team)) return null
    if (!(type == "test" && seq.isEmpty()) && !number.matches(seq)) return null
    return """{"type":"$type","request_id":"$request","goal_id":"$goal","team_id":"$team","seq":"$seq"}"""
  }

  // 自分で作った順序・書式だけを受け付け、余分な項目や重複も拒む。
  fun checkTarget(json: String): String? {
    if (json.length > 256) return null
    val fields = json.removePrefix("{").removeSuffix("}").split(',').associate {
      it.substringBefore(':').removeSurrounding("\"") to it.substringAfter(':').removeSurrounding("\"")
    }
    return openTarget(fields)?.takeIf { it == json }
  }
}
