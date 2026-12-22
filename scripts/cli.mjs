#!/usr/bin/env node
// scripts/cli.mjs —— magpie-dumate 命令行工具
//
// 用法（二选一）：
//   magpie-plugin dumate status     查看插件自持的凭据副本 + 宿主账号是否在
//   magpie-plugin dumate restore    把自持凭据写回 magpie 的 plugin-auth.json
//   magpie-plugin dumate import     从本机 DuMate 桌面客户端导入账号并写回
//   node scripts/cli.mjs status     直接运行
//
// restore/import 之后让 magpie 重载插件（magpie plugin off/on 或重启）以重读凭据。

import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync, unlinkSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { listAuthBackups } from "../src/auth-store.mjs"
import { writeJson } from "../src/store.mjs"
import { hasDesktopLogin, readDesktopProfiles, desktopUserDataDir } from "../src/desktop.mjs"
import { buildCookieHeader, extractCsrfToken, cookieFingerprint } from "../src/cookie.mjs"
import { PROVIDER, CONSOLE_BASE } from "../src/context.mjs"

const CONSOLE_HOST = new URL(CONSOLE_BASE).hostname
const MAGPIE_HOME = process.env.MAGPIE_HOME || join(homedir(), ".config", "magpie")
const AUTH_FILE = join(MAGPIE_HOME, "plugin-auth.json")
// 备份必须放 magpie 目录之外：目录内陌生命名的 *.bak 会被宿主轮换清理掉（H3），
// 需要回滚时找不到备份，覆盖事故就变成永久丢失。
const BACKUP_DIR = join(homedir(), ".cache", "magpie", "_backups")

/** 读宿主 auth：文件不存在=空表；存在但损坏/非对象必须抛，绝不能当空表继续写。
 *  readJson 对 JSON.parse 失败静默回退，用它读再写回会把其它 provider 的账号全抹掉。 */
