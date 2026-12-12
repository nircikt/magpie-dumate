// biz-cov.test.mjs —— 覆盖率驱动只读审计（_audit-dumate-037）
// 目标未覆盖行：tasks 73-77/105-144/156-162/210-226/249-250；checkin 25-26/60-61/78-82/88-90/108-109/111-113/116-120；
// draw 66-71；token 27-30/34/41-44/82-84。全部注入 fake api/fetch，零真实网络，home 隔离。
import { test } from "node:test"
import assert from "node:assert/strict"
import { pathToFileURL, fileURLToPath } from "node:url"
import { join } from "node:path"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"

// ── home 隔离：必须在 dynamic import 之前 ──
// 自建临时 home，不钉死某个会话的目录（否则与并行会话互相污染，且目录被清理后失效）。
const HOME_DIR = mkdtempSync(join(tmpdir(), "cov-biz-home-"))
process.env.USERPROFILE = HOME_DIR
process.env.HOME = HOME_DIR

const REPO = fileURLToPath(new URL("..", import.meta.url))
const imp = (rel) => import(pathToFileURL(join(REPO, rel)).href)

const { runDailyTasks, withTimeout, TASK_PATHS, _internal } = await imp("src/tasks.mjs")
const { createCheckin } = await imp("src/checkin.mjs")
const { drawLoop, consolePostRaw } = await imp("src/draw.mjs")
const { createTokenManager } = await imp("src/token.mjs")
const { GATEWAY_BASE } = await imp("src/context.mjs")

const INFO = "/api/dumate/points/loginBonusInfo"
const QUOTA = "/api/dumate/points/quota_overview"
const DRAW_STATUS = "/api/dumate/activity/growth-plan/draw/status"
const DRAW_PATH = "/api/dumate/activity/growth-plan/draw"

