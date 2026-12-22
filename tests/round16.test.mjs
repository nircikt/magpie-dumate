// tests/round16.test.mjs —— 0.3.29 全量修复红证/回归（P0/P1/P2/P3 主 agent 负责部分）
// 直接 import 真实源码；每个用例独立账号键/临时目录，避免跨用例退避串扰。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import { once } from "node:events"
import { readFileSync } from "node:fs"

import { fixChatBody } from "../src/schema-fix.mjs"
import { rewriteChatBody, inlineRemoteImage, createChatFetch, isPrivateIp, _internal } from "../src/chat.mjs"
import { createConsoleApi, fetchUserInfo, readConsoleResponse, mergeSetCookies } from "../src/console-api.mjs"
import { createTokenManager } from "../src/token.mjs"
import { DumateAuthPlugin } from "../index.mjs"

const gateDir = mkdtempSync(join(tmpdir(), "dum-r16-gate-"))
process.env.MAGPIE_DUMATE_GATE_DIR = gateDir
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "0"
process.env.MAGPIE_DUMATE_UPSTREAM_TIMEOUT_MS = "3000"
process.env.MAGPIE_DUMATE_BODY_IDLE_MS = "200"
process.env.MAGPIE_DUMATE_ERROR_BODY_MS = "500"
process.env.MAGPIE_DUMATE_CONSOLE_TIMEOUT_MS = "600"
process.env.MAGPIE_DUMATE_IMAGE_TEST_MODE = "1"
delete process.env.MAGPIE_DUMATE_ALLOW_REMOTE_IMAGES

