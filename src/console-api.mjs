// src/console-api.mjs —— BCE 控制台 API（token 发行 / user/info / 额度 / 签到共用）
// 请求头集合来自官方客户端抓包。重定向纪律：redirect:"manual"，3xx 视为会话失效。

import {
  CONSOLE_BASE,
  CLIENT_VERSION,
  CHANNEL,
  DESKTOP_UA,
  EXPIRED_API_CODES,
} from "./context.mjs"
import { extractCsrfToken, parseCookieHeader, splitCookieHeader } from "./cookie.mjs"

const TIMEOUT_MS = 15_000
const EXPIRED_TEXT = /登录凭证已过期|请重新登录|not\s+logged\s+in/i
// 只认真正的登录页特征（passport/登录表单/明确登录文案）；普通 HTML/WAF/维护页
// 含 "login" 一词不足以判会话失效，避免瞬态拦截把整账号打死。
const HTML_LOGIN = /passport\.baidu|login\.bce|wappass|<form[^>]+(?:login|passwd|password)|请登录|重新登录|登录凭证已过期/i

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

/** 永久性失败判定：重试永远不会成功的那一类。
 *  每日 checkin 用它区分「抖动（当天重试有意义）」与「状态门槛（重试只是白打请求）」。
 *  只在有正向证据时判永久，其余一律当抖动 —— 宁可多试一次，不可漏领一天。 */
export function isPermanentFailure(e) {
  const status = Number(e?.status)
  if (status === 404 || status === 410) return true
  return /不存在|未开放|已结束|已下线|无资格|不符合条件|未参与|不在活动|not\s+found|no\s+longer\s+available/i.test(String(e?.message ?? ""))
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
  let text
  try {
    text = await res.text()
  } catch (e) {
    // body 读取错误（连接重置 / 15s signal 覆盖到 body 中途到期）也要进 apiError 信封，
    // 否则裸 Error 无 status/code/signIn，调用方按形状分流失效。
    if (e?.name === "TimeoutError" || e?.name === "AbortError") {
      throw apiError(`console 响应正文读取超时：${url}`, { status: 504, code: "upstream_timeout", signIn: "kept", network: true })
    }
    throw apiError(`console 响应正文读取失败：${e?.message ?? e}`, { status: 0, code: "upstream_unavailable", signIn: "kept", network: true })
  }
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
  // 成功码归一：数值/字符串 0 或 200、success:true、或无可用 code 但有 result 都算成功。
  // 但 Number(null)/Number("")/Number([])/Number(false) 全是 0 —— 直接 Number(body.code)
  // 会把 {code:null,message:"系统繁忙"} 这类错误信封当成功吞掉：登录校验空 result 也算通过、
  // 签到假成功、额度/任务静默丢数据。与 usage.mjs strictNum / models.mjs strictPositiveInt 同口径。
  const rawCode = body?.code
  const codePresent = typeof rawCode === "number"
    ? Number.isFinite(rawCode)
    : typeof rawCode === "string" && rawCode.trim() !== "" && Number.isFinite(Number(rawCode))
  const c = codePresent ? Number(rawCode) : NaN
  const okCode = c === 0 || c === 200 || body?.success === true || (!codePresent && body?.result !== undefined)
  if (!okCode || body?.success === false) {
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
  // name → 所有出现位置：同名 cookie 可能有多份（.baidu.com 与 .bce.baidu.com 各下发一份
  // BAIDUID，会同时出现在 console 请求头里）。只记最后一份会把陈旧首份留在头里，
  // 而服务端按首个取值 → Set-Cookie 轮换静默失效，坏头还被写进凭据长期携带。
  const index = new Map()
  for (const part of splitCookieHeader(cookieHeader)) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (!name) continue
    const list = index.get(name) ?? []
    list.push(pairs.length)
    index.set(name, list)
    pairs.push([name, value])
  }
  for (const sc of setCookies ?? []) {
    // Set-Cookie 的值也可能带引号且内含分号，按 ";" 硬切会把值截断（与请求头同口径）。
    const parts = splitCookieHeader(sc)
    const first = parts[0]
    const eq = first.indexOf("=")
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const value = first.slice(eq + 1).trim()
    if (!name) continue
    // 删除语义：Max-Age<=0 或 Expires 已过期 → 移除该 cookie，别把有效会话覆盖成空。
    let deleting = false
    for (const attr of parts.slice(1)) {
      const a = attr.trim().toLowerCase()
      if (a.startsWith("max-age=")) {
        const n = Number(a.slice(8))
        if (Number.isFinite(n) && n <= 0) deleting = true
      } else if (a.startsWith("expires=")) {
        const t = Date.parse(attr.trim().slice(8))
        if (Number.isFinite(t) && t <= Date.now()) deleting = true
      }
    }
    if (deleting) {
      for (const i of index.get(name) ?? []) pairs[i] = null
      index.delete(name)
      continue
    }
    const list = index.get(name)
    if (list?.length) {
      // 保留首份的位置写入新值，其余同名条目全部清掉（服务端按首个取值）。
      pairs[list[0]] = [name, value]
      for (const i of list.slice(1)) pairs[i] = null
      index.set(name, [list[0]])
    } else {
      index.set(name, [pairs.length])
      pairs.push([name, value])
    }
  }
  return pairs.filter(Boolean).map(([k, v]) => `${k}=${v}`).join("; ")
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
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        throw apiError(`user/info 请求超时（${TIMEOUT_MS}ms）`, {
          status: 504, code: "upstream_timeout", signIn: "kept", network: true,
        })
      }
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
      // 302 合并 Set-Cookie 后 bce-user-info 可能已轮换：必须从合并后的头重取，
      // 否则把旧 csrf（或 uid 兜底）写进凭据，后续签到/任务/抽奖 POST 全按错 csrf 被拒。
      const rotated = extractCsrfToken(parseCookieHeader(header), new URL(base).hostname)
      return {
        result: result ?? {},
        cookieHeader: header,
        csrftoken: rotated || csrftoken || uid,
      }
    } catch (e) {
      lastError = e
      throw e
    }
  }
  throw lastError ?? apiError("user/info 校验失败", { status: 0, code: "upstream_error", signIn: "kept" })
}
