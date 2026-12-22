// tests/round16-tasks.test.mjs —— 审计报告 P0-5 / P1-6~10 / P2-15 红证回归。
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const HOME = mkdtempSync(join(tmpdir(), "dumate-r16-"))
process.env.USERPROFILE = HOME
process.env.HOME = HOME
after(() => rmSync(HOME, { recursive: true, force: true }))

const REPO = fileURLToPath(new URL("..", import.meta.url))
const imp = (rel) => import(pathToFileURL(join(REPO, rel)).href)
const { claimNewUserBenefit, NEWUSER_PATHS } = await imp("src/newuser.mjs")
const { runDailyTasks, withTimeout, TASK_PATHS, _internal } = await imp("src/tasks.mjs")
const { createCheckin } = await imp("src/checkin.mjs")

const uid = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`
const statePath = (kind, id) => join(
  HOME, ".cache", "magpie",
  `dumate-${kind}-${String(id).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64)}.json`,
)
const readState = (p) => JSON.parse(readFileSync(p, "utf8"))
const queryTasks = (ids) => ({
  groups: [{
    tasks: ids.map((id) => ({
      task_id: id,
      task_type: "QUERY_INPUT",
      repeat_count: 1,
      completed_count: 0,
      query: "你好",
      reward_points: 1,
    })),
  }],
})
const reportTasks = (ids) => ({
  groups: [{
    tasks: ids.map((id) => ({
      task_id: id,
      task_type: "PC_PUSH",
      repeat_count: 1,
      completed_count: 0,
      reward_points: 1,
    })),
  }],
})

// ── P0-5：抖动保留 pending + 退避；终局才 final ─────────────────────────
test("P0-5 激活 5xx 保留 pending 并退避重试；成功后写 final:true", async () => {
  const id = uid("nu-transient")
  let gets = 0
  let activations = 0
  const api = {
    get: async () => { gets += 1; return { isSubscribed: false } },
    post: async (path) => {
      if (path === NEWUSER_PATHS.guide) return {}
      activations += 1
      if (activations === 1) throw Object.assign(new Error("device busy"), { status: 503, code: "device_busy" })
      return { status: "activated", points: 5000 }
    },
  }
  const first = await claimNewUserBenefit({ api, creds: { uid: id } })
  assert.equal(first.granted, false)
  assert.match(first.reason, /busy/)
  const p = statePath("newuser", id)
  const s1 = readState(p)
  assert.equal(s1.pending, true)
  assert.equal(s1.final, false)
  assert.equal(s1.attempts, 1)
  assert.match(s1.lastError, /device busy/)
  assert.ok(s1.nextAt > Date.now())

  const before = gets
  const backoff = await claimNewUserBenefit({ api, creds: { uid: id } })
  assert.equal(backoff.attempted, false)
  assert.match(backoff.reason, /退避/)
  assert.equal(gets, before, "退避期内不得再打资格接口")

  const s2 = readState(p)
  s2.nextAt = 0
  writeFileSync(p, JSON.stringify(s2))
  const second = await claimNewUserBenefit({ api, creds: { uid: id } })
  assert.equal(second.granted, true)
  assert.equal(second.points, 5000)
  assert.equal(activations, 2)
  const s3 = readState(p)
  assert.equal(s3.final, true)
  assert.equal(s3.pending, false)
  assert.equal(s3.granted, true)
})

test("P0-5 已订阅/已有体验版写 final:true，不再发激活", async () => {
  const id = uid("nu-terminal")
  let posts = 0
  const api = {
    get: async () => ({ isSubscribed: true, subscription: [{ packageType: "plan_experience" }] }),
    post: async () => { posts += 1; return {} },
  }
  const r = await claimNewUserBenefit({ api, creds: { uid: id } })
  assert.equal(r.granted, false)
  assert.equal(posts, 0)
  const s = readState(statePath("newuser", id))
  assert.equal(s.final, true)
  assert.equal(s.pending, false)
  assert.equal(s.attempts, 1)
})

test("P0-5 状态落盘失败先停手：零出站", async () => {
  const broken = mkdtempSync(join(tmpdir(), "dumate-r16-broken-"))
  writeFileSync(join(broken, ".cache"), "not a dir")
  const oldU = process.env.USERPROFILE
  const oldH = process.env.HOME
  process.env.USERPROFILE = broken
  process.env.HOME = broken
  try {
    let outbound = 0
    const api = {
      get: async () => { outbound += 1; return {} },
      post: async () => { outbound += 1; return {} },
    }
    const r = await claimNewUserBenefit({ api, creds: { uid: "nu-writefail" } })
    assert.equal(r.attempted, false)
    assert.match(r.reason, /落盘失败/)
    assert.equal(outbound, 0)
  } finally {
    process.env.USERPROFILE = oldU
    process.env.HOME = oldH
    rmSync(broken, { recursive: true, force: true })
  }
})

// ── P1-6：跨进程 RMW 锁 ────────────────────────────────────────────────
test("P1-6 新号状态陈旧锁可恢复，不进入死循环", async () => {
  const id = uid("nu-stale")
  const p = statePath("newuser", id)
  mkdirSync(dirname(p), { recursive: true })
  const lock = `${p}.lock`
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "stale" }))
  const old = new Date(Date.now() - 60_000)
  utimesSync(lock, old, old)
  let gets = 0
  const t0 = Date.now()
  const r = await claimNewUserBenefit({
    api: {
      get: async () => { gets += 1; return {} },
      post: async (path) => (path === NEWUSER_PATHS.activate ? { status: "activated", points: 5000 } : {}),
    },
    creds: { uid: id },
  })
  assert.equal(r.granted, true)
  assert.equal(gets, 1)
  assert.ok(Date.now() - t0 < 2_000, "陈旧锁不得把调用拖成几十秒")
})

test("P1-6 两个并发任务进程不会把每日 10 条闸刷成 20 条", async () => {
  const id = uid("tasks-lock")
  const api = { post: async (path) => (path === TASK_PATHS.tasks ? queryTasks([1, 2, 3]) : { reward_points: 1 }) }
  let sends = 0
  const fetchImpl = async () => {
    sends += 1
    return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const opts = {
    api,
    creds: { uid: id },
    fetchImpl,
    tokenManager: { getBearer: async () => "tok" },
    deviceId: "dev",
    maxQueries: 1,
    maxComplete: 3,
  }
  await Promise.all([runDailyTasks(opts), runDailyTasks(opts)])
  assert.equal(sends, 1, "两进程并发最多只能发出 1 条提问")
  assert.equal(readState(statePath("tasks", id)).queries, 1)
})

// ── P1-7：超时真正 abort ───────────────────────────────────────────────
test("P1-7 withTimeout 超时 abort 传入的 AbortController", async () => {
  const ctl = new AbortController()
  await assert.rejects(withTimeout(new Promise(() => {}), 20, "x", ctl), /超过 20ms/)
  assert.equal(ctl.signal.aborted, true)
})

test("P1-7 task/complete 超时时底层 fetchImpl 的 signal 被 abort", async () => {
  const id = uid("tasks-abort")
  const api = { base: "https://console.test", post: async () => { throw new Error("不应走 api.post") } }
  let seenSignal
  const fetchImpl = async (url, init) => {
    if (url.includes("growth-plan/tasks")) {
      return new Response(JSON.stringify({ code: 0, result: reportTasks([77]) }), {
        status: 200, headers: { "content-type": "application/json" },
      })
    }
    seenSignal = init.signal
    return new Promise((_resolve, reject) => {
      seenSignal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))
    })
  }
  const r = await runDailyTasks({
    api,
    creds: { uid: id, cookieHeader: "c=1", csrftoken: "t" },
    fetchImpl,
    tokenManager: { getBearer: async () => "tok" },
    deviceId: "dev",
    completeTimeoutMs: 30,
  })
  assert.equal(seenSignal?.aborted, true)
  assert.equal(r.failed, 1)
  assert.match(r.notes.join("|"), /task\/complete|aborted|超过/)
})

// ── P1-8：跨 chunk DONE ────────────────────────────────────────────────
test("P1-8 data: [DO + NE] 拆包后立刻 cancel reader，不等 12s", async () => {
  const enc = new TextEncoder()
  let cancelled = false
  const stream = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(enc.encode("data: [DO"))
      ctrl.enqueue(enc.encode("NE]\n\n"))
      // 故意不 close：若 tail 判定失效，测试会卡到 deadline。
    },
    cancel() { cancelled = true },
  })
  const res = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const t0 = Date.now()
  await _internal.sendTaskQuery({
    fetchImpl: async () => res,
    bearer: "tok",
    query: "q",
    deviceId: "dev",
    deadlineMs: Date.now() + 10_000,
    model: "m",
  })
  assert.ok(Date.now() - t0 < 1_000, `DONE 拆包应在 1s 内收口，实际 ${Date.now() - t0}ms`)
  assert.equal(cancelled, true)
})

test("P1-8 data:[DONE] 无空格同样立刻收口", async () => {
  const enc = new TextEncoder()
  const res = new Response(new ReadableStream({
    start(ctrl) { ctrl.enqueue(enc.encode("data:[DONE]\n\n")) },
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const t0 = Date.now()
  await _internal.sendTaskQuery({
    fetchImpl: async () => res,
    bearer: "tok", query: "q", deviceId: "dev",
    deadlineMs: Date.now() + 10_000, model: "m",
  })
  assert.ok(Date.now() - t0 < 1_000)
})

// ── 真机回归发现：任务硬编码模型被上游收回权限时，按 live 目录选可访问模型 ──
test("R17 任务提问使用 getFreeTaskModel 返回的 live 可访问模型", async () => {
  const id = uid("tasks-model")
  let sentModel = ""
  const api = { base: "https://console.test", get: async () => queryTasks([901]), post: async () => ({}) }
  const fetchImpl = async (url, init) => {
    if (url.includes("growth-plan/tasks")) {
      return new Response(JSON.stringify({ code: 0, result: queryTasks([901]) }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.includes("growth-plan/task/complete")) {
      return new Response(JSON.stringify({ code: 0, result: {} }), { status: 200, headers: { "content-type": "application/json" } })
    }
    sentModel = JSON.parse(init.body).model
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const r = await runDailyTasks({
    api,
    creds: { uid: id, cookieHeader: "c=1", csrftoken: "t" },
    fetchImpl,
    tokenManager: { getBearer: async () => "tok" },
    deviceId: "dev",
    getFreeTaskModel: () => "qwen38-flash",
  })
  assert.equal(sentModel, "qwen38-flash", `任务提问模型未按 live 目录选择：${sentModel}`)
  assert.equal(r.queried, 1)
  assert.equal(r.completed, 1)
})

test("R17 任务提问 403 错误体带 model_access_denied 码，便于定位模型权限", async () => {
  const res = new Response(JSON.stringify({ error: { code: "model_access_denied", message: "无权访问" } }), {
    status: 403, headers: { "content-type": "application/json" },
  })
  await assert.rejects(
    _internal.sendTaskQuery({ fetchImpl: async () => res, bearer: "tok", query: "q", deviceId: "dev", deadlineMs: Date.now() + 10_000, model: "m" }),
    /HTTP 403 code=model_access_denied/,
  )
})

// ── P1-9 / P1-10 / P2-15：checkin ──────────────────────────────────────
function makeCheckin({ api, tasksResult, drawResult, option = () => true }) {
  let taskCalls = 0
  let drawCalls = 0
  const checkin = createCheckin({
    credsOf: () => ({ cookieHeader: "c=1" }),
    consoleApiFor: () => api,
    claimNewUserBenefit: async () => ({ granted: false }),
    runDailyTasks: async () => { taskCalls += 1; return tasksResult ?? { completed: 0, failed: 0, notes: [] } },
    drawLoop: async () => { drawCalls += 1; return drawResult ?? { draws: 0, notes: [] } },
    deviceIdFor: async () => "dev",
    tokenManager: {},
    fetchImpl: async () => {},
    option,
  })
  return { checkin, counts: () => ({ taskCalls, drawCalls }) }
}

test("P1-9 签到 429 立即收口：failed + retryAfter，不跑任务/抽奖", async () => {
  let bonusPosts = 0
  const api = {
    get: async () => ({ totalPoints: 0, claimedToday: false, signed: false }),
    post: async () => {
      bonusPosts += 1
      const e = new Error("too many")
      e.status = 429
      e.code = "rate_limited"
      e.retryAfter = "12"
      throw e
    },
  }
  const { checkin, counts } = makeCheckin({ api })
  const r = await checkin(async () => ({}))
  assert.equal(r.outcome, "failed")
  assert.equal(r.retryAfter, "12")
  assert.match(r.message, /429|rate_limited/)
  assert.equal(bonusPosts, 1)
  assert.deepEqual(counts(), { taskCalls: 0, drawCalls: 0 })
})

test("P1-9 任务限流也不再继续抽奖", async () => {
  const api = { get: async () => ({ totalPoints: 9, claimedToday: true }), post: async () => ({}) }
  const { checkin, counts } = makeCheckin({
    api,
    tasksResult: {
      completed: 0, failed: 1, notes: ["任务被限流"],
      errorStatus: 429, errorCode: "rate_limited", retryAfter: 8,
    },
  })
  const r = await checkin(async () => ({}))
  assert.equal(r.outcome, "failed")
  assert.equal(r.retryAfter, 8)
  assert.match(r.message, /任务限流/)
  assert.equal(counts().taskCalls, 1)
  assert.equal(counts().drawCalls, 0)
})

test("P1-10 任务失败 message 带 notes 与 errorStatus/errorCode", async () => {
  const api = { get: async () => ({ totalPoints: 9, claimedToday: true }), post: async () => ({}) }
  const { checkin } = makeCheckin({
    api,
    tasksResult: {
      completed: 0,
      failed: 2,
      notes: ["任务 7 超时（task/complete 超过 8000ms）", "token 刷新失败"],
      errorStatus: 504,
      errorCode: "upstream_timeout",
    },
  })
  const r = await checkin(async () => ({}))
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /任务×2 失败/)
  assert.match(r.message, /任务 7 超时/)
  assert.match(r.message, /token 刷新失败/)
  assert.match(r.message, /status=504/)
  assert.match(r.message, /upstream_timeout/)
  assert.ok(r.message.length < 600, "失败文案需截断到合理长度")
})

test("P2-15 claimedToday 1/'true'/'1' 认作已签；null/[]/'' 仍 POST", async () => {
  for (const v of [1, "true", "1"]) {
    let posts = 0
    const api = {
      get: async () => ({ totalPoints: 3, claimedToday: v, signed: false }),
      post: async () => { posts += 1; return {} },
    }
    const { checkin } = makeCheckin({ api, option: () => false })
    const r = await checkin(async () => ({}))
    assert.equal(posts, 0, `${JSON.stringify(v)} 应认作已签到`)
    assert.match(r.message, /今日已签到/)
  }
  for (const v of [null, [], ""]) {
    let posts = 0
    const api = {
      get: async () => ({ totalPoints: 0, claimedToday: v, signed: false }),
      post: async () => { posts += 1; return {} },
    }
    const { checkin } = makeCheckin({ api, option: () => false })
    await checkin(async () => ({}))
    assert.equal(posts, 1, `${JSON.stringify(v)} 不应被当成已签到`)
  }
})