function loadHostAuth() {
  let raw
  try {
    raw = readFileSync(AUTH_FILE, "utf8")
  } catch (e) {
    if (e?.code === "ENOENT") return {}
    throw new Error(`宿主 auth 文件不可读：${e?.message ?? e}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error("plugin-auth.json 不是合法 JSON（半写/损坏）。为免抹掉其它 provider 账号已中止；请先从备份恢复该文件再重试。")
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("plugin-auth.json 不是对象形状。为免抹掉其它 provider 账号已中止；请先从备份恢复该文件再重试。")
  }
  return parsed
}

/** 读宿主 auth 失败即中止（不备份、不写回）。 */
function hostAuthOrAbort() {
  try {
    return loadHostAuth()
  } catch (e) {
    console.log(`✗ ${e?.message ?? e}`)
    process.exitCode = 1
    return null
  }
}

function isDumateKey(k) {
  return k === PROVIDER || k.startsWith(`${PROVIDER}#`)
}

function findKeyByUid(host, uid) {
  if (!uid) return "" // 空 uid 不匹配，避免覆盖任意空 uid 记录
  for (const [k, v] of Object.entries(host)) {
    if (isDumateKey(k) && String(v?.uid ?? "") === String(uid)) return k
  }
  return ""
}

function keyForNew(host) {
  if (!host[PROVIDER]) return PROVIDER
  // 随机后缀查重，避免极小概率撞键整条覆盖另一个账号。
  let k
  do { k = `${PROVIDER}#${Math.random().toString(36).slice(2, 8)}` } while (k in host)
  return k
}

function findKeyByCookie(host, cookieHeader) {
  if (!cookieHeader) return ""
  for (const [k, v] of Object.entries(host)) {
    if (!isDumateKey(k)) continue
    const raw = String(v?.access ?? "")
    const fromAccess = raw.startsWith("cookie:") ? raw.slice("cookie:".length) : ""
    if (String(v?.metadata?.cookieHeader ?? "") === cookieHeader || fromAccess === cookieHeader) return k
  }
  return ""
}

/** 账号键：uid 优先 → 同 Cookie 复用 → 空 uid 用 Cookie 指纹稳定键 → 最后才随机。
 *  空 uid（旧版桌面单账号回退）直接随机新建会让重复导入堆出重复账号。 */
function keyForEntry(host, uid, cookieHeader) {
  const byUid = findKeyByUid(host, uid)
  if (byUid) return byUid
  const byCookie = findKeyByCookie(host, cookieHeader)
  if (byCookie) return byCookie
  if (!uid && cookieHeader) {
    const k = `${PROVIDER}#fp-${cookieFingerprint(cookieHeader)}`
    if (!(k in host)) return k
  }
  return keyForNew(host)
}

/** 备份宿主 auth；返回 false 表示调用方必须中止，绝不能在没有备份时覆盖宿主凭据。 */
function backupAuthFile() {
  let original
  try {
    original = readFileSync(AUTH_FILE, "utf8")
  } catch (e) {
    if (e?.code === "ENOENT") {
      console.log("（宿主 auth 文件不存在，跳过备份）")
      return true
    }
    console.error(`宿主 auth 文件不可读，已中止以防抹号：${e?.message ?? e}`)
    process.exitCode = 1
    return false
  }
  try {
    mkdirSync(BACKUP_DIR, { recursive: true })
    const bak = join(BACKUP_DIR, `plugin-auth.json.bak-dumate-${Date.now()}`)
    // P0-4：备份含全部 provider 凭据，必须 0600 并核验实际 mode（Windows 上 mode 0600 可能无效）。
    writeFileSync(bak, original, "utf8", { mode: 0o600 })
    try {
      const mode = statSync(bak).mode & 0o777
      if (mode & 0o077) console.warn(`⚠ 备份文件权限为 ${mode.toString(8)}（含组/其它可读），请检查目录 ACL`)
    } catch {}
    console.log(`已备份宿主 auth 文件：${bak}`)
    return true
  } catch (e) {
    // 原来这里静默 catch 后照常覆盖 plugin-auth.json 并打印「✓ 已恢复」：
    // 备份目录不可写时写坏其它 provider 账号就再也回滚不了。
    console.error(`备份写入失败，已中止（不覆盖宿主 auth，避免无法回滚）：${e?.message ?? e}`)
    process.exitCode = 1
    return false
  }
}

/** 跨进程文件锁：包裹「读宿主 auth → 合并 → 写回」，防止宿主并发写造成 lost update（P0-4）。 */
function withAuthLock(fn) {
  const lock = `${AUTH_FILE}.dumate.lock`
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  let fd = -1
  for (let i = 0; i < 40; i += 1) {
    try {
      fd = openSync(lock, "wx")
      break
    } catch (e) {
      if (e?.code !== "EEXIST") throw e
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000) unlinkSync(lock)
      } catch {}
      sleep(50)
    }
  }
  if (fd < 0) throw new Error("宿主 auth 锁被占用超过 2s，已中止以防并发覆盖")
  try {
    writeFileSync(fd, String(process.pid))
  } finally {
    closeSync(fd)
  }
  try {
    return fn()
  } finally {
    try { unlinkSync(lock) } catch {}
  }
}

function entryOf({ cookieHeader, uid, bceAccountId = "", displayName = "", profileId = "", source = "", csrftoken = "", expires = 0 }) {
  const exp = Number(expires)
  return {
    // 宿主 save() 落库为 type:"oauth"；续期调度 renewAt() 硬性要求 stored.type==="oauth"。
    // 写 "success"（callback 专用形状）会让宿主永不调度 auth.refresh，账号 TTL 一过静默死亡。
    type: "oauth",
    access: `cookie:${cookieHeader}`,
    refresh: "",
    // P0-4：过期备份绝不靠 `expires || now+7d` 伪装成有效登录；0 交宿主按登录态处理。
    expires: Number.isFinite(exp) && exp > Date.now() ? exp : 0,
    accountId: displayName || "",
    uid,
    metadata: {
      kind: "cookie",
      cookieHeader,
      bceAccountId: bceAccountId || uid,
      displayName: displayName || "",
      profileId: profileId || "",
      source: source || "restore",
      csrftoken: csrftoken || "",
    },
  }
}

