// src/tasks.mjs —— 成长计划任务（growth-plan tasks / task/complete）
// POST /api/dumate/activity/growth-plan/tasks {device:"pc",version} → {groups:[{tasks:[...]}]}
// POST /api/dumate/activity/growth-plan/task/complete {task_id,source:"pc"} → {reward_points,reward_count}
//
// 任务分类（同官方客户端口径）：
//   done    已完成（completed_count>=repeat_count）—— 奖励已随 complete 发放，跳过
//   query   QUERY_INPUT —— 先走网关提问（任务只需行为发生），再 complete；成本 ≪ 奖励
//   report  零成本客户端行为类（PC_PUSH 等）—— 直接 complete
//   never   永远跳过（DUAL_LOGIN / 手机端 / 邀请类 / 自动续费）
//   unknown 未知类型不猜
// 每日闸：complete ≤10 次、提问 ≤10 条（北京日界）；单次 8s 超时；失败静默。
// 状态：~/.cache/magpie/dumate-tasks-<uid>.json（0600，按 uid 隔离，凭据不落盘）。
//
// P1-6：状态文件旁 `.lock` 包住「读状态→预扣→写状态」；锁不可用时退回不锁但有界。
// P1-7：withTimeout 超时会 abort 底层 fetch / reader（cancel 句柄 + AbortSignal）。
// P1-8：sendTaskQuery 用跨 chunk tail 判定 `data: [DONE]`，命中立即 cancel reader。

import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { CONSOLE_BASE, GATEWAY_BASE, CHAT_UA, clientVersion } from "./context.mjs"
import { readJson, writeJson } from "./store.mjs"
import { consoleHeaders, readConsoleResponseWithMeta, mergeSetCookies, isPermanentFailure } from "./console-api.mjs"
import { extractCsrfToken, parseCookieHeader } from "./cookie.mjs"
import { num, strictNum } from "./num-util.mjs"

const ACTIVITY = "/api/dumate/activity"
export const TASK_PATHS = Object.freeze({
  tasks: `${ACTIVITY}/growth-plan/tasks`,
  complete: `${ACTIVITY}/growth-plan/task/complete`,
})

export const TASK_LIMITS = Object.freeze({
  maxComplete: 10,
  maxQueries: 10,
  completeTimeoutMs: 8_000,
  listTimeoutMs: 8_000,
  // 2026-12-23 真机：部分模型对长 query 先写 reasoning_content，12s 会误杀；
  // 20s 仍受 60s 总 deadline 约束，最多多等一次，不会拖垮整条签到流水线。
  chatTimeoutMs: 20_000,
  deadlineMs: 60_000,
})

/** 零成本客户端行为类（可直接上报）。 */
const REPORTABLE = new Set([
  "PC_PUSH", "USE_SKILL", "CODE_MODE", "CREATE_SCHEDULED_TASK",
  "FIRST_CREATE_SCHEDULED_TASK", "MEDIA_SUITE_CREATION", "SUITE", "DOWNLOAD_PC_CHAT",
])

/** 永远跳过：手机端/邀请他人/自动续费。 */
const NEVER = new Set([
  "DUAL_LOGIN", "MOBILE_PUSH", "DOWNLOAD_MOBILE_CHAT", "INVITATION",
  "FIRST_PRO_AUTO_RENEW", "PRO_AUTO_RENEW", "COFFEE2026",
])

const LOCK_STALE_MS = 5_000
const LOCK_TRIES = 8
const TRANSIENT_FS = new Set(["EPERM", "EACCES", "EBUSY", "EMFILE", "ENFILE"])

export function beijingDay(ms = Date.now()) {
  return new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10)
}

/** 任务分类（纯函数）。 */
export function classifyTask(task) {
  if (!task || typeof task !== "object") return "unknown"
  const repeat = Number(task.repeat_count) || 0
  const completed = Number(task.completed_count) || 0
  if (repeat > 0 && completed >= repeat) return "done"
  const terminals = task.display_terminal
  if (Array.isArray(terminals) && terminals.length > 0 && !terminals.includes("pc")) return "terminal"
  const type = String(task.task_type ?? "")
  if (type === "QUERY_INPUT") {
    return repeat > 0 && completed < repeat ? "query" : "unknown"
  }
  if (REPORTABLE.has(type)) {
    return repeat > 0 && completed < repeat ? "report" : "unknown"
  }
  if (NEVER.has(type)) return "never"
  return "unknown"
}

