// src/newuser.mjs —— 新号 5000 体验会员自动补领
// 官方领取链：新号 → 资格预判（quota_overview）→ new_user_guide/action → membership/activate。
// 纯 Cookie 导入的新号没走官方客户端引导，本模块自动补领一次。
//
// 有界：每 uid 一辈子至多尝试 1 次（失败也标记，先落盘再出站）；
// 资格预判失败 = 条件未成立（不标记，下次再来）；已订阅/已有体验版 = 终态跳过。
// 状态：~/.cache/magpie/dumate-newuser-<uid>.json（0600，只存派生事实，不存凭据）。

import { homedir } from "node:os"
import { join } from "node:path"
import { readJson, writeJson } from "./store.mjs"

export const NEWUSER_PATHS = Object.freeze({
  quota: "/api/dumate/points/quota_overview",
  guide: "/api/dumate/new_user_guide/action",
  activate: "/api/dumate/membership/activate",
})

const QUOTA_QUERY = { timezone: "Asia/Shanghai", clientType: "desktop", ignoreLoginBonus: "true" }

function stateFile(uid) {
  const safe = String(uid ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "anonymous"
  return join(homedir(), ".cache", "magpie", `dumate-newuser-${safe}.json`)
}

function hasPlanExperience(result) {
  const pools = [
    ...(Array.isArray(result?.subscription) ? result.subscription : []),
    ...(Array.isArray(result?.incremental) ? result.incremental : []),
  ]
  return pools.some((p) => String(p?.packageType ?? "") === "plan_experience" || String(p?.product ?? "") === "plan_experience")
}

/**
 * 尝试补领新号福利（best-effort，失败静默）。
 * @returns {{attempted:boolean, granted:boolean, points?:number, reason?:string}}
 */
export async function claimNewUserBenefit({ api, creds }) {
  if (!creds?.uid) return { attempted: false, granted: false }
  const file = stateFile(creds.uid)
  const state = readJson(file, null)
  if (state?.attempted) return { attempted: false, granted: false, reason: "已尝试过" }

  // 资格预判：已订阅 / 已有体验版 = 终态跳过并标记
  let quota
  try {
    quota = await api.get(NEWUSER_PATHS.quota, QUOTA_QUERY)
  } catch {
    return { attempted: false, granted: false, reason: "资格读取失败" } // 不标记，下次再来
  }
  if (quota?.isSubscribed === true || hasPlanExperience(quota)) {
    writeJson(file, { attempted: true, granted: false, reason: "已有套餐/体验版", at: new Date().toISOString() })
    return { attempted: false, granted: false, reason: "已有套餐" }
  }

  // 先落盘再出站：进程崩了也不会重发
  writeJson(file, { attempted: true, granted: false, reason: "进行中", at: new Date().toISOString() })

  try {
    await api.post(NEWUSER_PATHS.guide, { action: "valid_click", deviceType: "desktop" })
  } catch { /* 引导上报失败不阻塞激活 */ }

  try {
    const result = await api.post(NEWUSER_PATHS.activate, undefined)
    // 拒布尔/数组/空白串：Number(true)===1、Number(["500"])===500 会被当成真实奖励，
    // 给用户报一个凭空捏造的「+1 积分」。厂商没报就不算领取成功。
    const rawPoints = result?.points
    const pointsOk = rawPoints !== null && rawPoints !== undefined
      && typeof rawPoints !== "boolean" && typeof rawPoints !== "object"
      && !(typeof rawPoints === "string" && !rawPoints.trim())
    const points = pointsOk && Number.isFinite(Number(rawPoints)) ? Number(rawPoints) : 0
    const status = String(result?.status ?? "")
    const granted = status === "activated" && points > 0
    writeJson(file, {
      attempted: true,
      granted,
      points: granted ? points : 0,
      reason: granted ? "已激活体验会员" : status || "未激活",
      at: new Date().toISOString(),
    })
    return { attempted: true, granted, points: granted ? points : 0, reason: granted ? "已激活体验会员" : status || "未激活" }
  } catch (e) {
    writeJson(file, { attempted: true, granted: false, reason: `激活失败：${e?.message ?? e}`, at: new Date().toISOString() })
    return { attempted: true, granted: false, reason: `激活失败：${e?.message ?? e}` }
  }
}
