// tests/browser-cov.test.mjs — 覆盖率驱动只读审计：browser-login.mjs / desktop.mjs 失败路径与降级分支
//
// 注入方式（仓库零写入、零真实注册表、零真实浏览器、零真实外网）：
//   1) module.registerHooks 把 repo 模块看到的 node:child_process / node:fs 重定向到
//      本目录上层的 fake-*.mjs（默认全量委托真实实现，仅按 globalThis.__cov* 开关改道）。
//   2) globalThis.WebSocket / globalThis.fetch 按测试临时替换为确定性假实现。
//   3) USERPROFILE/HOME 在 dynamic import 之前指向 mkdtemp 临时 home fixture（仓库零写入）。
// 每个 test 均带 { timeout: 10000 }，无人值守可跑完。
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import {
  mkdtempSync, mkdirSync, writeFileSync, rmSync as realRmSync, existsSync, readdirSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, win32, posix } from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { EventEmitter } from "node:events"
import { createCipheriv, randomBytes } from "node:crypto"

const W = fileURLToPath(new URL("..", import.meta.url))
// 仓库定位：必须优先「本测试文件所在仓库」，否则红证对照（把测试拷进基线快照跑）
// 会仍然 import 已修好的原仓库，缺陷证明失效。
const REPO = [
  fileURLToPath(new URL("..", import.meta.url)),
].find((p) => existsSync(join(p, "src", "browser-login.mjs")))
assert.ok(REPO, "找不到被测仓库（src/browser-login.mjs）")

// 注入用假模块（自包含：运行时写到临时目录，收编单文件即可跑）
const fakeDir = mkdtempSync(join(tmpdir(), "cov-browser-fakes-"))
const fakeCpPath = join(fakeDir, "fake-child-process.mjs")
const fakeFsPath = join(fakeDir, "fake-fs.mjs")
writeFileSync(fakeCpPath, [
  'import * as real from "node:child_process"',
  'export * from "node:child_process"',
  'export { default } from "node:child_process"',
  'export const execFileSync = (...a) => (globalThis.__covExecFileSync ?? real.execFileSync)(...a)',
  'export const spawn = (...a) => (globalThis.__covSpawn ?? real.spawn)(...a)',
  "",
].join("\n"))
writeFileSync(fakeFsPath, [
  'import * as real from "node:fs"',
  'export * from "node:fs"',
  'export { default } from "node:fs"',
  'export const rmSync = (...a) => (globalThis.__covRmSync ?? real.rmSync)(...a)',
  "",
].join("\n"))
const fakeCpUrl = pathToFileURL(fakeCpPath).href
const fakeFsUrl = pathToFileURL(fakeFsPath).href

registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "node:child_process" && ctx.parentURL !== fakeCpUrl) return { url: fakeCpUrl, shortCircuit: true }
    if (spec === "node:fs" && ctx.parentURL !== fakeFsUrl) return { url: fakeFsUrl, shortCircuit: true }
    return next(spec, ctx)
  },
})

// ── home fixture（先于 dynamic import；全部落在系统临时目录，绝不污染仓库）──
const fixtureRoot = mkdtempSync(join(tmpdir(), "cov-browser-root-"))
const home = join(fixtureRoot, "home")
mkdirSync(home, { recursive: true })
process.env.USERPROFILE = home
process.env.HOME = home

const BL = await import(pathToFileURL(join(REPO, "src", "browser-login.mjs")).href)
const D = await import(pathToFileURL(join(REPO, "src", "desktop.mjs")).href)

// ── fixtures（仓库零写入：fakebin/pf86/empty 全在临时根下）──────────────────
const fakebin = join(fixtureRoot, "fakebin")
mkdirSync(fakebin, { recursive: true })
const fakeChrome = join(fakebin, "chrome.exe")
writeFileSync(fakeChrome, "MZ fake")
const pf86 = join(fixtureRoot, "pf86")
const fakeEdge = win32.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe")
mkdirSync(win32.dirname(fakeEdge), { recursive: true })
writeFileSync(fakeEdge, "MZ fake")
const emptyDir = join(fixtureRoot, "empty")
mkdirSync(emptyDir, { recursive: true })
const scratch = mkdtempSync(join(tmpdir(), "cov-browser-scratch-"))

const temps = [scratch, fakeDir, fixtureRoot]
after(() => {
  for (const d of temps) { try { realRmSync(d, { recursive: true, force: true }) } catch {} }
  delete globalThis.__covExecFileSync
  delete globalThis.__covSpawn
  delete globalThis.__covRmSync
})

// ── helpers ─────────────────────────────────────────────────────────────────
const T = { timeout: 10_000 }
function saveEnv(keys) {
  const saved = {}
  for (const k of keys) saved[k] = process.env[k]
  return () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}