function cmdStatus() {
  const backups = listAuthBackups()
  console.log(`插件自持凭据：${backups.length} 条（${join(homedir(), ".cache", "magpie")}）`)
  for (const b of backups) {
    console.log(`  · uid=${b.uid || "(空)"} name=${JSON.stringify(b.displayName || "")} source=${b.source || "-"} savedAt=${b.savedAt || "-"}`)
  }
  const host = hostAuthOrAbort()
  if (!host) return
  const entries = Object.entries(host).filter(([k]) => isDumateKey(k))
  console.log(`\n宿主 plugin-auth.json：${entries.length} 条 dumate 账号`)
  for (const [k, v] of entries) {
    console.log(`  · ${k}  uid=${v?.uid ?? "(空)"}  type=${v?.type ?? "-"}  expires=${v?.expires ?? 0}`)
  }
  if (!entries.length && backups.length) {
    console.log("\n⚠ 宿主里没有 dumate 账号，但插件有凭据副本 —— 运行 `magpie-plugin dumate restore` 恢复。")
  }
}

function cmdRestore() {
  const backups = listAuthBackups()
  if (!backups.length) {
    console.log("没有可恢复的凭据副本（~/.cache/magpie/dumate-auth-*.json 不存在）。")
    process.exitCode = 1
    return
  }
  // 0.3.26：同时支持 `--uid X` 与 `--uid=X`。旧版只认空格形式，
  // `--uid=xxx` 时 indexOf("--uid") 返回 -1 → targetUid="" → chosen=全部备份，
  // 凭据恢复静默扩大到所有账号（可回滚，但属实质作用域缺陷）。
  const uidFlag = process.argv.indexOf("--uid")
  const uidEq = process.argv.find((a) => a.startsWith("--uid="))
  // 空格形式的值必须「存在且不是另一个选项」：`restore --uid --force` 里 --force 不是 uid，
  // 旧写法会把它当 uid 去找副本（报「没有 uid=--force」），提示误导。
  const spaceRaw = uidFlag >= 0 ? process.argv[uidFlag + 1] : undefined
  const spaceVal = typeof spaceRaw === "string" && spaceRaw !== "" && !spaceRaw.startsWith("--") ? spaceRaw : ""
  const eqVal = uidEq !== undefined ? uidEq.slice("--uid=".length) : ""
  // --uid= 出现但为空是畸形用法，明确报错，绝不静默退化成「恢复全部账号」。
  if (uidEq !== undefined && !eqVal) {
    console.log("✗ --uid 缺少值：用法 restore --uid <uid>")
    process.exitCode = 1
    return
  }
  if (uidFlag >= 0 && !spaceVal && !eqVal) {
    console.log("✗ --uid 缺少值：用法 restore --uid <uid>")
    process.exitCode = 1
    return
  }
  // 两种写法同时出现且不一致 = 用户意图不明，报错而不是静默挑一个。
  if (spaceVal && eqVal && spaceVal !== eqVal) {
    console.log(`✗ --uid 冲突：--uid ${spaceVal} 与 --uid=${eqVal}，请只保留一种写法`)
    process.exitCode = 1
    return
  }
  const targetUid = spaceVal || eqVal
  const all = process.argv.includes("--all")
  const force = process.argv.includes("--force")
  // P0-4：裸 restore 仅在「唯一一份备份」时可无歧义恢复；多账号必须显式 --uid <uid> 或 --all。
  if (!targetUid && !all && backups.length !== 1) {
    console.log("凭据副本候选（写回请显式指定 --uid <uid> 或 --all）：")
    for (const b of backups) {
      const stale = b.expires && Number(b.expires) <= Date.now()
      console.log(`  · uid=${b.uid || "(空)"} source=${b.source || "-"} savedAt=${b.savedAt || "-"}${stale ? " [已过期]" : ""}`)
    }
    if (backups.length > 1) process.exitCode = 1
    return
  }
  const fresh = (b) => force || !b.expires || Number(b.expires) > Date.now()
  const chosen = (targetUid ? backups.filter((b) => b.uid === targetUid) : backups).filter(fresh)
  if (!chosen.length) {
    console.log(`没有 uid=${targetUid} 的凭据副本。`)
    process.exitCode = 1
    return
  }
  try {
    withAuthLock(() => {
      const host = hostAuthOrAbort()
      if (!host) return
      if (!backupAuthFile()) return
      let restored = 0
      for (const b of chosen) {
        const key = keyForEntry(host, b.uid, b.cookieHeader)
        host[key] = entryOf(b)
        restored += 1
        console.log(`已写入 ${key}（uid=${b.uid}）`)
      }
      if (writeJson(AUTH_FILE, host)) {
        console.log(`\n✓ 已恢复 ${restored} 个账号到 ${AUTH_FILE}`)
        console.log("下一步：让 magpie 重载插件使宿主重读凭据 ——")
        console.log("  magpie plugin off <spec> && magpie plugin on <spec>，然后 magpie provider on dumate")
      } else {
        console.log("✗ 写入失败（文件被占用？）请重试。")
        process.exitCode = 1
      }
    })
  } catch (e) {
    console.log(`✗ ${e?.message ?? e}`)
    process.exitCode = 1
  }
}

