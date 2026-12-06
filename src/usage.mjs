// src/usage.mjs —— 积分用量（GET /api/dumate/points/quota_overview）
// 分池：只算 product==="dumate" 且 status==="active" 的包；inactive/used 不算余额。
// 窗口规矩：used 必填（路由排序输入）；时间一律 ISO；主窗口非 aside（参与路由）。

const QUOTA_PATH = "/api/dumate/points/quota_overview"
const QUOTA_QUERY = { timezone: "Asia/Shanghai", clientType: "desktop", ignoreLoginBonus: "true" }

const PLAN_NAMES = {
  plan_experience: "体验版",
  plan_pro: "Dumate Pro",
  plan_max: "Dumate Max",
  plan_ultra: "Dumate Ultra",
}
const PLAN_RANK = { plan_experience: 0, plan_pro: 1, plan_max: 2, plan_ultra: 3 }

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

export function fmtPoints(value) {
  return String(Math.round(num(value) * 100) / 100)
}

function toIso(epoch) {
  const n = Number(epoch)
  if (!Number.isFinite(n) || n <= 0) return ""
  const ms = n > 1e12 ? n : n * 1000
  return new Date(ms).toISOString()
}

/** 纯函数：quota_overview.result → magpie usage 形状。 */
export function computeUsage(result) {
  const r = result ?? {}
  const pools = [
    ...(Array.isArray(r.subscription) ? r.subscription : []),
    ...(Array.isArray(r.incremental) ? r.incremental : []),
  ].filter((p) => p && typeof p === "object" && String(p.product ?? "dumate") === "dumate")

  const active = pools.filter((p) => p.status === "active")
  const total = active.reduce((s, p) => s + num(p.totalPoints), 0)
  const used = active.reduce((s, p) => s + num(p.usedPoints), 0)
  const remaining = Math.max(0, total - used)

  let plan = "体验版"
  let best = -1
  for (const p of active) {
    const rank = PLAN_RANK[p.packageType]
    if (rank !== undefined && rank > best) { best = rank; plan = PLAN_NAMES[p.packageType] }
  }

  // 到期预警：pointsExpireDate 优先、expireDate 兜底；null=永不过期
  let earliest = null
  for (const p of active) {
    const left = Math.max(0, num(p.totalPoints) - num(p.usedPoints))
    if (left <= 0) continue
    const raw = p.pointsExpireDate ?? p.expireDate
    const iso = toIso(raw)
    if (!iso) continue
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) continue
    if (!earliest || ms < earliest.ms) earliest = { ms, iso, runsOut: left }
  }

  const usedPct = total > 0 ? Math.round((used / total) * 10000) / 100 : 100
  const windows = [{
    name: "积分余额",
    used: usedPct,
    display: `已用 ${fmtPoints(used)} / ${fmtPoints(total)} 积分`,
    unit: "积分",
    ...(total > 0 ? { amount: remaining, limit: total } : {}),
    ...(earliest ? { runsOutAt: earliest.iso, runsOut: earliest.runsOut } : {}),
  }]

  return {
    plan,
    windows,
    note: `剩余 ${fmtPoints(remaining)} 积分`,
  }
}

/** SWR 缓存：成功 60s / 失败 5s；同账号单飞。 */
export function createUsage(deps) {
  const cache = new Map()
  return async function usage(getAuth) {
    let auth
    try {
      auth = await getAuth()
    } catch {
      return { error: "读取登录态失败", signIn: "kept" }
    }
    const creds = deps.credsOf(auth)
    if (!creds.cookieHeader) return { error: "未登录", signIn: "expired" }
    const key = creds.uid || deps.credsOf(auth).cookieHeader.slice(0, 24)
    const now = Date.now()
    const hit = cache.get(key)
    if (hit && now < hit.at) {
      if (hit.value) return hit.value
      if (hit.error) return hit.error
    }
    try {
      const api = deps.consoleApiFor(creds)
      const result = await api.get(QUOTA_PATH, QUOTA_QUERY)
      const value = computeUsage(result)
      cache.set(key, { at: now + 60_000, value })
      return value
    } catch (e) {
      if (e?.signIn === "expired") {
        cache.delete(key)
        return { error: `登录已失效：${e?.message ?? e}`, signIn: "expired" }
      }
      const err = { error: `额度读取失败：${e?.message ?? e}` }
      cache.set(key, { at: now + 5_000, error: err })
      return err
    }
  }
}
