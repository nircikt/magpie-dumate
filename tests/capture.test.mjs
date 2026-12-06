import { test } from "node:test"
import assert from "node:assert/strict"
import { waitForCapture } from "../src/desktop.mjs"

test("waitForCapture: 拿到 cookie 后 onCapture done 才返回", async () => {
  let n = 0
  const verdict = await waitForCapture({
    poll: async () => {
      n += 1
      return { header: "bce-sessionid=x", cookies: [{ name: "bce-sessionid", value: "x" }] }
    },
    onCapture: async () => ({ done: true, result: { type: "success" } }),
    timeoutMs: 5_000,
    intervalMs: 1,
    retryGapMs: 0,
    sleep: async () => {},
  })
  assert.equal(verdict.result.type, "success")
  assert.equal(n, 1)
})

test("waitForCapture: 失败保留窗口继续轮询，直到成功", async () => {
  let tries = 0
  let polls = 0
  const verdict = await waitForCapture({
    poll: async () => {
      polls += 1
      return { header: `bce-sessionid=x${polls}`, cookies: [] }
    },
    onCapture: async () => {
      tries += 1
      return tries < 3 ? { done: false, error: "校验失败" } : { done: true, result: { type: "success" } }
    },
    timeoutMs: 5_000,
    intervalMs: 1,
    retryGapMs: 0,
    sleep: async () => {},
  })
  assert.equal(verdict.result.type, "success")
  assert.equal(tries, 3)
})

test("waitForCapture: 超时抛错并带最后失败原因", async () => {
  await assert.rejects(
    waitForCapture({
      poll: async () => ({ header: "bce-sessionid=x", cookies: [] }),
      onCapture: async () => ({ done: false, error: "登录校验失败：401" }),
      timeoutMs: 20,
      intervalMs: 1,
      retryGapMs: 0,
    }),
    /登录未完成：登录校验失败：401/,
  )
})

test("waitForCapture: abort 立即抛取消", async () => {
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    waitForCapture({
      poll: async () => ({ header: "x", cookies: [] }),
      onCapture: async () => ({ done: true }),
      timeoutMs: 5_000,
      signal: ac.signal,
      sleep: async () => {},
    }),
    /登录已取消/,
  )
})
