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

// ── 账号级节流（2026-12-08 加，0.3.2 重做）─────────────────────────────────
// 实测：DuMate 体验版对账号是 user_rate_limit_exceeded（HTTP 429）。
// 0.3.1 的固定 30s 间隔有两个 bug：
//   ① magpie 的「网关对话」与「GUI 模型测试」各加载一份插件模块，模块级 Map
//      不共享 → 两条路各自串行、彼此并发 → 上游看到并发 bursts → 429。
//   ② GUI 测试超时 60s，固定 30s 排队让第 3 个以后必超（no answer in 1m0s）；
//      且客户端超时断开后排队请求仍照发上游（僵尸请求）继续烧限流额度。
// 0.3.2：闸门挂 globalThis 全进程共享；间隔自适应（基础 5s 串行，遇 429 跳
// ≥30s 指数退避，连续 3 次成功回落）；等待响应 AbortSignal，取消即不发上游。
// 覆盖：MAGPIE_DUMATE_MIN_INTERVAL_MS（基础间隔 ms，0 = 只串行不间隔，默认 5000）
//       MAGPIE_DUMATE_BACKOFF_BASE_MS（429 后退避下限 ms，默认 30000）
const envNum = (name, dflt) => {
  const raw = process.env[name]
  if (raw === undefined || raw === "") return dflt
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : dflt
}
const BASE_INTERVAL_MS = envNum("MAGPIE_DUMATE_MIN_INTERVAL_MS", 10_000)
const BACKOFF_FLOOR_MS = envNum("MAGPIE_DUMATE_BACKOFF_BASE_MS", 30_000)
const BACKOFF_CAP_MS = 300_000
// 上游「首字节」超时：DuMate 被限流时会把连接挂住 60–90 秒才回，
// 串行队列会被一个挂住的请求整条堵死（后面的模型全部排队超时）。
// 45 秒拿不到响应头就断开，让队列继续前进；默认 45s，0 = 不限。
const UPSTREAM_TIMEOUT_MS = envNum("MAGPIE_DUMATE_UPSTREAM_TIMEOUT_MS", 45_000)
// 正文（SSE body）空闲超时：2026-12-08 实测 DuMate 被限流时先回 200 SSE 头
// （4.58s 就到，header 超时根本触发不了），随后只发 `: keepalive` 心跳，正文
// 永远不吐 → 客户端挂死到 70–90s。这里在 body 流上做空闲检测：超过 BODY_IDLE_MS
// 没有任何真实 data 事件就注入一条报错 SSE 并关闭流，客户端立即拿到结果、队列前进。
const BODY_IDLE_MS = envNum("MAGPIE_DUMATE_BODY_IDLE_MS", 45_000)

/** 包装 Response.body：SSE 长时间只有 keepalive、无真实 data 时断开。 */
function withBodyIdleTimeout(res, idleMs) {
  if (!(idleMs > 0) || !res?.body?.getReader) return res
  // 错误响应（429/403/5xx）不套空闲等待：其 body 是短 JSON、应立即结束。
  // 只有 2xx 的 SSE 流才需要 keepalive 空闲检测。
  if (res.status < 200 || res.status >= 300) return res
  const reader = res.body.getReader()
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  const stream = new ReadableStream({
    async start(controller) {
      let timer = null
      let done = false
      // 计时从 start 起算：只有「真实 data」到达才重置。纯 keepalive 注释帧
      // 不续期，否则 DuMate 限流时每 30ms 一个心跳会让超时永远不触发。
      const arm = () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          if (done) return
          done = true
          try {
            controller.enqueue(enc.encode(
              `data: ${JSON.stringify({ error: { message: `DuMate 上游 ${Math.round(idleMs / 1000)} 秒无正文响应（多为账号限流挂起），已断开`, type: "upstream_timeout" } })}\n\n`
            ))
            controller.close()
          } catch {}
          try { reader.cancel() } catch {}
        }, idleMs)
      }
      arm()
      try {
        while (!done) {
          const { done: eof, value } = await reader.read()
          if (eof) break
          // 真实内容 = 出现 "data:" 行（SSE）；纯 keepalive/空白不续期超时。
          const text = dec.decode(value, { stream: true })
          if (/(^|\n)data:/.test(text)) arm()
          if (!done) controller.enqueue(value)
        }
      } catch {
        // 客户端断开或上游异常：收尾即可
      }
      if (timer) clearTimeout(timer)
      if (!done) { try { controller.close() } catch {} }
    },
    cancel(reason) {
      try { reader.cancel(reason) } catch {}
    },
  })
  return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers })
}

// 全进程共享：同一 magpie 进程里无论加载几份插件模块，都排同一队。
const gates = (globalThis.__magpieDumateGates ??= new Map())

function gateFor(key) {
  let g = gates.get(key)
  if (!g) {
    g = { tail: Promise.resolve(), lastStart: 0, interval: BASE_INTERVAL_MS, okStreak: 0 }
    gates.set(key, g)
  }
  return g
}

function abortError() {
  return Object.assign(new Error("DuMate 请求已取消（客户端断开）"), { name: "AbortError" })
}

/** 可被 AbortSignal 打断的等待；取消时立刻 reject，不再占用上游发起。 */
function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const t = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(abortError())
    }
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

function retryAfterMs(res) {
  const h = res?.headers?.get?.("retry-after")
  if (!h) return 0
  const sec = Number(h)
  if (Number.isFinite(sec) && sec >= 0) return sec * 1000
  const at = Date.parse(h)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0
}

/**
 * 同一账号串行 + 自适应最小发起间隔；失败/429 也占一个间隔。
 * 客户端取消（signal abort）时立即退出，绝不把已取消的请求发上游。
 */
