package com.hachimitsuki.xandurbolte

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class PushPayloadTest {
  private val id = "12345678-abcd-4321-8765-abcdef012345"
  private val data = mapOf(
    "type" to "request_event", "request_id" to id, "goal_id" to id,
    "team_id" to "", "seq" to "123", "tag" to "request-$id",
    "title" to "依頼", "body" to "完了しました",
  )

  @Test fun acceptsValidMessages() {
    assertNotNull(PushPayload.parse(data))
    assertNotNull(PushPayload.parse(data + mapOf("type" to "reminder", "team_id" to id, "seq" to "9".repeat(15))))
    assertNotNull(PushPayload.parse(data + mapOf("type" to "test", "seq" to "", "tag" to "test")))
    // 試しの通知は依頼とゴールの ID が空でも出す。ほかの種類は空なら出さない。
    val test = data + mapOf("type" to "test", "seq" to "", "tag" to "test", "request_id" to "", "goal_id" to "")
    assertNotNull(PushPayload.parse(test))
    assertNull(PushPayload.parse(test + ("type" to "request_event")))
    assertNull(PushPayload.parse(test + ("goal_id" to id)))
  }

  @Test fun rejectsMissingAndInvalidFields() {
    for (key in data.keys) assertNull(key, PushPayload.parse(data - key))
    for (key in listOf("request_id", "goal_id", "team_id")) {
      assertNull(key, PushPayload.parse(data + (key to "invalid")))
    }
    for (seq in listOf("", "1a", "-1", "9".repeat(16))) {
      assertNull(PushPayload.parse(data + ("seq" to seq)))
    }
    for (field in listOf("type" to "other", "tag" to "request-abc", "tag" to id, "title" to "", "body" to "")) {
      assertNull(PushPayload.parse(data + field))
    }
  }

  @Test fun countsCodePoints() {
    // 絵文字の途中で切れないことも確かめる。
    val long = "📣".repeat(401)
    val push = requireNotNull(PushPayload.parse(data + mapOf("title" to long, "body" to long)))
    assertEquals("📣".repeat(100), push.title)
    assertEquals("📣".repeat(400), push.body)
  }

  @Test fun roundTripsOnlyValidTargets() {
    val json = requireNotNull(PushPayload.parse(data)).target
    assertEquals("""{"type":"request_event","request_id":"$id","goal_id":"$id","team_id":"","seq":"123"}""", json)
    assertEquals(json, PushPayload.checkTarget(json))
    assertNull(PushPayload.checkTarget(json.replace(id, "invalid")))
    assertNull(PushPayload.checkTarget(json + "extra"))
    assertNull(PushPayload.checkTarget(json.replace("123\"", "abc\"")))
  }
}