function withExecFileSync(fn) {
  const prev = globalThis.__covExecFileSync
  globalThis.__covExecFileSync = fn
  return () => { if (prev === undefined) delete globalThis.__covExecFileSync; else globalThis.__covExecFileSync = prev }
}
function withSpawn(fn) {
  const prev = globalThis.__covSpawn
  globalThis.__covSpawn = fn
  return () => { if (prev === undefined) delete globalThis.__covSpawn; else globalThis.__covSpawn = prev }
}
function withFetch(fn) {
  const prev = globalThis.fetch
  globalThis.fetch = fn
  return () => { globalThis.fetch = prev }
}

class FakeWS extends EventTarget {
  static all = []
  static behavior = null
  constructor(url) {
    super()
    this.url = url
    this.readyState = 1
    this.sent = []
    this.closed = false
    this.onSend = null
    FakeWS.all.push(this)
    const b = FakeWS.behavior
    queueMicrotask(() => b?.(this))
  }
  send(data) { this.sent.push(data); if (this.onSend) return this.onSend(data) }
  close() { if (!this.closed) { this.closed = true; this.readyState = 3; this.dispatchEvent(new Event("close")) } }
  msg(obj) { const e = new Event("message"); e.data = typeof obj === "string" ? obj : JSON.stringify(obj); this.dispatchEvent(e) }
  open() { this.dispatchEvent(new Event("open")) }
  fail() { this.dispatchEvent(new Event("error")) }
}
async function withWS(behavior, fn) {
  const prev = globalThis.WebSocket
  FakeWS.all = []
  FakeWS.behavior = behavior
  globalThis.WebSocket = FakeWS
  try { return await fn() } finally { globalThis.WebSocket = prev; FakeWS.behavior = null }
}
const allSent = () => FakeWS.all.flatMap((ws) => ws.sent)

