// src/draw.mjs —— 每日抽奖（growth-plan draw）
// GET  /api/dumate/activity/growth-plan/draw/status?source=pc → {remaining_draws, prizes, my_prizes}
// POST /api/dumate/activity/growth-plan/draw  body {x-bce-request-id, source:"pc"}
//   draw 必须带 X-Bce-Request-Id 头（consoleApi 带不了自定义头，自组请求）。
// 只抽免费次数（服务端 remaining_draws 为准），本地再设每日闸（最多 MAX_DRAWS 次），
// 失败不抛（best-effort）。非积分奖品（实物/月卡）只报告，不自动 claim（需要联系方式）。

import { randomUUID } from "node:crypto"
import { CONSOLE_BASE, CHANNEL, DUMATE_UA } from "./context.mjs"

const DRAW_STATUS = "/api/dumate/activity/growth-plan/draw/status"
const DRAW_PATH = "/api/dumate/activity/growth-plan/draw"
export const MAX_DRAWS_PER_DAY = 10
const TIMEOUT_MS = 8_000

const PRIZE_KEYWORD_RE = /月卡|会员|MacBook|AirPods|实物/i

export function isNonPointsPrize({ prize_type, prize_name } = {}) {
  const type = String(prize_type ?? "").trim()
  if (type && type !== "POINTS") return true
  return PRIZE_KEYWORD_RE.test(String(prize_name ?? ""))
}

/** 奖品 → 一行可读文案（非积分奖品标注需客户端领取）。 */
export function prizeNoteOf(result) {
  const name = String(result?.prize_name ?? "").trim()
  if (isNonPointsPrize(result)) {
    return String(result?.prize_type ?? "") === "PHYSICAL"
      ? `抽中${name || "实物奖品"}（实物，需在 DuMate 客户端填联系方式领取）`
      : `抽中${name || "会员权益"}（会员权益，需在 DuMate 客户端领取）`
  }
  if (name) return `抽中${name}`
  return ""
}

/** draw 专用 POST（自组 console 头 + X-Bce-Request-Id）。 */
export async function consolePostRaw(fetchImpl, creds, deviceId, path, body, extraHeaders = {}) {
  const headers = {
    "Cookie": String(creds.cookieHeader ?? ""),
    "User-Agent": DUMATE_UA,
    "Accept": "application/json",
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest",
    "Origin": CONSOLE_BASE,
    "Referer": `${CONSOLE_BASE}/`,
    "X-Dumate-Client-Type": "desktop",
    "dumate-version": "1.0.100",
    ...(deviceId ? { "X-Dumate-Device-Id": String(deviceId) } : {}),
    ...(creds.csrftoken ? { csrftoken: String(creds.csrftoken) } : {}),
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
  const text = await res.text()
  let j = null
  try { j = JSON.parse(text) } catch {}
  if (!j || typeof j !== "object") {
    const e = new Error(`上游返回非 JSON（HTTP ${res.status}）`)
    e.status = res.status
    e.code = res.status === 401 || res.status === 403 ? "session_expired" : "upstream_error"
    e.signIn = e.code === "session_expired" ? "expired" : "kept"
    throw e
  }
  if (j.code === 0 && j.success !== false) return j.result
  const e = new Error(String(j.message || `上游业务错误 code ${j.code}`))
  e.status = res.status >= 400 ? res.status : 502
  e.code = /登录凭证已过期|请重新登录|not\s+logged\s+in/i.test(e.message) ? "session_expired" : "upstream_error"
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
    let remaining = Number(st?.remaining_draws ?? 0)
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
      const next = Number(result?.remaining_draws)
      remaining = Number.isFinite(next) ? next : remaining - 1
    }
    if (draws === 0) notes.push("今日无免费抽奖次数")
    return { draws, notes }
  } catch (e) {
    return { draws, notes, error: e?.message ?? String(e) }
  }
}
