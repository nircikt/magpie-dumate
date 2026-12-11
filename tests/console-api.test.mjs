// tests/console-api.test.mjs —— 0.3.11 全面自检回归（K1-K5）
import test from "node:test"
import assert from "node:assert/strict"
import { readConsoleResponse, mergeSetCookies, fetchUserInfo } from "../src/console-api.mjs"

const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

test("K1 body 读取错误进 apiError 信封（TimeoutError→504 kept）", async () => {
  const err = new Error("body timeout"); err.name = "TimeoutError"
  const res = { status: 200, ok: true, headers: new Headers(), text: async () => { throw err } }
  await assert.rejects(readConsoleResponse(res, "u"), (e) => {
    assert.equal(e.status, 504)
    assert.equal(e.code, "upstream_timeout")
    assert.equal(e.signIn, "kept")
    assert.equal(e.network, true)
    return true
  })
})

test("K2 字符串成功码 / 200 / 缺 code 带 result 都算成功", async () => {
  assert.deepEqual(await readConsoleResponse(jsonRes({ code: "0", result: { a: 1 } })), { a: 1 })
  assert.deepEqual(await readConsoleResponse(jsonRes({ code: 200, result: { b: 2 } })), { b: 2 })
  assert.deepEqual(await readConsoleResponse(jsonRes({ result: { c: 3 } })), { c: 3 })
})

test("K2 真业务错误码仍抛", async () => {
  await assert.rejects(readConsoleResponse(jsonRes({ code: 500, message: "boom" })), /boom/)
})

test("K3 普通 HTML/WAF 页不误判会话失效（kept nonJson）", async () => {
  const res = new Response("<html><body>login rate limited, try later</body></html>", { status: 200, headers: { "content-type": "text/html" } })
  await assert.rejects(readConsoleResponse(res, "u"), (e) => {
    assert.equal(e.signIn, "kept")
    assert.equal(e.nonJson, true)
    assert.notEqual(e.code, "session_expired")
    return true
  })
})

test("K3 真登录页特征才判会话失效", async () => {
  const res = new Response('<html><form action="https://passport.baidu.com/login">请登录</form></html>', { status: 200, headers: { "content-type": "text/html" } })
  await assert.rejects(readConsoleResponse(res, "u"), (e) => {
    assert.equal(e.code, "session_expired")
    assert.equal(e.signIn, "expired")
    return true
  })
})

test("K4 删除型 Set-Cookie（Max-Age=0）移除该 cookie，不覆盖成空", () => {
  const out = mergeSetCookies("BDUSS=abc; other=1", ["BDUSS=; Max-Age=0"])
  assert.equal(/BDUSS/.test(out), false)
  assert.match(out, /other=1/)
})

test("K4 正常轮换 Set-Cookie 覆盖旧值", () => {
  const out = mergeSetCookies("BDUSS=old; other=1", ["BDUSS=new; Path=/"])
  assert.match(out, /BDUSS=new/)
  assert.match(out, /other=1/)
})

test("K5 fetchUserInfo 超时归类 504 upstream_timeout（与 request 一致）", async () => {
  const err = new Error("timeout"); err.name = "TimeoutError"
  await assert.rejects(
    fetchUserInfo({ cookieHeader: "c", csrftoken: "t", deviceId: "d", fetchImpl: async () => { throw err } }),
    (e) => {
      assert.equal(e.status, 504)
      assert.equal(e.code, "upstream_timeout")
      assert.equal(e.signIn, "kept")
      return true
    },
  )
})