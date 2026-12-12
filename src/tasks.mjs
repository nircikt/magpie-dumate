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

import { homedir } from "node:os"
import { join } from "node:path"
import { GATEWAY_BASE, CHAT_UA, CLIENT_VERSION } from "./context.mjs"
import { readJson, writeJson } from "./store.mjs"
import { isPermanentFailure } from "./console-api.mjs"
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
  chatTimeoutMs: 12_000,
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

export function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const e = new Error(`${label} 超过 ${ms}ms 未完成`)
      e.name = "TimeoutError"
      e.code = "upstream_timeout"
      e.status = 504
      reject(e)
    }, ms)
    promise.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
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

/** 网关提问（任务只需行为发生）：stream 读完丢弃，不保存正文。 */
async function sendTaskQuery({ fetchImpl, bearer, query, deviceId, deadlineMs, model }) {
  // deadline 已过：连请求都不发（旧版靠 askWithFallback 的候选循环守卫，
  // 改成单模型后必须把守卫下沉到这里，否则僵尸提问会从后门回来）。
  if (Date.now() >= deadlineMs) throw Object.assign(new Error("任务提问预算已耗尽"), { code: "deadline", status: 504 })
  const remainMs = Math.max(1_000, deadlineMs - Date.now())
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
    signal: AbortSignal.timeout(remainMs),
  })
  if (!res.ok) {
    const e = new Error(`任务提问网关 HTTP ${res.status}`)
    e.status = res.status
    throw e
  }
  const reader = res.body?.getReader?.()
  if (!reader) return
  const dec = new TextDecoder()
  try {
    for (;;) {
      if (Date.now() > deadlineMs) break
      const { done, value } = await reader.read()
      if (done) break
      const chunk = dec.decode(value, { stream: true })
      if (chunk.includes("data: [DONE]") || chunk.includes("data:[DONE]")) break
    }
  } finally {
    try { await reader.cancel() } catch {}
  }
}

/**
 * 代答模型：只用显式指定的免费档，不再按候选逐个重试。
 *
 * 旧版 TASK_MODEL_CANDIDATES + askWithFallback 在 429/5xx 时会把同一条 query
 * 任务连发三个模型——429 是账号级限流，换模型只会再撞两次；而且 state.queries
 * 只在「成功」后 +1，失败发出的请求不计数，README 承诺的「提问 ≤10 条」
 * 实际可放大到 30 条。改为单模型 + 请求前预扣预算，彻底消除僵尸提问。
 */

/**
 * 每日任务板：列任务 → 按奖励优先级完成 → 返回汇总。
 * @returns {{completed:number, rewardPoints:number, rewardDraws:number, queried:number, skipped:number, failed:number, listFailed:boolean, notes:string[]}}
 */
