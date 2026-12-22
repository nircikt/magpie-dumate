// src/console-api.mjs —— BCE 控制台 API（token 发行 / user/info / 额度 / 签到共用）
// 请求头集合来自官方客户端抓包。重定向纪律：redirect:"manual"，3xx 视为会话失效。

import {
  CONSOLE_BASE,
  clientVersion,
  CHANNEL,
  DESKTOP_UA,
  EXPIRED_API_CODES,
} from "./context.mjs"
import { extractCsrfToken, parseCookieHeader, splitCookieHeader } from "./cookie.mjs"

/** 取消未读响应体，防止早退/抛错路径泄漏 socket（P1-11）。 */
export function cancelBody(res) {
  try { res?.body?.cancel?.()?.catch?.(() => {}) } catch {}
}

export function setCookiesOf(res) {
  if (!res?.headers) return []
  if (typeof res.headers.getSetCookie === "function") return res.headers.getSetCookie() ?? []
  const one = res.headers.get("set-cookie")
  return one ? [one] : []
}

const CONSOLE_TIMEOUT_MS = (() => {
  const v = Number(process.env.MAGPIE_DUMATE_CONSOLE_TIMEOUT_MS)
  return Number.isFinite(v) && v > 0 ? v : 15_000
})()
const MAX_CONSOLE_BODY_BYTES = 2 * 1024 * 1024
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
    "dumate-version": clientVersion(),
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
  const { result } = await readConsoleResponseWithMeta(res, url)
  return result
}