function makeChild(opts = {}) {
  const c = new EventEmitter()
  c.exitCode = null
  c.signalCode = null
  c.pid = 4242
  c.killed = false
  c.kill = () => {
    c.killed = true
    if (!opts.neverExit) {
      setTimeout(() => { c.exitCode = 0; c.signalCode = "SIGTERM"; c.emit("exit", 0, "SIGTERM") }, opts.exitDelayMs ?? 20)
    }
    return true
  }
  if (opts.exitAfterMs != null) setTimeout(() => { c.exitCode = 0; c.emit("exit", 0, null) }, opts.exitAfterMs)
  if (opts.spawnError) setTimeout(() => c.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" })), 5)
  return c
}
const pageListFetch = async () => ({
  ok: true,
  json: async () => [{ type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/FAKE" }],
})
const cdpBehavior = (cookiesOf) => (ws) => {
  ws.open()
  ws.onSend = (data) => {
    const req = JSON.parse(data)
    if (req.method === "Network.enable") ws.msg({ id: req.id, result: {} })
    else if (req.method === "Network.getAllCookies") ws.msg({ id: req.id, result: { cookies: cookiesOf(req) } })
    else if (req.method === "Runtime.evaluate") ws.msg({ id: req.id, result: { result: { type: "boolean", value: true } } })
  }
}
const profileOf = (args) => args.find((a) => a.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length)

// ═══════════════ A. 浏览器发现（注册表全部注入，不读真实注册表）═══════════════

test("A1 isChromiumExe：大小写/正反斜杠/空值", T, () => {
  assert.equal(BL.isChromiumExe("C:\\Program Files\\Google\\Chrome\\Application\\CHROME.EXE"), true)
  assert.equal(BL.isChromiumExe("/usr/bin/msedge.exe"), true)
  assert.equal(BL.isChromiumExe("C:\\x\\firefox.exe"), false)
  assert.equal(BL.isChromiumExe(null), false)
  assert.equal(BL.isChromiumExe(""), false)
})

test("A2 registryAppPath：REG_EXPAND_SZ 展开 + existsSync 命中即返回", { ...T, skip: process.platform !== "win32" }, () => {
  const restore = saveEnv(["COV_PF"])
  process.env.COV_PF = fakebin
  const keys = []
  const undo = withExecFileSync((cmd, args) => {
    assert.equal(cmd, "reg")
    keys.push(args[1])
    if (args[1] === "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe") {
      return "\r\n    (默认)    REG_EXPAND_SZ    %COV_PF%\\chrome.exe\r\n"
    }
    throw new Error("not found")
  })
  try {
    assert.equal(BL.registryAppPath("chrome.exe"), fakeChrome)
    assert.deepEqual(keys, ["HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe"])
  } finally { undo(); restore() }
})

test("A3 registryAppPath：WOW6432Node 回退 / 全失败返回空 / 路径不存在继续找", { ...T, skip: process.platform !== "win32" }, () => {
  const keys = []
  let undo = withExecFileSync((cmd, args) => {
    keys.push(args[1])
    if (args[1].startsWith("HKCU\\SOFTWARE\\WOW6432Node")) return `    (默认)    REG_SZ    ${fakeChrome}\r\n`
    throw new Error("nope")
  })
  try {
    assert.equal(BL.registryAppPath("chrome.exe"), fakeChrome)
    assert.equal(keys.length, 2, "先 HKCU 常规再 HKCU WOW6432Node")
  } finally { undo() }

  keys.length = 0
  undo = withExecFileSync(() => { throw new Error("reg 挂了") })
  try { assert.equal(BL.registryAppPath("chrome.exe"), "") } finally { undo() }

  keys.length = 0
  undo = withExecFileSync((cmd, args) => { keys.push(args[1]); return "    (默认)    REG_SZ    Z:\\不存在\\chrome.exe\r\n" })
  try {
    assert.equal(BL.registryAppPath("chrome.exe"), "")
    assert.equal(keys.length, 4, "HKCU/HKLM × 常规/WOW6432Node 四条都要试")
  } finally { undo() }

  undo = withExecFileSync(() => "\r\n错误: 系统找不到指定的注册表项。\r\n")
  try { assert.equal(BL.registryAppPath("chrome.exe"), "") } finally { undo() }
})

test("A4 defaultBrowser 走真实 regValue：ProgId 命名值 + HKCR 命令 + 引号路径", { ...T, skip: process.platform !== "win32" }, () => {
  const full = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
  const seen = []
  const undo = withExecFileSync((cmd, args) => {
    seen.push(args)
    const key = args[1]
    if (key.endsWith("UserChoice")) {
      assert.deepEqual(args.slice(2), ["/v", "ProgId"], "ProgId 必须按命名值查询")
      return key.includes("\\http\\") ? "    ProgId    REG_SZ    ChromeHTML\r\n" : "    ProgId    REG_SZ    ChromeHTML\r\n"
    }
    if (key === "HKCR\\ChromeHTML\\shell\\open\\command") {
      assert.deepEqual(args.slice(2), ["/ve"])
      return `    (默认)    REG_SZ    "${full}" --single-argument %1\r\n`
    }
    throw new Error("nope")
  })
  try {
    const b = BL.defaultBrowser({ platform: "win32", exists: () => true, lookup: () => "" })
    assert.equal(b?.path, full)
    assert.match(b?.name ?? "", /ChromeHTML/)
  } finally { undo() }
})

test("A5 regValue 读失败 → defaultBrowser 返回 null（不抛）", T, () => {
  const undo = withExecFileSync(() => { throw new Error("access denied") })
  try {
    assert.equal(BL.defaultBrowser({ platform: "win32", exists: () => true, lookup: () => "" }), null)
  } finally { undo() }
})

test("A6 http UserChoice 为空 → 回退 https UserChoice", { ...T, skip: process.platform !== "win32" }, () => {
  const full = "C:\\X\\chrome.exe"
  const undo = withExecFileSync((cmd, args) => {
    const key = args[1]
    if (key.endsWith("\\http\\UserChoice")) return "ERROR: no value\r\n"
    if (key.endsWith("\\https\\UserChoice")) return "    ProgId    REG_SZ    ChromeHTML\r\n"
    if (key.endsWith("shell\\open\\command")) return `    (默认)    REG_SZ    "${full}" %1\r\n`
    throw new Error("nope")
  })
  try {
    const b = BL.defaultBrowser({ platform: "win32", exists: () => true, lookup: () => "" })
    assert.equal(b?.path, full)
  } finally { undo() }
})

test("A7 HKCR 命令路径不存在 → 重置后试 HKLM\\SOFTWARE\\Classes", { ...T, skip: process.platform !== "win32" }, () => {
  const a = "C:\\A\\chrome.exe"
  const b = "C:\\B\\chrome.exe"
  const tried = []
  const undo = withExecFileSync((cmd, args) => {
    const key = args[1]
    if (key.endsWith("UserChoice")) return "    ProgId    REG_SZ    ChromeHTML\r\n"
    if (key.endsWith("shell\\open\\command")) {
      tried.push(key)
      return `    (默认)    REG_SZ    "${key.startsWith("HKCR") ? a : b}" %1\r\n`
    }
    throw new Error("nope")
  })
  try {
    const r = BL.defaultBrowser({ platform: "win32", exists: (p) => p === b, lookup: () => "" })
    assert.equal(r?.path, b)
    assert.equal(tried[0], "HKCR\\ChromeHTML\\shell\\open\\command")
    assert.equal(tried[1], "HKLM\\SOFTWARE\\Classes\\ChromeHTML\\shell\\open\\command")
  } finally { undo() }
})

test("A8 命令全缺：Edge 文件系统兜底 / chrome / quark / firefox 提示 / 未知 ProgId", { ...T, skip: process.platform !== "win32" }, () => {
  const restore = saveEnv(["PROGRAMFILES(X86)", "PROGRAMFILES", "LOCALAPPDATA"])
  const noCmd = (cmd, args) => {
    if (args[1].endsWith("UserChoice")) return `    ProgId    REG_SZ    ${progId}\r\n`
    return ""
  }
  let progId = "MSEdgeHTM"
  let undo = withExecFileSync(noCmd)
  try {
    process.env["PROGRAMFILES(X86)"] = pf86
    process.env.PROGRAMFILES = emptyDir
    process.env.LOCALAPPDATA = emptyDir
    const edge = BL.defaultBrowser({ platform: "win32", lookup: () => "" })
    assert.equal(edge?.path, fakeEdge, "Edge 常规安装路径兜底必须命中")

    process.env["PROGRAMFILES(X86)"] = emptyDir
    assert.equal(BL.defaultBrowser({ platform: "win32", lookup: () => "" }), null, "三处都没有 Edge → null")

    progId = "ChromeHTML"
    assert.equal(BL.defaultBrowser({ platform: "win32", lookup: (exe) => (exe === "chrome.exe" ? fakeChrome : "") })?.path, fakeChrome)
    progId = "QuarkHTM"
    assert.equal(BL.defaultBrowser({ platform: "win32", lookup: (exe) => (exe === "Quark.exe" ? fakeChrome : "") })?.path, fakeChrome)
    progId = "FirefoxURL"
    assert.equal(BL.defaultBrowser({ platform: "win32", exists: () => true, lookup: (exe) => (exe === "firefox.exe" ? "C:\\F\\firefox.exe" : "") })?.path, "C:\\F\\firefox.exe")
    progId = "SomethingElse"
    assert.equal(BL.defaultBrowser({ platform: "win32", lookup: () => fakeChrome }), null, "未知 ProgId 无提示 → null")
  } finally { undo(); restore() }
})

test("A9 browserCandidates：win32 注册表+固定路径+去重 / darwin / linux", T, () => {
  const env = { HOME: "H:\\h", USERPROFILE: "H:\\h", LOCALAPPDATA: "C:\\LA", APPDATA: "C:\\RA", PROGRAMFILES: "C:\\PF", "PROGRAMFILES(X86)": "C:\\PF86" }
  const list = BL.browserCandidates({
    platform: "win32", env,
    lookup: (exe) => exe === "chrome.exe" ? "C:\\R\\chrome.exe" : exe === "msedge.exe" ? "c:\\r\\CHROME.EXE" : "",
  })
  assert.ok(list.some((b) => b.path === "C:\\R\\chrome.exe"), "注册表命中的 chrome 必须在列")
  assert.ok(list.some((b) => b.path === win32.join("C:\\PF", "Google", "Chrome", "Application", "chrome.exe")))
  assert.ok(list.some((b) => b.path === win32.join("C:\\PF86", "Microsoft", "Edge", "Application", "msedge.exe")))
  const keys = list.map((b) => b.path.toLowerCase())
  assert.equal(new Set(keys).size, keys.length, "大小写不同的同一路径必须去重")
  assert.ok(!list.some((b) => b.path === "c:\\r\\CHROME.EXE"), "与注册表 chrome 重复的 msedge 项应被去重掉")

  const mac = BL.browserCandidates({ platform: "darwin", env: {} })
  assert.equal(mac.length, 4)
  assert.ok(mac.every((b) => b.path.startsWith("/Applications/")))

  const lin = BL.browserCandidates({ platform: "linux", env: { HOME: "/home/u" } })
  // P2-12：Linux 走 PATH / 真实安装路径，不再用 ~/.config/*/chrome 伪路径。
  assert.deepEqual(lin.map((b) => b.path), [
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium",
    "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge", "/usr/bin/brave-browser",
    "/usr/bin/vivaldi", "/usr/bin/opera", "/opt/google/chrome/chrome", "/snap/bin/chromium",
  ])
})

test("A10 findBrowser：默认 Chromium 直接用 / 默认 Firefox 落候选 / 全无则 null", T, () => {
  const readReg = (progId, cmd) => (k, v) => (v === "ProgId" ? progId : cmd)
  const chromeCmd = '"C:\\X\\chrome.exe" %1'
  const def = BL.findBrowser({ platform: "win32", env: {}, exists: () => true, lookup: () => "", readReg: readReg("ChromeHTML", chromeCmd) })
  assert.equal(def?.path, "C:\\X\\chrome.exe")
  assert.match(def?.name ?? "", /默认浏览器/)

  const pf = "C:\\PF"
  const cand = win32.join(pf, "Google", "Chrome", "Application", "chrome.exe")
  const fb = BL.findBrowser({
    platform: "win32", env: { PROGRAMFILES: pf }, exists: (p) => p === cand, lookup: () => "",
    readReg: readReg("FirefoxURL", '"C:\\F\\firefox.exe" %1'),
  })
  assert.equal(fb?.path, cand, "默认浏览器非 Chromium 内核时必须落回候选列表")

  assert.equal(BL.findBrowser({ platform: "win32", env: {}, exists: () => false, lookup: () => "", readReg: () => "" }), null)
})

// ═══════════════ B. CDP（假 WebSocket，确定性驱动 cdpSend/openPageWs）═══════════════

test("B1 cdpCookies 成功：坏 JSON/错 id 噪声被忽略，cookies 原样返回", T, async () => {
  const cookies = [{ name: "bce-sessionid", value: "S", domain: ".bce.baidu.com" }]
  const r = await withWS((ws) => {
    ws.open()
    ws.onSend = (data) => {
      const req = JSON.parse(data)
      if (req.method === "Network.enable") {
        ws.msg("不是JSON{{{")
        ws.msg({ id: 999, result: {} })
        ws.msg({ id: req.id, result: {} })
      } else if (req.method === "Network.getAllCookies") {
        ws.msg({ id: req.id, result: { cookies } })
      }
    }
  }, () => BL._internal.cdpCookies("ws://fake/page/1"))
  assert.deepEqual(r, cookies)
  assert.ok(FakeWS.all[0].closed, "finally 必须关闭 ws")
})

test("B2 cdpCookies：CDP error 响应必须拒绝并带上游消息", T, async () => {
  await withWS((ws) => {
    ws.open()
    ws.onSend = (data) => { const req = JSON.parse(data); ws.msg({ id: req.id, error: { message: "boom-cdp" } }) }
  }, async () => {
    await assert.rejects(() => BL._internal.cdpCookies("ws://fake/page/1"), /boom-cdp/)
  })
})

test("B3 cdpSend：页面永不回应 → 5s 超时拒绝（不永挂）", T, async () => {
  const t0 = Date.now()
  await withWS((ws) => { ws.open() }, async () => {
    await assert.rejects(() => BL._internal.cdpCookies("ws://fake/page/1"), /超时/)
  })
  assert.ok(Date.now() - t0 < 9000)
})

test("B4 cdpSend：调用中途 ws 关闭 → 立即拒绝而不是等超时", T, async () => {
  await withWS((ws) => {
    ws.open()
    ws.onSend = (data) => {
      const req = JSON.parse(data)
      if (req.method === "Network.enable") ws.msg({ id: req.id, result: {} })
      else if (req.method === "Network.getAllCookies") ws.close() // 调用中途关闭，不回任何响应
    }
  }, async () => {
    await assert.rejects(() => BL._internal.cdpCookies("ws://fake/page/1"), /已关闭/)
  })
})

test("B5 cdpBanner：表达式含文案与色调，成功后关闭 ws", T, async () => {
  const r = await withWS(cdpBehavior(() => []), () => BL.cdpBanner("ws://fake/page/1", { text: "出错了：原因X", tone: "error" }))
  assert.equal(r?.result?.value, true)
  const expr = JSON.parse(allSent().find((s) => s.includes("Runtime.evaluate"))).params.expression
  assert.ok(expr.includes("出错了：原因X"), "banner 文案必须进表达式")
  assert.ok(expr.includes('"tone":"error"'))
  assert.ok(FakeWS.all[0].closed)
})

test("B6 openPageWs：error 事件 → 拒绝「连不上」", T, async () => {
  await withWS((ws) => { ws.fail() }, async () => {
    await assert.rejects(() => BL._internal.cdpCookies("ws://fake/page/1"), /连不上/)
  })
})

test("B7 openPageWs：永不 open → 连接超时拒绝（不永挂）", T, async () => {
  const t0 = Date.now()
  await withWS(() => {}, async () => {
    await assert.rejects(() => BL._internal.cdpCookies("ws://fake/page/1"), /连接超时/)
  })
  assert.ok(Date.now() - t0 < 9000)
})

test("B8 openPageWs：握手前 close → 拒绝「已关闭」", T, async () => {
  await withWS((ws) => { ws.close() }, async () => {
    await assert.rejects(() => BL._internal.cdpCookies("ws://fake/page/1"), /已关闭/)
  })
})

test("B9 cdpSend：ws.send 同步抛错 → 拒绝且不留定时器", T, async () => {
  await withWS((ws) => { ws.open(); ws.onSend = () => { throw new Error("send-boom") } }, async () => {
    await assert.rejects(() => BL._internal.cdpCookies("ws://fake/page/1"), /send-boom/)
  })
})

// ═══════════════ C. desktop 入口 ═══════════════

test("C1 desktopUserDataDir：DUMATE_USER_DATA_DIR / APPDATA / USERPROFILE 三级", T, () => {
  const restore = saveEnv(["DUMATE_USER_DATA_DIR", "APPDATA", "USERPROFILE"])
  try {
    process.env.DUMATE_USER_DATA_DIR = "X:\\custom"
    assert.equal(D.desktopUserDataDir(), "X:\\custom")
    delete process.env.DUMATE_USER_DATA_DIR
    process.env.APPDATA = "C:\\AD"
    assert.equal(D.desktopUserDataDir(), join("C:\\AD", "qianfan-desktop-app"))
    delete process.env.APPDATA
    process.env.USERPROFILE = "C:\\UP"
    assert.equal(D.desktopUserDataDir(), join("C:\\UP", "AppData", "Roaming", "qianfan-desktop-app"))
  } finally { restore() }
})

test("C2 hasDesktopLogin / readDesktopProfiles：缺目录静默返回 []", T, () => {
  const dir = join(scratch, "c2")
  mkdirSync(dir, { recursive: true })
  assert.equal(D.hasDesktopLogin(dir), false)
  writeFileSync(join(dir, "auth.json"), "{}")
  writeFileSync(join(dir, ".cookie-key"), randomBytes(32))
  assert.equal(D.hasDesktopLogin(dir), true)
  assert.deepEqual(D.readDesktopProfiles(join(scratch, "不存在")), [])
  assert.deepEqual(D.readDesktopProfiles(dir), [], "auth.json 无 profile → []")
})

test("C3 readDesktopProfiles：真实 AES-256-GCM fixture 解密 + 坏 profile 不拖垮其它", T, () => {
  const dir = join(scratch, "c3")
  mkdirSync(dir, { recursive: true })
  const key = randomBytes(32)
  const enc = (obj) => {
    const iv = randomBytes(12)
    const c = createCipheriv("aes-256-gcm", key, iv)
    const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(obj))), c.final()])
    return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64")
  }
  const cookies = [{ name: "bce-sessionid", value: "S", domain: ".bce.baidu.com" }]
  writeFileSync(join(dir, "auth.json"), JSON.stringify({
    activeProfileId: "p1",
    accountProfiles: [
      { profileId: "p1", bceAccountId: "u1", bceUserId: "y1", displayName: "N", encryptedCookies: enc(cookies) },
      { profileId: "p2", bceAccountId: "u2", encryptedCookies: "!!!!not-base64!!!!" },
    ],
  }))
  writeFileSync(join(dir, ".cookie-key"), key)
  const ps = D.readDesktopProfiles(dir)
  assert.equal(ps.length, 1)
  assert.equal(ps[0].profileId, "p1")
  assert.equal(ps[0].active, true)
  assert.deepEqual(ps[0].cookies, cookies)
})

