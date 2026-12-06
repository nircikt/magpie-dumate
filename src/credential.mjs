// src/credential.mjs —— auth 记录 → 运行时凭据
//
// 登录成功对象：access = "cookie:<完整Cookie头>"，metadata 存
// cookies / cookieHeader / bceAccountId / displayName / profileId / source / csrftoken / kind。
//
// 读取加固（修复「读取不到登录状态」）：cookieHeader 解析顺序
//   access 的 cookie: 前缀 → metadata.cookieHeader → metadata.cookies 重组。
// 任何一环缺失都不至于把已登录账号判成未登录。

import { createHash } from "node:crypto"
import { CONSOLE_BASE } from "./context.mjs"
import { buildCookieHeader, cookieFingerprint, extractCsrfToken, parseCookieHeader } from "./cookie.mjs"

const CONSOLE_HOST = new URL(CONSOLE_BASE).hostname

export function rawCredentialOf(auth) {
  if (!auth) return ""
  for (const candidate of [auth.access, auth.key, auth.token]) {
    const value = String(candidate || "").trim()
    if (value) return value
  }
  return ""
}

export function metadataOf(auth) {
  return auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
}

export function fingerprint(raw) {
  return createHash("sha256").update(String(raw || "")).digest("hex").slice(0, 12)
}

/** 从 auth 记录解析 cookieHeader（三级回退）。 */
export function cookieHeaderOf(auth) {
  const meta = metadataOf(auth)
  const raw = rawCredentialOf(auth)
  if (raw.startsWith("cookie:")) {
    const header = raw.slice("cookie:".length).trim()
    if (header) return header
  }
  const fromMeta = String(meta.cookieHeader ?? "").trim()
  if (fromMeta) return fromMeta
  const cookies = Array.isArray(meta.cookies) ? meta.cookies : []
  if (cookies.length) return buildCookieHeader(cookies, CONSOLE_HOST)
  return ""
}

/**
 * 把 magpie auth 记录解析成运行时凭据。
 * @returns {{cookieHeader:string, csrftoken:string, bceAccountId:string, displayName:string, uid:string, cookies:object[], source:string, profileId:string, channelCode:string}}
 */
export function credsOf(auth) {
  const meta = metadataOf(auth)
  const cookieHeader = cookieHeaderOf(auth)
  const cookies = Array.isArray(meta.cookies) && meta.cookies.length
    ? meta.cookies
    : cookieHeader
      ? parseCookieHeader(cookieHeader)
      : []
  const bceAccountId = String(meta.bceAccountId ?? auth?.uid ?? "")
  const csrftoken =
    String(meta.csrftoken ?? "") || extractCsrfToken(cookies, CONSOLE_HOST) || bceAccountId
  const displayName = String(meta.displayName ?? auth?.accountId ?? "")
  const uid = bceAccountId || String(auth?.uid ?? "") || (cookieHeader ? cookieFingerprint(cookieHeader) : "")
  return {
    cookieHeader,
    csrftoken,
    bceAccountId,
    displayName,
    uid,
    cookies,
    source: String(meta.source ?? ""),
    profileId: String(meta.profileId ?? ""),
    channelCode: String(meta.channelCode ?? ""),
  }
}
