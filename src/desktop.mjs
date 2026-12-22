// src/desktop.mjs —— 登录入口：桌面客户端导入 + 受控浏览器 CDP 抓 Cookie
//
// 桌面客户端（只读）：%APPDATA%\qianfan-desktop-app\auth.json + .cookie-key → 多 profile 解密。
// 受控浏览器：开一次性 Chromium profile 走登录页，轮询直到会话 cookie 齐备，
// 收割全部 cookie；窗口在 onCapture 确认导入成功后才关闭（失败保留可重试）。

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { USER_DATA_DIR_NAME } from "./context.mjs"
import { buildCookieHeader, decryptDesktopCookies } from "./cookie.mjs"
import { findBrowser, cdpBanner, requiredSessionCookies, _internal as browserInternal } from "./browser-login.mjs"

export function desktopUserDataDir() {
  if (process.env.DUMATE_USER_DATA_DIR) return process.env.DUMATE_USER_DATA_DIR
  const appData = process.env.APPDATA || join(process.env.USERPROFILE || "", "AppData", "Roaming")
  return join(appData, USER_DATA_DIR_NAME)
}

export function hasDesktopLogin(dir = desktopUserDataDir()) {
  return existsSync(join(dir, "auth.json")) && existsSync(join(dir, ".cookie-key"))
}

export function readDesktopProfiles(dir = desktopUserDataDir()) {
  try {
    return decryptDesktopCookies(dir)
  } catch {
    return []
  }
}

export function matchProfile(profiles, { uid = "", profileId = "" } = {}) {
  if (!uid && !profileId) return null
  return (
    (profiles ?? []).find((p) => {
      if (profileId && p.profileId !== profileId) return false
      if (uid && p.bceAccountId !== uid) return false
      return true
    }) ?? null
  )
}

/** 端口 0 让 Chromium 自己挑空闲端口；显式绑回环，避免监听 0.0.0.0。 */
export function browserDebugArgs(url, profile, port = 0) {
  return [
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--no-service-autorun",
    "--disable-features=msEdgeSyncPromoInFirstRun,msMarketingConsent",
    url,
  ]
}

