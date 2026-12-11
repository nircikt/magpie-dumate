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

import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { listAuthBackups } from "../src/auth-store.mjs"
import { readJson, writeJson } from "../src/store.mjs"
import { hasDesktopLogin, readDesktopProfiles, desktopUserDataDir } from "../src/desktop.mjs"
import { buildCookieHeader, extractCsrfToken } from "../src/cookie.mjs"
import { PROVIDER, CONSOLE_BASE } from "../src/context.mjs"

const CONSOLE_HOST = new URL(CONSOLE_BASE).hostname
const MAGPIE_HOME = process.env.MAGPIE_HOME || join(homedir(), ".config", "magpie")
const AUTH_FILE = join(MAGPIE_HOME, "plugin-auth.json")

function loadHostAuth() {
  return readJson(AUTH_FILE, {}) ?? {}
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

function backupAuthFile() {
  try {
    const original = readFileSync(AUTH_FILE, "utf8")
    const bak = `${AUTH_FILE}.bak-dumate-restore-${Date.now()}`
    writeFileSync(bak, original, "utf8")
    console.log(`已备份宿主 auth 文件：${bak}`)
  } catch {
    console.log("（宿主 auth 文件不存在或不可读，跳过备份）")
  }
}

function entryOf({ cookieHeader, uid, bceAccountId = "", displayName = "", profileId = "", source = "", csrftoken = "", expires = 0 }) {
  return {
    // 宿主 save() 落库为 type:"oauth"；续期调度 renewAt() 硬性要求 stored.type==="oauth"。
    // 写 "success"（callback 专用形状）会让宿主永不调度 auth.refresh，账号 TTL 一过静默死亡。
    type: "oauth",
    access: `cookie:${cookieHeader}`,
    refresh: "",
    expires: expires || Date.now() + 7 * 24 * 60 * 60_000,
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
  const host = loadHostAuth()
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
  const uidFlag = process.argv.indexOf("--uid")
  if (uidFlag >= 0 && !process.argv[uidFlag + 1]) {
    console.log("✗ --uid 缺少值：用法 restore --uid <uid>")
    process.exitCode = 1
    return
  }
  const targetUid = uidFlag >= 0 ? String(process.argv[uidFlag + 1] ?? "") : ""
  const chosen = targetUid ? backups.filter((b) => b.uid === targetUid) : backups
  if (!chosen.length) {
    console.log(`没有 uid=${targetUid} 的凭据副本。`)
    process.exitCode = 1
    return
  }
  backupAuthFile()
  const host = loadHostAuth()
  let restored = 0
  for (const b of chosen) {
    const key = findKeyByUid(host, b.uid) || keyForNew(host)
    host[key] = entryOf(b)
    restored += 1
    console.log(`已写入 ${key}（uid=${b.uid}）`)
  }
  if (writeJson(AUTH_FILE, host)) {
    console.log(`\n✓ 已恢复 ${restored} 个账号到 ${AUTH_FILE}`)
    console.log("下一步：让 magpie 重载插件使宿主重读凭据 ——")
    console.log("  magpie plugin off <spec> && magpie plugin on <spec>，然后 magpie provider on dumate")
    console.log("（或重启 magpie；重启前请备份 plugin-auth.json）")
  } else {
    console.log("✗ 写入失败（文件被占用？）请重试。")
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
  backupAuthFile()
  const host = loadHostAuth()
  let imported = 0
  for (const p of profiles) {
    const cookieHeader = buildCookieHeader(p.cookies, CONSOLE_HOST)
    if (!cookieHeader) continue
    const uid = p.bceAccountId || ""
    const key = findKeyByUid(host, uid) || keyForNew(host)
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
