// tests/round14.test.mjs —— 0.3.26 四项修复的回归钉子
//
// 本轮修的四个 bug 都是「静态可证 + 实证复现」的，各钉一条：
//   R14-1 tasks：getBearer 本地失败不得白扣 query 预算（0.3.25 回归）
//   R14-2 schema-fix：字符串 tool_choice（none/auto/required）必须原样保留
//   R14-3 schema-fix：中文工具名不得压成同一串导致重名丢弃 + tool_choice 指向错工具
//   R14-4 cli：restore 支持 `--uid=X` 等号形式，不得静默退化成「恢复全部账号」
import { test } from "node:test"
import assert from "node:assert/strict"
import { pathToFileURL, fileURLToPath } from "node:url"
import { join } from "node:path"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"

// ── home 隔离：必须在 dynamic import 之前（缓存目录在模块加载时求值）──
const HOME_DIR = mkdtempSync(join(tmpdir(), "round14-home-"))
process.env.USERPROFILE = HOME_DIR
process.env.HOME = HOME_DIR

const REPO = fileURLToPath(new URL("..", import.meta.url))
const imp = (rel) => import(pathToFileURL(join(REPO, rel)).href)

const { runDailyTasks, TASK_PATHS } = await imp("src/tasks.mjs")
const { fixChatBody } = await imp("src/schema-fix.mjs")

const stateFile = (uid) =>
  join(HOME_DIR, ".cache", "magpie", `dumate-tasks-${uid.replace(/[^A-Za-z0-9_-]/g, "_")}.json`)
const readState = (uid) => {
  const f = stateFile(uid)
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null
}
const tasksApi = (tasks, extra = {}) => ({
  post: async (p) => {
    if (p === TASK_PATHS.tasks) return { groups: [{ tasks }] }
    return extra[p] ?? { reward_points: 0 }
  },
})

// ═══════════ R14-1：getBearer 失败不扣预算 ═══════════
test("R14-1 getBearer 失败 → 零请求且 query 预算不被白扣", { timeout: 15000 }, async () => {
  const uid = `r14-bearer-${Date.now()}`
  let sent = 0
  const r = await runDailyTasks({
    api: tasksApi([{ task_id: 1, task_type: "QUERY_INPUT", repeat_count: 1, completed_count: 0, query: "q", reward_points: 5 }]),
    creds: { uid },
    fetchImpl: async () => { sent += 1; return { ok: true, status: 200 } },
    tokenManager: { getBearer: async () => { throw new Error("token endpoint down") } },
    deviceId: "d",
  })
  assert.equal(sent, 0, "token 本地失败：一条提问都不该发出")
  assert.equal(r.failed, 1)
  const st = readState(uid)
  assert.equal(st.queries, 0, "0 条请求发出 → queries 必须仍是 0（0.3.25 此处错记为 1）")
})

test("R14-1 getBearer 失败后同日仍能正常提问（预算没被吃掉）", { timeout: 15000 }, async () => {
  const uid = `r14-bearer2-${Date.now()}`
  const api = tasksApi(
    [{ task_id: 2, task_type: "QUERY_INPUT", repeat_count: 1, completed_count: 0, query: "q", reward_points: 5 }],
    { [TASK_PATHS.complete]: { reward_points: 5 } },
  )
  // 第一次：token 失败
  await runDailyTasks({
    api, creds: { uid }, maxQueries: 1,
    fetchImpl: async () => { throw new Error("不应发出") },
    tokenManager: { getBearer: async () => { throw new Error("down") } },
    deviceId: "d",
  })
  assert.equal(readState(uid).queries, 0)
  // 第二次：token 恢复 → 唯一那条预算必须还在
  let sent = 0
  const r2 = await runDailyTasks({
    api, creds: { uid }, maxQueries: 1,
    fetchImpl: async () => { sent += 1; return { ok: true, status: 200 } },
    tokenManager: { getBearer: async () => "tok" },
    deviceId: "d",
  })
  assert.equal(sent, 1, "预算未被白扣，恢复后应能提问")
  assert.equal(r2.queried, 1)
  assert.equal(readState(uid).queries, 1)
})

