import { test } from "node:test"
import assert from "node:assert/strict"
import { drawLoop, prizeNoteOf, isNonPointsPrize } from "../src/draw.mjs"

test("prizeNoteOf: 积分奖品显示抽中名", () => {
  assert.equal(prizeNoteOf({ prize_type: "POINTS", prize_name: "300积分" }), "抽中300积分")
  assert.equal(prizeNoteOf({ prize_name: "10积分" }), "抽中10积分")
})

test("prizeNoteOf: 非积分奖品标注领取提示", () => {
  assert.equal(prizeNoteOf({ prize_type: "PHYSICAL", prize_name: "MacBook Air" }).includes("需在 DuMate 客户端"), true)
  assert.equal(prizeNoteOf({ prize_type: "MEMBERSHIP", prize_name: "搭子Pro月卡" }).includes("需在 DuMate 客户端"), true)
})

test("isNonPointsPrize: 关键词命中", () => {
  assert.equal(isNonPointsPrize({ prize_type: "POINTS", prize_name: "AirPods" }), true)
  assert.equal(isNonPointsPrize({ prize_type: "PHYSICAL" }), true)
  assert.equal(isNonPointsPrize({ prize_type: "POINTS", prize_name: "300积分" }), false)
  assert.equal(isNonPointsPrize({ prize_type: "", prize_name: "500积分" }), false)
})

test("drawLoop: 剩余 0 不抽", async () => {
  let posts = 0
  const r = await drawLoop({
    api: { get: async () => ({ remaining_draws: 0 }) },
    fetchImpl: async () => { posts += 1; throw new Error("不应调用") },
    creds: { cookieHeader: "x" },
    deviceId: "d",
  })
  assert.equal(r.draws, 0)
  assert.equal(posts, 0)
  assert.deepEqual(r.notes, ["今日无免费抽奖次数"])
})

test("drawLoop: 抽到剩余 0 停止，带 X-Bce-Request-Id", async () => {
  const calls = []
  let remaining = 2
  const r = await drawLoop({
    api: { get: async () => ({ remaining_draws: remaining }) },
    fetchImpl: async (url, { headers, body }) => {
      calls.push({ url, reqId: headers["X-Bce-Request-Id"], body })
      remaining -= 1
      return {
        status: 200,
        text: async () => JSON.stringify({ code: 0, success: true, result: { prize_name: "300积分", prize_type: "POINTS", remaining_draws: remaining } }),
      }
    },
    creds: { cookieHeader: "c=1", csrftoken: "cs" },
    deviceId: "d1",
  })
  assert.equal(r.draws, 2)
  assert.deepEqual(r.notes, ["抽中300积分", "抽中300积分"])
  assert.equal(calls.length, 2)
  for (const c of calls) {
    assert.equal(c.reqId, JSON.parse(c.body)["x-bce-request-id"])
    assert.equal(c.url, "https://console.bce.baidu.com/api/dumate/activity/growth-plan/draw")
  }
})

test("drawLoop: 每日闸限制次数", async () => {
  let remaining = 99
  const r = await drawLoop({
    api: { get: async () => ({ remaining_draws: remaining }) },
    fetchImpl: async () => {
      remaining -= 1
      return { status: 200, text: async () => JSON.stringify({ code: 0, success: true, result: { prize_name: "", prize_type: "", remaining_draws: remaining } }) }
    },
    creds: { cookieHeader: "c" },
    deviceId: "d",
    maxDraws: 3,
  })
  assert.equal(r.draws, 3)
})

test("drawLoop: 业务失败不抛，带回 error", async () => {
  const r = await drawLoop({
    api: { get: async () => ({ remaining_draws: 1 }) },
    fetchImpl: async () => ({ status: 200, text: async () => JSON.stringify({ code: 1, success: false, message: "抽奖太频繁" }) }),
    creds: { cookieHeader: "c" },
    deviceId: "d",
  })
  assert.equal(r.draws, 0)
  assert.match(r.error ?? "", /抽奖太频繁/)
})
