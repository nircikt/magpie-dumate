import assert from "node:assert/strict"
import test from "node:test"

import { computeUsage } from "../src/usage.mjs"

test("usage：顶层 totalPoints/usedPoints 是权威总账，优先于 active 分池求和", () => {
  const u = computeUsage({
    totalPoints: "11610.00",
    usedPoints: "8704.86",
    subscription: [{
      product: "dumate",
      status: "active",
      packageType: "plan_experience",
      totalPoints: "9370",
      usedPoints: "5304.54",
    }],
    incremental: [],
    modelThrottleInfo: { throttled: true },
  })
  assert.equal(u.windows[0].display, "已用 8704.86 / 11610 积分")
  assert.equal(u.windows[0].used, 74.98)
  assert.equal(u.windows[0].amount, 2905.14)
  assert.equal(u.windows[0].limit, 11610)
  assert.equal(u.note, "剩余 2905.14 积分 · 模型限流中")
})

test("usage：顶层缺失时保持原分池口径", () => {
  const u = computeUsage({
    subscription: [{ product: "dumate", status: "active", totalPoints: 100, usedPoints: 20 }],
    incremental: [],
  })
  assert.equal(u.windows[0].display, "已用 20 / 100 积分")
  assert.equal(u.note, "剩余 80 积分")
})

test("usage：usedPoints 超过 totalPoints 时 used 百分比钳到 100，剩余为 0", () => {
  const u = computeUsage({
    totalPoints: 100,
    usedPoints: 120,
    subscription: [],
    incremental: [],
  })
  assert.equal(u.windows[0].used, 100)
  assert.equal(u.windows[0].amount, 0)
  assert.equal(u.note, "剩余 0 积分")
})

test("usage：顶层总账 + 分池到期时 runsOut 不超过剩余总量", () => {
  const u = computeUsage({
    totalPoints: 11610,
    usedPoints: 8704.86,
    subscription: [{
      product: "dumate", status: "active", packageType: "plan_experience",
      totalPoints: 9370, usedPoints: 5304.54, pointsExpireDate: 1893456000,
    }],
    incremental: [],
  })
  assert.equal(u.windows[0].amount, 2905.14)
  assert.ok(u.windows[0].runsOut <= 2905.14)
})

test("usage：完全无额度数据时省略 used/amount/limit，不假装耗尽", () => {
  const u = computeUsage({})
  assert.equal(u.windows[0].used, undefined)
  assert.equal(u.windows[0].amount, undefined)
  assert.equal(u.windows[0].limit, undefined)
  assert.equal(u.windows[0].display, "额度未知")
  assert.equal(u.note, "额度未知")
})
