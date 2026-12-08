// src/chat.mjs —— 网关聊天 fetch：端点白名单 / 头 / 体改写 / 流式直通
//
// 铁律：fetch 里绝不读流，Response 原样交回（magpie 自己做背压分帧）。
// 协议：POST https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions
//   Authorization: Bearer <tokenManager 换取的 token>；UA = CHAT_UA（抓包原样）。
// 网关 401 → 清 token 缓存换新 token 重试一次；仍 401 → signIn expired。
// 体改写：max_tokens 默认钳 32768（调用方更小值保留）；stream 确保 include_usage；
//   纯工具 assistant 轮 content:null；远程 http(s) 图片本机下载转 data URI。

import { randomUUID, randomBytes } from "node:crypto"
import {
  GATEWAY_BASE,
  CHAT_UA,
  DUMATE_UA,
  DEFAULT_MAX_TOKENS,
} from "./context.mjs"
import { CODES, errorResponse, withSignIn } from "./http.mjs"
import { slimChatBody } from "./body-slim.mjs"
import { fixChatBody } from "./schema-fix.mjs"

const CHAT_URL = new URL(`${GATEWAY_BASE}/chat/completions`)
const IMAGE_INLINE_LIMIT = 10 * 1024 * 1024
const IMAGE_FETCH_TIMEOUT_MS = 15_000

// ── 账号级节流（2026-12-08 加）────────────────────────────────────────────
// 实测：DuMate 体验版对账号是 user_rate_limit_exceeded（HTTP 429），
// 2 分钟内 25 次请求就把账号打进冷却，2 小时后仍 429。
// 这里按「账号」串行化 + 强制最小发起间隔，绝不并发、绝不批量。
// 覆盖：MAGPIE_DUMATE_MIN_INTERVAL_MS（毫秒，0 = 关掉节流，默认 30000）
const MIN_INTERVAL_MS = (() => {
  const raw = process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS
  if (raw === undefined || raw === "") return 30_000
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : 30_000
})()

/** account -> { tail: Promise, lastStart: number } */
const gates = new Map()

function gateFor(key) {
  let g = gates.get(key)
  if (!g) {
    g = { tail: Promise.resolve(), lastStart: 0 }
    gates.set(key, g)
  }
  return g
}

/**
 * 同一账号的请求串行执行，且相邻两次「发起」至少间隔 MIN_INTERVAL_MS。
 * 失败的请求也占一个间隔（限流是按请求数算的，不是按成功数）。
 */
function throughGate(key, fn) {
  const g = gateFor(key)
  const run = g.tail.then(async () => {
    const wait = g.lastStart > 0 ? MIN_INTERVAL_MS - (Date.now() - g.lastStart) : 0
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    g.lastStart = Date.now()
    try {
      return await fn()
    } finally {
      // lastStart 已在发起前写好，这里不再动
    }
  })
  g.tail = run.then(() => {}, () => {})
  return run
}

/** 测试/排错用：读当前节流状态。 */
export function _throttleState() {
  return { minIntervalMs: MIN_INTERVAL_MS, keys: [...gates.keys()] }
}
const CHAT_LOGIN_BROKEN = /登录凭证已过期|请重新登录|not\s+logged\s+in|未登录|会话已?失效|session\s+(?:expired|invalid)/i

const OWNED_HEADERS = [
  "authorization", "x-api-key", "x-goog-api-key", "host",
  "content-length", "content-encoding", "user-agent", "cookie",
]

export async function inlineRemoteImage(url, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url, {
      headers: { "User-Agent": DUMATE_UA },
      redirect: "follow",
      signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
    })
    if (!res.ok) return null
    const mime = String(res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()
    if (!mime.startsWith("image/")) return null
    const declared = Number(res.headers.get("content-length") ?? 0)
    if (declared > IMAGE_INLINE_LIMIT) return null
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length || buf.length > IMAGE_INLINE_LIMIT) return null
    return `data:${mime};base64,${buf.toString("base64")}`
  } catch {
    return null
  }
}

