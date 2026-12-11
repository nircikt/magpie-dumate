// src/draw.mjs —— 每日抽奖（growth-plan draw）
// GET  /api/dumate/activity/growth-plan/draw/status?source=pc → {remaining_draws, prizes, my_prizes}
// POST /api/dumate/activity/growth-plan/draw  body {x-bce-request-id, source:"pc"}
//   draw 必须带 X-Bce-Request-Id 头（consoleApi 带不了自定义头，自组请求）。
// 只抽免费次数（服务端 remaining_draws 为准），本地再设每日闸（最多 MAX_DRAWS 次），
// 失败不抛（best-effort）。非积分奖品（实物/月卡）只报告，不自动 claim（需要联系方式）。

import { randomUUID } from "node:crypto"
import { CONSOLE_BASE } from "./context.mjs"
import { consoleHeaders } from "./console-api.mjs"

const DRAW_STATUS = "/api/dumate/activity/growth-plan/draw/status"
const DRAW_PATH = "/api/dumate/activity/growth-plan/draw"
export const MAX_DRAWS_PER_DAY = 10
const TIMEOUT_MS = 8_000

const PRIZE_KEYWORD_RE = /月卡|会员|MacBook|AirPods|实物/i

/** 上游「没报剩余次数」与「报了 0」必须分开：null/undefined/布尔/对象/空白串一律 null。
 *  Number(null)===0 会被当成「抽完了」，当天还有免费次数却提前停抽（与 usage.strictNum 同口径）。 */
function strictCount(value) {
  if (value === null || value === undefined) return null
  if (typeof value === "boolean" || typeof value === "object") return null
  if (typeof value === "string" && !value.trim()) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

export function isNonPointsPrize(result) {
  // 默认参数只挡 undefined；上游成功信封 result:null 会走 here，解构 null 直接抛，
  // 把一次已抽成功的抽奖误报成失败并中断循环。
  const { prize_type, prize_name } = result ?? {}
  const type = String(prize_type ?? "").trim().toUpperCase()
  if (type && type !== "POINTS") return true
  return PRIZE_KEYWORD_RE.test(String(prize_name ?? ""))
}

/** 奖品 → 一行可读文案（非积分奖品标注需客户端领取）。 */
export function prizeNoteOf(result) {
  const name = String(result?.prize_name ?? "").trim()
  if (isNonPointsPrize(result)) {
    // 与 isNonPointsPrize 同口径大小写不敏感：上游 prize_type 大小写不一致，
    // 严格 === "PHYSICAL" 会把实物奖品误标成会员权益，丢掉填联系方式的关键提示。
    return String(result?.prize_type ?? "").trim().toUpperCase() === "PHYSICAL"
      ? `抽中${name || "实物奖品"}（实物，需在 DuMate 客户端填联系方式领取）`
      : `抽中${name || "会员权益"}（会员权益，需在 DuMate 客户端领取）`
  }
  if (name) return `抽中${name}`
  return ""
}

/** draw 专用 POST（console 标准头 + X-Bce-Request-Id；头集合与 console-api 同源防漂移）。 */
export async function consolePostRaw(fetchImpl, creds, deviceId, path, body, extraHeaders = {}) {
  const headers = {
    ...consoleHeaders({ cookieHeader: String(creds.cookieHeader ?? ""), csrftoken: creds.csrftoken, deviceId }),
    ...extraHeaders,
  }
  const res = await fetchImpl(CONSOLE_BASE + path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (res.status >= 300 && res.status < 400) {
    const e = new Error(`上游重定向 ${res.status}（会话可能已失效）`)
    e.status = res.status
    e.code = "session_expired"
    e.signIn = "expired"
    throw e
  }
  let text
  try {
    text = await res.text()
  } catch (e) {
    // 正文读取失败也要带分类，否则 drawLoop 只拿到裸 Error，signIn 语义丢失。
    const err = new Error(`上游正文读取失败：${e?.message ?? e}`)
    err.status = 504
    err.code = e?.name === "TimeoutError" || e?.name === "AbortError" ? "upstream_timeout" : "upstream_unavailable"
    err.signIn = "kept"
    throw err
  }
  let j = null
  try { j = JSON.parse(text) } catch {}
  if (!j || typeof j !== "object") {
    const e = new Error(`上游返回非 JSON（HTTP ${res.status}）`)
    e.status = res.status
    e.code = res.status === 401 ? "session_expired" : "upstream_error"
    e.signIn = e.code === "session_expired" ? "expired" : "kept"
    throw e
  }
  // 与 console-api 同一套成功码归一：0/200/"0"/success:true/无可用 code 有 result。
  // 但 Number(null)/Number("")/Number(false)/Number([]) 全是 0 —— 直接 Number(j.code)
  // 会把 {code:null,message:"系统繁忙"} 当成功，drawLoop 把被拒的抽奖计成已抽（假抽奖）。
  const rawCode = j.code
  const codePresent = typeof rawCode === "number"
    ? Number.isFinite(rawCode)
    : typeof rawCode === "string" && rawCode.trim() !== "" && Number.isFinite(Number(rawCode))
  const c = codePresent ? Number(rawCode) : NaN
  const okCode = c === 0 || c === 200 || j.success === true || (!codePresent && j.result !== undefined)
  if (okCode && j.success !== false) return j.result
  const e = new Error(String(j.message || `上游业务错误 code ${j.code}`))
  e.status = res.status >= 400 ? res.status : 502
  // HTTP 401 一律会话失效；其余按文案判定（403 多为 WAF 瞬态，不杀账号）。
  e.code = res.status === 401 || /登录凭证已过期|请重新登录|not\s+logged\s+in/i.test(e.message) ? "session_expired" : "upstream_error"
  e.signIn = e.code === "session_expired" ? "expired" : "kept"
  throw e
}

/**
 * 抽奖循环：status.remaining_draws > 0 就抽，抽到 0 / 每日闸 / 出错为止。
 * @returns {{draws:number, notes:string[], error?:string}}
 */
export async function drawLoop({ api, fetchImpl = fetch, creds, deviceId, maxDraws = MAX_DRAWS_PER_DAY }) {
  const notes = []
  let draws = 0
  try {
    const st = await api.get(DRAW_STATUS, { source: "pc" })
    let remaining = strictCount(st?.remaining_draws) ?? 0
    while (remaining > 0 && draws < maxDraws) {
      const reqId = randomUUID()
      const result = await consolePostRaw(
        fetchImpl,
        creds,
        deviceId,
        DRAW_PATH,
        { "x-bce-request-id": reqId, source: "pc" },
        { "X-Bce-Request-Id": reqId },
      )
      draws += 1
      const note = prizeNoteOf(result)
      if (note) notes.push(note)
      const next = strictCount(result?.remaining_draws)
      remaining = next ?? remaining - 1
    }
    if (draws === 0) notes.push("今日无免费抽奖次数")
    return { draws, notes }
  } catch (e) {
    // 保留 status/code：调用方要区分永久失败与抖动，不能靠消息文案猜。
    return { draws, notes, error: e?.message ?? String(e), errorStatus: e?.status, errorCode: e?.code }
  }
}
