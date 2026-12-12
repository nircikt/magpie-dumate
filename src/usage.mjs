// src/usage.mjs —— 积分用量（GET /api/dumate/points/quota_overview）
// 分池：只算 product==="dumate" 且 status==="active" 的包；inactive/used 不算余额。
// 窗口规矩：used 必填（路由排序输入）；时间一律 ISO；主窗口非 aside（参与路由）。

const QUOTA_PATH = "/api/dumate/points/quota_overview"
const QUOTA_QUERY = { timezone: "Asia/Shanghai", clientType: "desktop", ignoreLoginBonus: "true" }

import { cookieFingerprint } from "./cookie.mjs"
import { num, strictNullableNum as strictNum } from "./num-util.mjs"

const PLAN_NAMES = {
  plan_experience: "体验版",
  plan_pro: "Dumate Pro",
  plan_max: "Dumate Max",
  plan_ultra: "Dumate Ultra",
}
const PLAN_RANK = { plan_experience: 0, plan_pro: 1, plan_max: 2, plan_ultra: 3 }

export function fmtPoints(value) {
  return String(Math.round(num(value) * 100) / 100)
}

function toIso(epoch) {
  const n = Number(epoch)
  if (!Number.isFinite(n) || n <= 0) return ""
  const ms = n > 1e12 ? n : n * 1000
  // 越界正数（Date 上限 8.64e15）会让 toISOString 抛 RangeError，
  // 一个畸形到期日就把整张额度卡打成「读取失败」，余额与路由全丢。
  try {
    return new Date(ms).toISOString()
  } catch {
    return ""
  }
}

/** 纯函数：quota_overview.result → magpie usage 形状。 */
export function computeUsage(result) {
  const r = result ?? {}
  const pools = [
    ...(Array.isArray(r.subscription) ? r.subscription : []),
    ...(Array.isArray(r.incremental) ? r.incremental : []),
  ].filter((p) => p && typeof p === "object" && String(p.product ?? "dumate") === "dumate")

  const active = pools.filter((p) => p.status === "active")
  // 分池回退也必须用 strictNum：num(null)===0 会把「厂商没报」当成「报了 0」，
  // 于是 pooledTotal=0 → reported=true → usedPct=100 →「额度未知」被误报成「已用尽」，
  // 账号被路由排到队尾。只累加 total/used 都报全的 active 池；有池没报全就不求和
  // （少算 = 余额虚高、多算 = 虚报耗尽，两个方向都错，不如不报）。
  // 负数不是额度，是上游脏数据：`{totalPoints:-5,usedPoints:-10}` 会让 remaining 变正数
  // （-5 - -10 = 5 → 「剩余 5 积分」）、usedPct 变负数，额度卡与路由排序全被编造值带偏。
  // 顶层路径早就要求 topTotal/topUsed >= 0，分池路径漏了同一道闸（同语义两处不一致）。
  const usable = active.filter((p) => {
    const t = strictNum(p.totalPoints)
    const u = strictNum(p.usedPoints)
    return t !== null && t >= 0 && u !== null && u >= 0
  })
  const pooledKnown = usable.length > 0 && usable.length === active.length
  const pooledTotal = usable.reduce((s, p) => s + strictNum(p.totalPoints), 0)
  const pooledUsed = usable.reduce((s, p) => s + strictNum(p.usedPoints), 0)
  // 上游 quota_overview 顶层给的是账号总账；分池只覆盖 active 活跃包。
  // 顶层数值有效时优先用顶层，否则退回分池求和（旧接口 / 字段缺失）。
  const topTotal = strictNum(r.totalPoints)
  const topUsed = strictNum(r.usedPoints)
  // 「报了 0」不等于「没报」：顶层明确 totalPoints=0/usedPoints=0（账号无 active 包、
  // 已耗尽）必须如实报告，兜底 unknown 会让耗尽账号被误判成额度未知（违 O5/O1——
  // 分池路径对 0/0 如实报，顶层路径却兜底，同语义两条路径不一致）。
  const authoritative = topTotal !== null && topTotal >= 0 && topUsed !== null && topUsed >= 0
  const total = authoritative ? topTotal : pooledTotal
  const used = authoritative ? topUsed : pooledUsed
  const remaining = Math.max(0, Math.round((total - used) * 100) / 100)

  let plan = "体验版"
  let best = -1
  for (const p of active) {
    const rank = PLAN_RANK[p.packageType]
    if (rank !== undefined && rank > best) { best = rank; plan = PLAN_NAMES[p.packageType] }
  }

  // 到期预警：pointsExpireDate 优先、expireDate 兜底；null=永不过期
  let earliest = null
  for (const p of active) {
    const pt = strictNum(p.totalPoints)
    if (pt === null) continue // 连总量都没报，算不出剩余
    const pu = strictNum(p.usedPoints)
    // used 没报时按「尚未使用」估剩余：到期预警宁可早报也不能不报（漏报 = 积分作废）。
    // 这里只影响到期提醒的估算，对外报告的 used 仍走 strictNum，不编造。
    const left = Math.max(0, pt - (pu ?? 0))
    if (left <= 0) continue
    const raw = p.pointsExpireDate ?? p.expireDate
    const iso = toIso(raw)
    if (!iso) continue
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) continue
    if (!earliest || ms < earliest.ms) earliest = { ms, iso, runsOut: left }
  }

  const reported = authoritative || pooledKnown
  // 上界必须夹：上游报 used > total（超额消耗）时按 100% 报，不把越界比率塞给宿主排序。
  // 下界不在这里夹：total/used 进入权威路径前，顶层（topTotal/topUsed >= 0）与分池
  // （usable 的 >=0）都已挡住负数，Math.max(0,...) 是不可达的死分支；留着只会制造
  // 「有防御」的错觉，并让变异测试出现假绿（删掉它全量测试仍 484/484）。
  const usedPct = total > 0 ? Math.min(100, Math.round((used / total) * 10000) / 100) : 100
  const windows = [reported ? {
    name: "积分余额",
    used: usedPct,
    display: `已用 ${fmtPoints(used)} / ${fmtPoints(total)} 积分`,
    unit: "积分",
    ...(total > 0 ? { amount: remaining, limit: total } : {}),
    ...(earliest ? { runsOutAt: earliest.iso, runsOut: Math.min(earliest.runsOut, remaining) } : {}),
  } : {
    name: "积分余额",
    display: "额度未知",
    unit: "积分",
    // 余额未知不等于到期日未知：上游给了 pointsExpireDate 就必须照样预警，
    // 否则「额度未知」这一支会把到期提醒整条吞掉，用户积分静默作废。
    ...(earliest ? { runsOutAt: earliest.iso, runsOut: earliest.runsOut } : {}),
  }]

  const throttled = r.modelThrottleInfo?.throttled === true ? " · 模型限流中" : ""
  return {
    plan,
    windows,
    note: reported ? `剩余 ${fmtPoints(remaining)} 积分${throttled}` : "额度未知",
  }
}