test("R14-1 请求真的发出且失败 → 预算仍要扣（预扣语义不回退）", { timeout: 15000 }, async () => {
  const uid = `r14-deduct-${Date.now()}`
  let sent = 0
  await runDailyTasks({
    api: tasksApi([{ task_id: 3, task_type: "QUERY_INPUT", repeat_count: 1, completed_count: 0, query: "q", reward_points: 5 }]),
    creds: { uid },
    fetchImpl: async () => { sent += 1; return { ok: false, status: 429 } },
    tokenManager: { getBearer: async () => "tok" },
    deviceId: "d",
  })
  assert.equal(sent, 1)
  assert.equal(readState(uid).queries, 1, "发出即算：429 也要占额度，否则每日闸又能被放大")
})

// ═══════════ R14-2：字符串 tool_choice 保留 ═══════════
test("R14-2 字符串 tool_choice 原样保留（none/auto/required）", { timeout: 10000 }, () => {
  const tool = { type: "function", function: { name: "ok", parameters: { type: "object", properties: {} } } }
  for (const tc of ["none", "auto", "required"]) {
    const r = fixChatBody(JSON.stringify({ tools: [tool], tool_choice: tc, messages: [] }))
    const body = JSON.parse(r.text)
    assert.equal(body.tool_choice, tc, `tool_choice=${tc} 必须原样保留（删掉等于放开工具调用）`)
  }
})

test("R14-2 无 tools 时字符串 tool_choice 也保留；对象形式仍删", { timeout: 10000 }, () => {
  const s = JSON.parse(fixChatBody(JSON.stringify({ tool_choice: "none", messages: [] })).text)
  assert.equal(s.tool_choice, "none")
  const o = JSON.parse(fixChatBody(JSON.stringify({ tool_choice: { type: "function", function: { name: "x" } }, messages: [] })).text)
  assert.equal(o.tool_choice, undefined, "对象形式指向不存在的工具：必须删，否则网关 400")
})

test("R14-2 空 tools 数组时字符串 tool_choice 保留", { timeout: 10000 }, () => {
  const b = JSON.parse(fixChatBody(JSON.stringify({ tools: [], tool_choice: "auto", messages: [] })).text)
  assert.equal("tools" in b, false)
  assert.equal(b.tool_choice, "auto")
})

// ═══════════ R14-3：中文工具名不碰撞 ═══════════
test("R14-3 两个中文工具名不再压成同一串（不丢工具）", { timeout: 10000 }, () => {
  const mk = (name) => ({ type: "function", function: { name, description: "d", parameters: { type: "object", properties: {} } } })
  const r = fixChatBody(JSON.stringify({ tools: [mk("查询天气"), mk("查询股票")], messages: [] }))
  const body = JSON.parse(r.text)
  assert.equal(body.tools.length, 2, "两个不同中文名必须都保留")
  assert.deepEqual(r.dropped, [])
  const names = body.tools.map((t) => t.function.name)
  assert.notEqual(names[0], names[1], "规范化后仍必须互不相同")
  for (const n of names) assert.match(n, /^[A-Za-z0-9_-]{1,64}$/, "规范化结果必须满足网关字符集")
})

test("R14-3 tool_choice 指向中文工具时命中同一条（不会调错工具）", { timeout: 10000 }, () => {
  const mk = (name) => ({ type: "function", function: { name, description: "d", parameters: { type: "object", properties: {} } } })
  const r = fixChatBody(JSON.stringify({
    tools: [mk("查询天气"), mk("查询股票")],
    tool_choice: { type: "function", function: { name: "查询股票" } },
    messages: [],
  }))
  const body = JSON.parse(r.text)
  const names = body.tools.map((t) => t.function.name)
  assert.equal(names.length, 2)
  const chosen = body.tool_choice?.function?.name
  assert.ok(chosen, "tool_choice 不该被删")
  assert.equal(chosen, names[1], "必须指向「查询股票」规范化后的名字，而不是第一条")
  assert.notEqual(chosen, names[0])
})

test("R14-3 ASCII 非法字符仍按旧口径压 _（get.weather → get_weather）", { timeout: 10000 }, () => {
  const body = JSON.parse(fixChatBody(JSON.stringify({
    tools: [{ type: "function", function: { name: "get.weather", parameters: { type: "object", properties: {} } } }],
    messages: [],
  })).text)
  assert.equal(body.tools[0].function.name, "get_weather")
})

test("R14-3 超长工具名截断后不碰撞（hash 后缀）", { timeout: 10000 }, () => {
  const long = "a".repeat(80)
  const mk = (name) => ({ type: "function", function: { name, parameters: { type: "object", properties: {} } } })
  const r = fixChatBody(JSON.stringify({ tools: [mk(`${long}1`), mk(`${long}2`)], messages: [] }))
  const body = JSON.parse(r.text)
  assert.equal(body.tools.length, 2, "截断后重名会丢工具，必须靠 hash 后缀区分")
  for (const t of body.tools) assert.ok(t.function.name.length <= 64)
})