test("C4 matchProfile：uid / profileId / 双条件 / 无条件", T, () => {
  const ps = [{ profileId: "p1", bceAccountId: "u1" }, { profileId: "p2", bceAccountId: "u2" }]
  assert.equal(D.matchProfile(ps, { uid: "u2" })?.profileId, "p2")
  assert.equal(D.matchProfile(ps, { profileId: "p1" })?.bceAccountId, "u1")
  assert.equal(D.matchProfile(ps, { uid: "u1", profileId: "p2" }), null)
  assert.equal(D.matchProfile(ps, {}), null)
  assert.equal(D.matchProfile(null, { uid: "u1" }), null)
})

test("C5 waitForCapture：同 header 到 retryGap 才重试 / 空 header 永不试 / poll 抛错当 null", T, async () => {
  let t = 0
  const now = () => t
  const sleep = async (ms) => { t += ms }
  let attempts = 0
  const r = await D.waitForCapture({
    poll: async () => ({ header: "h", cookies: [] }),
    onCapture: async () => (++attempts === 1 ? { done: false, error: "e1" } : { done: true, result: "R" }),
    timeoutMs: 20_000, intervalMs: 1000, retryGapMs: 5000, now, sleep,
  })
  assert.equal(r.result, "R")
  assert.equal(attempts, 2)
  assert.equal(t, 5000, "同 header 必须等满 retryGap 再试")

  let calls = 0
  await assert.rejects(() => D.waitForCapture({
    poll: async () => ({ header: "", cookies: [] }),
    onCapture: async () => { calls += 1; return { done: true } },
    timeoutMs: 3000, intervalMs: 1000, now, sleep,
  }), /没有拿到/)
  assert.equal(calls, 0)

  await assert.rejects(() => D.waitForCapture({
    poll: async () => { throw new Error("poll-boom") },
    onCapture: async () => ({ done: true }),
    timeoutMs: 2000, intervalMs: 1000, now, sleep,
  }), /登录超时/)
})