/** SWR 缓存：成功 60s / 失败 5s；同账号单飞。
 *  缓存/单飞表挂 globalThis：gateway 与 GUI 是多宿主实例，各自建 Map 会重复打 quota。 */
export function createUsage(deps) {
  const cache = (globalThis.__magpieDumateUsageCache ??= new Map())
  const inflight = (globalThis.__magpieDumateUsageInflight ??= new Map())
  // 惰性清扫：缓存/单飞表挂 globalThis 跨宿主实例复用，条目只增不减会随账号数
  // 单向膨胀。每次查询顺手清掉过期缓存条目；inflight 由 finally 自行删除，
  // 只有宿主异常中断留下的孤儿需要一并兜底。
  let lastSweep = 0
  const sweep = (now) => {
    if (now - lastSweep < 60_000) return
    lastSweep = now
    for (const [k, v] of cache) if (v.at <= now) cache.delete(k)
    for (const [k, p] of inflight) if (p?.__dumateSettled) inflight.delete(k)
  }
  return async function usage(getAuth) {
    let auth
    try {
      auth = await getAuth()
    } catch {
      return { error: "读取登录态失败", signIn: "kept" }
    }
    const creds = deps.credsOf(auth)
    if (!creds.cookieHeader) return { error: "未登录", signIn: "expired" }
    // 空 uid 不能用 cookie 头前 24 字符当缓存键：同机浏览器两账号共享 BAIDUID，
    // 头前缀必然相同 → 跨账号互串额度（账号 B 拿到 A 的 used/total，等于编造）。
    // auth-store/CLI 已用完整 cookieFingerprint 区分空 uid 账号，这里同口径。
    const key = creds.uid || cookieFingerprint(creds.cookieHeader)
    const now = Date.now()
    sweep(now)
    const hit = cache.get(key)
    if (hit && now < hit.at) {
      if (hit.value) return hit.value
      if (hit.error) return hit.error
    }
    const pending = inflight.get(key)
    if (pending) return pending
    const p = (async () => {
      try {
        const api = deps.consoleApiFor(creds)
        const result = await api.get(QUOTA_PATH, QUOTA_QUERY)
        const value = computeUsage(result)
        cache.set(key, { at: Date.now() + 60_000, value })
        return value
      } catch (e) {
        if (e?.signIn === "expired") {
          cache.delete(key)
          return { error: `登录已失效：${e?.message ?? e}`, signIn: "expired" }
        }
        const err = { error: `额度读取失败：${e?.message ?? e}`, signIn: "kept" }
        cache.set(key, { at: Date.now() + 5_000, error: err })
        return err
      } finally {
        p.__dumateSettled = true
        inflight.delete(key)
      }
    })()
    inflight.set(key, p)
    return p
  }
}