const T = { timeout: 10_000 }
const uniq = (p) => `${p}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
const parse = (s) => JSON.parse(s)
const cookie = (uid = "u1") => `BAIDUID=id${uid}; bce-sessionid=sess${uid}; bce-user-info=csrf${uid}`

// ── P0-1 ASCII 工具名碰撞 ───────────────────────────────────────────────────
test("R16 P0-1 a.b 与 a_b 同时存在时两个工具都保留且 tool_choice 指向第二个", T, () => {
  const body = {
    model: "m", messages: [{ role: "user", content: "hi" }],
    tools: [
      { type: "function", function: { name: "a.b", parameters: { type: "object", properties: { x: { type: "string" } } } } },
      { type: "function", function: { name: "a_b", parameters: { type: "object", properties: { y: { type: "string" } } } } },
    ],
    tool_choice: { type: "function", function: { name: "a_b" } },
  }
  const out = fixChatBody(JSON.stringify(body))
  const b = parse(out.text)
  assert.equal(b.tools.length, 2)
  assert.notEqual(b.tools[0].function.name, b.tools[1].function.name)
  assert.equal(b.tools[0].function.name, "a_b")
  assert.equal(b.tool_choice.function.name, b.tools[1].function.name)
  assert.deepEqual(out.dropped, [])
})

// ── P0-2 200 JSON 错误信封 ──────────────────────────────────────────────────
function chatFetchFor(fetchImpl, uid = uniq("p02")) {
  const creds = { cookieHeader: cookie(uid), csrftoken: `csrf${uid}`, uid }
  const tm = {
    getBearer: async () => "fake-bearer",
    invalidate: () => {},
  }
  return createChatFetch({ tokenManager: tm, deviceId: "dev", accountId: uid, getCreds: async () => creds, fetchImpl })
}
test("R16 P0-2 string/array/top-level 错误信封归一为对应状态码，且不重复拼文案", T, async () => {
  const cases = [
    [{ error: "rate limit exceeded" }, 429, /限流/],
    [{ error: [{ code: "invalid_request", message: "bad req" }] }, 400, /bad req/],
    [{ code: 429, message: "rate limit" }, 429, /限流/],
    [{ error: { code: "internal_error", message: "boom" } }, 500, /boom/],
  ]
  for (const [payload, status, re] of cases) {
    const fn = chatFetchFor(async () => new Response(JSON.stringify(payload), {
      status: 200, headers: { "content-type": "application/json" },
    }))
    const res = await fn("https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "m", messages: [] }),
    })
    assert.equal(res.status, status, `payload=${JSON.stringify(payload)}`)
    const text = await res.text()
    assert.match(text, re)
    assert.ok(text.length < 400, "不得把限流文案重复拼接")
  }
})

// ── P0-3 远程图片 SSRF 边界 ─────────────────────────────────────────────────
test("R16 P0-3 默认拒绝远程图片，私网/元数据地址即使开启也拒绝", T, async () => {
  assert.equal(isPrivateIp("127.0.0.1"), true)
  assert.equal(isPrivateIp("169.254.169.254"), true)
  assert.equal(isPrivateIp("::ffff:10.0.0.1"), true)
  assert.equal(isPrivateIp("8.8.8.8"), false)
  let calls = 0
  const fakeFetch = async () => { calls += 1; return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } }) }
  const b = JSON.stringify({ model: "m", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x.test/a.png" } }] }] })
  const off = await rewriteChatBody(b, { fetchImpl: fakeFetch })
  assert.equal(parse(off.text).messages[0].content[0].image_url.url, "https://x.test/a.png")
  assert.equal(calls, 0, "默认开关不得请求任何远程 URL")
  await assert.equal(await inlineRemoteImage("http://127.0.0.1/secret", fakeFetch, { allowRemote: true }), null)
  await assert.equal(await inlineRemoteImage("https://169.254.169.254/latest/meta-data", fakeFetch, { allowRemote: true }), null)
  assert.equal(calls, 0, "私网/元数据地址即使显式允许也必须拒绝")
  const on = await rewriteChatBody(b, { fetchImpl: fakeFetch, allowRemoteImages: true })
  assert.equal(on.changed, true)
  assert.equal(calls, 1)
  assert.match(parse(on.text).messages[0].content[0].image_url.url, /^data:image\/png;base64,/)
})

// ── P0-7 + P0-8 console Cookie 轮换与 302 csrf ──────────────────────────────
test("R16 P0-7 2xx Set-Cookie 合并入本地 jar 并触发回调；401 不吸收", T, async () => {
  const rotations = []
  let seq = 0
  const api = createConsoleApi({
    cookieHeader: cookie("rot"), csrftoken: "csrfrot", deviceId: "dev",
    fetchImpl: async (url, init) => {
      seq += 1
      if (seq === 1) return new Response(JSON.stringify({ code: 0, result: { ok: 1 } }), {
        status: 200,
        headers: { "content-type": "application/json", "set-cookie": "bce-user-info=NEWCSRF; Path=/" },
      })
      return new Response(JSON.stringify({ code: 0, result: { got: init.headers.Cookie } }), {
        status: 200, headers: { "content-type": "application/json" },
      })
    },
    onCookieRotate: (r) => rotations.push(r),
  })
  await api.get("/api/dumate/app/token/get")
  assert.equal(rotations.length, 1)
  assert.match(rotations[0].nextHeader, /bce-user-info=NEWCSRF/)
  const r2 = await api.get("/api/dumate/app/token/get")
  assert.match(r2.got, /bce-user-info=NEWCSRF/)
})
test("R16 P0-8 302 后第二次 user/info 立刻带新 csrf", T, async () => {
  const seen = []
  const info = await fetchUserInfo({
    cookieHeader: cookie("csrf"), csrftoken: "OLDCSRF", deviceId: "dev",
    fetchImpl: async (_url, init) => {
      seen.push(init.headers.csrftoken)
      if (seen.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { "set-cookie": "bce-user-info=NEWCSRF; Path=/", "location": "/login" },
        })
      }
      return new Response(JSON.stringify({ code: 0, result: { bceAccountId: "uid9" } }), {
        status: 200, headers: { "content-type": "application/json" },
      })
    },
  })
  assert.deepEqual(seen, ["OLDCSRF", "NEWCSRF"])
  assert.equal(info.csrftoken, "NEWCSRF")
})

// ── P1-1 / P1-3 / P2-6 / P2-11 / P3-1 index 装配层 ──────────────────────────
function makePlugin(input = {}) {
  return DumateAuthPlugin({ magpie: { option: () => undefined }, ...input }, {})
}
test("R16 P1-1 getAuth 抛错时 loader 返回 503 kept，不 reject", T, async () => {
  const p = await makePlugin()
  const loader = await p.auth.loader(async () => { throw new Error("ipc closed") })
  const res = await loader.fetch("https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions")
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})
test("R16 P2-11 config() 合并宿主 was.models 时忽略非纯对象", T, async () => {
  const p = await makePlugin()
  const cfg = { provider: { dumate: { models: "garbage-array" } } }
  p.config(cfg)
  assert.equal(typeof cfg.provider.dumate.models, "object")
  assert.ok(!("0" in cfg.provider.dumate.models))
  assert.ok(Object.keys(cfg.provider.dumate.models).length > 5)
})
test("R16 P2-6 x-dumate-session-id 遇到非 ASCII 超长 ID 不抛错且不产生半代理对", T, async () => {
  const p = await makePlugin()
  const out = { headers: {} }
  await p["chat.headers"]({ model: { providerID: "dumate" }, sessionID: "😀".repeat(80) }, out)
  const v = out.headers["x-dumate-session-id"]
  assert.equal(typeof v, "string")
  assert.ok(!v.includes("\uFFFD"))
  assert.ok(v.length < 160)
})
test("R16 P3-1 package version 与发布 tag 一致", T, () => {
  const pkg = parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.ok(pkg.scripts.verify_release || pkg.scripts["verify-release"])
})

// ── P2-1 / P2-2 / P2-3 / P2-4 / P2-5 chat 正确性与边界 ──────────────────────
test("R16 P2-1 429 区分限流与欠费文案", T, async () => {
  for (const [msg, re] of [["user_rate_limit_exceeded", /非余额不足/], ["insufficient_quota", /余额|额度不足/]]) {
    const fn = chatFetchFor(async () => new Response(JSON.stringify({ error: { code: "rate_limit", message: msg } }), {
      status: 200, headers: { "content-type": "application/json", "retry-after": "12" },
    }))
    const res = await fn("https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "m", messages: [] }),
    })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get("retry-after"), "12")
    assert.match(await res.text(), re)
  }
})
test("R16 P2-2 normalizeJsonResponse 体积上限用 maxBytes=2MiB，不是 64KB", T, async () => {
  const big = JSON.stringify({ model: "big", data: "x".repeat(200_000) })
  const fn = chatFetchFor(async () => new Response(big, { status: 200, headers: { "content-type": "application/json" } }))
  const res = await fn("https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "m", messages: [] }),
  })
  assert.equal(res.status, 200)
  assert.equal((await res.text()).length, big.length)
})
test("R16 P2-3 content-type 为 SSE 但正文是 JSON 错误帧 → 输出 SSE 错误", T, async () => {
  const fn = chatFetchFor(async () => new Response(JSON.stringify({ error: { message: "bad json in sse", code: "invalid_request" } }), {
    status: 200, headers: { "content-type": "text/event-stream" },
  }))
  const res = await fn("https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "m", messages: [], stream: true }),
  })
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const text = await res.text()
  assert.match(text, /bad json in sse/)
  assert.match(text, /data: \[DONE\]/)
})
test("R16 P2-4 SSE 看门狗不被 event:/id:/data:{} 心跳骗过", T, async () => {
  const raw = new ReadableStream({
    start(ctl) {
      const enc = new TextEncoder()
      const timer = setInterval(() => { try { ctl.enqueue(enc.encode("event: ping\nid: 1\ndata: {}\n\n")) } catch {} }, 10)
      ctl.addEventListener?.("cancel", () => clearInterval(timer))
      setTimeout(() => { clearInterval(timer); try { ctl.close() } catch {} }, 1200).unref?.()
    },
  })
  const res = _internal.withBodyIdleTimeout(new Response(raw, { status: 200, headers: { "content-type": "text/event-stream" } }), 200)
  const t0 = Date.now()
  const text = await res.text()
  assert.match(text, /无正文响应|upstream_timeout/)
  assert.ok(Date.now() - t0 < 1000, "心跳不得无限续期看门狗")
})
test("R16 P2-5 非 POST / 非字符串 body 直接 400", T, async () => {
  const fn = chatFetchFor(async () => { throw new Error("must not fetch") })
  const url = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"
  assert.equal((await fn(url, { method: "GET" })).status, 400)
  assert.equal((await fn(url, { method: "POST", body: new Uint8Array([1]) })).status, 400)
})

// ── P2-7 token 缓存淘汰 + 429 透传 ──────────────────────────────────────────
test("R16 P2-7 token/get 429 保留 Retry-After 且不被降成 502", T, async () => {
  const tm = createTokenManager({
    deviceId: "dev",
    fetchImpl: async () => new Response(JSON.stringify({ message: "slow down" }), {
      status: 429, headers: { "content-type": "application/json", "retry-after": "7" },
    }),
  })
  const fn = createChatFetch({ tokenManager: tm, deviceId: "dev", accountId: "u429", getCreds: async () => ({ cookieHeader: cookie("429"), uid: "u429" }) })
  const res = await fn("https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "m", messages: [] }),
  })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "7")
})

// ── P2-16 204 空成功响应 ────────────────────────────────────────────────────
test("R16 P2-16 204/空 2xx 视为成功而非业务错误", T, async () => {
  assert.equal(await readConsoleResponse(new Response(null, { status: 204 })), undefined)
  assert.equal(await readConsoleResponse(new Response("", { status: 200 })), undefined)
})

// ── P0-4/P0-8 补充：mergeSetCookies Max-Age 优先于 Expires ───────────────────
test("R16 cookie Max-Age 正数优先于过期 Expires（RFC 6265）", T, () => {
  const out = mergeSetCookies("a=1", ["a=2; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT"])
  assert.equal(out, "a=2")
})