// ═══════════ R14-4：cli restore --uid=X ═══════════
const NODE = process.execPath
const CLI = join(REPO, "scripts", "cli.mjs")

function seedHost({ backups = [], home } = {}) {
  const magpieHome = mkdtempSync(join(home, "magpie-"))
  const cacheDir = join(home, ".cache", "magpie")
  mkdirSync(cacheDir, { recursive: true })
  // 宿主 auth：留一条别的 provider，验证不会被误改
  const authPath = join(magpieHome, "plugin-auth.json")
  writeFileSync(authPath, JSON.stringify({ other: { key: "keep-me" } }), "utf8")
  for (const b of backups) writeFileSync(join(cacheDir, `dumate-auth-${b.uid}.json`), JSON.stringify(b), "utf8")
  return { magpieHome, authPath }
}

function runCli(args, env) {
  return spawnSync(NODE, [CLI, ...args], {
    cwd: REPO,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 20000,
  })
}

test("R14-4 restore --uid=<不存在> → 报错退出，不恢复任何账号", { timeout: 30000 }, () => {
  const home = mkdtempSync(join(HOME_DIR, "r14-cli-"))
  const { magpieHome, authPath } = seedHost({ home, backups: [{ uid: "u1", cookieHeader: "c1" }, { uid: "u2", cookieHeader: "c2" }] })
  const before = readFileSync(authPath, "utf8")
  const r = runCli(["restore", "--uid=NO_SUCH_UID_XYZ"], { USERPROFILE: home, HOME: home, MAGPIE_HOME: magpieHome })
  assert.equal(r.status, 1, `等号形式必须被解析到（旧版会当成全量恢复并退出 0）\n${r.stdout}${r.stderr}`)
  assert.match(r.stdout, /没有 uid=NO_SUCH_UID_XYZ/, r.stdout)
  assert.equal(readFileSync(authPath, "utf8"), before, "宿主 auth 不得被写")
})

test("R14-4 restore --uid=<存在> 等号形式只恢复那一个账号", { timeout: 30000 }, () => {
  const home = mkdtempSync(join(HOME_DIR, "r14-cli2-"))
  const { magpieHome, authPath } = seedHost({ home, backups: [{ uid: "u1", cookieHeader: "c1" }, { uid: "u2", cookieHeader: "c2" }] })
  const r = runCli(["restore", "--uid=u1"], { USERPROFILE: home, HOME: home, MAGPIE_HOME: magpieHome })
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`)
  const host = JSON.parse(readFileSync(authPath, "utf8"))
  const uids = Object.values(host).map((v) => v?.uid).filter(Boolean)
  assert.deepEqual(uids, ["u1"], `只该恢复 u1，实际 ${JSON.stringify(uids)}`)
  assert.equal(host.other.key, "keep-me", "别的 provider 账号不得被动")
})

test("R14-4 restore --uid （空格形式）行为不变", { timeout: 30000 }, () => {
  const home = mkdtempSync(join(HOME_DIR, "r14-cli3-"))
  const { magpieHome, authPath } = seedHost({ home, backups: [{ uid: "u1", cookieHeader: "c1" }, { uid: "u2", cookieHeader: "c2" }] })
  const r = runCli(["restore", "--uid", "u2"], { USERPROFILE: home, HOME: home, MAGPIE_HOME: magpieHome })
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`)
  const host = JSON.parse(readFileSync(authPath, "utf8"))
  assert.deepEqual(Object.values(host).map((v) => v?.uid).filter(Boolean), ["u2"])
})

test("R14-4 restore --uid= （空值）→ 报错，不得全量恢复", { timeout: 30000 }, () => {
  const home = mkdtempSync(join(HOME_DIR, "r14-cli4-"))
  const { magpieHome, authPath } = seedHost({ home, backups: [{ uid: "u1", cookieHeader: "c1" }] })
  const before = readFileSync(authPath, "utf8")
  const r = runCli(["restore", "--uid="], { USERPROFILE: home, HOME: home, MAGPIE_HOME: magpieHome })
  assert.equal(r.status, 1, `${r.stdout}${r.stderr}`)
  assert.match(r.stdout, /缺少值/)
  assert.equal(readFileSync(authPath, "utf8"), before)
})
