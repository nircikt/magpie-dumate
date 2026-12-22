// src/browser-login.mjs —— 受控 Chromium 登录并抓 Cookie（CDP）
// 优先系统默认浏览器（须 Chromium 内核）；一次性 profile，不碰日常浏览器数据。
// 登录窗口在「导入成功」前不会自动关闭；失败时在页面顶部显示原因。

import { spawn, execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, posix, win32 } from "node:path"
import { createServer } from "node:net"

const WIN_EXES = [
  "chrome.exe", "360ChromeX.exe", "360chrome.exe", "360se.exe", "QQBrowser.exe",
  "Brave.exe", "vivaldi.exe", "opera.exe", "SogouExplorer.exe", "2345Explorer.exe",
  "liebao.exe", "Maxthon.exe", "UCBrowser.exe", "Quark.exe", "msedge.exe",
]

/** reg query 输出取值：REG_SZ 与 REG_EXPAND_SZ 都认。
 *  只认 REG_SZ 会把 Edge/国产壳常见的 REG_EXPAND_SZ（%ProgramFiles%\...）判成「没装」。 */
export function regLineValue(out) {
  const line = String(out ?? "").split("\n").find((l) => /REG_(?:EXPAND_)?SZ/i.test(l))
  // reg 输出按 "\n" 切后行尾仍带 "\r"；用 (.*)$ 会因 . 不匹配 \r 而整条失配。
  const m = line?.match(/REG_(?:EXPAND_)?SZ\s+([\s\S]*)$/i)
  return m ? m[1].trim() : ""
}

/** 展开 %VAR%（Windows 环境变量名不区分大小写，Node 在 win32 上已按此代理 process.env）。 */
export function expandEnvVars(p) {
  return String(p ?? "").replace(/%([^%]+)%/g, (whole, name) => process.env[name] ?? whole)
}

export function registryAppPath(exe) {
  if (process.platform !== "win32") return ""
  for (const root of ["HKCU", "HKLM"]) {
    for (const tail of [
      `SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
      `SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
    ]) {
      try {
        const out = execFileSync("reg", ["query", `${root}\\${tail}`, "/ve"], { encoding: "utf8", timeout: 5000 })
        const path = expandEnvVars(regLineValue(out))
        if (path && existsSync(path)) return path
      } catch {}
    }
  }
  return ""
}

const CHROMIUM_EXES = new Set([
  "chrome.exe", "chromium.exe", "msedge.exe", "360chromex.exe", "360chrome.exe", "360se.exe",
  "qqbrowser.exe", "brave.exe", "vivaldi.exe", "opera.exe", "sogouexplorer.exe", "2345explorer.exe",
  "liebao.exe", "maxthon.exe", "ucbrowser.exe", "quark.exe",
])
const LINUX_CHROMIUM_BINS = [
  "google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
  "microsoft-edge", "brave-browser", "brave", "vivaldi-stable", "vivaldi", "opera",
]
export function isChromiumExe(path) {
  const base = String(path ?? "").split(/[\\/]/).pop()?.toLowerCase() ?? ""
  return CHROMIUM_EXES.has(base)
}

function defaultWhich(name) {
  try {
    return execFileSync("which", [name], { encoding: "utf8", timeout: 2_000, windowsHide: true }).trim()
  } catch {
    return ""
  }
}

/** which/command -v 优先；再按 PATH 逐目录扫，完全不依赖 ~/.config 里的伪可执行路径。 */
function whichOnPath(name, { env, exists, which }) {
  try {
    const p = String(which(name) ?? "").trim()
    if (p && exists(p)) return p
  } catch {}
  const pathValue = env.PATH || ""
  for (const dir of pathValue.split(delimiter || ":")) {
    if (!dir) continue
    const p = posix.join(dir, name)
    if (exists(p)) return p
  }
  return ""
}

function regValue(key, value = "/ve") {
  if (process.platform !== "win32") return ""
  const args = value === "/ve" ? ["query", key, "/ve"] : ["query", key, "/v", value]
  try {
    const out = execFileSync("reg", args, { encoding: "utf8", timeout: 5000, windowsHide: true })
    return expandEnvVars(regLineValue(out))
  } catch {
    return ""
  }
}

export function exeFromCommand(cmd) {
  const s = String(cmd ?? "")
  const quoted = s.match(/"([^"]+\.exe)"/i)
  if (quoted) return quoted[1]
  // 未加引号的路径极常含空格（C:\Program Files\...）。按空白切会截成 "C:\Program"，
  // exists 必然失败 → 系统默认浏览器整个被漏掉，登录降级甚至报「没有可用浏览器」。
  // 从串首非贪婪匹配到第一个 .exe，空格留在路径里。
  const bare = s.trim().match(/^(.+?\.exe)(?=\s|$)/i)
  return bare ? bare[1].trim() : ""
}