function cmdImport() {
  if (!hasDesktopLogin()) {
    console.log(`未找到 DuMate 桌面客户端登录态：${desktopUserDataDir()}\\auth.json / .cookie-key`)
    process.exitCode = 1
    return
  }
  const profiles = readDesktopProfiles()
  if (!profiles.length) {
    console.log("桌面客户端登录态解密失败或为空。")
    process.exitCode = 1
    return
  }
  const host = hostAuthOrAbort()
  if (!host) return
  if (!backupAuthFile()) return
  let imported = 0
  for (const p of profiles) {
    const cookieHeader = buildCookieHeader(p.cookies, CONSOLE_HOST)
    if (!cookieHeader) continue
    const uid = p.bceAccountId || ""
    const key = keyForEntry(host, uid, cookieHeader)
    host[key] = entryOf({
      cookieHeader,
      uid,
      bceAccountId: uid,
      displayName: p.displayName || "",
      profileId: p.profileId || "",
      source: "desktop",
      csrftoken: extractCsrfToken(p.cookies, CONSOLE_HOST) || uid,
      expires: Date.now() + 12 * 60 * 60_000,
    })
    imported += 1
    console.log(`已导入 ${key}（uid=${uid} name=${p.displayName || ""}）`)
  }
  if (!imported) {
    console.log("没有可导入的账号（profile 里没有会话 cookie）。")
    process.exitCode = 1
    return
  }
  if (writeJson(AUTH_FILE, host)) {
    console.log(`\n✓ 已导入 ${imported} 个账号到 ${AUTH_FILE}`)
    console.log("下一步：magpie plugin off <spec> && magpie plugin on <spec>，然后 magpie provider on dumate")
  } else {
    console.log("✗ 写入失败（文件被占用？）请重试。")
    process.exitCode = 1
  }
}

const args = process.argv.slice(2)
const cmd = args[0] === "dumate" ? args[1] ?? "" : args[0] ?? ""

if (cmd === "status") cmdStatus()
else if (cmd === "restore") cmdRestore()
else if (cmd === "import") cmdImport()
else {
  console.log(`magpie-dumate CLI

用法：magpie-plugin dumate <command>
  status    查看插件自持凭据 + 宿主账号
  restore   把自持凭据写回 magpie plugin-auth.json（--uid <uid> 只恢复一个）
  import    从本机 DuMate 桌面客户端导入账号
`)
  if (cmd) process.exitCode = 2 // 未知命令
}
