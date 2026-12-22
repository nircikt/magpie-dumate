// src/checkin.mjs —— 每日流水线：新号福利 → 签到 → 任务 → 抽奖
// 每一步 best-effort：前一步失败不阻塞后一步；最终汇总成一行 message。
// 开关：auto_tasks（任务，默认开）、auto_draw（抽奖，默认开）；新号福利恒开（纯正向）。
// 签到积分数取服务端计数器增量；抽奖只抽免费次数。
//
// P1-9：status===429 / code==="rate_limited" 立即收口，上报 failed + retryAfter，
//       不再继续任务/抽奖/查询；P1-10：失败文案带 notes 具体原因与 errorStatus/errorCode；
// P2-15：claimedToday 严格布尔归一，接受 1/"true"/"1"，拒绝 null/[]/""。

import { drawLoop as defaultDrawLoop } from "./draw.mjs"
import { runDailyTasks as defaultRunDailyTasks } from "./tasks.mjs"
import { claimNewUserBenefit as defaultClaimNewUserBenefit } from "./newuser.mjs"
import { isPermanentFailure } from "./console-api.mjs"
import { num } from "./num-util.mjs"

const INFO_PATH = "/api/dumate/points/loginBonusInfo"
const BONUS_PATH = "/api/dumate/points/loginBonus"

function strictTrue(value) {
  if (value === true || value === 1) return true
  if (typeof value === "string") {
    const s = value.trim().toLowerCase()
    return s === "true" || s === "1"
  }
  return false
}

function isRateLimited(e) {
  const status = Number(e?.status ?? e?.errorStatus)
  const code = String(e?.code ?? e?.errorCode ?? "").toLowerCase()
  return status === 429 || code === "rate_limited"
}

function retryAfterOf(e) {
  return e?.retryAfter ?? e?.retry_after ?? e?.headers?.get?.("retry-after") ?? e?.headers?.["retry-after"] ?? null
}

function rateLimitOutcome(e, stage) {
  const status = Number(e?.status ?? e?.errorStatus)
  const code = String(e?.code ?? e?.errorCode ?? "rate_limited")
  const retryAfter = retryAfterOf(e)
  const bits = [`status=${Number.isFinite(status) ? status : 0}`, `code=${code}`]
  if (retryAfter != null) bits.push(`retryAfter=${retryAfter}`)
  return { outcome: "failed", message: `${stage}：${bits.join(" ")}`, retryAfter }
}