export function defaultBrowser({ platform = process.platform, lookup = registryAppPath, exists = existsSync, readReg = regValue } = {}) {
  if (platform !== "win32") return null
  const progId =
    readReg("HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice", "ProgId") ||
    readReg("HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice", "ProgId")
  if (!progId) return null
  let exe = ""
  for (const root of ["HKCR", "HKLM\\SOFTWARE\\Classes", "HKCU\\Software\\Classes"]) {
    exe = exeFromCommand(readReg(`${root}\\${progId}\\shell\\open\\command`))
    if (exe && exists(exe)) break
    exe = ""
  }
  if (!exe) {
    const hint = /edge/i.test(progId) ? "msedge.exe"
      : /chrome/i.test(progId) ? "chrome.exe"
      : /quark/i.test(progId) ? "Quark.exe"
      : /firefox/i.test(progId) ? "firefox.exe"
      : ""
    if (hint) {
      exe = lookup(hint)
      if (!exe && hint === "msedge.exe") {
        const pf = process.env["PROGRAMFILES(X86)"] || process.env["ProgramFiles(x86)"] || ""
        const pf64 = process.env.PROGRAMFILES || ""
        const local = process.env.LOCALAPPDATA || ""
        for (const p of [
          win32.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
          win32.join(pf64, "Microsoft", "Edge", "Application", "msedge.exe"),
          win32.join(local, "Microsoft", "Edge", "Application", "msedge.exe"),
        ]) if (exists(p)) { exe = p; break }
      }
    }
  }
  if (exe && exists(exe)) return { name: `默认浏览器(${progId})`, path: exe }
  return null
}