// ═══════════════ D. browserCookieLogin 全链路（假 spawn/fetch/WebSocket）═══════════════

const RICH_COOKIES = [
  { name: "bce-sessionid", value: "S", domain: ".bce.baidu.com", path: "/", secure: true, httpOnly: true, expires: 1_900_000_000 },
  { name: "BAIDUID", value: "B", expires: -1 },
  { name: "bad", value: 123 },
  { name: "", value: "x" },
  { name: "nq", value: "v", domain: ".baidu.com", expires: 0 },
]

test("D1 成功路径：端口/命令行参数、cookie 映射、banner、结果与清理", T, async () => {
  const child = makeChild()
  const spawnCalls = []
  const undoSpawn = withSpawn((path, args, opts) => { spawnCalls.push({ path, args, opts }); return child })
  const undoFetch = withFetch(pageListFetch)
  const seen = []
  try {
    const r = await withWS(cdpBehavior(() => RICH_COOKIES), () => D.browserCookieLogin({
      url: "https://login.bce.baidu.com/",
      timeoutMs: 8000,
      browser: { name: "fake", path: "C:\\fake\\chrome.exe" },
      onCapture: async (captured) => { seen.push(captured); return { done: true, result: { type: "success" } } },
    }))
    assert.equal(r.result.type, "success")
    assert.equal(spawnCalls.length, 1)
    assert.equal(spawnCalls[0].path, "C:\\fake\\chrome.exe")
    const args = spawnCalls[0].args
    assert.ok(args.some((a) => /^--remote-debugging-port=\d+$/.test(a)))
    assert.ok(args.includes("https://login.bce.baidu.com/"))
    const profile = profileOf(args)
    assert.ok(profile, "必须有一次性 profile 参数")
    assert.equal(existsSync(profile), false, "成功后 profile 必须删净")
    assert.equal(child.killed, true, "成功后必须关掉浏览器")

    const cs = r.cookies
    const sess = cs.find((c) => c.name === "bce-sessionid")
    assert.equal(sess.expirationDate, 1_900_000_000)
    assert.equal(sess.secure, true)
    assert.equal(sess.httpOnly, true)
    const baiduid = cs.find((c) => c.name === "BAIDUID")
    assert.equal(baiduid.domain, "")
    assert.equal(baiduid.path, "/")
    assert.equal(Object.hasOwn(baiduid, "expirationDate"), false, "会话 cookie 不得带 expirationDate")
    assert.ok(!cs.some((c) => c.name === "bad" || c.name === ""), "非法 cookie 必须过滤")
    assert.equal(Object.hasOwn(cs.find((c) => c.name === "nq"), "expirationDate"), false, "expires=0 不得映射")
    assert.match(seen[0].header, /bce-sessionid=S/)

    const exprs = allSent()
    assert.ok(exprs.some((s) => s.includes("正在等待你登录")), "等待 banner 必须发")
    assert.ok(exprs.some((s) => s.includes("导入成功")), "成功 banner 必须发")
  } finally { undoSpawn(); undoFetch() }
})