/** 从一次性 profile 的 DevToolsActivePort 读真实端口；短轮询即可，不延长窗口存活。 */
export async function readDevToolsPort(profile, { attempts = 5, intervalMs = 50, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const file = join(profile, "DevToolsActivePort")
  for (let i = 0; i < attempts; i++) {
    try {
      const first = readFileSync(file, "utf8").split(/\r?\n/)[0]?.trim() ?? ""
      if (/^\d+$/.test(first)) return Number(first)
    } catch {}
    if (i + 1 < attempts) await sleep(intervalMs)
  }
  return 0
}

/**
 * 等「调用方确认导入成功」才放行 —— 窗口在这之前不关。
 * onCapture 返回 {done:true} 立即返回；{done:false,error} 记住错误继续轮询。
 */
export async function waitForCapture({
  poll, onCapture, timeoutMs, intervalMs = 1_000, retryGapMs = 5_000,
  signal, isAlive, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const deadline = now() + timeoutMs
  let lastHeader = ""
  let lastError = ""
  let lastAttemptAt = -Infinity
  while (now() < deadline) {
    if (signal?.aborted) throw new Error("登录已取消")
    // 用户把登录窗口关掉后没有任何 cookie 会再来，死等满 timeoutMs（默认 5 分钟）
    // 只会让宿主 callback 挂死，最后还报误导性的「登录超时」。
    if (isAlive && !isAlive()) throw new Error("浏览器窗口已关闭，登录中止")
    const captured = await poll().catch(() => null)
    if (captured && typeof captured.header === "string" && captured.header) {
      const changed = captured.header !== lastHeader
      const due = lastAttemptAt === -Infinity || now() - lastAttemptAt >= retryGapMs
      if (changed || due) {
        lastHeader = captured.header
        lastAttemptAt = now()
        const verdict = await onCapture(captured).catch((e) => ({ done: false, error: String(e?.message ?? e) }))
        if (verdict?.done) return { ...captured, result: verdict.result }
        lastError = verdict?.error ?? ""
      }
    }
    await sleep(intervalMs)
  }
  throw new Error(lastError ? `登录未完成：${lastError}` : "登录超时：没有拿到 bce-sessionid / bce-long-term-sessionid")
}

/**
 * 打开一次性 Chromium profile 走登录页，轮询 CDP 直到会话 cookie 齐备，
 * 返回全部 cookie（Electron 形状）与 onCapture 结果。
 */
export async function browserCookieLogin({ url, timeoutMs = 5 * 60_000, signal, browser, onCapture }) {
  const found = browser ?? findBrowser()
  if (!found?.path) throw new Error("没有可用的 Chromium 浏览器（Chrome / Edge / 国产壳都没找到）")
  const profile = mkdtempSync(join(tmpdir(), "dumate-login-"))
  let child = null
  // spawn 失败（路径存在但不可执行 / 权限 / 损坏 exe）是 ChildProcess 的 'error' 事件，
  // 不监听就变 uncaughtException 打死宿主，登录 callback 也拿不到 failed。
  let spawnError = null
  const cleanup = async () => {
    if (child) {
      try { child.kill() } catch {}
      // 等浏览器真正退出再删 profile：kill 是异步的，立刻 rmSync 会撞 Windows
      // 文件占用（EBUSY/EPERM）→ 一次性 profile 目录泄漏在 %TEMP%。
      await new Promise((resolve) => {
        if (spawnError || child.exitCode !== null || child.signalCode !== null) return resolve()
        const t = setTimeout(resolve, 3_000)
        child.once("exit", () => { clearTimeout(t); resolve() })
      })
    }
    // 先睡再试：原来 sleep 在失败之后且用本次的 ms，实际重试落在 0/0/200/700ms，
    // 注释想要的第 4 次（~1000ms 后）从未发生 —— Windows 文件锁常在 kill 后 ~1s 才释放，
    // 于是「导入成功」但一次性 profile 静默泄漏在 %TEMP%。
    let lastErr = null
    for (const ms of [0, 200, 500, 1_000]) {
      if (ms) await new Promise((r) => setTimeout(r, ms))
      try { rmSync(profile, { recursive: true, force: true }); return } catch (e) { lastErr = e }
    }
    // 四次都删不掉不能静默 return：泄漏必须让人看见，否则 %TEMP% 越积越多无人知道。
    console.warn(`[dumate] 一次性登录 profile 清理失败（已重试 4 次）：${profile} — ${lastErr?.message ?? lastErr}`)
  }
  const deadline = Date.now() + timeoutMs
  // 子进程还活着吗（spawn 失败或已退出都算死）。窗口被关掉后立刻失败，别死等满超时。
  const alive = () => !spawnError && (child == null || (child.exitCode === null && child.signalCode === null))
  try {
    child = spawn(found.path, browserDebugArgs(url, profile, 0), { stdio: "ignore", windowsHide: false })
    child.on("error", (e) => { spawnError = e })
    let pageWs = ""
    const discoveredPort = await readDevToolsPort(profile) || 0
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("登录已取消")
      if (spawnError) throw new Error(`受控浏览器启动失败：${spawnError?.message ?? spawnError}`)
      if (!alive()) throw new Error("浏览器窗口已关闭，登录中止")
      try {
        const res = await fetch(`http://127.0.0.1:${discoveredPort}/json/list`, { signal: AbortSignal.timeout(500) })
        if (res.ok) {
          const pages = await res.json()
          pageWs = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? ""
          if (pageWs) break
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 300))
    }
    if (spawnError) throw new Error(`受控浏览器启动失败：${spawnError?.message ?? spawnError}`)
    if (!pageWs) throw new Error("受控浏览器没有打开调试端口（浏览器可能吞掉了 --remote-debugging-port）")

    const mapCookies = (cookies) => cookies
      .filter((c) => c?.name && typeof c.value === "string")
      .map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain ?? "",
        path: c.path ?? "/",
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        ...(typeof c.expires === "number" && c.expires > 0 ? { expirationDate: c.expires } : {}),
      }))

    const poll = async () => {
      const raw = await browserInternal.cdpCookies(pageWs).catch(() => [])
      const mapped = mapCookies(raw)
      // selectCookies 现在是真实登录门槛：没有会话 cookie 就不向宿主交付。
      if (!requiredSessionCookies(mapped).header) return null
      return { header: buildCookieHeader(mapped, "console.bce.baidu.com"), cookies: mapped }
    }
    const banner = async (text, tone) => {
      try { await cdpBanner(pageWs, { text, tone }) } catch {}
    }
    await banner("正在等待你登录百度账号…登录完成会自动导入并关闭本窗口。", "info")
    const report = async (captured) => {
      const r = await onCapture(captured)
      if (r?.done) { await banner("导入成功，窗口即将自动关闭。", "ok"); return r }
      await banner(`导入还没成功：${r?.error || "未知原因"}
可以在本窗口换号或重新登录再试，窗口会保留。`, "error")
      return r
    }
    const verdict = onCapture
      ? await waitForCapture({ poll, onCapture: report, timeoutMs: Math.max(1, deadline - Date.now()), signal, isAlive: alive })
      : await waitForCapture({ poll, onCapture: async () => ({ done: true }), timeoutMs: Math.max(1, deadline - Date.now()), signal, isAlive: alive })
    return { cookies: verdict.cookies, result: verdict.result }
  } finally {
    await cleanup()
  }
}