export async function runDailyTasks({ api, fetchImpl = fetch, creds, tokenManager, deviceId, maxComplete = TASK_LIMITS.maxComplete, maxQueries = TASK_LIMITS.maxQueries, freeTaskModel = "deepseek-v41-flash" }) {
  const summary = { completed: 0, rewardPoints: 0, rewardDraws: 0, queried: 0, skipped: 0, failed: 0, listFailed: false, notes: [] }
  const deadline = Date.now() + TASK_LIMITS.deadlineMs
  const budgetLeft = () => deadline - Date.now() > 0

  const file = stateFile(creds?.uid)
  const state = loadState(file, beijingDay())
  const save = () => writeJson(file, { ...state, at: new Date().toISOString() })

  let tasks = []
  try {
    const result = await withTimeout(
      api.post(TASK_PATHS.tasks, { device: "pc", version: CLIENT_VERSION }),
      TASK_LIMITS.listTimeoutMs,
      "growth-plan/tasks",
    )
    const groups = Array.isArray(result?.groups) ? result.groups : []
    tasks = groups.flatMap((g) => (Array.isArray(g?.tasks) ? g.tasks : []))
  } catch (e) {
    summary.listFailed = true
    // 404 / 活动未开放这类永久失败，当天重试一万次也不会变；调用方据此不拖垮整天的结论。
    summary.listPermanent = isPermanentFailure(e)
    summary.notes.push("任务列表读取失败")
    return summary
  }

  const priority = (t) => (num(t?.reward_points) * 1000 + num(t?.reward_count)) || 0
  const ordered = [...tasks].sort((a, b) => priority(b) - priority(a) || (Number(b?.task_id) || 0) - (Number(a?.task_id) || 0))
  const seen = new Set(state.done)

  for (const task of ordered) {
    if (!budgetLeft() || state.completes >= maxComplete) break
    const taskId = task?.task_id
    if (taskId == null || seen.has(taskId)) continue
    const kind = classifyTask(task)
    if (kind === "done") { seen.add(taskId); continue }
    if (kind === "never" || kind === "unknown" || kind === "terminal") { summary.skipped += 1; continue }

    if (kind === "query") {
      if (state.queries >= maxQueries || !task.query) { summary.skipped += 1; continue }
      // getBearer 是本地/网络准备，尚未发出提问，失败绝不能占额度。
      // 先拿到 bearer 再预扣，保证「请求发出即占一条」（0.3.26 修 0.3.25 回归）。
      let bearer
      try {
        bearer = await tokenManager.getBearer(creds)
      } catch {
        summary.failed += 1
        save()
        continue
      }
      if (!budgetLeft() || state.queries >= maxQueries) { summary.skipped += 1; continue }
      // 预算预扣：请求发出即占一条，失败不回滚。
      // 原实现只在成功后 +1，429/超时下实际发出 N 条却记 0 条，每日闸形同虚设。
      // 先扣再发，保证「提问 ≤ maxQueries」是发出数的硬上限，不是成功数的上限。
      state.queries += 1
      // 落盘失败必须停手：预扣只活在本进程内存里，重启后读回旧盘值 → 「每日 ≤10 条」
      // 退化成「每进程 ≤10 条」，同一天可以无限重刷。宁可这条不发，也不要在
      // 「没记账」的前提下消耗额度（writeJson 明确返回 false 不抛，旧代码丢弃了返回值）。
      if (!save()) {
        state.queries -= 1
        summary.failed += 1
        summary.notes.push("提问预算落盘失败，本次未提问")
        continue
      }
      try {
        const wait = Math.max(1_000, Math.min(TASK_LIMITS.chatTimeoutMs, deadline - Date.now()))
        await withTimeout(
          sendTaskQuery({ fetchImpl, bearer, query: task.query, deviceId, deadlineMs: Date.now() + wait, model: freeTaskModel }),
          wait,
          "task query",
        )
        summary.queried += 1
      } catch {
        summary.failed += 1
        save()
        continue
      }
    }

    state.completes += 1
    try {
      const result = await withTimeout(
        api.post(TASK_PATHS.complete, { task_id: taskId, source: "pc" }),
        TASK_LIMITS.completeTimeoutMs,
        "task/complete",
      )
      seen.add(taskId)
      state.done.push(taskId)
      summary.completed += 1
      summary.rewardPoints += strictNum(result?.reward_points)
      summary.rewardDraws += strictNum(result?.reward_count)
    } catch (e) {
// Round 9 regression and compatibility guard.
      // 全仓从未被任何代码赋值 → 恒 undefined 的死分支，退额度只剩英文正则兜底；
      // 上游回中文文案（「不在当前时间窗」）时正则也不命中，时间窗外的任务被当普通失败：
      // 白占一次每日 complete 额度 + failed++，挤掉真正能完成的任务，奖励少拿。
      if (Number(e?.code) === 1000 || /NotInCurrentWindow/i.test(String(e?.message ?? ""))) {
        state.completes -= 1 // 不在时间窗：不耗额度、不计失败
        summary.skipped += 1
      } else {
        summary.failed += 1
      }
    }
  }
  save()
  return summary
}

export const _internal = { sendTaskQuery, classifyTask }