/** 聊天体改写（纯函数 + 可选图片下载）。 */
export async function rewriteChatBody(bodyText, { getOutputLimit, fetchImpl = fetch } = {}) {
  if (typeof bodyText !== "string" || !bodyText) return { text: bodyText, changed: false }
  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return { text: bodyText, changed: false }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { text: bodyText, changed: false }
  let changed = false

  // ① max_tokens：默认钳 32768，不超模型 output 上限；调用方更小值保留
  const modelCap = Number(getOutputLimit?.(body.model))
  const cap = Number.isSafeInteger(modelCap) && modelCap > 0
    ? Math.min(DEFAULT_MAX_TOKENS, modelCap)
    : DEFAULT_MAX_TOKENS
  const hasMax = Number.isFinite(body.max_tokens)
  const hasMaxCompletion = Number.isFinite(body.max_completion_tokens)
  if (hasMax && body.max_tokens > cap) { body.max_tokens = cap; changed = true }
  if (hasMaxCompletion && body.max_completion_tokens > cap) { body.max_completion_tokens = cap; changed = true }
  if (!hasMax && !hasMaxCompletion) { body.max_tokens = cap; changed = true }

  // ② 流式必须带 include_usage
  if (body.stream === true && body.stream_options?.include_usage !== true) {
    body.stream_options = { ...(body.stream_options ?? {}), include_usage: true }
    changed = true
  }

  // ③ 纯工具 assistant 轮 content:null；④ 收集远程图片
  const imageParts = []
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (m?.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0 && m.content === "") {
        m.content = null
        changed = true
      }
      if (!Array.isArray(m?.content)) continue
      for (const part of m.content) {
        const u = part?.type === "image_url" ? part?.image_url?.url : null
        if (typeof u === "string" && /^https?:\/\//i.test(u)) imageParts.push(part)
      }
    }
  }
  if (imageParts.length) {
    const results = await Promise.all(
      imageParts.map(async (part) => {
        const dataUri = await inlineRemoteImage(part.image_url.url, fetchImpl)
        if (dataUri) { part.image_url.url = dataUri; return true }
        return false
      }),
    )
    if (results.some(Boolean)) changed = true
  }

  return { text: changed ? JSON.stringify(body) : bodyText, changed }
}

/** 403 里明确登录失效文案才补 signIn expired（模型级 403 不杀账号）。 */
async function mark403LoginBroken(res) {
  if (res.status !== 403) return res
  let text = ""
  try { text = await res.clone().text() } catch { return res }
  if (!CHAT_LOGIN_BROKEN.test(text)) return res
  return withSignIn(res, "expired")
}