test("D2 onCapture 失败：error banner 保留窗口，header 变化后立即重试成功", T, async () => {
  const child = makeChild()
  const undoSpawn = withSpawn(() => child)
  const undoFetch = withFetch(pageListFetch)
  let polls = 0
  let verdicts = 0
  try {
    const r = await withWS(cdpBehavior(() => {
      polls += 1
      return polls === 1 ? RICH_COOKIES : [...RICH_COOKIES, { name: "EXTRA", value: "E", domain: ".baidu.com" }]
    }), () => D.browserCookieLogin({
      url: "https://x/", timeoutMs: 8000, browser: { path: "C:\\fake\\chrome.exe" },
      onCapture: async () => (++verdicts === 1 ? { done: false, error: "导入炸了" } : { done: true, result: { type: "success" } }),
    }))
    assert.equal(r.result.type, "success")
    assert.equal(verdicts, 2)
    const exprs = allSent()
    assert.ok(exprs.some((s) => s.includes("导入还没成功：导入炸了")), "失败原因必须写到页面 banner")
    assert.ok(exprs.some((s) => s.includes("窗口会保留")))
  } finally { undoSpawn(); undoFetch() }
})

test("D3 无 onCapture：拿到会话 cookie 即返回（result 为 undefined）", T, async () => {
  const child = makeChild()
  const undoSpawn = withSpawn(() => child)
  const undoFetch = withFetch(pageListFetch)
  try {
    const r = await withWS(cdpBehavior(() => RICH_COOKIES), () => D.browserCookieLogin({
      url: "https://x/", timeoutMs: 8000, browser: { path: "C:\\fake\\chrome.exe" },
    }))
    assert.ok(r.cookies.some((c) => c.name === "bce-sessionid"))
    assert.equal(r.result, undefined)
  } finally { undoSpawn(); undoFetch() }
})

