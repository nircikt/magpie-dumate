// src/cookie.mjs —— Cookie 序列化 / csrf / 校验 / 桌面解密 / 粘贴解析
// 序列化规则逐字复刻官方客户端（utils/cookie.js）：域过滤、值去首尾引号、
// 含 [:|;=\s] 重新加引号、`; ` 连接。任何别的拼法都会被 POST 端点拒成「登录凭证已过期」。

import { createDecipheriv, createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { SESSION_COOKIE_NAMES } from "./context.mjs"

export const CONSOLE_HOSTNAME = new URL("https://console.bce.baidu.com").hostname

const IV_LENGTH = 12
const TAG_LENGTH = 16

/** 解一段 auth.json 密文（AES-256-GCM，iv12+tag16+ct，base64）。 */
export function decryptCookieBlob(encrypted, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error(`.cookie-key 必须是 32 字节裸钥，收到 ${key?.length ?? 0}`)
  }
  const blob = Buffer.from(String(encrypted ?? ""), "base64")
  if (blob.length < IV_LENGTH + TAG_LENGTH + 1) throw new Error("cookie 密文太短")
  const iv = blob.subarray(0, IV_LENGTH)
  const tag = blob.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH)
  const ct = blob.subarray(IV_LENGTH + TAG_LENGTH)
  const decipher = createDecipheriv("aes-256-gcm", key, iv)
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8")
  const parsed = JSON.parse(plain)
  if (!Array.isArray(parsed)) throw new Error("cookie payload must be an array")
  return parsed
}

/** 过滤明确已过期的持久 cookie；session cookie 保留。 */
export function filterExpiredCookies(cookies, nowSeconds = Date.now() / 1000) {
  return (cookies ?? []).filter(
    (c) => typeof c?.expirationDate !== "number" || c.expirationDate > nowSeconds,
  )
}

/** 读桌面客户端全部账号 profile（只读）。 */
export function decryptDesktopCookies(userDataDir) {
  const auth = JSON.parse(readFileSync(join(userDataDir, "auth.json"), "utf8"))
  const key = readFileSync(join(userDataDir, ".cookie-key"))
  const activeId = String(auth?.activeProfileId ?? "")
  const profiles = []
  const list = Array.isArray(auth?.accountProfiles) ? auth.accountProfiles : []

  for (const p of list) {
    if (!p || typeof p !== "object") continue
    if (p.loginType && p.loginType !== "bce") continue
    const isActive = String(p.profileId ?? "") === activeId && activeId !== ""
    const encrypted = p.encryptedCookies || (isActive ? auth.cookies : "")
    if (!encrypted) continue
    let cookies
    try {
      cookies = decryptCookieBlob(encrypted, key)
    } catch {
      continue // 单个 profile 解密失败不拖垮其它账号
    }
    profiles.push({
      profileId: String(p.profileId ?? ""),
      bceAccountId: String(p.bceAccountId ?? ""),
      bceUserId: String(p.bceUserId ?? ""),
      displayName: String(p.displayName ?? ""),
      cookies: filterExpiredCookies(cookies),
      active: isActive,
    })
  }

  // 旧版单账号回退顶层 cookies
  if (!profiles.length && auth?.cookies) {
    profiles.push({
      profileId: activeId,
      bceAccountId: "",
      bceUserId: "",
      displayName: "",
      cookies: filterExpiredCookies(decryptCookieBlob(auth.cookies, key)),
      active: true,
    })
  }
  return profiles
}

/** 只剥「成对且长度≥2」的外层引号（浏览器 cookie store 的传输引号）。
 *  build / parse / extractCsrfToken 必须同口径，否则往返不对称、csrf 与请求头不一致。
 *  贪婪的 /^["']+|["']+$/ 会削掉值内容里的孤立引号：say "hi" 少一个字符， lone " 直接变空串。 */
function unquoteValue(raw) {
  const s = String(raw ?? "")
  if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0]) return s.slice(1, -1)
  return s
}

