// src/newuser.mjs —— 新号 5000 体验会员自动补领
// 官方领取链：新号 → 资格预判（quota_overview）→ new_user_guide/action → membership/activate。
// 纯 Cookie 导入的新号没走官方客户端引导，本模块自动补领一次。
//
// 状态机（P0-5）：pending / attempts / lastError / final。
// 只有终局拒绝（已激活 / 无资格 / 已订阅）写 final:true；5xx、网络、设备忙等抖动
// 保留 pending 并按退避重试，上限 3 次。状态落盘失败先停手，绝不在未记账时出站。
// 跨进程 RMW（P1-6）：状态文件旁 `.lock` 原子锁，陈旧锁按 mtime 判定；锁不可用时
// 退回不锁，且有界尝试，绝不死循环。
// 状态：~/.cache/magpie/dumate-newuser-<uid>.json（0600，只存派生事实，不存凭据）。

import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { readJson, writeJson } from "./store.mjs"

export const NEWUSER_PATHS = Object.freeze({
  quota: "/api/dumate/points/quota_overview",
  guide: "/api/dumate/new_user_guide/action",
  activate: "/api/dumate/membership/activate",
})

const QUOTA_QUERY = { timezone: "Asia/Shanghai", clientType: "desktop", ignoreLoginBonus: "true" }
const MAX_ATTEMPTS = 3
const BACKOFF_MS = [0, 30_000, 120_000, 600_000]
const LOCK_STALE_MS = 5_000
const LOCK_TRIES = 8
const TRANSIENT_FS = new Set(["EPERM", "EACCES", "EBUSY", "EMFILE", "ENFILE"])

function stateFile(uid) {
  const safe = String(uid ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "anonymous"
  return join(homedir(), ".cache", "magpie", `dumate-newuser-${safe}.json`)
}

function truncate(value, max = 160) {
  const s = String(value ?? "").trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function backoffFor(attempts) {
  return BACKOFF_MS[Math.min(Math.max(1, attempts), MAX_ATTEMPTS)] ?? BACKOFF_MS[MAX_ATTEMPTS]
}

function lockIsStale(path) {
  try {
    return Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS
  } catch (e) {
    return e?.code === "ENOENT"
  }
}

/** 自包含的文件锁：同 chat.mjs 的思路，但不 import 其内部函数。 */
async function acquireStateLock(file) {
  const lock = `${file}.lock`
  const token = randomUUID()
  for (let attempt = 0; attempt < LOCK_TRIES; attempt += 1) {
    try {
      mkdirSync(dirname(lock), { recursive: true, mode: 0o700 })
      const fd = openSync(lock, "wx", 0o600)
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }))
      } catch (e) {
        try { closeSync(fd) } catch {}
        try { unlinkSync(lock) } catch {}
        throw e
      }
      closeSync(fd)
      return async () => {
        for (let i = 0; i < 3; i += 1) {
          try {
            const raw = JSON.parse(readFileSync(lock, "utf8"))
            if (raw?.token === token) unlinkSync(lock)
            return
          } catch (e) {
            if (TRANSIENT_FS.has(e?.code) && i < 2) { await sleep(20); continue }
            return
          }
        }
      }
    } catch (e) {
      if (e?.code === "EEXIST") {
        try { if (statSync(lock).isDirectory()) return async () => {} } catch {}
        if (lockIsStale(lock)) {
          let judgedRaw = ""
          try { judgedRaw = readFileSync(lock, "utf8") } catch {}
          const tomb = `${lock}.stale.${process.pid}.${randomUUID()}`
          try {
            renameSync(lock, tomb)
            let movedRaw = ""
            try { movedRaw = readFileSync(tomb, "utf8") } catch {}
            if (movedRaw && judgedRaw !== movedRaw) {
              try { writeFileSync(lock, movedRaw, { flag: "wx", mode: 0o600 }) } catch {}
            }
            try { unlinkSync(tomb) } catch {}
            continue
          } catch (renameError) {
            if (renameError?.code !== "ENOENT") { await sleep(25 + Math.random() * 25); continue }
          }
        }
        await sleep(25 + Math.random() * 25)
        continue
      }
      if (TRANSIENT_FS.has(e?.code)) { await sleep(25 + Math.random() * 25); continue }
      return async () => {}
    }
  }
  return async () => {}
}