function throughGate(key, fn, signal) {
  const g = gateFor(key)
  const run = g.tail.then(async () => {
    const wait = g.lastStart > 0 ? g.interval - (Date.now() - g.lastStart) : 0
    if (wait > 0) await abortableSleep(wait, signal)
    if (signal?.aborted) throw abortError()
    g.lastStart = Date.now()
    const res = await fn()
    if (res?.status === 429) {
      g.interval = Math.min(BACKOFF_CAP_MS, Math.max(BACKOFF_FLOOR_MS, retryAfterMs(res), g.interval * 2))
      g.okStreak = 0
    } else if (res && res.status < 500) {
      g.okStreak += 1
      if (g.okStreak >= 3 && g.interval > BASE_INTERVAL_MS) {
        g.interval = Math.max(BASE_INTERVAL_MS, Math.floor(g.interval / 2))
        g.okStreak = 0
      }
    }
    return res
  })
  g.tail = run.then(() => {}, () => {})
  return run
}

/** 测试/排错用：读当前节流状态。 */
export function _throttleState() {
  return {
    baseIntervalMs: BASE_INTERVAL_MS,
    backoffFloorMs: BACKOFF_FLOOR_MS,
    keys: [...gates.keys()],
    perKey: Object.fromEntries([...gates.entries()].map(([k, g]) => [k, { interval: g.interval, lastStart: g.lastStart }])),
  }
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
    const requestSignal = init?.signal ?? req?.signal
    const forward = (authBearer) => {
      headers.set("Authorization", `Bearer ${authBearer}`)
      const send = async () => {
        // 首字节超时（双保险）：
        // 1) AbortController —— 宿主 fetchImpl 若支持 signal 就真正断开 socket；
        // 2) Promise.race —— 实测 magpie 宿主的 fetchImpl 会吞掉 signal（2026-12-08
        //    实测 99988ms 未被 45s 定时器切断），race 不依赖 fetch 实现，45 秒必返回，
        //    队列必前进；未决的上游请求变成僵尸自然结束（失败不扣费）。
        const ctl = new AbortController()
        const onAbort = () => ctl.abort(requestSignal?.reason)
        requestSignal?.addEventListener?.("abort", onAbort, { once: true })
        const p = fetchImpl(url.toString(), {
          method: init?.method ?? req?.method ?? "POST",
          headers,
          body: finalBody,
          signal: ctl.signal,
          redirect: "error",
        })
        if (!(UPSTREAM_TIMEOUT_MS > 0)) return p
        let timer
        const timeoutPromise = new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("upstream timeout")), UPSTREAM_TIMEOUT_MS)
        })
        // header 一到就清 header 定时器；随后用 body 空闲超时兜住「200 头 + keepalive 无正文」的挂死。
        const guarded = p.then((r) => withBodyIdleTimeout(r, BODY_IDLE_MS)).finally(() => clearTimeout(timer))
        guarded.catch(() => {}) // 超时已返回后僵尸请求才失败时，不当 unhandledRejection
        return Promise.race([guarded, timeoutPromise])
      }
      // 同一账号全进程串行 + 自适应发起间隔（基础默认 10s，429 后退避）。
      return throughGate(throttleKey, send, requestSignal)
    }

    let res
    try {
      res = await forward(bearer)
    } catch (e) {
      const msg = String(e?.message ?? e)
      if (/upstream timeout/.test(msg)) {
        return errorResponse(
          `DuMate 上游 ${Math.round(UPSTREAM_TIMEOUT_MS / 1000)} 秒未响应（多为账号被限流挂住），已断开让队列继续`,
          504,
          CODES.upstreamTimeout,
          { signIn: "kept" },
        )
      }
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        return errorResponse(`DuMate 网关等待超时：${msg}`, 504, CODES.upstreamTimeout, { signIn: "kept" })
      }
      return errorResponse(`DuMate 网关网络错误：${msg}`, 503, CODES.upstreamUnavailable, { signIn: "kept" })
    }

    // 网关 429：magpie 对判为 fail=rate 的 429 会指数退避自动重试
    // （again=1000/2000/4000），DuMate 体验版重试只会再次撞限流、并把第二次连接
    // 挂到 48s → 客户端挂死到超时（实测 2026-12-08）。
    // magpie 源码 internal/gateway/routing.go failure()：429 若 creditWords 且
    // brokeWords 都匹配则判 failCredit（不重试），否则兜底 failRate（重试）。
    // brokeWords 含「余额不足」；creditWords 含「余额」。DuMate 体验版积分已用
    // 97%+ 触发 user_rate_limit_exceeded，用「账号额度/余额不足」如实描述了不可
    // 在当前窗口内重试的状态，命中最贴近的两个正则 → 网关立即透传、不挂死。
    if (res.status === 429) {
      let detail = ""
      try {
        const j = await res.clone().json()
        detail = String(j?.error?.message ?? j?.message ?? "").slice(0, 120)
      } catch {}
      return errorResponse(
        `百度搭子 DuMate: 账号额度/余额不足，已被限流（user_rate_limit_exceeded）${detail ? `：${detail}` : "，请稍后再试"}`,
        429,
        CODES.rateLimited,
        { signIn: "kept" },
      )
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
    // 网关 403：登录失效文案原样上报；否则视为上游 WAF 瞬态拦截
    // （实测 2026-12-08 gpt-6-astra 偶发 0.6s 内 "site owner has blocked access"），
    // 等 3 秒重试一次。
    if (res.status === 403) {
      const marked = await mark403LoginBroken(res)
      if (marked.headers.get("x-magpie-sign-in") === "expired") return marked
      await new Promise((r) => setTimeout(r, 3_000))
      try {
        const retried = await forward(bearer)
        return retried.status === 403 ? mark403LoginBroken(retried) : retried
      } catch {
        return marked
      }
    }
    return res
  }
}