export function createChatFetch({ tokenManager, deviceId, accountId, getCreds, fetchImpl = fetch, getOutputLimit, deviceIdFor, slimBody = false } = {}) {
  return async function chatFetch(input, init = {}) {
    const req = input instanceof Request ? input : null
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : req?.url ?? ""

    let url
    try {
      url = new URL(urlStr)
    } catch {
      return errorResponse("DuMate：非法请求 URL", 400, CODES.invalidRequest)
    }
    if (url.origin !== CHAT_URL.origin || url.pathname !== CHAT_URL.pathname || url.username || url.password) {
      return errorResponse("DuMate only accepts its official chat endpoint", 400, CODES.invalidRequest)
    }

    // 凭据（每次现读）
    let c
    try {
      c = await getCreds()
    } catch (e) {
      return errorResponse(`DuMate 读取登录态失败：${e?.message ?? e}`, 502, CODES.internalError, { signIn: "kept" })
    }
    if (!c?.cookieHeader) {
      return errorResponse("DuMate 未登录", 401, CODES.signInRequired, { signIn: "expired" })
    }
    const account = String(accountId || c.bceAccountId || "")
    let device = deviceId
    if (deviceIdFor) {
      try { device = (await deviceIdFor(c)) || "" } catch { device = "" }
    }

    let body = init?.body
    if (body === undefined && req) body = await req.text()
    let finalBody = body
    let bodyChanged = false
    let droppedTools = []
    if (typeof body === "string") {
      const rewritten = await rewriteChatBody(body, { getOutputLimit, fetchImpl })
      finalBody = rewritten.text
      bodyChanged = rewritten.changed
      // 无损瘦身（可选）：只折叠可证明重复的消息字节，不丢信息。
      // DuMate 按 token 计费且网关无会话记忆 —— 长会话每轮重发全部历史，
      // 这里最多省掉「同一份内容发了多遍」的重复部分。
      if (slimBody) {
        const slimmed = slimChatBody(finalBody)
        if (slimmed !== null) {
          finalBody = slimmed
          bodyChanged = true
        }
      }
      // 修会让 DuMate 网关 400 的形状：tools[].function.parameters.type 必须是 "object"、
      // tool_calls[].function.arguments 必须是字符串、空 tools 数组要删掉。
      const fixed = fixChatBody(finalBody)
      if (fixed.changed) {
        finalBody = fixed.text
        bodyChanged = true
      }
      if (fixed.dropped.length) {
        droppedTools = fixed.dropped
      }
    }

    let bearer
    try {
      bearer = await tokenManager.getBearer(c)
    } catch (e) {
      const msg = String(e?.message ?? e)
      if (e?.signIn === "expired") {
        return errorResponse(`DuMate 登录已失效：${msg}`, 401, CODES.sessionExpired, { signIn: "expired" })
      }
      return errorResponse(`DuMate 换取网关 token 失败：${msg}`, 502, CODES.upstreamError, { signIn: "kept" })
    }

    const headers = new Headers(init?.headers ?? req?.headers ?? {})
    for (const k of OWNED_HEADERS) headers.delete(k)
    if (bodyChanged) {
      headers.delete("content-length")
      headers.delete("content-encoding")
    }
    headers.set("Authorization", `Bearer ${bearer}`)
    headers.set("User-Agent", CHAT_UA)
    if (!headers.has("content-type")) headers.set("Content-Type", "application/json")
    if (account) {
      headers.set("X-Dumate-Account-Id", account)
      headers.set("X-Appbuilder-Dumate-Account-Id", account)
    }
    if (device) headers.set("X-Dumate-Device-Id", device)
    headers.set("X-Dumate-Prd-Source", "personal")
    const requestId = randomUUID()
    headers.set("X-Dumate-Request-Id", requestId)
    const sessionId = headers.get("x-dumate-session-id") ?? ""
    const baggage = [`dumate.request_id=${requestId}`]
    if (sessionId) baggage.push(`dumate.session_id=${sessionId}`)
    if (account) baggage.push(`dumate.uid=${account}`)
    headers.set("Baggage", baggage.join(","))
    headers.set("Traceparent", `00-${randomBytes(16).toString("hex")}-${randomBytes(8).toString("hex")}-01`)

    if (droppedTools.length) {
      // 无法修的 tool 已丢弃，否则整条请求会被网关 400 掉
      try {
        console.warn(`[dumate] 丢弃无法修正的 tool 定义：${droppedTools.join(", ")}`)
      } catch {}
    }

    const throttleKey = account || c.uid || "dumate"
    const forward = (authBearer) => {
      headers.set("Authorization", `Bearer ${authBearer}`)
      // 同一账号串行 + 最小发起间隔（默认 30s）：绝不并发、绝不批量探测
      return throughGate(throttleKey, () =>
        fetchImpl(url.toString(), {
          method: init?.method ?? req?.method ?? "POST",
          headers,
          body: finalBody,
          signal: init?.signal ?? req?.signal,
          redirect: "error",
        }),
      )
    }

    let res
    try {
      res = await forward(bearer)
    } catch (e) {
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        return errorResponse(`DuMate 网关等待超时：${e?.message ?? e}`, 504, CODES.upstreamTimeout, { signIn: "kept" })
      }
      return errorResponse(`DuMate 网关网络错误：${e?.message ?? e}`, 503, CODES.upstreamUnavailable, { signIn: "kept" })
    }

    // 网关 401：清缓存 + 换新 token 重试一次
    if (res.status === 401) {
      tokenManager.invalidate(c)
      try {
        const fresh = await tokenManager.getBearer(c)
        const retried = await forward(fresh)
        if (retried.status === 401) return withSignIn(retried, "expired")
        return retried.status === 403 ? mark403LoginBroken(retried) : retried
      } catch {
        return withSignIn(res, "expired")
      }
    }
    if (res.status === 403) return mark403LoginBroken(res)
    return res
  }
}