test("D4 cleanup：活子进程 kill 后等 exit 再删 profile（94-95 路径）", T, async () => {
  const child = makeChild({ exitDelayMs: 40 })
  let profile
  const undoSpawn = withSpawn((path, args) => { profile = profileOf(args); return child })
  const undoFetch = withFetch(async () => { throw new Error("ECONNREFUSED") })
  try {
    const t0 = Date.now()
    await assert.rejects(() => D.browserCookieLogin({
      url: "https://x/", timeoutMs: 400, browser: { path: "C:\\fake\\chrome.exe" },
      onCapture: async () => ({ done: true }),
    }), /调试端口/)
    assert.ok(Date.now() - t0 < 2500, "exit 事件到达后不得空等 3s")
    assert.equal(existsSync(profile), false)
    assert.equal(child.killed, true)
  } finally { undoSpawn(); undoFetch() }
})

test("D5 cleanup：子进程 3s 内不退出 → 封顶等待后仍删 profile", T, async () => {
  const child = makeChild({ neverExit: true })
  let profile
  const undoSpawn = withSpawn((path, args) => { profile = profileOf(args); return child })
  const undoFetch = withFetch(async () => { throw new Error("ECONNREFUSED") })
  try {
    const t0 = Date.now()
    await assert.rejects(() => D.browserCookieLogin({
      url: "https://x/", timeoutMs: 300, browser: { path: "C:\\fake\\chrome.exe" },
      onCapture: async () => ({ done: true }),
    }), /调试端口/)
    const elapsed = Date.now() - t0
    assert.ok(elapsed >= 2900, `必须等满 3s 封顶（实际 ${elapsed}ms）`)
    assert.ok(elapsed < 9000)
    assert.equal(existsSync(profile), false)
  } finally { undoSpawn(); undoFetch() }
})

