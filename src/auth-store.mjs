// src/auth-store.mjs —— 凭据自持备份（修复「登录后读取不到登录状态」）
//
// 实测教训（2026-12-06）：登录成功但 magpie 宿主在重启/回写时把账号弄丢
// （plugin-auth.json 未落盘或条目被抹），用户这边就变成「登录了读取不到登录状态」。
// 所以登录成功时把凭据副本写一份到 ~/.cache/magpie（0600），
// 宿主凭据丢失后可用 `magpie-plugin dumate restore` 一键写回 plugin-auth.json。

import { readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { readJson, writeJson } from "./store.mjs"
import { cookieFingerprint } from "./cookie.mjs"

const CACHE_DIR = join(homedir(), ".cache", "magpie")

export function authBackupFile(uid, dir = CACHE_DIR) {
  const safe = String(uid ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "default"
  return join(dir, `dumate-auth-${safe}.json`)
}

/** 登录成功时调用：把凭据副本写入插件自己的缓存（失败不阻塞登录）。 */
export function saveAuthBackup({ uid, cookieHeader, csrftoken = "", bceAccountId = "", displayName = "", source = "", profileId = "", expires = 0 }, dir = CACHE_DIR) {
  if (!cookieHeader) return false
  // 空 uid（旧版桌面单账号回退）原来一律落 dumate-auth-default.json：
  // 第二个账号直接覆盖第一个的备份，宿主丢凭据时只能救回最后登录的那个。
  // 用 Cookie 指纹区分，与 CLI 的 dumate#fp-<hash> 账号键同口径。
  const key = uid || `fp-${cookieFingerprint(cookieHeader)}`
  return writeJson(authBackupFile(key, dir), {
    uid: String(uid ?? ""),
    cookieHeader,
    csrftoken: String(csrftoken ?? ""),
    bceAccountId: String(bceAccountId ?? ""),
    displayName: String(displayName ?? ""),
    source: String(source ?? ""),
    profileId: String(profileId ?? ""),
    expires: Number(expires) || 0,
    savedAt: new Date().toISOString(),
  })
}

/** 列出插件缓存里全部凭据副本。 */
export function listAuthBackups(dir = CACHE_DIR) {
  try {
    return readdirSync(dir)
      .filter((f) => /^dumate-auth-.*\.json$/.test(f))
      .map((f) => {
        const v = readJson(join(dir, f), null)
        return v && v.cookieHeader ? { file: f, ...v } : null
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

/** 按 uid 取备份（无则 null）。 */
export function readAuthBackup(uid, dir = CACHE_DIR) {
  if (!uid) return null
  const v = readJson(authBackupFile(uid, dir), null)
  return v && v.cookieHeader ? v : null
}
