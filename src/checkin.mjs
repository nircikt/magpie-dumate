// src/checkin.mjs —— 每日签到（loginBonusInfo → loginBonus）
// loginBonus POST {} 幂等恒成功；积分数取前后 totalPoints 服务端增量，绝不读 POST result。

const INFO_PATH = "/api/dumate/points/loginBonusInfo"
const BONUS_PATH = "/api/dumate/points/loginBonus"

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

export function createCheckin(deps) {
  return async function checkin(getAuth) {
    let auth
    try {
      auth = await getAuth()
    } catch {
      return { outcome: "ineligible", message: "读取登录态失败" }
    }
    const creds = deps.credsOf(auth)
    if (!creds.cookieHeader) return { outcome: "ineligible", message: "未登录" }
    try {
      const api = deps.consoleApiFor(creds)
      const before = await api.get(INFO_PATH)
      const beforeTotal = num(before?.totalPoints)
      const claimedToday = before?.claimedToday === true || before?.signed === true
      if (claimedToday) return { outcome: "done", message: "今天已经签到过了" }
      await api.post(BONUS_PATH, {})
      const after = await api.get(INFO_PATH)
      const gained = Math.max(0, num(after?.totalPoints) - beforeTotal)
      if (gained > 0) return { outcome: "claimed", credit: gained, message: `签到成功 +${gained} 积分` }
      return { outcome: "done", message: "已签到（本次无新增积分）" }
    } catch (e) {
      if (e?.signIn === "expired") {
        return { outcome: "failed", message: `登录已失效：${e?.message ?? e}` }
      }
      return { outcome: "failed", message: `签到失败：${e?.message ?? e}` }
    }
  }
}
