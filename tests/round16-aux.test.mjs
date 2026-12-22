// tests/round16-aux.test.mjs —— 审计报告 P1-5/P1-11/P1-12/P2-8/P2-12/P2-13/P2-14 回归
import assert from "node:assert/strict"
import test from "node:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { getVirtualDeviceId, readPersistedDeviceId } from "../src/device.mjs"
import { liveEntryOf, loadModels } from "../src/models.mjs"
import { browserCandidates, requiredSessionCookies } from "../src/browser-login.mjs"
import { browserDebugArgs, readDevToolsPort } from "../src/desktop.mjs"

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function fakeResponse(status, bodyText = "{}") {
  let cancelled = false
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(bodyText))
      controller.close()
    },
  })
  const originalCancel = stream.cancel.bind(stream)
  Object.defineProperty(stream, "cancel", {
    value: (...args) => {
      cancelled = true
      return originalCancel(...args)
    },
  })
  return {
    status,
    ok: status >= 200 && status < 300,
    body: stream,
    json: async () => JSON.parse(bodyText),
    wasCancelled: () => cancelled,
  }
}

test("P1-5 首次生成 per-account 设备文件：并发只产生一个 ID，输家等待重读不覆盖", async () => {
  const dir = tempDir("dumate-aux-device-")
  const file = join(dir, "device.json")
  try {
    const [a, b] = await Promise.all([
      getVirtualDeviceId("acct-race", { persistFile: file, guid: "guid-A" }),
      getVirtualDeviceId("acct-race", { persistFile: file, guid: "guid-B" }),
    ])
    assert.equal(a.id, b.id, "两个进程各自生成了不同虚拟设备 ID")
    assert.match(a.id, /^1\|windows\.[0-9a-f]{64}$/)
    assert.equal(readPersistedDeviceId(file), a.id)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("P1-11 模型目录 401/非 ok 早退都取消响应体", async () => {
  const unauthorized = fakeResponse(401, JSON.stringify({ message: "expired" }))
  await assert.rejects(
    loadModels({ bearer: "bad", fetchImpl: async () => unauthorized }),
    (e) => e?.status === 401 && e?.signIn === "expired",
  )
  assert.equal(unauthorized.wasCancelled(), true, "401 响应体未 cancel")

  const limited = fakeResponse(429, JSON.stringify({ message: "rate limited" }))
  assert.equal(await loadModels({ bearer: "bad", fetchImpl: async () => limited }), null)
  assert.equal(limited.wasCancelled(), true, "429 响应体未 cancel")
})

test("P1-12 宿主吞 AbortSignal 时独立定时器仍 504，并 abort 底层 fetch", async () => {
  let aborted = false
  await assert.rejects(
    loadModels({
      bearer: "t",
      timeoutMs: 20,
      fetchImpl: async (_url, init) => {
        init?.signal?.addEventListener?.("abort", () => { aborted = true })
        return await new Promise(() => {})
      },
    }),
    (e) => e?.status === 504 && e?.code === "upstream_timeout",
  )
  assert.equal(aborted, true, "超时没有主动 AbortController.abort")
})

test("P1-12 迟到响应体也必须被 cancel，不留僵尸 socket", async () => {
  const late = fakeResponse(200, JSON.stringify({ data: [] }))
  await assert.rejects(
    loadModels({
      bearer: "t",
      timeoutMs: 10,
      fetchImpl: async () => await new Promise((resolve) => setTimeout(() => resolve(late), 60)),
    }),
    (e) => e?.status === 504,
  )
  await new Promise((r) => setTimeout(r, 90))
  assert.equal(late.wasCancelled(), true, "超时后迟到的响应体未 cancel")
})

test("P2-8 limit 缺失用 context/32768 兜底，未知模型 toolcall 显式 false", () => {
  const noLimit = liveEntryOf({
    id: "mystery-model",
    modalities: { input: ["text"], output: ["text"] },
    thinking: { mode: "never" },
  })
  assert.ok(noLimit, "缺 limit 不应整条丢弃模型")
  assert.equal(noLimit.limit.context, 32768)
  assert.equal(noLimit.limit.output, 32768)
  assert.deepEqual(noLimit.limit.source, { context: "default", output: "default" })
  assert.equal(noLimit.toolcall, false)
  assert.equal(noLimit.capabilities.toolcall, false)

  const contextOnly = liveEntryOf({
    id: "mystery-model-2",
    limit: { context: 8192 },
    modalities: { input: ["text"], output: ["text"] },
  })
  assert.equal(contextOnly.limit.context, 8192)
  assert.equal(contextOnly.limit.output, 8192)
  assert.equal(contextOnly.limit.source.output, "context")

  const known = liveEntryOf({
    id: "deepseek-v41-flash",
    modalities: { input: ["text"], output: ["text"] },
  })
  assert.equal(known.toolcall, true, "白名单前缀应保留工具调用能力")
})

test("P2-12 Linux 浏览器候选走 PATH/常见真实路径，不再用 ~/.config 伪路径", () => {
  const candidates = browserCandidates({
    platform: "linux",
    env: { HOME: "/home/u", PATH: "/custom/bin:/usr/bin" },
    exists: (p) => p === "/custom/bin/google-chrome",
    which: (name) => name === "google-chrome" ? "/custom/bin/google-chrome" : "",
  })
  const paths = candidates.map((c) => c.path)
  assert.ok(paths.includes("/custom/bin/google-chrome"))
  for (const p of [
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge", "/opt/google/chrome/chrome",
  ]) assert.ok(paths.includes(p), `缺少真实 Linux 浏览器路径 ${p}`)
  assert.equal(paths.some((p) => p.includes("/.config/google-chrome/chrome")), false)
})

test("P2-13 CDP 使用端口 0 + 回环地址，并从 DevToolsActivePort 读取实际端口", async () => {
  const profile = tempDir("dumate-aux-profile-")
  try {
    const args = browserDebugArgs("https://login.example/", profile, 0)
    assert.ok(args.includes("--remote-debugging-port=0"))
    assert.ok(args.includes("--remote-debugging-address=127.0.0.1"))
    assert.ok(args.includes(`--user-data-dir=${profile}`))
    assert.ok(args.includes("https://login.example/"))

    writeFileSync(join(profile, "DevToolsActivePort"), "45678\nws://127.0.0.1:45678/devtools/browser/x\n")
    assert.equal(await readDevToolsPort(profile), 45678)
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
})

test("P2-14 selectCookies 接入真实登录门槛，且原型名 cookie 不会污染普通对象", () => {
  const selected = requiredSessionCookies([
    { name: "bce-sessionid", value: "S" },
    { name: "__proto__", value: "evil" },
    { name: "bce-long-term-sessionid", value: "L" },
  ])
  assert.equal(selected.header, "bce-sessionid=S; bce-long-term-sessionid=L")
  assert.deepEqual(Object.keys(selected.found), ["bce-sessionid", "bce-long-term-sessionid"])

  const desktopSource = readFileSync(new URL("../src/desktop.mjs", import.meta.url), "utf8")
  assert.match(desktopSource, /requiredSessionCookies\(mapped\)/, "selectCookies 未接入真实登录链路")
})