/** Cookie 请求头序列化（官方逐字复刻）。 */
export function buildCookieHeader(cookies, hostname = CONSOLE_HOSTNAME) {
  if (!cookies || cookies.length === 0) return ""
  const matched = cookies.filter((c) => {
    if (!c?.domain) return true
    const domain = c.domain.startsWith(".") ? c.domain.slice(1) : c.domain
    return hostname === domain || hostname.endsWith("." + domain)
  })
  return matched
    .map((c) => {
      const raw = String(c.value ?? "")
      let val = unquoteValue(raw)
      if (/[:|;=\s"']/.test(val)) {
        // 用值里没出现的那种引号包裹，否则 nick="say "hi" 是畸形头，解析回来必截断。
        const q = val.includes('"') ? "'" : '"'
        val = `${q}${val}${q}`
      }
      return `${c.name}=${val}`
    })
    .join("; ")
}

/** csrftoken = 目标域 bce-user-info cookie 的值（去首尾引号）。 */
export function extractCsrfToken(cookies, hostname = CONSOLE_HOSTNAME) {
  const found = (cookies ?? []).find((c) => {
    if (c?.name !== "bce-user-info") return false
    // 与 buildCookieHeader 同口径：无 domain（parseCookieHeader 粘贴头的形状）视为匹配。
    // 否则手动粘贴 Cookie 永远取不到 csrftoken，回退成 uid，console POST 全被拒。
    if (!c.domain) return true
    if (!hostname) return false
    const domain = c.domain.startsWith(".") ? c.domain.slice(1) : c.domain
    return hostname === domain || hostname.endsWith("." + domain)
  })
  return found?.value ? unquoteValue(found.value) : ""
}

/** 会话必需 cookie 是否齐备。 */
export function hasRequiredCookies(cookies) {
  return (cookies ?? []).some(
    (c) => SESSION_COOKIE_NAMES.includes(c?.name) && typeof c.value === "string" && c.value !== "",
  )
}

/** Cookie 头指纹（sha256 前 16 hex）—— token 单飞缓存键。 */
export function cookieFingerprint(cookieHeader) {
  return createHash("sha256").update(String(cookieHeader ?? "")).digest("hex").slice(0, 16)
}

/** 按 ";" 切 Cookie 头，但引号内的 ";" 不算分隔符。
 *  buildCookieHeader 对含 ; = : | 空白的值加引号（官方逐字复刻），按 ";" 硬切会把
 *  bce-user-info="a;b=c" 撕成两条：csrf 被截断成 "a"，还凭空多出一条 b=c。 */
export function splitCookieHeader(header) {
  const s = String(header ?? "")
  const parts = []
  let cur = ""
  let quote = ""
  let seenEq = false
  let atValueStart = false
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (quote) {
      cur += ch
      if (ch === quote) quote = ""
      continue
    }
    if (!seenEq) {
      if (ch === "=") { seenEq = true; atValueStart = true; cur += ch; continue }
      if (ch === ";") { parts.push(cur); cur = ""; continue }
      cur += ch
      continue
    }
    // 只有「值的首个非空白字符」是引号才算开引号。buildCookieHeader 不给撇号加引号，
    //
    if (atValueStart) {
      if (ch === " " || ch === "\t") { cur += ch; continue }
      atValueStart = false
      if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue }
    }
    if (ch === ";") { parts.push(cur); cur = ""; seenEq = false; atValueStart = false; continue }
    cur += ch
  }
  parts.push(cur)
  return parts
}

/** 把用户粘贴的 Cookie 头解析成 cookie 数组（与 buildCookieHeader 往返对称）。 */
export function parseCookieHeader(header) {
  const out = []
  for (const part of splitCookieHeader(header)) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = unquoteValue(part.slice(eq + 1).trim())
    if (!name) continue
    out.push({ name, value })
  }
  return out
}

/** 只保留与 DuMate 会话相关的关键 cookie（防 metadata 过大）。 */
export function pickEssentialCookies(cookies) {
  const names = new Set([
    ...SESSION_COOKIE_NAMES,
    "BAIDUID",
    "BDUSS",
    "BDUSS_BFESS",
    "STOKEN",
    "bce-user-info",
    "bce-request-id",
    "H_PS_PSSID",
    "BAIDU_SSP_1",
  ])
  return (cookies ?? []).filter((c) => names.has(c?.name))
}