/** 与 readConsoleResponse 同源，但把 2xx 的 Set-Cookie 一并透出供调用方轮换 Cookie（P0-7）。 */
export async function readConsoleResponseWithMeta(res, url = "") {
  const setCookies = setCookiesOf(res)
  if (res.status >= 300 && res.status < 400) {
    cancelBody(res)
    throw apiError(`console 会话失效：${res.status} 重定向（${url}）`, {
      status: res.status,
      code: "session_expired",
      signIn: "expired",
    })
  }
  let text
  try {
    text = await readConsoleBody(res, url)
  } catch (e) {
    if (e?.code === "body_too_large") throw e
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

  // 204/205 或空 2xx：视为成功（P2-16），不把空响应误判成业务错误。
  if (res.ok && (res.status === 204 || res.status === 205 || !text.trim())) {
    return { result: undefined, setCookies }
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
      retryAfter: res.headers?.get?.("retry-after") ?? undefined,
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
  return { result: body?.result, setCookies }
}

/** 有界读取 console 响应体：独立空闲看门狗（fetch 的 15s signal 管不到 body 挂死）+ 2MiB 上限。
 *  读超时/超限都要 cancel reader，避免上游连接被挂住。 */
async function readConsoleBody(res, url = "") {
  const reader = res?.body?.getReader?.()
  if (!reader) {
    const text = await res.text()
    if (text.length > MAX_CONSOLE_BODY_BYTES) {
      throw apiError(`console 响应体过大（>${MAX_CONSOLE_BODY_BYTES}B）：${url}`, { status: 502, code: "body_too_large", signIn: "kept" })
    }
    return text
  }
  const chunks = []
  let total = 0
  let timer
  let timedOut = false
  const timeout = CONSOLE_TIMEOUT_MS > 0 ? new Promise((_r, rej) => {
    timer = setTimeout(() => {
      timedOut = true
      rej(Object.assign(new Error("console body timeout"), { name: "TimeoutError" }))
    }, CONSOLE_TIMEOUT_MS)
  }) : null
  try {
    for (;;) {
      const { done, value } = timeout ? await Promise.race([reader.read(), timeout]) : await reader.read()
      if (done) break
      total += value?.byteLength ?? 0
      if (total > MAX_CONSOLE_BODY_BYTES) {
        try { reader.cancel()?.catch?.(() => {}) } catch {}
        throw apiError(`console 响应体过大（>${MAX_CONSOLE_BODY_BYTES}B）：${url}`, { status: 502, code: "body_too_large", signIn: "kept" })
      }
      chunks.push(Buffer.from(value))
    }
  } catch (e) {
    if (timedOut || e?.name === "TimeoutError" || e?.name === "AbortError") {
      try { reader.cancel()?.catch?.(() => {}) } catch {}
      throw Object.assign(new Error("console body timeout"), { name: "TimeoutError" })
    }
    throw e
  } finally {
    clearTimeout(timer)
  }
  return Buffer.concat(chunks).toString("utf8")
}

export function createConsoleApi({ cookieHeader, csrftoken, deviceId, deviceIdFor, base = CONSOLE_BASE, fetchImpl = fetch, channel = CHANNEL, onCookieRotate } = {}) {
  let currentHeader = cookieHeader ?? ""
  let currentCsrf = csrftoken ?? ""
  async function request(method, path, { query, body } = {}) {
    let dev = deviceId
    if (deviceIdFor) {
      try { dev = (await deviceIdFor()) || deviceId } catch { /* 用固定值 */ }
    }
    const headers = consoleHeaders({ cookieHeader: currentHeader, csrftoken: currentCsrf, deviceId: dev, channel, base })
    let url = `${base}${path}`
    if (query && Object.keys(query).length) url += `?${new URLSearchParams(query).toString()}`
    let res
    const ctl = new AbortController()
    let timedOut = false
    let timer
    const deadline = CONSOLE_TIMEOUT_MS > 0 ? new Promise((_r, rej) => {
      timer = setTimeout(() => {
        timedOut = true
        try { ctl.abort() } catch {}
        rej(Object.assign(new Error("console request deadline"), { name: "TimeoutError" }))
      }, CONSOLE_TIMEOUT_MS)
    }) : null
    try {
      const p = fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: ctl.signal,
      })
      res = deadline ? await Promise.race([p, deadline]) : await p
    } catch (e) {
      clearTimeout(timer)
      if (timedOut || e?.name === "TimeoutError" || e?.name === "AbortError") {
        throw apiError(`console 请求超时（${CONSOLE_TIMEOUT_MS}ms）：${path}`, {
          status: 504, code: "upstream_timeout", signIn: "kept", network: true,
        })
      }
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        throw apiError(`console 请求超时（${CONSOLE_TIMEOUT_MS}ms）：${path}`, {
          status: 504, code: "upstream_timeout", signIn: "kept", network: true,
        })
      }
      throw apiError(`console 网络错误：${e?.message ?? e}`, {
        status: 0, code: "upstream_unavailable", signIn: "kept", network: true,
      })
    }
    clearTimeout(timer)
    if (timedOut) { cancelBody(res); throw apiError(`console 请求超时（${CONSOLE_TIMEOUT_MS}ms）：${path}`, { status: 504, code: "upstream_timeout", signIn: "kept", network: true }) }
    const { result, setCookies } = await readConsoleResponseWithMeta(res, url)
    // P0-7：任何 2xx 成功信封的 Set-Cookie 都要合并；只有成功才吸收，401/302 不走到这里。
    if (setCookies.length) {
      const nextHeader = mergeSetCookies(currentHeader, setCookies)
      if (nextHeader !== currentHeader) {
        const before = currentHeader
        currentHeader = nextHeader
        currentCsrf = extractCsrfToken(parseCookieHeader(nextHeader), new URL(base).hostname) || currentCsrf
        try { onCookieRotate?.({ cookieHeader: before, nextHeader, csrftoken: currentCsrf }) } catch {}
      }
    }
    return result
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
    // 删除语义：Max-Age 优先于 Expires（RFC 6265）；Max-Age<=0 或仅 Expires 已过期 → 移除该 cookie。
    let maxAge = null
    let expiresAt = null
    for (const attr of parts.slice(1)) {
      const rawAttr = attr.trim()
      const eqAttr = rawAttr.indexOf("=")
      if (eqAttr <= 0) continue
      const a = rawAttr.slice(0, eqAttr).trim().toLowerCase()
      const val = rawAttr.slice(eqAttr + 1).trim()
      if (a === "max-age") {
        const n = Number(val.replace(/^"|"$/g, ""))
        if (Number.isFinite(n)) maxAge = n
      } else if (a === "expires") {
        const t = Date.parse(val.replace(/^"|"$/g, ""))
        if (Number.isFinite(t)) expiresAt = t
      }
    }
    const deleting = maxAge !== null ? maxAge <= 0 : (expiresAt !== null && expiresAt <= Date.now())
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
  let csrf = csrftoken ?? ""
  let lastError = null
  for (let attempt = 0; attempt < 2; attempt++) {
    let res
    const ctl = new AbortController()
    let timedOut = false
    let timer
    const deadline = CONSOLE_TIMEOUT_MS > 0 ? new Promise((_r, rej) => {
      timer = setTimeout(() => {
        timedOut = true
        try { ctl.abort() } catch {}
        rej(Object.assign(new Error("user/info deadline"), { name: "TimeoutError" }))
      }, CONSOLE_TIMEOUT_MS)
    }) : null
    try {
      const p = fetchImpl(`${base}/api/dumate/user/info`, {
        method: "GET",
        headers: consoleHeaders({ cookieHeader: header, csrftoken: csrf, deviceId, channel, base }),
        redirect: "manual",
        signal: ctl.signal,
      })
      res = deadline ? await Promise.race([p, deadline]) : await p
    } catch (e) {
      clearTimeout(timer)
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        throw apiError(`user/info 请求超时（${CONSOLE_TIMEOUT_MS}ms）`, {
          status: 504, code: "upstream_timeout", signIn: "kept", network: true,
        })
      }
      throw apiError(`user/info 网络错误：${e?.message ?? e}`, {
        status: 0, code: "upstream_unavailable", signIn: "kept", network: true,
      })
    }
    clearTimeout(timer)
    if (timedOut) {
      cancelBody(res)
      throw apiError(`user/info 请求超时（${CONSOLE_TIMEOUT_MS}ms）`, {
        status: 504, code: "upstream_timeout", signIn: "kept", network: true,
      })
    }
    if (res.status >= 300 && res.status < 400) {
      const setCookies = setCookiesOf(res)
      if (attempt === 0 && setCookies.length) {
        header = mergeSetCookies(header, setCookies)
        // P0-8：302 那一跳轮换 csrf 时，第二次请求必须带新 csrf，不能等函数返回才更新。
        csrf = extractCsrfToken(parseCookieHeader(header), new URL(base).hostname) || csrf
        continue
      }
      cancelBody(res)
      throw apiError("user/info 重定向到登录页（会话失效）", {
        status: res.status, code: "session_expired", signIn: "expired",
      })
    }
    try {
      const { result, setCookies } = await readConsoleResponseWithMeta(res, `${base}/api/dumate/user/info`)
      // P0-7：200 成功响应也吸收轮换的 Set-Cookie（与 302 同口径）。
      if (setCookies.length) header = mergeSetCookies(header, setCookies)
      const uid = String(result?.bceAccountId ?? "")
      // 302 合并 Set-Cookie 后 bce-user-info 可能已轮换：必须从合并后的头重取，
      // 否则把旧 csrf（或 uid 兜底）写进凭据，后续签到/任务/抽奖 POST 全按错 csrf 被拒。
      const rotated = extractCsrfToken(parseCookieHeader(header), new URL(base).hostname) || csrf
      return {
        result: result ?? {},
        cookieHeader: header,
        csrftoken: rotated || uid,
      }
    } catch (e) {
      lastError = e
      throw e
    }
  }
  throw lastError ?? apiError("user/info 校验失败", { status: 0, code: "upstream_error", signIn: "kept" })
}