/** 超时时真正 abort 底层请求：cancel 可以是 AbortController 或函数。 */
export function withTimeout(promise, ms, label, cancel) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const e = new Error(`${label} 超过 ${ms}ms 未完成`)
      e.name = "TimeoutError"
      e.code = "upstream_timeout"
      e.status = 504
      try {
        if (typeof cancel === "function") cancel(e)
        else if (cancel && typeof cancel.abort === "function") cancel.abort(e.message)
      } catch {}
      reject(e)
    }, ms)
    Promise.resolve(promise).then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function lockIsStale(path) {
  try {
    return Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS
  } catch (e) {
    return e?.code === "ENOENT"
  }
}

/** 自包含文件锁，包住每日预算的跨进程 RMW。 */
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

function stateFile(uid) {
  const safe = String(uid ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "anonymous"
  return join(homedir(), ".cache", "magpie", `dumate-tasks-${safe}.json`)
}

function loadState(file, day) {
  const s = readJson(file, null)
  if (!s || typeof s !== "object" || s.day !== day) {
    return { day, completes: 0, queries: 0, done: [] }
  }
  return { day, completes: num(s.completes), queries: num(s.queries), done: Array.isArray(s.done) ? s.done : [] }
}

async function mutateState(file, day, mutator) {
  return withStateLock(file, () => {
    const s = loadState(file, day)
    const decision = mutator(s)
    const ok = writeJson(file, { ...s, at: new Date().toISOString() })
    return { ok, state: s, decision }
  })
}

/** 真实 console API 走自建 fetch 以携带 signal；测试桩 api 仍走 api.post。 */
async function postTaskApi({ api, fetchImpl, creds, deviceId, path, body, signal }) {
  if (typeof api?.base !== "string" || typeof fetchImpl !== "function") {
    return api.post(path, body, { signal })
  }
  const base = api.base
  const url = `${base}${path}`
  const res = await fetchImpl(url, {
    method: "POST",
    headers: consoleHeaders({
      cookieHeader: creds?.cookieHeader,
      csrftoken: creds?.csrftoken,
      deviceId,
      base,
    }),
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
    signal,
  })
  const { result, setCookies } = await readConsoleResponseWithMeta(res, url)
  if (Array.isArray(setCookies) && setCookies.length && creds && typeof creds === "object") {
    try {
      const nextHeader = mergeSetCookies(creds.cookieHeader ?? "", setCookies)
      creds.cookieHeader = nextHeader
      const csrf = extractCsrfToken(parseCookieHeader(nextHeader), new URL(base).hostname)
      if (csrf) creds.csrftoken = csrf
    } catch {}
  }
  return result
}

function noteError(summary, e, prefix, count = true) {
  if (count) summary.failed += 1
  const status = Number(e?.status)
  if (summary.errorStatus == null && Number.isFinite(status) && status > 0) summary.errorStatus = status
  if (!summary.errorCode && e?.code) summary.errorCode = String(e?.code)
  const retryAfter = e?.retryAfter ?? e?.retry_after ?? e?.headers?.get?.("retry-after")
  if (summary.retryAfter == null && retryAfter != null) summary.retryAfter = retryAfter
  const detail = String(e?.message ?? e?.code ?? e ?? "").trim().slice(0, 160)
  if (detail) summary.notes.push(`${prefix}：${detail}`)
  else summary.notes.push(prefix)
}

/** 网关提问（任务只需行为发生）：stream 读完丢弃，不保存正文。 */
async function sendTaskQuery({ fetchImpl, bearer, query, deviceId, deadlineMs, model, signal }) {
  // deadline 已过：连请求都不发（旧版靠 askWithFallback 的候选循环守卫，
  // 改成单模型后必须把守卫下沉到这里，否则僵尸提问会从后门回来）。
  if (Date.now() >= deadlineMs) throw Object.assign(new Error("任务提问预算已耗尽"), { code: "deadline", status: 504 })
  const ctl = new AbortController()
  const forwardAbort = () => { try { ctl.abort(signal?.reason) } catch {} }
  if (signal?.aborted) forwardAbort()
  else if (signal?.addEventListener) signal.addEventListener("abort", forwardAbort, { once: true })

  try {
    const res = await fetchImpl(`${GATEWAY_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${bearer}`,
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "User-Agent": CHAT_UA,
        ...(deviceId ? { "X-Dumate-Device-Id": String(deviceId) } : {}),
      },
      body: JSON.stringify({
        model,
        max_tokens: 1_024,
        stream: true,
        messages: [{ role: "user", content: String(query) }],
      }),
      redirect: "error",
      signal: ctl.signal,
    })
    if (!res.ok) {
      let detail = ""
      try {
        const text = await res.text()
        if (text) {
          let code = ""
          try { code = JSON.parse(text)?.error?.code ?? "" } catch {}
          detail = code ? ` code=${code}` : ` ${text.slice(0, 120).replace(/\s+/g, " ")}`
        }
      } catch {}
      try { await res.body?.cancel?.() } catch {}
      const e = new Error(`任务提问网关 HTTP ${res.status}${detail}`)
      e.status = res.status
      throw e
    }
    const reader = res.body?.getReader?.()
    if (!reader) { try { ctl.abort() } catch {}; return }
    const dec = new TextDecoder()
    let tail = ""
    try {
      for (;;) {
        if (Date.now() >= deadlineMs || ctl.signal.aborted) break
        const { done, value } = await reader.read()
        if (done) break
        const chunk = dec.decode(value, { stream: true })
        // P1-8：`data: [DO` + `NE]` 也可能跨 chunk，保留 64 字符尾巴做拼接判定。
        tail = (tail + chunk).slice(-64)
        if (/data\s*:\s*\[DONE\]/.test(tail)) break
      }
    } finally {
      // P1-8/P1-7：命中 DONE 或超时后立刻取消 reader + abort 底层 fetch，不等 12s deadline。
      try { ctl.abort() } catch {}
      try { await reader.cancel() } catch {}
    }
  } finally {
    if (signal?.removeEventListener) signal.removeEventListener("abort", forwardAbort)
  }
}