const uid = (tag) => `cov-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const mkRes = (status, obj) => ({
  status,
  ok: status >= 200 && status < 300,
  text: async () => JSON.stringify(obj),
  headers: { getSetCookie: () => [] },
})
function streamRes(chunks, status = 200) {
  const enc = new TextEncoder()
  let i = 0
  const reader = {
    reads: 0,
    cancelled: false,
    read: async () => {
      reader.reads += 1
      if (i >= chunks.length) return { done: true, value: undefined }
      return { done: false, value: enc.encode(chunks[i++]) }
    },
    cancel: async () => { reader.cancelled = true },
  }
  return { ok: status >= 200 && status < 300, status, body: { getReader: () => reader }, _reader: reader }
}
function fakeApi({ get = {}, post = {} } = {}) {
  const run = (map, method, path, arg) => {
    const h = map[path]
    if (h === undefined) throw new Error(`unexpected ${method} ${path}`)
    return typeof h === "function" ? h(arg) : h
  }
  return {
    get: async (path, query) => run(get, "GET", path, query),
    post: async (path, body) => run(post, "POST", path, body),
  }
}
const CREDS = (tag) => ({ cookieHeader: "bce-sessionid=s; BDUSS=x", csrftoken: "csrf", uid: uid(tag) })
function mkDeps({ api, opts = {}, fetchImpl, deviceIdFor = async () => "dev-1", tokenManager = { getBearer: async () => "tok" } }) {
  return {
    credsOf: (auth) => auth.creds,
    consoleApiFor: () => api,
    option: (k) => opts[k],
    deviceIdFor,
    deviceId: "dev-1",
    fetchImpl: fetchImpl ?? (async () => { throw new Error("不应发起 fetch") }),
    tokenManager,
  }
}
const authOf = (creds) => ({ creds })
const reportTask = (id, extra = {}) => ({ task_id: id, task_type: "PC_PUSH", repeat_count: 1, completed_count: 0, ...extra })
const groupsOf = (...tasks) => ({ groups: [{ tasks }] })
const httpErr = (status, message) => Object.assign(new Error(message ?? `console HTTP ${status}`), { status, code: status >= 500 ? "upstream_unavailable" : "upstream_error", signIn: "kept" })

// ═══════════ tasks.mjs 73-77：withTimeout 超时分支 ═══════════
test("withTimeout: 到点 reject TimeoutError/504/upstream_timeout", { timeout: 10000 }, async () => {
  await assert.rejects(
    withTimeout(new Promise(() => {}), 30, "growth-plan/tasks"),
    (e) => e.name === "TimeoutError" && e.status === 504 && e.code === "upstream_timeout" && /超过 30ms/.test(e.message),
  )
})

// ═══════════ tasks.mjs 105-144：sendTaskQuery ═══════════
test("sendTaskQuery: 正常流读到 [DONE]，请求形状正确，读完 cancel", { timeout: 10000 }, async () => {
  let seen = null
  const res = streamRes(['data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', "data: [DONE]\n\n"])
  await _internal.sendTaskQuery({
    fetchImpl: async (url, init) => { seen = { url, init }; return res },
    bearer: "tok-1", query: "你好", deviceId: "dev-9", deadlineMs: Date.now() + 5000, model: "m1",
  })
  assert.equal(seen.url, `${GATEWAY_BASE}/chat/completions`)
  assert.equal(seen.init.headers.Authorization, "Bearer tok-1")
  assert.equal(seen.init.headers["X-Dumate-Device-Id"], "dev-9")
  const body = JSON.parse(seen.init.body)
  assert.equal(body.model, "m1")
  assert.equal(body.stream, true)
  assert.deepEqual(body.messages, [{ role: "user", content: "你好" }])
  assert.equal(res._reader.cancelled, true)
})
test("sendTaskQuery: 网关非 2xx 抛带 status 的错误", { timeout: 10000 }, async () => {
  await assert.rejects(
    _internal.sendTaskQuery({
      fetchImpl: async () => ({ ok: false, status: 500 }),
      bearer: "t", query: "q", deviceId: "", deadlineMs: Date.now() + 5000, model: "m",
    }),
    (e) => e.status === 500 && /HTTP 500/.test(e.message),
  )
})
test("sendTaskQuery: 200 无 body 视为行为已发生，直接返回", { timeout: 10000 }, async () => {
  const r = await _internal.sendTaskQuery({
    fetchImpl: async () => ({ ok: true, status: 200 }),
    bearer: "t", query: "q", deviceId: "", deadlineMs: Date.now() + 5000, model: "m",
  })
  assert.equal(r, undefined)
})
test("sendTaskQuery: 已过 deadline → 零请求（预算硬闸）", { timeout: 10000 }, async () => {
  let calls = 0
  await assert.rejects(
    _internal.sendTaskQuery({
      fetchImpl: async () => { calls += 1; return streamRes(["n\n"]) },
      bearer: "t", query: "q", deviceId: "", deadlineMs: Date.now() - 10, model: "m",
    }),
    (e) => e?.code === "deadline",
  )
  assert.equal(calls, 0)
})
// ═══════════ tasks.mjs sendTaskQuery：单模型，不再按候选回退 ═══════════
test("sendTaskQuery: 显式 model 决定请求体，不再换候选", { timeout: 10000 }, async () => {
  let calls = 0
  const models = []
  await _internal.sendTaskQuery({
    fetchImpl: async (_url, init) => {
      calls += 1
      models.push(JSON.parse(init.body).model)
      return streamRes(["n\n"])
    },
    bearer: "t", query: "q", deviceId: "", deadlineMs: Date.now() + 5000, model: "only-model",
  })
  assert.equal(calls, 1)
  assert.deepEqual(models, ["only-model"])
})
test("sendTaskQuery: 401 登录失效直接抛", { timeout: 10000 }, async () => {
  let calls = 0
  await assert.rejects(
    _internal.sendTaskQuery({
      fetchImpl: async () => { calls += 1; return { ok: false, status: 401 } },
      bearer: "t", query: "q", deviceId: "", deadlineMs: Date.now() + 5000, model: "only-model",
    }),
    (e) => e.status === 401,
  )
  assert.equal(calls, 1)
})
// 0.3.25 回归：429 是账号级限流，旧版 askWithFallback 换三个模型各发一条，
// 且 state.queries 只在成功后 +1 → 每日 10 条闸实际可放大到 30 条。
test("0.3.25: 429 只发一次请求，不换候选模型", { timeout: 10000 }, async () => {
  let calls = 0
  await assert.rejects(
    _internal.sendTaskQuery({
      fetchImpl: async () => { calls += 1; return { ok: false, status: 429 } },
      bearer: "t", query: "q", deviceId: "", deadlineMs: Date.now() + 5000, model: "only-model",
    }),
    (e) => e.status === 429,
  )
  assert.equal(calls, 1, "429 必须立即停手；再发就是僵尸扣费")
})
test("0.3.25: query 预算按发出数预扣，失败也不回滚", { timeout: 10000 }, async () => {
  const tasks = Array.from({ length: 3 }, (_, i) => ({
    task_id: 100 + i, task_type: "QUERY_INPUT", repeat_count: 1, completed_count: 0,
    query: "q", reward_points: 10,
  }))
  const api = fakeApi({
    post: {
      [TASK_PATHS.tasks]: groupsOf(...tasks),
      [TASK_PATHS.complete]: { reward_points: 10 },
    },
  })
  let calls = 0
  const r = await runDailyTasks({
    api, creds: { uid: uid("q-budget-0325") }, maxQueries: 2,
    fetchImpl: async () => { calls += 1; return { ok: false, status: 429 } },
    tokenManager: { getBearer: async () => "tok" }, deviceId: "dev",
  })
  assert.equal(calls, 2, "三条任务、预算 2：只发两条请求，第三条必须被硬闸拦下")
  assert.equal(r.failed, 2)
  assert.equal(r.skipped >= 1, true)
  assert.equal(r.queried, 0)
})
// ═══════════ tasks.mjs 210-226 / 249-250：runDailyTasks 失败路径 ═══════════
test("runDailyTasks: QUERY_INPUT 成功 → queried/completed 计数", { timeout: 10000 }, async () => {
  const api = fakeApi({
    post: {
      [TASK_PATHS.tasks]: groupsOf({ task_id: 11, task_type: "QUERY_INPUT", repeat_count: 1, completed_count: 0, query: "你好", reward_points: 5 }),
      [TASK_PATHS.complete]: { reward_points: 5, reward_count: 0 },
    },
  })
  const r = await runDailyTasks({
    api, creds: { uid: uid("q-ok") },
    fetchImpl: async () => streamRes(["data: [DONE]\n\n"]),
    tokenManager: { getBearer: async () => "tok" }, deviceId: "dev",
  })
  assert.equal(r.queried, 1)
  assert.equal(r.completed, 1)
  assert.equal(r.rewardPoints, 5)
  assert.equal(r.failed, 0)
})
test("runDailyTasks: getBearer 失败 → failed++，不 complete", { timeout: 10000 }, async () => {
  let completed = 0
  const api = fakeApi({
    post: {
      [TASK_PATHS.tasks]: groupsOf({ task_id: 12, task_type: "QUERY_INPUT", repeat_count: 1, completed_count: 0, query: "q" }),
      [TASK_PATHS.complete]: () => { completed += 1; return {} },
    },
  })
  const r = await runDailyTasks({
    api, creds: { uid: uid("q-bearer") },
    fetchImpl: async () => { throw new Error("不应发起提问") },
    tokenManager: { getBearer: async () => { throw new Error("token 服务抖动") } }, deviceId: "dev",
  })
  assert.equal(r.failed, 1)
  assert.equal(r.queried, 0)
  assert.equal(completed, 0)
})
test("runDailyTasks: maxQueries=0 → query 任务跳过不提问", { timeout: 10000 }, async () => {
  const api = fakeApi({ post: { [TASK_PATHS.tasks]: groupsOf({ task_id: 13, task_type: "QUERY_INPUT", repeat_count: 1, completed_count: 0, query: "q" }) } })
  const r = await runDailyTasks({
    api, creds: { uid: uid("q-cap") }, maxQueries: 0,
    fetchImpl: async () => { throw new Error("不应发起提问") },
    tokenManager: { getBearer: async () => "tok" }, deviceId: "dev",
  })
  assert.equal(r.skipped, 1)
  assert.equal(r.queried, 0)
})
test("runDailyTasks: complete 500 → failed++（249-250）", { timeout: 10000 }, async () => {
  const api = fakeApi({
    post: {
      [TASK_PATHS.tasks]: groupsOf(reportTask(14)),
      [TASK_PATHS.complete]: () => { throw httpErr(500) },
    },
  })
  const r = await runDailyTasks({ api, creds: { uid: uid("c-500") } })
  assert.equal(r.failed, 1)
  assert.equal(r.completed, 0)
  assert.equal(r.listFailed, false)
})
test("runDailyTasks: 时间窗 code 1000 → 退额度不计失败，后续任务仍可完成", { timeout: 10000 }, async () => {
  const api = fakeApi({
    post: {
      [TASK_PATHS.tasks]: groupsOf(reportTask(21, { reward_points: 100 }), reportTask(22)),
      [TASK_PATHS.complete]: (body) => {
        if (body.task_id === 21) throw Object.assign(new Error("不在当前时间窗"), { status: 200, code: "1000", signIn: "kept" })
        return { reward_points: 7 }
      },
    },
  })
  const r = await runDailyTasks({ api, creds: { uid: uid("c-win") }, maxComplete: 1 })
  assert.equal(r.skipped, 1)
  assert.equal(r.failed, 0)
  assert.equal(r.completed, 1)
  assert.equal(r.rewardPoints, 7)
})

// ═══════════ checkin.mjs 各失败/成功分支 ═══════════
test("checkin: 签到步骤 signIn expired → failed「登录已失效」（60-61）", { timeout: 10000 }, async () => {
  const api = fakeApi({
    get: {
      [QUOTA]: { isSubscribed: true },
      [INFO]: () => { throw Object.assign(new Error("登录凭证已过期"), { signIn: "expired", status: 200, code: "session_expired" }) },
    },
  })
  const checkin = createCheckin(mkDeps({ api, opts: { auto_tasks: false, auto_draw: false } }))
  const r = await checkin(async () => authOf(CREDS("expired")))
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /登录已失效/)
})
test("checkin: 任务完成奖励文案（78-82）", { timeout: 10000 }, async () => {
  const api = fakeApi({
    get: { [QUOTA]: { isSubscribed: true }, [INFO]: { claimedToday: true } },
    post: {
      [TASK_PATHS.tasks]: groupsOf(reportTask(41, { reward_points: 100, reward_count: 2 })),
      [TASK_PATHS.complete]: { reward_points: 100, reward_count: 2 },
    },
  })
  const checkin = createCheckin(mkDeps({ api, opts: { auto_draw: false } }))
  const r = await checkin(async () => authOf(CREDS("rewards")))
  assert.equal(r.outcome, "claimed")
  assert.match(r.message, /任务×1（\+100 积分、\+2 抽奖次数）/)
})
test("checkin: deviceIdFor 抛错 → 任务失败 failed（88-90）", { timeout: 10000 }, async () => {
  const api = fakeApi({ get: { [QUOTA]: { isSubscribed: true }, [INFO]: { claimedToday: true } } })
  const checkin = createCheckin(mkDeps({
    api, opts: { auto_draw: false },
    deviceIdFor: async () => { throw new Error("device 服务不可用") },
  }))
  const r = await checkin(async () => authOf(CREDS("dev-task")))
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /任务失败：device 服务不可用/)
})
test("checkin: 抽奖成功无 error → 中奖文案（108-109）", { timeout: 10000 }, async () => {
  const api = fakeApi({
    get: { [QUOTA]: { isSubscribed: true }, [INFO]: { claimedToday: true }, [DRAW_STATUS]: { remaining_draws: 1 } },
  })
  let drawReq = null
  const checkin = createCheckin(mkDeps({
    api, opts: { auto_tasks: false },
    fetchImpl: async (url, init) => {
      drawReq = { url, init }
      return mkRes(200, { code: 0, result: { prize_type: "POINTS", prize_name: "10 积分", remaining_draws: 0 } })
    },
  }))
  const r = await checkin(async () => authOf(CREDS("draw-ok")))
  assert.equal(r.outcome, "claimed")
  assert.match(r.message, /抽奖×1（抽中10 积分）/)
  assert.equal(drawReq.url.endsWith(DRAW_PATH), true)
  assert.ok(drawReq.init.headers["X-Bce-Request-Id"])
})
test("checkin: 抽奖步 deviceIdFor 抛错 → 抽奖失败 failed（111-113）", { timeout: 10000 }, async () => {
  const api = fakeApi({ get: { [QUOTA]: { isSubscribed: true }, [INFO]: { claimedToday: true } } })
  const checkin = createCheckin(mkDeps({
    api, opts: { auto_tasks: false },
    deviceIdFor: async () => { throw new Error("device 服务不可用") },
  }))
  const r = await checkin(async () => authOf(CREDS("dev-draw")))
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /抽奖失败：device 服务不可用/)
})
test("checkin: consoleApiFor 抛普通错 → failed「签到失败」（119）", { timeout: 10000 }, async () => {
  const deps = mkDeps({ api: fakeApi() })
  deps.consoleApiFor = () => { throw new Error("api 构建失败") }
  const r = await createCheckin(deps)(async () => authOf(CREDS("outer")))
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /签到失败：api 构建失败/)
})
test("checkin: consoleApiFor 抛 signIn expired → failed「登录已失效」（116-117）", { timeout: 10000 }, async () => {
  const deps = mkDeps({ api: fakeApi() })
  deps.consoleApiFor = () => { throw Object.assign(new Error("登录凭证已过期"), { signIn: "expired" }) }
  const r = await createCheckin(deps)(async () => authOf(CREDS("outer-exp")))
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /登录已失效/)
})

// ═══════════ draw.mjs 66-71：3xx 重定向 ═══════════
test("consolePostRaw: 302 → session_expired/signIn expired（66-71）", { timeout: 10000 }, async () => {
  await assert.rejects(
    consolePostRaw(async () => ({ status: 302 }), CREDS("raw-302"), "dev", DRAW_PATH, {}),
    (e) => e.status === 302 && e.code === "session_expired" && e.signIn === "expired" && /重定向 302/.test(e.message),
  )
})
test("drawLoop: 抽奖 302 → error 带 errorStatus/errorCode", { timeout: 10000 }, async () => {
  const api = fakeApi({ get: { [DRAW_STATUS]: { remaining_draws: 2 } } })
  const r = await drawLoop({ api, fetchImpl: async () => ({ status: 302 }), creds: CREDS("loop-302"), deviceId: "dev" })
  assert.equal(r.draws, 0)
  assert.equal(r.errorStatus, 302)
  assert.equal(r.errorCode, "session_expired")
  assert.match(r.error, /重定向/)
})

// ═══════════ token.mjs 27-30 / 34 / 41-44 / 82-84 ═══════════
test("token: token/get 返回空 token → internal_error（27-30）", { timeout: 10000 }, async () => {
  const tm = createTokenManager({ fetchImpl: async () => mkRes(200, { code: 0, result: { token: "", expired_at: "2027-01-01T00:00:00Z" } }) })
  await assert.rejects(
    tm.getBearer(CREDS("tok-empty")),
    (e) => /未返回 token/.test(e.message) && e.status === 200 && e.code === "internal_error",
  )
})
test("token: expired_at 不可解析 → 保守 TTL 兜底缓存（34）", { timeout: 10000 }, async () => {
  let calls = 0
  const tm = createTokenManager({
    fetchImpl: async () => { calls += 1; return mkRes(200, { code: 0, result: { token: "t1", expired_at: "garbage" } }) },
  })
  const creds = CREDS("tok-ttl")
  assert.equal(await tm.getBearer(creds), "t1")
  assert.equal(await tm.getBearer(creds), "t1")
  assert.equal(calls, 1) // 兜底 TTL 内命中缓存，不重复发行
})
test("token: 无 Cookie → 401 sign_in_required（41-44）", { timeout: 10000 }, async () => {
  const tm = createTokenManager({ fetchImpl: async () => { throw new Error("不应发起请求") } })
  await assert.rejects(
    tm.getBearer({ cookieHeader: "" }),
    (e) => e.status === 401 && e.code === "sign_in_required" && e.signIn === "expired",
  )
})
test("token: invalidate 后重新发行（82-84）", { timeout: 10000 }, async () => {
  let calls = 0
  const tm = createTokenManager({
    fetchImpl: async () => { calls += 1; return mkRes(200, { code: 0, result: { token: `t${calls}`, expired_at: new Date(Date.now() + 3600_000).toISOString() } }) },
  })
  const creds = CREDS("tok-inv")
  assert.equal(await tm.getBearer(creds), "t1")
  tm.invalidate(creds)
  assert.equal(await tm.getBearer(creds), "t2")
  assert.equal(calls, 2)
})

// ═══════════ 缺陷复现（当前代码上必须失败） ═══════════
test("DEFECT-1 checkin:25 getAuth 瞬态读取失败被报 ineligible，宿主当天不再重试", { timeout: 10000 }, async () => {
  const checkin = createCheckin(mkDeps({ api: fakeApi() }))
  const r = await checkin(async () => { throw Object.assign(new Error("EIO: 桌面 auth.json 读取失败"), { code: "EIO" }) })
  // 契约：只有 failed 才当天重试；读取登录态失败是抖动（usage.mjs 同场景 signIn:"kept"），
  // 报 ineligible 会把当天的签到/任务/抽奖永久丢掉。
  assert.equal(r.outcome, "failed", `getAuth 抖动应报 failed 供宿主重试，实际 ${r.outcome}（message=${r.message}）`)
})
test("DEFECT-2a draw:93 code:null 错误信封被 Number(null)===0 当成功", { timeout: 10000 }, async () => {
  // console-api.mjs:142-147 已用 codePresent 修掉同族问题；draw.mjs:93 仍是裸 Number(j.code)。
  await assert.rejects(
    consolePostRaw(async () => mkRes(200, { code: null, message: "系统繁忙" }), CREDS("null-code"), "dev", DRAW_PATH, {}),
    /系统繁忙/,
    "{code:null,message:系统繁忙} 是错误信封，必须抛错而不是返回 undefined 假成功",
  )
})
test("DEFECT-2b drawLoop: code:null 抽奖失败被计成已抽成功（吞错+假次数）", { timeout: 10000 }, async () => {
  const api = fakeApi({ get: { [DRAW_STATUS]: { remaining_draws: 2 } } })
  const r = await drawLoop({
    api, creds: CREDS("null-loop"), deviceId: "dev",
    fetchImpl: async () => mkRes(200, { code: null, message: "系统繁忙" }),
  })
  assert.ok(r.error, `两次抽奖全被上游拒绝（code:null 系统繁忙），应带 error；实际 draws=${r.draws} error=${r.error}（假成功）`)
})
test("DEFECT-3 tasks:238 reward_points:true 被 Number(true)===1 编造成 +1 积分", { timeout: 10000 }, async () => {
  const api = fakeApi({
    post: {
      [TASK_PATHS.tasks]: groupsOf(reportTask(51)),
      [TASK_PATHS.complete]: { reward_points: true, reward_count: true },
    },
  })
  const r = await runDailyTasks({ api, creds: { uid: uid("bool-reward") } })
  assert.equal(r.rewardPoints, 0, `上游未报有效数值不得编造积分，实际 rewardPoints=${r.rewardPoints}`)
  assert.equal(r.rewardDraws, 0, `上游未报有效数值不得编造抽奖次数，实际 rewardDraws=${r.rewardDraws}`)
})
test("DEFECT-4 checkin:77-86 吞掉 r.failed：任务部分失败被报 claimed，宿主不重试", { timeout: 10000 }, async () => {
  const api = fakeApi({
    get: { [QUOTA]: { isSubscribed: true }, [INFO]: { claimedToday: true } },
    post: {
      [TASK_PATHS.tasks]: groupsOf(reportTask(61, { reward_points: 100 })),
      [TASK_PATHS.complete]: () => { throw httpErr(500) },
    },
  })
  const checkin = createCheckin(mkDeps({ api, opts: { auto_draw: false } }))
  const r = await checkin(async () => authOf(CREDS("partial")))
  // checkin.mjs:31-34 自述契约：任一奖励步骤失败必须上报 failed（重试幂等安全）。
  // runDailyTasks 返回 failed=1（complete 500 抖动），checkin 只看 completed/listFailed。
  assert.equal(r.outcome, "failed", `任务 complete 500 抖动应报 failed 供当天重试，实际 ${r.outcome}（message=${r.message}）`)
})