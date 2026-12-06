import { test } from "node:test"
import assert from "node:assert/strict"
import { claimNewUserBenefit, NEWUSER_PATHS } from "../src/newuser.mjs"

test("claimNewUserBenefit: 已有套餐终态跳过", async () => {
  const calls = []
  const api = {
    get: async (path) => {
      if (path === NEWUSER_PATHS.quota) return { isSubscribed: true, subscription: [] }
      return {}
    },
    post: async (p) => { calls.push(p) },
  }
  const r = await claimNewUserBenefit({ api, creds: { uid: `nu-test-1-${Date.now()}-${Math.random().toString(36).slice(2)}` } })
  assert.equal(r.attempted, false)
  assert.equal(calls.length, 0)
})

test("claimNewUserBenefit: 激活成功", async () => {
  const calls = []
  const api = {
    get: async () => ({ isSubscribed: false, subscription: [] }),
    post: async (path, body) => {
      calls.push({ path, body })
      if (path === NEWUSER_PATHS.activate) return { status: "activated", points: 5000 }
      return {}
    },
  }
  const r = await claimNewUserBenefit({ api, creds: { uid: `nu-test-2-${Date.now()}-${Math.random().toString(36).slice(2)}` } })
  assert.equal(r.attempted, true)
  assert.equal(r.granted, true)
  assert.equal(r.points, 5000)
  assert.equal(calls[0].path, NEWUSER_PATHS.guide)
  assert.equal(calls[1].path, NEWUSER_PATHS.activate)
})