/**
 * 每日任务板：列任务 → 按奖励优先级完成 → 返回汇总。
 * @returns {{completed:number, rewardPoints:number, rewardDraws:number, queried:number, skipped:number, failed:number, listFailed:boolean, notes:string[], errorStatus?:number, errorCode?:string, retryAfter?:any}}
 */
export async function runDailyTasks({
  api,
  fetchImpl = fetch,
  creds,
  tokenManager,
  deviceId,
  maxComplete = TASK_LIMITS.maxComplete,
  maxQueries = TASK_LIMITS.maxQueries,
  freeTaskModel = "deepseek-v41-flash",
  getFreeTaskModel,
  listTimeoutMs = TASK_LIMITS.listTimeoutMs,
  completeTimeoutMs = TASK_LIMITS.completeTimeoutMs,
  chatTimeoutMs = TASK_LIMITS.chatTimeoutMs,
}) {
  const summary = {
    completed: 0, rewardPoints: 0, rewardDraws: 0, queried: 0,
    skipped: 0, failed: 0, listFailed: false, notes: [],
  }
  const taskModel = (typeof getFreeTaskModel === "function" ? getFreeTaskModel(creds) : "") || freeTaskModel || "deepseek-v41-flash"
  const deadline = Date.now() + TASK_LIMITS.deadlineMs
  const budgetLeft = () => deadline - Date.now() > 0

  const file = stateFile(creds?.uid)
  const day = beijingDay()

  let tasks = []
  try {
    const ctl = new AbortController()
    const result = await withTimeout(
      postTaskApi({
        api, fetchImpl, creds, deviceId,
        path: TASK_PATHS.tasks,
        body: { device: "pc", version: clientVersion() },
        signal: ctl.signal,
      }),
      listTimeoutMs,
      "growth-plan/tasks",
      ctl,
    )
    const groups = Array.isArray(result?.groups) ? result.groups : []
    tasks = groups.flatMap((g) => (Array.isArray(g?.tasks) ? g.tasks : []))
  } catch (e) {
    summary.listFailed = true
    // 404 / 活动未开放这类永久失败，当天重试一万次也不会变；调用方据此不拖垮整天的结论。
    summary.listPermanent = isPermanentFailure(e)
    noteError(summary, e, "任务列表读取失败", false)
    return summary
  }

  const priority = (t) => (num(t?.reward_points) * 1000 + num(t?.reward_count)) || 0
  const ordered = [...tasks].sort((a, b) => priority(b) - priority(a) || (Number(b?.task_id) || 0) - (Number(a?.task_id) || 0))
  const seen = new Set()
  let completeReserved = 0

  for (const task of ordered) {
    if (!budgetLeft() || completeReserved >= maxComplete) break
    const taskId = task?.task_id
    if (taskId == null || seen.has(taskId)) continue
    const kind = classifyTask(task)
    if (kind === "done") { seen.add(taskId); continue }
    if (kind === "never" || kind === "unknown" || kind === "terminal") { summary.skipped += 1; continue }

    if (kind === "query") {
      // getBearer 是本地/网络准备，尚未发出提问，失败绝不能占额度。
      let bearer
      try {
        bearer = await tokenManager.getBearer(creds)
      } catch (e) {
        noteError(summary, e, "任务提问凭据失败")
        continue
      }
      if (!budgetLeft()) break

      // 锁内重读 → 检查提问闸 → 预扣 → 写盘；写失败立即停手，绝不在未记账时发提问。
      const q = await mutateState(file, day, (s) => {
        const seenNow = new Set([...seen, ...s.done])
        if (seenNow.has(taskId)) return { duplicate: true }
        if (s.queries >= maxQueries) return { budget: true }
        s.queries += 1
        return { ok: true }
      })
      if (!q.ok) {
        if (q.decision?.ok) {
          summary.failed += 1
          summary.notes.push("提问预算落盘失败，本次未提问")
        } else if (q.decision?.duplicate) { seen.add(taskId) }
        else summary.skipped += 1
        continue
      }
      if (q.decision?.duplicate) { seen.add(taskId); continue }
      if (q.decision?.budget) { summary.skipped += 1; continue }

      try {
        const wait = Math.max(1_000, Math.min(chatTimeoutMs, deadline - Date.now()))
        const qctl = new AbortController()
        await withTimeout(
          sendTaskQuery({
            fetchImpl,
            bearer,
            query: task.query,
            deviceId,
            deadlineMs: Date.now() + wait,
            model: taskModel,
            signal: qctl.signal,
          }),
          wait,
          "task query",
          qctl,
        )
        summary.queried += 1
      } catch (e) {
        noteError(summary, e, "任务提问失败")
        continue
      }
    }

    // complete 同样在锁内预扣；两进程同时跑时不会把同一天的 10 次额度刷成 20 次。
    const c = await mutateState(file, day, (s) => {
      const seenNow = new Set([...seen, ...s.done])
      if (seenNow.has(taskId)) return { duplicate: true }
      if (s.completes >= maxComplete) return { budget: true }
      s.completes += 1
      return { ok: true }
    })
    if (!c.ok) {
      if (c.decision?.ok) {
        summary.failed += 1
        summary.notes.push("完成预算落盘失败，本次未上报")
      } else if (c.decision?.duplicate) { seen.add(taskId) }
      else summary.skipped += 1
      continue
    }
    if (c.decision?.duplicate) { seen.add(taskId); continue }
    if (c.decision?.budget) break
    completeReserved += 1

    try {
      const ctl = new AbortController()
      const result = await withTimeout(
        postTaskApi({
          api, fetchImpl, creds, deviceId,
          path: TASK_PATHS.complete,
          body: { task_id: taskId, source: "pc" },
          signal: ctl.signal,
        }),
        completeTimeoutMs,
        "task/complete",
        ctl,
      )
      await mutateState(file, day, (s) => {
        if (!Array.isArray(s.done)) s.done = []
        if (!s.done.includes(taskId)) s.done.push(taskId)
      })
      seen.add(taskId)
      summary.completed += 1
      summary.rewardPoints += strictNum(result?.reward_points)
      summary.rewardDraws += strictNum(result?.reward_count)
    } catch (e) {
      // Round 9 regression and compatibility guard.
      // 全仓从未被任何代码赋值 → 恒 undefined 的死分支，退额度只剩英文正则兜底；
      // 上游回中文文案（「不在当前时间窗」）时正则也不命中，时间窗外的任务被当普通失败：
      // 白占一次每日 complete 额度 + failed++，挤掉真正能完成的任务，奖励少拿。
      if (Number(e?.code) === 1000 || /NotInCurrentWindow/i.test(String(e?.message ?? ""))) {
        await mutateState(file, day, (s) => { if (s.completes > 0) s.completes -= 1 })
        completeReserved = Math.max(0, completeReserved - 1)
        summary.skipped += 1 // 不在时间窗：不耗额度、不计失败
      } else {
        noteError(summary, e, "任务完成失败")
      }
    }
  }
  // 即使本轮零提问/零完成（例如 getBearer 本地失败），也落一份当日零计数状态，
  // 供宿主/审计区分「预算未被占用」与「状态缺失」。
  try { await mutateState(file, day, () => ({})) } catch {}
  return summary
}

export const _internal = { sendTaskQuery, classifyTask }
