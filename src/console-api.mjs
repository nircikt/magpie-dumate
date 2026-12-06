// src/console-api.mjs —— BCE 控制台 API（token 发行 / user/info / 额度 / 签到共用）
// 请求头集合来自官方客户端抓包。重定向纪律：redirect:"manual"，3xx 视为会话失效。

import {
  CONSOLE_BASE,
  CLIENT_VERSION,
  CHANNEL,
  DESKTOP_UA,
  EXPIRED_API_CODES,
} from "./context.mjs"

const TIMEOUT_MS = 15_000
const EXPIRED_TEXT = /登录凭证已过期|请重新登录|not\s+logged\s+in/i
const HTML_LOGIN = /登录|login|<!DOCTYPE|<html/i

export function messageText(message) {
  if (message == null) return ""
  if (typeof message === "string") return message
  if (typeof message === "object") {
    return Object.values(message).filter((v) => typeof v === "string").join(" ")
  }
  return String(message)
}

export function consoleHeaders({ cookieHeader, csrftoken, deviceId, channel = CHANNEL, base = CONSOLE_BASE }) {
  const headers = {
    "Cookie": cookieHeader ?? "",
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest",
    "Origin": base,
    "Referer": `${base}/`,
    "dumate-version": CLIENT_VERSION,
    "X-Dumate-Client-Type": "desktop",
    "X-Dumate-Device-Id": deviceId ?? "",
    "X-Dumate-Channel": channel,
    "User-Agent": DESKTOP_UA,
    "Accept": "application/json",
    "Accept-Language": "zh-CN",
  }
  if (csrftoken) headers["csrftoken"] = csrftoken
  return headers
}

function apiError(message, { status = 0, code = "upstream_error", signIn = "kept", ...rest } = {}) {
  return Object.assign(new Error(message), { status, code, signIn, ...rest })
}

function expiredFromBody(body, text) {
  const code = body?.code
  if (EXPIRED_API_CODES.includes(Number(code)) || code === "Unauthorized") return true
  if (EXPIRED_TEXT.test(messageText(body?.message))) return true
  if (body?._html && HTML_LOGIN.test(text)) return true
  return false
}

export async function readConsoleResponse(res, url = "") {
  if (res.status >= 300 && res.status < 400) {
    throw apiError(`console 会话失效：${res.status} 重定向（${url}）`, {
      status: res.status,
      code: "session_expired",
      signIn: "expired",
    })
  }
  const text = await res.text()
  let body
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    body = null
  }

  if (body === null) {
    if (res.ok && HTML_LOGIN.test(text)) {
      throw apiError("console 返回 HTML 登录页（会话失效）", {
        status: res.status,
        code: "session_expired",
        signIn: "expired",
      })
    }
    throw apiError(`console 返回非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`, {
      status: res.status,
      code: res.status >= 500 ? "upstream_unavailable" : "upstream_error",
      signIn: "kept",
      nonJson: true,
    })
  }

  if (res.status === 401 || (res.status === 403 && expiredFromBody(body, text))) {
    throw apiError(messageText(body?.message) || `console 拒绝凭证（HTTP ${res.status}）`, {
      status: res.status,
      code: "session_expired",
      signIn: "expired",
    })
  }
  if (res.status === 429) {
    throw apiError(messageText(body?.message) || "console 限流（429）", {
      status: 429,
      code: "rate_limited",
      signIn: "kept",
    })
  }
  if (!res.ok) {
    throw apiError(messageText(body?.message) || `console HTTP ${res.status}`, {
      status: res.status,
      code: res.status >= 500 ? "upstream_unavailable" : "upstream_error",
      signIn: "kept",
    })
  }
  if (expiredFromBody(body, text)) {
    throw apiError(messageText(body?.message) || "console 会话失效（业务码）", {
      status: 200,
      code: "session_expired",
      signIn: "expired",
    })
  }
  if (body?.code !== 0 || body?.success === false) {
    throw apiError(messageText(body?.message) || `console 业务错误 code=${body?.code}`, {
      status: 200,
      code: String(body?.code ?? "upstream_error"),
      signIn: "kept",
    })
  }
  return body?.result
}

export function createConsoleApi({ cookieHeader, csrftoken, deviceId, deviceIdFor, base = CONSOLE_BASE, fetchImpl = fetch, channel = CHANNEL }) {
  async function request(method, path, { query, body } = {}) {
    let dev = deviceId
    if (deviceIdFor) {
      try { dev = (await deviceIdFor()) || deviceId } catch { /* 用固定值 */ }
    }
    const headers = consoleHeaders({ cookieHeader, csrftoken, deviceId: dev, channel, base })
    let url = `${base}${path}`
    if (query && Object.keys(query).length) url += `?${new URLSearchParams(query).toString()}`
    let res
    try {
      res = await fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (e) {
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        throw apiError(`console 请求超时（${TIMEOUT_MS}ms）：${path}`, {
          status: 504, code: "upstream_timeout", signIn: "kept", network: true,
        })
      }
      throw apiError(`console 网络错误：${e?.message ?? e}`, {
        status: 0, code: "upstream_unavailable", signIn: "kept", network: true,
      })
    }
    return readConsoleResponse(res, url)
  }

  return {
    base,
    get: (path, query) => request("GET", path, { query }),
    post: (path, body) => request("POST", path, { body }),
  }
}

export function mergeSetCookies(cookieHeader, setCookies) {
  const pairs = []
  const index = new Map()
  for (const part of String(cookieHeader ?? "").split(";")) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (!name) continue
    index.set(name, pairs.length)
    pairs.push([name, value])
  }
  for (const sc of setCookies ?? []) {
    const first = String(sc).split(";")[0]
    const eq = first.indexOf("=")
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const value = first.slice(eq + 1).trim()
    if (!name) continue
    if (index.has(name)) pairs[index.get(name)] = [name, value]
    else {
      index.set(name, pairs.length)
      pairs.push([name, value])
    }
  }
  return pairs.map(([k, v]) => `${k}=${v}`).join("; ")
}

/** 登录校验专用：GET /api/dumate/user/info；302 时合并 Set-Cookie 重试一次。 */
export async function fetchUserInfo({ cookieHeader, csrftoken, deviceId, base = CONSOLE_BASE, fetchImpl = fetch, channel = CHANNEL }) {
  let header = cookieHeader
  let lastError = null
  for (let attempt = 0; attempt < 2; attempt++) {
    let res
    try {
      res = await fetchImpl(`${base}/api/dumate/user/info`, {
        method: "GET",
        headers: consoleHeaders({ cookieHeader: header, csrftoken, deviceId, channel, base }),
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (e) {
      throw apiError(`user/info 网络错误：${e?.message ?? e}`, {
        status: 0, code: "upstream_unavailable", signIn: "kept", network: true,
      })
    }
    if (res.status >= 300 && res.status < 400) {
      const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : []
      if (attempt === 0 && setCookies.length) {
        header = mergeSetCookies(header, setCookies)
        continue
      }
      throw apiError("user/info 重定向到登录页（会话失效）", {
        status: res.status, code: "session_expired", signIn: "expired",
      })
    }
    try {
      const result = await readConsoleResponse(res, `${base}/api/dumate/user/info`)
      const uid = String(result?.bceAccountId ?? "")
      return {
        result: result ?? {},
        cookieHeader: header,
        csrftoken: csrftoken || uid,
      }
    } catch (e) {
      lastError = e
      throw e
    }
  }
  throw lastError ?? apiError("user/info 校验失败", { status: 0, code: "upstream_error", signIn: "kept" })
}