export function browserCandidates({ platform = process.platform, env = process.env, lookup = registryAppPath, exists = existsSync, which = defaultWhich } = {}) {
  const h = env.HOME || env.USERPROFILE || ""
  const local = env.LOCALAPPDATA || ""
  const roaming = env.APPDATA || ""
  const pf = env.PROGRAMFILES || ""
  const pf86 = env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || ""
  const add = (list, name, path) => { if (path) list.push({ name, path }) }

  if (platform === "win32") {
    const list = []
    for (const exe of WIN_EXES) {
      const fromRegistry = lookup(exe)
      if (fromRegistry) add(list, exe.replace(/\.exe$/i, ""), fromRegistry)
    }
    add(list, "Chrome", win32.join(pf, "Google", "Chrome", "Application", "chrome.exe"))
    add(list, "Chrome", win32.join(pf86, "Google", "Chrome", "Application", "chrome.exe"))
    add(list, "Chrome", win32.join(local, "Google", "Chrome", "Application", "chrome.exe"))
    add(list, "Chromium", win32.join(local, "Chromium", "Application", "chrome.exe"))
    add(list, "Chromium", win32.join(pf, "Chromium", "Application", "chrome.exe"))
    add(list, "360极速浏览器X", win32.join(local, "360ChromeX", "Chrome", "Application", "360ChromeX.exe"))
    add(list, "360浏览器", win32.join(local, "360Chrome", "Chrome", "Application", "360chrome.exe"))
    add(list, "360安全浏览器", win32.join(roaming, "secoresdk", "360se6", "Application", "360se.exe"))
    add(list, "QQ浏览器", win32.join(local, "Tencent", "QQBrowser", "Application", "QQBrowser.exe"))
    add(list, "Brave", win32.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"))
    add(list, "Brave", win32.join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"))
    add(list, "Vivaldi", win32.join(local, "Vivaldi", "Application", "vivaldi.exe"))
    add(list, "Opera", win32.join(local, "Programs", "Opera", "opera.exe"))
    add(list, "Opera", win32.join(roaming, "Opera Software", "Opera Stable", "opera.exe"))
    add(list, "搜狗浏览器", win32.join(local, "SogouExplorer", "SogouExplorer.exe"))
    add(list, "2345浏览器", win32.join(local, "2345Explorer", "2345Explorer.exe"))
    add(list, "猎豹浏览器", win32.join(local, "liebao", "liebao.exe"))
    add(list, "Maxthon", win32.join(roaming, "Maxthon3", "Bin", "Maxthon.exe"))
    add(list, "UC浏览器", win32.join(local, "UCBrowser", "Application", "UCBrowser.exe"))
    add(list, "夸克浏览器", win32.join(local, "Quark", "Quark.exe"))
    add(list, "Edge", win32.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"))
    add(list, "Edge", win32.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"))
    return dedupe(list)
  }

  if (platform === "darwin") {
    return [
      ["Chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
      ["Chromium", "/Applications/Chromium.app/Contents/MacOS/Chromium"],
      ["Brave", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"],
      ["Edge", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
    ].map(([name, path]) => ({ name, path }))
  }

  const list = []
  for (const bin of LINUX_CHROMIUM_BINS) {
    const p = whichOnPath(bin, { env, exists, which })
    if (p) add(list, bin, p)
  }
  for (const [name, path] of [
    ["Chrome", "/usr/bin/google-chrome"],
    ["Chrome", "/usr/bin/google-chrome-stable"],
    ["Chromium", "/usr/bin/chromium"],
    ["Chromium", "/usr/bin/chromium-browser"],
    ["Edge", "/usr/bin/microsoft-edge"],
    ["Brave", "/usr/bin/brave-browser"],
    ["Vivaldi", "/usr/bin/vivaldi"],
    ["Opera", "/usr/bin/opera"],
    ["Chrome", "/opt/google/chrome/chrome"],
    ["Chromium", "/snap/bin/chromium"],
  ]) add(list, name, path)
  return dedupe(list)
}

function dedupe(list) {
  const seen = new Set()
  return list.filter((x) => {
    const key = x.path.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function findBrowser({ platform = process.platform, env = process.env, exists = existsSync, lookup = registryAppPath, readReg } = {}) {
  const def = defaultBrowser({ platform, lookup, exists, ...(readReg ? { readReg } : {}) })
  if (def && isChromiumExe(def.path)) return def
  return browserCandidates({ platform, env, lookup, exists }).find((b) => exists(b.path)) ?? null
}

export function selectCookies(cookies, names) {
  const want = new Set(names)
  // 原型名 cookie（__proto__）用普通对象赋值会走 Object.prototype setter：键丢失、值被吞。
  const found = Object.create(null)
  for (const c of cookies ?? []) {
    if (!c?.name || !want.has(c.name)) continue
    if (typeof c.value !== "string" || c.value === "") continue
    found[c.name] = c.value
  }
  return { header: Object.entries(found).map(([k, v]) => `${k}=${v}`).join("; "), found }
}

/** 登录链路真正使用的会话 cookie 选择：统一走 selectCookies，避免它只剩测试入口。 */
export const SESSION_COOKIE_NAMES = ["bce-sessionid", "bce-long-term-sessionid"]
export function requiredSessionCookies(cookies) {
  return selectCookies(cookies, SESSION_COOKIE_NAMES)
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

function cdpSend(ws, id, method, params = {}, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (fn, v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      ws.removeEventListener("message", onMessage)
      ws.removeEventListener("close", onClose)
      fn(v)
    }
    const onMessage = (event) => {
      let msg
      try { msg = JSON.parse(String(event.data)) } catch { return }
      if (msg.id !== id) return
      if (msg.error) finish(reject, new Error(msg.error.message || "CDP error"))
      else finish(resolve, msg.result)
    }
    // 页面导航/渲染进程崩溃时 ws 会 close 而没有任何响应 —— 必须落定，否则永挂。
    const onClose = () => finish(reject, new Error("CDP WebSocket 已关闭（页面可能正在跳转）"))
    const timer = setTimeout(() => finish(reject, new Error(`CDP ${method} 超时（>${timeoutMs}ms）`)), timeoutMs)
    ws.addEventListener("message", onMessage)
    ws.addEventListener("close", onClose)
    try { ws.send(JSON.stringify({ id, method, params })) } catch (e) { finish(reject, e) }
  })
}

/** 连 page ws，带连接超时；失败/超时都关闭 socket，不留半开连接。 */
function openPageWs(pageWsUrl, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(pageWsUrl)
    let done = false
    const finish = (fn, v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (fn === reject) { try { ws.close() } catch {} }
      fn(v)
    }
    const timer = setTimeout(() => finish(reject, new Error("CDP WebSocket 连接超时")), timeoutMs)
    ws.addEventListener("open", () => finish(resolve, ws), { once: true })
    ws.addEventListener("error", () => finish(reject, new Error("CDP WebSocket 连不上")), { once: true })
    ws.addEventListener("close", () => finish(reject, new Error("CDP WebSocket 已关闭")), { once: true })
  })
}

export async function cdpBanner(pageWsUrl, { text, tone = "error" }) {
  const ws = await openPageWs(pageWsUrl)
  try {
    const payload = JSON.stringify({ text: String(text ?? ""), tone })
    const expr = `(() => {
      const P = ${payload};
      const ID = "__magpie_login_banner__";
      let el = document.getElementById(ID);
      if (!el) {
        el = document.createElement("div");
        el.id = ID;
        el.style.cssText = [
          "position:fixed","left:0","right:0","top:0","z-index:2147483647",
          "padding:10px 14px","font:14px/1.5 system-ui,-apple-system,'Microsoft YaHei',sans-serif",
          "color:#fff","box-shadow:0 2px 10px rgba(0,0,0,.25)","white-space:pre-wrap",
        ].join(";");
        document.documentElement.appendChild(el);
      }
      el.style.background = P.tone === "ok" ? "#0a7d33" : P.tone === "info" ? "#1b5fbf" : "#b3261e";
      el.textContent = P.text;
      return true;
    })()`
    return await cdpSend(ws, 1, "Runtime.evaluate", { expression: expr, returnByValue: true })
  } finally {
    try { ws.close() } catch {}
  }
}

async function cdpCookies(pageWsUrl) {
  const ws = await openPageWs(pageWsUrl)
  try {
    await cdpSend(ws, 1, "Network.enable")
    const result = await cdpSend(ws, 2, "Network.getAllCookies")
    return result?.cookies ?? []
  } finally {
    try { ws.close() } catch {}
  }
}

export const _internal = { WIN_EXES, freePort, cdpCookies, cdpBanner }