function truncate(value, max = 180) {
  const s = String(value ?? "").trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

export function createCheckin(deps) {
  const runDailyTasks = deps.runDailyTasks ?? defaultRunDailyTasks
  const drawLoop = deps.drawLoop ?? defaultDrawLoop
  const claimNewUserBenefit = deps.claimNewUserBenefit ?? defaultClaimNewUserBenefit

  return async function checkin(getAuth) {
    let auth
    try {
      auth = await getAuth()
    } catch (e) {
      // 读登录态失败是抖动（桌面 auth.json EIO 之类），不是账号门槛。
      // 报 ineligible 会让宿主当天不再重试，那天的签到/任务/抽奖永久丢。
      // ineligible 只留给下面「未登录」这类真门槛。
      return { outcome: "failed", message: `读取登录态失败：${e?.message ?? e}` }
    }
    const creds = deps.credsOf(auth)
    if (!creds.cookieHeader) return { outcome: "ineligible", message: "未登录" }

    const parts = []
    // 任一奖励步骤失败必须上报 failed：宿主只在 failed 时当天重试。
    // 原来 outcome 恒为 claimed，签到/任务/抽奖失败被当成「今天已领完」，
    // 那天的签到积分与免费抽奖就永久丢了。重试是安全的：已签到走 claimedToday
    // 幂等分支、任务走 done 列表、抽奖走 remaining=0，都不会重复领。
    let failed = false
    try {
      const api = deps.consoleApiFor(creds)

      // ① 新号福利（每 uid 一次，best-effort）
      try {
        const nu = await claimNewUserBenefit({ api, creds })
        if (nu && isRateLimited(nu)) return rateLimitOutcome(nu, "新号福利限流")
        if (nu?.granted) parts.push(`新号福利+${nu.points} 积分`)
      } catch (e) {
        if (isRateLimited(e)) return rateLimitOutcome(e, "新号福利限流")
      }

      // ② 每日签到
      try {
        const before = await api.get(INFO_PATH)
        const beforeTotal = num(before?.totalPoints)
        const claimedToday = strictTrue(before?.claimedToday) || strictTrue(before?.signed)
        if (claimedToday) {
          parts.push("今日已签到")
        } else {
          await api.post(BONUS_PATH, {})
          const after = await api.get(INFO_PATH)
          const gained = Math.max(0, num(after?.totalPoints) - beforeTotal)
          parts.push(gained > 0 ? `签到+${gained} 积分` : "已签到")
        }
      } catch (e) {
        if (e?.signIn === "expired") {
          return { outcome: "failed", message: `登录已失效：${e?.message ?? e}` }
        }
        // P1-9：账号级限流时立刻停手，不再打 token/get、tasks、draw、user/info。
        if (isRateLimited(e)) return rateLimitOutcome(e, "签到限流")
        parts.push(`签到失败：${truncate(e?.message ?? e, 120)}`)
        failed = true
      }

      // ③ 成长计划任务（默认开；QUERY_INPUT 代答消耗积分，奖励净正收益）
      if (typeof deps.option === "function" ? deps.option("auto_tasks") !== false : true) {
        try {
          const deviceId = (await deps.deviceIdFor(creds)) || deps.deviceId || ""
          const r = await runDailyTasks({
            api,
            fetchImpl: deps.fetchImpl ?? fetch,
            creds,
            tokenManager: deps.tokenManager,
            deviceId,
            getFreeTaskModel: deps.getFreeTaskModel,
          })
          if (r && isRateLimited(r)) return rateLimitOutcome(r, "任务限流")
          if (r.completed > 0) {
            const rewards = []
            if (r.rewardPoints > 0) rewards.push(`+${r.rewardPoints} 积分`)
            if (r.rewardDraws > 0) rewards.push(`+${r.rewardDraws} 抽奖次数`)
            parts.push(`任务×${r.completed}${rewards.length ? `（${rewards.join("、")}）` : ""}`)
          }
          if (r.listFailed) {
            parts.push("任务列表读取失败")
            if (!r.listPermanent) failed = true
          }
          // 单个任务 complete 失败也是奖励丢了，必须上报 failed 让宿主当天重试
          // （原来只看 completed/listFailed，部分失败被报成 claimed）。
          if (r.failed > 0) {
            const reasons = (Array.isArray(r.notes) ? r.notes : [])
              .filter((x) => typeof x === "string" && x.trim())
              .map((x) => x.trim())
            const struct = []
            if (r.errorStatus != null) struct.push(`status=${r.errorStatus}`)
            if (r.errorCode) struct.push(`code=${r.errorCode}`)
            const detail = truncate(reasons.join("；"))
            parts.push(`任务×${r.failed} 失败${detail ? `：${detail}` : ""}${struct.length ? `（${struct.join("、")}）` : ""}`)
            failed = true
          }
        } catch (e) {
          if (isRateLimited(e)) return rateLimitOutcome(e, "任务限流")
          parts.push(`任务失败：${e?.message ?? e}`)
          if (!isPermanentFailure(e)) failed = true
        }
      }

      // ④ 抽奖（默认开；任务奖励的抽奖次数也会被抽掉）
      if (typeof deps.option === "function" ? deps.option("auto_draw") !== false : true) {
        try {
          const deviceId = (await deps.deviceIdFor(creds)) || deps.deviceId || ""
          const r = await drawLoop({ api, fetchImpl: deps.fetchImpl ?? fetch, creds, deviceId })
          // drawLoop 出错时 draws/notes 仍带着「已经抽成功」的结果（部分成功）。
          // 只看 r.error 就报「抽奖失败」会把已抽次数和中奖文案整条吞掉 —— 尤其实物奖
          // 「需在 DuMate 客户端填联系方式领取」的提示，用户不知道要去领，奖品过期作废。
          const notes = Array.isArray(r?.notes) ? r.notes : []
          const prizes = notes.filter(Boolean).join("；")
          const won = r.draws > 0 ? `抽奖×${r.draws}${prizes ? `（${truncate(prizes, 120)}）` : ""}` : ""
          if (r.error) {
            if (isRateLimited(r)) return rateLimitOutcome(r, "抽奖限流")
            parts.push(won ? `${won}，后续抽奖失败：${truncate(r.error, 120)}` : `抽奖失败：${truncate(r.error, 120)}`)
            // drawLoop 保留 errorStatus/errorCode，按结构判永久，不靠文案猜。
            if (!isPermanentFailure({ status: r.errorStatus, code: r.errorCode, message: r.error })) failed = true
          } else if (won) {
            parts.push(won)
          }
        } catch (e) {
          if (isRateLimited(e)) return rateLimitOutcome(e, "抽奖限流")
          parts.push(`抽奖失败：${e?.message ?? e}`)
          if (!isPermanentFailure(e)) failed = true
        }
      }
    } catch (e) {
      if (e?.signIn === "expired") {
        return { outcome: "failed", message: `登录已失效：${e?.message ?? e}` }
      }
      if (isRateLimited(e)) return rateLimitOutcome(e, "签到限流")
      return { outcome: "failed", message: `签到失败：${e?.message ?? e}` }
    }

    return { outcome: failed ? "failed" : "claimed", message: parts.join("；") }
  }
}