async function withStateLock(file, fn) {
  const release = await acquireStateLock(file)
  try {
    return await fn()
  } finally {
    try { await release?.() } catch {}
  }
}

function normalizeState(s) {
  const attempts = Number(s?.attempts)
  const nextAt = Number(s?.nextAt)
  return {
    attempts: Number.isFinite(attempts) ? Math.max(0, Math.floor(attempts)) : 0,
    pending: s?.pending === true,
    lastError: typeof s?.lastError === "string" ? s.lastError : null,
    final: s?.final === true,
    granted: s?.granted === true,
    points: Number.isFinite(Number(s?.points)) ? Number(s.points) : 0,
    reason: typeof s?.reason === "string" ? s.reason : "",
    nextAt: Number.isFinite(nextAt) ? nextAt : 0,
    at: typeof s?.at === "string" ? s.at : null,
  }
}

function readState(file) {
  const s = readJson(file, null)
  return normalizeState(s && typeof s === "object" ? s : {})
}

function persist(file, state) {
  return writeJson(file, { ...state, at: new Date().toISOString() })
}

function hasPlanExperience(result) {
  const pools = [
    ...(Array.isArray(result?.subscription) ? result.subscription : []),
    ...(Array.isArray(result?.incremental) ? result.incremental : []),
  ]
  return pools.some((p) => String(p?.packageType ?? "") === "plan_experience" || String(p?.product ?? "") === "plan_experience")
}

function terminalFromQuota(quota) {
  if (quota?.isSubscribed === true) return "已有套餐"
  if (hasPlanExperience(quota)) return "已有体验版"
  if (quota?.eligible === false || quota?.isEligible === false || quota?.hasQualification === false
    || quota?.result?.eligible === false || quota?.result?.isEligible === false) return "无资格"
  const code = String(quota?.code ?? "").toLowerCase()
  const msg = String(quota?.message ?? "")
  if (/ineligible|not.?eligible|no.?qualification|subscribed|已订阅|无资格|不符合条件/.test(`${code} ${msg}`)) {
    return truncate(msg || code || "无资格")
  }
  return null
}

function terminalFromActivate(result, points) {
  const status = String(result?.status ?? "")
  const code = String(result?.code ?? "").toLowerCase()
  const msg = String(result?.message ?? "")
  if (status === "activated" && points > 0) return null
  if (status === "activated") return "已激活但未报积分"
  if (/already|subscribed|ineligible|not.?eligible|no.?qualification|已激活|已领取|已订阅|无资格|不符合条件/.test(`${code} ${msg}`)) {
    return truncate(msg || status || code || "已激活/无资格")
  }
  return null
}

function classifyError(e) {
  const status = Number(e?.status)
  const code = String(e?.code ?? "").toLowerCase()
  const msg = String(e?.message ?? e ?? "")
  const text = `${code} ${msg}`
  const terminal = /already|subscribed|ineligible|not.?eligible|no.?qualification|已激活|已领取|已订阅|无资格|不符合条件/.test(text)
  const transient = status >= 500 || status === 408 || status === 429
    || /busy|timeout|network|econn|enotfound|fetch failed|upstream_unavailable|upstream_timeout|device.?busy/.test(text)
  return {
    terminal,
    transient: transient || !terminal,
    reason: truncate(msg || code || "激活失败"),
    status: Number.isFinite(status) ? status : 0,
    code: code || "upstream_error",
  }
}