test("D6 预先 abort：立即取消且清理 profile", T, async () => {
  const child = makeChild()
  let profile
  const undoSpawn = withSpawn((path, args) => { profile = profileOf(args); return child })
  const undoFetch = withFetch(pageListFetch)
  try {
    await assert.rejects(() => D.browserCookieLogin({
      url: "https://x/", timeoutMs: 8000, browser: { path: "C:\\fake\\chrome.exe" },
      signal: AbortSignal.abort(), onCapture: async () => ({ done: true }),
    }), /已取消/)
    assert.equal(existsSync(profile), false)
  } finally { undoSpawn(); undoFetch() }
})

// ═══════════════ E. 缺陷复现（在当前代码上必须失败）═══════════════

test("E1 缺陷：登录窗口被用户关掉（子进程已退出）仍死等满超时，不快速失败", T, async () => {
  const child = makeChild({ exitAfterMs: 100 }) // 用户 100ms 时关掉浏览器窗口
  let profile
  const undoSpawn = withSpawn((path, args) => { profile = profileOf(args); return child })
  const undoFetch = withFetch(pageListFetch) // 调试端口曾短暂可用，拿到 pageWs
  try {
    const t0 = Date.now()
    let err
    await withWS((ws) => { ws.fail() }, () => D.browserCookieLogin({
      url: "https://x/", timeoutMs: 2500, browser: { path: "C:\\fake\\chrome.exe" },
      onCapture: async () => ({ done: true }),
    })).catch((e) => { err = e })
    const elapsed = Date.now() - t0
    assert.ok(err, "必须拒绝")
    assert.ok(
      elapsed < 1800,
      `浏览器子进程 100ms 已退出（窗口已关），登录却死等满超时才报错：elapsed=${elapsed}ms（期望 <1800ms 快速失败），err="${err.message}"。默认 timeoutMs=5min 时用户关窗后宿主 callback 挂 5 分钟。`,
    )
  } finally { undoSpawn(); undoFetch(); if (profile) { try { realRmSync(profile, { recursive: true, force: true }) } catch {} } }
})

test("E2 缺陷：rmSync 退避梯错位——最后一次重试在 ~700ms 而非 ~1000ms，锁定期未过的 profile 被静默泄漏", T, async () => {
  const child = makeChild()
  let profile
  const undoSpawn = withSpawn((path, args) => { profile = profileOf(args); return child })
  const undoFetch = withFetch(pageListFetch)
  const attempts = []
  let anchor = null
  const prevRm = globalThis.__covRmSync
  globalThis.__covRmSync = (p, opts) => {
    anchor ??= Date.now()
    const t = Date.now() - anchor
    attempts.push(t)
    if (t < 900) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" })
    return realRmSync(p, opts)
  }
  try {
    const r = await withWS(cdpBehavior(() => RICH_COOKIES), () => D.browserCookieLogin({
      url: "https://x/", timeoutMs: 8000, browser: { path: "C:\\fake\\chrome.exe" },
      onCapture: async () => ({ done: true, result: { type: "success" } }),
    }))
    assert.equal(r.result.type, "success")
    assert.equal(
      existsSync(profile), false,
      `报告导入成功但一次性 profile 泄漏在 %TEMP%：${profile}。rmSync 实际重试时刻=[${attempts.join(",")}]ms（前两次间隔 0，最后一次 ~700ms），Windows 文件锁 ~900ms 后才释放，按注释意图的第 4 次 ~1000ms 重试从未发生；末次失败后还空睡 1000ms 才放弃。`,
    )
  } finally {
    if (prevRm === undefined) delete globalThis.__covRmSync; else globalThis.__covRmSync = prevRm
    undoSpawn(); undoFetch()
    if (profile) { try { realRmSync(profile, { recursive: true, force: true }) } catch {} }
  }
})