async function finalizeTerminal(file, { granted, points = 0, reason }) {
  return withStateLock(file, () => {
    const s = readState(file)
    return persist(file, {
      ...s,
      pending: false,
      final: true,
      granted: Boolean(granted),
      points: granted ? points : 0,
      lastError: null,
      nextAt: 0,
      reason: truncate(reason),
    })
  })
}

async function finalizeTransient(file, info, attempts) {
  return withStateLock(file, () => {
    const s = readState(file)
    const used = Math.max(s.attempts, attempts)
    const pending = used < MAX_ATTEMPTS
    return persist(file, {
      ...s,
      attempts: used,
      pending,
      final: false,
      granted: false,
      points: 0,
      lastError: truncate(info.reason),
      nextAt: pending ? Date.now() + backoffFor(used) : 0,
      reason: pending ? "待重试" : "重试次数已用尽",
    })
  })
}

/**
 * 尝试补领新号福利（best-effort，失败静默）。
 * @returns {{attempted:boolean, granted:boolean, points?:number, reason?:string, errorStatus?:number, errorCode?:string}}
 */
export async function claimNewUserBenefit({ api, creds }) {
  if (!creds?.uid) return { attempted: false, granted: false }
  const file = stateFile(creds.uid)

  // 读状态 → 判断 → 预占 → 写盘，全程在锁内；写失败立即停手。
  const reserved = await withStateLock(file, () => {
    const s = readState(file)
    if (s.final) return { skip: true, reason: s.reason || "终态已处理" }
    if (s.attempts >= MAX_ATTEMPTS && !s.pending) return { skip: true, reason: "重试次数已用尽" }
    if (s.pending && s.nextAt > Date.now()) return { skip: true, reason: "退避中" }
    const attempts = s.attempts + 1
    const next = {
      ...s,
      attempts,
      pending: true,
      final: false,
      granted: false,
      points: 0,
      lastError: null,
      nextAt: Date.now() + backoffFor(attempts),
      reason: "进行中",
    }
    if (!persist(file, next)) return { writeFailed: true }
    return { state: next }
  })
  if (reserved.skip) return { attempted: false, granted: false, reason: reserved.reason }
  if (reserved.writeFailed) return { attempted: false, granted: false, reason: "状态落盘失败，未发起请求" }

  const attempts = reserved.state.attempts

  // 资格预判：终局拒绝写 final；抖动保留 pending 并按退避重试。
  let quota
  try {
    quota = await api.get(NEWUSER_PATHS.quota, QUOTA_QUERY)
  } catch (e) {
    const info = classifyError(e)
    await finalizeTransient(file, info, attempts)
    return { attempted: true, granted: false, reason: info.reason, errorStatus: info.status, errorCode: info.code }
  }
  const quotaTerminal = terminalFromQuota(quota)
  if (quotaTerminal) {
    await finalizeTerminal(file, { granted: false, reason: quotaTerminal })
    return { attempted: false, granted: false, reason: quotaTerminal }
  }

  // 引导上报失败不阻塞激活（旧行为保留）。
  try {
    await api.post(NEWUSER_PATHS.guide, { action: "valid_click", deviceType: "desktop" })
  } catch {}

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
    const terminal = terminalFromActivate(result, points)
    if (terminal) {
      await finalizeTerminal(file, { granted: false, reason: terminal })
      return { attempted: true, granted: false, reason: terminal }
    }
    const granted = status === "activated" && points > 0
    if (granted) {
      await finalizeTerminal(file, { granted: true, points, reason: "已激活体验会员" })
    } else {
      await finalizeTransient(file, { reason: status || "未激活" }, attempts)
    }
    return { attempted: true, granted, points: granted ? points : 0, reason: granted ? "已激活体验会员" : status || "未激活" }
  } catch (e) {
    const info = classifyError(e)
    if (info.terminal) {
      await finalizeTerminal(file, { granted: false, reason: info.reason })
    } else {
      await finalizeTransient(file, info, attempts)
    }
    return { attempted: true, granted: false, reason: info.reason, errorStatus: info.status, errorCode: info.code }
  }
}
