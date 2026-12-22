// wiring-cov.test.mjs — 覆盖率驱动只读审计：把 index.mjs 未覆盖行驱动起来。
// 隔离：home/fixture/gate 全在临时目录；fakeFetch 拦截一切出站；不启动真实浏览器。
import { test } from "node:test"
import assert from "node:assert/strict"
import { pathToFileURL, fileURLToPath } from "node:url"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCipheriv, randomBytes } from "node:crypto"

const REPO = fileURLToPath(new URL("..", import.meta.url))
const WORK = mkdtempSync(join(tmpdir(), "cov-wiring-run-"))
const HOME = join(WORK, "home")
const FIXTURE = join(WORK, "fixture")
mkdirSync(HOME, { recursive: true })
mkdirSync(FIXTURE, { recursive: true })

// 必须在 dynamic import 之前定好 home 与 chat.mjs 的模块级 env 旋钮。
process.env.USERPROFILE = HOME
process.env.HOME = HOME
process.env.DUMATE_USER_DATA_DIR = FIXTURE
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "0"
process.env.MAGPIE_DUMATE_BACKOFF_BASE_MS = "0"
process.env.MAGPIE_DUMATE_GATE_FILE = "0"
process.env.MAGPIE_DUMATE_GATE_DIR = join(WORK, "gates")
process.env.MAGPIE_DUMATE_UPSTREAM_TIMEOUT_MS = "8000"
process.env.MAGPIE_DUMATE_BODY_IDLE_MS = "8000"
process.env.MAGPIE_DUMATE_ERROR_BODY_MS = "8000"

const { DumateAuthPlugin, _internal } = await import(pathToFileURL(join(REPO, "index.mjs")).href)
const { saveAuthBackup, authBackupFile, readAuthBackup } = await import(pathToFileURL(join(REPO, "src", "auth-store.mjs")).href)
const { parseCookieHeader, buildCookieHeader } = await import(pathToFileURL(join(REPO, "src", "cookie.mjs")).href)

const DESKTOP_TTL = 12 * 60 * 60_000
const BROWSER_TTL = 7 * 24 * 60 * 60_000
const CONSOLE = "https://console.bce.baidu.com"
const GATEWAY = "https://dumate-svc.baidu.com/gateway/apis/v1"

// ── 桌面 fixture：AES-256-GCM（iv12+tag16+ct，base64），明文是 cookie 数组 JSON ──
const KEY = randomBytes(32)
function enc(cookies) {
  const iv = randomBytes(12)
  const c = createCipheriv("aes-256-gcm", KEY, iv)
  const ct = Buffer.concat([c.update(JSON.stringify(cookies), "utf8"), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64")
}
function sessCookies(uid, sess, csrf) {
  return [
    { name: "bce-sessionid", value: sess, domain: ".bce.baidu.com", path: "/", secure: true, httpOnly: true },
    { name: "bce-user-info", value: csrf, domain: ".bce.baidu.com", path: "/" },
    { name: "BAIDUID", value: "bid-" + uid, domain: ".baidu.com", path: "/" },
  ]
}
function writeDesktop(profiles, activeId = "p1") {
  writeFileSync(join(FIXTURE, ".cookie-key"), KEY)
  writeFileSync(join(FIXTURE, "auth.json"), JSON.stringify({ activeProfileId: activeId, accountProfiles: profiles }))
}
const P1 = { profileId: "p1", bceAccountId: "uid1", bceUserId: "u1", displayName: "账号一", loginType: "bce", encryptedCookies: enc(sessCookies("uid1", "sess1", "csrf1")) }
const P2 = { profileId: "p2", bceAccountId: "uid2", bceUserId: "u2", displayName: "账号二", loginType: "bce", encryptedCookies: enc(sessCookies("uid2", "sess2", "csrf2")) }
writeDesktop([P1, P2])

// ── fakeFetch：按 pathname 路由，state 可被每个 test 覆写 ──
const okJson = (result) => new Response(JSON.stringify({ code: 0, result }), { status: 200, headers: { "content-type": "application/json" } })
const state = {}
const calls = []
function resetState() {
  for (const k of Object.keys(state)) delete state[k]
  calls.length = 0
  state.userInfo = () => okJson({ bceAccountId: "uid1", displayName: "账号一" })
  state.token = () => okJson({ token: "tok-" + randomBytes(4).toString("hex"), expired_at: new Date(Date.now() + 3600e3).toISOString() })
  // 网关 /models 与 /chat/completions 是 OpenAI 裸格式（不是 console 的 {code,result} 信封）
  state.models = () => new Response(JSON.stringify({ object: "list", data: [
    { id: "deepseek-v41-flash", name: "DS Flash", limit: { input: 1000000, output: 384000 }, modalities: { input: ["text", "image"], output: ["text"] } },
    { id: "some-non-main", name: "NonMain", limit: { input: 10000, output: 2000 }, modalities: { input: ["text"], output: ["text"] } },
  ] }), { status: 200, headers: { "content-type": "application/json" } })
  state.chat = () => new Response(JSON.stringify({ id: "chatcmpl-x", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "你好" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } })
  state.quota = () => okJson({ isSubscribed: true, totalPoints: 1000, usedPoints: 250, subscription: [{ packageType: "plan_pro", status: "active", product: "dumate", totalPoints: 1000, usedPoints: 250 }] })
  state.bonusInfo = () => okJson({ claimedToday: true, totalPoints: 100 })
  state.bonus = () => okJson({})
  state.guide = () => okJson({})
  state.activate = () => okJson({ status: "not_new", points: 0 })
  state.tasks = () => okJson({ list: [] })
  state.draw = () => okJson({ remaining: 0 })
}
resetState()
const fakeFetch = async (url, init = {}) => {
  const u = new URL(url)
  if (u.pathname === "/client-version") return new Response(JSON.stringify({ code: 0, result: { min: "1.0.100" } }), { status: 200, headers: { "content-type": "application/json" } })
  calls.push({ url, method: init.method ?? "GET", body: init.body, headers: init.headers })
  const p = u.pathname
  if (p === "/api/dumate/user/info") return state.userInfo(u, init)
  if (p === "/api/dumate/app/token/get") return state.token(u, init)
  if (p === "/gateway/apis/v1/models") return state.models(u, init)
  if (p === "/gateway/apis/v1/chat/completions") return state.chat(u, init)
  if (p === "/api/dumate/points/quota_overview") return state.quota(u, init)
  if (p === "/api/dumate/points/loginBonusInfo") return state.bonusInfo(u, init)
  if (p === "/api/dumate/points/loginBonus") return state.bonus(u, init)
  if (p === "/api/dumate/new_user_guide/action") return state.guide(u, init)
  if (p === "/api/dumate/membership/activate") return state.activate(u, init)
  if (p.startsWith("/api/dumate/task")) return state.tasks(u, init)
  if (p.startsWith("/api/dumate/draw") || p.startsWith("/api/dumate/lottery")) return state.draw(u, init)
  return new Response(JSON.stringify({ code: 404, message: "no route " + p }), { status: 404, headers: { "content-type": "application/json" } })
}

const OPTS = { auto_tasks: false, auto_draw: false, device_mode: false, show_all_models: false, body_dedupe: true }
function makePlugin(optOverrides = {}, ctxExtra = {}) {
  const opts = { ...OPTS, ...optOverrides }
  const ctx = { magpie: { option: (provider, key) => opts[key] }, ...ctxExtra }
  return DumateAuthPlugin(ctx, { fetch: fakeFetch })
}
const authOf = (success) => ({ access: success.access, refresh: success.refresh, expires: success.expires, accountId: success.accountId, uid: success.uid, metadata: success.metadata })
const manualCookie = "BAIDUID=bidm; bce-sessionid=sessm; bce-user-info=csrfm"
const T = { timeout: 10000 }

// ════════════ 组 1：桌面导入（57 / 143-185 / 255-311 / 110-118）════════════
test("desktop prompts getter：>1 profile 给 select", T, async () => {
  writeDesktop([P1, P2])
  const plugin = await makePlugin()
  const m = plugin.auth.methods[0]
  const prompts = m.prompts
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].type, "select")
  assert.equal(prompts[0].options.length, 2)
  assert.deepEqual(prompts[0].options.map((o) => o.value), ["p1", "p2"])
})

test("desktop prompts getter：<=1 profile 给空", T, async () => {
  writeDesktop([P1])
  const plugin = await makePlugin()
  assert.deepEqual(plugin.auth.methods[0].prompts, [])
  writeDesktop([P1, P2])
})

test("desktop ask：无 profileId 且多账号 → select；有 profileId → null", T, async () => {
  writeDesktop([P1, P2])
  const plugin = await makePlugin()
  const m = plugin.auth.methods[0]
  const a = await m.ask({})
  assert.equal(a.type, "select")
  assert.equal(a.options.length, 2)
  assert.equal(await m.ask({ profileId: "p1" }), null)
})

test("desktop authorize 形状 + callback 选 active 成功（source desktop / 12h TTL）", T, async () => {
  writeDesktop([P1, P2], "p2")
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uid2", displayName: "账号二" })
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[0].authorize({})
  assert.equal(az.method, "auto")
  assert.equal(az.opened, true)
  assert.equal(typeof az.callback, "function")
  const r = await az.callback()
  assert.equal(r.type, "success")
  assert.equal(r.metadata.source, "desktop")
  assert.equal(r.uid, "uid2")
  assert.ok(r.access.startsWith("cookie:"))
  assert.ok(r.expires >= Date.now() + DESKTOP_TTL - 5000, "desktop 源用 12h TTL")
  assert.ok(r.expires <= Date.now() + DESKTOP_TTL + 5000)
  assert.equal(r.metadata.profileId, "p2")
})

test("desktop callback：指定 profileId 成功（驱动 finishLogin 全链 + 备份）", T, async () => {
  writeDesktop([P1, P2], "p1")
  resetState()
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[0].authorize({ profileId: "p1" })
  const r = await az.callback()
  assert.equal(r.type, "success")
  assert.equal(r.uid, "uid1")
  assert.equal(r.metadata.csrftoken, "csrf1")
  // 自持备份已写入（170-180）
  const bk = readAuthBackup("uid1")
  assert.ok(bk, "登录成功应写凭据备份")
  assert.equal(bk.cookieHeader, r.metadata.cookieHeader)
  assert.equal(bk.source, "desktop")
})

test("desktop callback：无登录态 → failed 未找到", T, async () => {
  const empty = join(WORK, "empty-" + randomBytes(3).toString("hex"))
  mkdirSync(empty, { recursive: true })
  process.env.DUMATE_USER_DATA_DIR = empty
  resetState()
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[0].authorize({})
  const r = await az.callback()
  assert.equal(r.type, "failed")
  assert.match(r.error, /未找到/)
  process.env.DUMATE_USER_DATA_DIR = FIXTURE
})

test("desktop callback：解密失败（坏 key）→ failed 解密失败或为空", T, async () => {
  writeDesktop([P1, P2])
  writeFileSync(join(FIXTURE, ".cookie-key"), randomBytes(32)) // 换一把错钥
  resetState()
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[0].authorize({})
  const r = await az.callback()
  assert.equal(r.type, "failed")
  assert.match(r.error, /解密失败|为空/)
  writeFileSync(join(FIXTURE, ".cookie-key"), KEY)
})

test("desktop callback：所选 profileId 不存在 → failed", T, async () => {
  writeDesktop([P1, P2])
  resetState()
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[0].authorize({ profileId: "nope" })
  const r = await az.callback()
  assert.equal(r.type, "failed")
  assert.match(r.error, /所选账号不存在/)
})

test("finishLogin：缺会话 Cookie → failed 缺少", T, async () => {
  const bad = { profileId: "p9", bceAccountId: "uid9", displayName: "x", loginType: "bce", encryptedCookies: enc([{ name: "BAIDUID", value: "only", domain: ".baidu.com" }]) }
  writeDesktop([bad], "p9")
  resetState()
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[0].authorize({ profileId: "p9" })
  const r = await az.callback()
  assert.equal(r.type, "failed")
  assert.match(r.error, /缺少/)
  writeDesktop([P1, P2])
})

test("finishLogin：user/info 网络错误 → failed 登录校验失败", T, async () => {
  writeDesktop([P1, P2])
  resetState()
  state.userInfo = () => { throw Object.assign(new Error("conn reset"), { name: "TypeError", network: true }) }
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[0].authorize({ profileId: "p1" })
  const r = await az.callback()
  assert.equal(r.type, "failed")
  assert.match(r.error, /登录校验失败/)
})

test("finishLogin：user/info 无 bceAccountId 且 profile 也无 → failed 无法确定身份", T, async () => {
  const noUid = { profileId: "p0", bceAccountId: "", displayName: "", loginType: "bce", encryptedCookies: enc(sessCookies("x", "sess0", "csrf0")) }
  writeDesktop([noUid], "p0")
  resetState()
  state.userInfo = () => okJson({}) // result 无 bceAccountId
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[0].authorize({ profileId: "p0" })
  const r = await az.callback()
  assert.equal(r.type, "failed")
  assert.match(r.error, /bceAccountId/)
  writeDesktop([P1, P2])
})

test("finishLogin：user/info 302 + Set-Cookie 轮换 → access 用合并后的新头", T, async () => {
  writeDesktop([P1, P2])
  resetState()
  let n = 0
  state.userInfo = () => {
    n++
    if (n === 1) return new Response("", { status: 302, headers: { "location": "https://login.bce.baidu.com/", "set-cookie": "bce-sessionid=NEWSESS; Path=/" } })
    return okJson({ bceAccountId: "uid1", displayName: "账号一" })
  }
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[0].authorize({ profileId: "p1" })
  const r = await az.callback()
  assert.equal(r.type, "success")
  assert.match(r.access, /bce-sessionid=NEWSESS/, "302 合并后 access 应带新 sessionid")
})

// ════════════ 组 2：手动粘贴 Cookie（356-367 / 143-185 source manual / 58）════════════
test("manual authorize 形状：url 空 + method auto + callback", T, async () => {
  const plugin = await makePlugin()
  const m = plugin.auth.methods[2]
  const az = await m.authorize({ cookie: manualCookie })
  assert.equal(az.url, "")
  assert.equal(az.method, "auto")
  assert.equal(typeof az.callback, "function")
})

test("manual callback(code)：合法 Cookie → success（source manual / 7d TTL）", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const r = await az.callback(manualCookie)
  assert.equal(r.type, "success")
  assert.equal(r.metadata.source, "manual")
  assert.equal(r.uid, "uidm")
  assert.ok(r.expires >= Date.now() + BROWSER_TTL - 5000, "manual 源用 7d TTL")
  assert.equal(r.metadata.csrftoken, "csrfm")
})

test("manual callback()：code 缺省回退 inputs.cookie", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const r = await az.callback()
  assert.equal(r.type, "success")
  assert.equal(r.uid, "uidm")
})

test("manual callback：空/非法 Cookie → failed 缺少", T, async () => {
  resetState()
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: "" })
  const r = await az.callback("")
  assert.equal(r.type, "failed")
  assert.match(r.error, /缺少/)
})

test("manual callback：只有 BAIDUID 无会话 → failed", T, async () => {
  resetState()
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: "BAIDUID=abc" })
  const r = await az.callback("BAIDUID=abc")
  assert.equal(r.type, "failed")
})

// ════════════ 组 3：浏览器登录失败路径（326-328 / 338-340）════════════
// 不启动真实浏览器：把 process.platform 置 linux + temp home → findBrowser() 返回 null。
test("browser callback：无可用浏览器 → failed（catch 路径）", T, async () => {
  const prev = process.platform
  Object.defineProperty(process, "platform", { value: "linux", configurable: true })
  try {
    resetState()
    const plugin = await makePlugin()
    const az = await plugin.auth.methods[1].authorize()
    assert.equal(az.method, "auto")
    const r = await az.callback()
    assert.equal(r.type, "failed")
    assert.match(r.error, /Chromium|浏览器/)
  } finally {
    Object.defineProperty(process, "platform", { value: prev, configurable: true })
  }
})

// ════════════ 组 4：refresh（404-407 desktop 轮换 + browser/manual 各支）════════════
test("refresh desktop：Cookie 轮换 → 新 access/metadata，无 type:success", T, async () => {
  writeDesktop([P1, P2])
  resetState()
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[0].authorize({ profileId: "p1" })
  const succ = await az.callback()
  const auth = authOf(succ)
  // 桌面客户端轮换 cookie
  const rotated = { ...P1, encryptedCookies: enc(sessCookies("uid1", "sess1-ROT", "csrf1-ROT")) }
  writeDesktop([rotated, P2])
  const fresh = await plugin.auth.refresh(auth)
  assert.ok(fresh, "轮换应续期")
  assert.equal(fresh.type, undefined, "refresh 合并语义绝不带 type:success")
  assert.match(fresh.access, /sess1-ROT/)
  assert.equal(fresh.metadata.csrftoken, "csrf1-ROT")
  assert.ok(fresh.expires > Date.now())
  writeDesktop([P1, P2])
})

test("refresh desktop：Cookie 未变 → 仅顺延 expires", T, async () => {
  writeDesktop([P1, P2])
  resetState()
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[0].authorize({ profileId: "p1" })
  const auth = authOf(await az.callback())
  const fresh = await plugin.auth.refresh(auth)
  assert.ok(fresh)
  assert.ok(fresh.expires > Date.now())
  assert.equal(fresh.access, undefined)
})

test("refresh desktop：profile 匹配不上 → undefined", T, async () => {
  writeDesktop([P1, P2])
  resetState()
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[0].authorize({ profileId: "p1" })
  const auth = authOf(await az.callback())
  writeDesktop([P2], "p2") // p1 消失
  const fresh = await plugin.auth.refresh(auth)
  assert.equal(fresh, undefined)
  writeDesktop([P1, P2])
})

test("refresh manual：Cookie 有效且未变 → 顺延 expires", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  const fresh = await plugin.auth.refresh(auth)
  assert.ok(fresh)
  assert.ok(fresh.expires >= Date.now() + BROWSER_TTL - 5000)
})

test("refresh manual：user/info 网络错误 → undefined（保留旧登录）", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  state.userInfo = () => { throw Object.assign(new Error("net down"), { network: true, signIn: "kept", status: 0 }) }
  const fresh = await plugin.auth.refresh(auth)
  assert.equal(fresh, undefined)
})

test("refresh manual：user/info 会话失效 → throw signIn expired", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  state.userInfo = () => new Response(JSON.stringify({ code: 10001, message: "登录凭证已过期" }), { status: 200, headers: { "content-type": "application/json" } })
  await assert.rejects(() => plugin.auth.refresh(auth), (e) => e?.signIn === "expired")
})

test("refresh manual：Cookie 换成另一个账号 → undefined（不串号）", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  state.userInfo = () => okJson({ bceAccountId: "OTHER", displayName: "别人" })
  const fresh = await plugin.auth.refresh(auth)
  assert.equal(fresh, undefined)
})

test("refresh：无 cookieHeader → undefined", T, async () => {
  const plugin = await makePlugin()
  assert.equal(await plugin.auth.refresh({ access: "", metadata: {} }), undefined)
})

// ── 缺陷探针：browser/manual 续期后自持备份的 expires 是否跟着更新 ──
test("DEFECT refresh manual 续期后自持备份 expires 应同步（当前只轮换 Cookie 才同步）", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const succ = await az.callback(manualCookie)
  const auth = authOf(succ)
  const bkFile = authBackupFile("uidm")
  const E0 = JSON.parse(readFileSync(bkFile, "utf8")).expires // 登录时写入的备份 expires
  await new Promise((r) => setTimeout(r, 60)) // 让续期时刻明确晚于登录时刻
  const fresh = await plugin.auth.refresh(auth) // Cookie 未变的成功续期
  assert.ok(fresh && fresh.expires > Date.now(), "宿主侧 expires 已续期")
  const E1 = JSON.parse(readFileSync(bkFile, "utf8")).expires // 续期后再读备份
  assert.ok(E1 >= fresh.expires,
    `续期后自持备份 expires 应同步到 ${fresh.expires}，实际仍停在登录时的 ${E0}（差 ${fresh.expires - E1}ms）。` +
    `Cookie 长期不变时每次续期都不更新备份，差距累积到 7 天后 restore 会写回已过期记录。`)
})

test("DEFECT 后果：备份 expires 老化后，一次成功续期仍不修复 → restore 写回过期记录", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  const bkFile = authBackupFile("uidm")
  const bk0 = JSON.parse(readFileSync(bkFile, "utf8"))
  bk0.expires = Date.now() - 1000 // 模拟稳定会话 7 天后：备份 expires 已过期（Cookie 仍有效）
  writeFileSync(bkFile, JSON.stringify(bk0))
  const fresh = await plugin.auth.refresh(auth)
  assert.ok(fresh && fresh.expires > Date.now(), "宿主侧已续期")
  const bk1 = JSON.parse(readFileSync(bkFile, "utf8"))
  assert.ok(bk1.expires > Date.now(),
    `成功续期应把自持备份 expires 修复为有效值，实际仍是过期值 ${bk1.expires}；宿主丢凭据后 CLI restore（expires||now+7d）会写回这条已过期记录。`)
})

// ════════════ 组 5：loader（499-513 / 83-84 optionRaw / chat 装配）════════════
test("loader：未登录 → 401 signIn expired", T, async () => {
  const plugin = await makePlugin()
  const l = await plugin.auth.loader(async () => null)
  const res = await l.fetch(GATEWAY + "/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("loader：凭据损坏（access 非 cookie 且无 metadata）→ 401", T, async () => {
  const plugin = await makePlugin()
  const l = await plugin.auth.loader(async () => ({ access: "garbage", metadata: {} }))
  const res = await l.fetch(GATEWAY + "/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
})

test("loader：合法凭据 → chat 200（驱动 deviceIdFor 缓存 + optionRaw + createChatFetch）", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  const l = await plugin.auth.loader(async () => auth)
  assert.equal(l.baseURL, GATEWAY)
  const res = await l.fetch(GATEWAY + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "deepseek-v41-flash", messages: [{ role: "user", content: "hi" }], max_tokens: 50 }),
  })
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.ok(j.choices?.[0]?.message?.content)
  // 确实打了 token/get 与 chat
  assert.ok(calls.some((c) => c.url.includes("/app/token/get")))
  assert.ok(calls.some((c) => c.url.includes("/chat/completions")))
})

test("loader：body_dedupe=false 运行时生效（optionRaw 现读，相邻重复消息不被折叠）", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  let captured = null
  state.chat = (u, init) => { captured = init.body; return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), { status: 200, headers: { "content-type": "application/json" } }) }
  const plugin = await makePlugin({ body_dedupe: false })
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  const l = await plugin.auth.loader(async () => auth)
  const dup = { role: "user", content: "重复内容XYZ".repeat(150) } // >1024B，越过 slim 快路径
  await l.fetch(GATEWAY + "/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "deepseek-v41-flash", messages: [dup, dup] }) })
  const sent = JSON.parse(captured)
  assert.equal(sent.messages.length, 2, "body_dedupe=false 时不应折叠重复消息")
})

test("loader：body_dedupe=true 折叠相邻逐字节重复消息", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  let captured = null
  state.chat = (u, init) => { captured = init.body; return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), { status: 200, headers: { "content-type": "application/json" } }) }
  const plugin = await makePlugin({ body_dedupe: true })
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  const l = await plugin.auth.loader(async () => auth)
  const dup = { role: "user", content: "重复内容XYZ".repeat(150) }
  await l.fetch(GATEWAY + "/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "deepseek-v41-flash", messages: [dup, dup] }) })
  const sent = JSON.parse(captured)
  assert.ok(sent.messages.length < 2, "body_dedupe=true 应折叠相邻重复")
})

test("loader + optionRaw catch：option 抛错时 slimBody 兜底为开（83-84 catch）", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  let captured = null
  state.chat = (u, init) => { captured = init.body; return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), { status: 200, headers: { "content-type": "application/json" } }) }
  const ctx = { magpie: { option: (p, k) => { if (k === "body_dedupe") throw new Error("option boom"); return OPTS[k] } } }
  const plugin = await DumateAuthPlugin(ctx, { fetch: fakeFetch })
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  const l = await plugin.auth.loader(async () => auth)
  const dup = { role: "user", content: "重复内容XYZ".repeat(150) }
  await l.fetch(GATEWAY + "/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "deepseek-v41-flash", messages: [dup, dup] }) })
  const sent = JSON.parse(captured)
  assert.ok(sent.messages.length < 2, "option 抛错 → optionRaw undefined → !==false → slim 开")
})

// ── 设备 ID 不可用：platform=linux + machine 模式 + 干净 home + 受控无效 package.json ──
// addon Worker 以 eval 启动，按 CWD 的 package.json 定模块格式；放一个无效 package.json
// 并 chdir 过去 → Worker 确定性失败；linux 跳过 reg；干净 home 无 persisted/client → 全链失败。
test("loader：设备 ID 不可用 → 502 kept（120-122 catch + 500-513）", T, async () => {
  const prevPlatform = process.platform
  const prevHome = process.env.USERPROFILE
  const prevCwd = process.cwd()
  const freshHome = join(WORK, "devfail-" + randomBytes(3).toString("hex"))
  mkdirSync(freshHome, { recursive: true })
  writeFileSync(join(freshHome, "package.json"), "{ invalid json to fail addon worker eval")
  Object.defineProperty(process, "platform", { value: "linux", configurable: true })
  process.env.USERPROFILE = freshHome
  process.env.HOME = freshHome
  process.env.DUMATE_USER_DATA_DIR = join(freshHome, "no-client")
  process.chdir(freshHome)
  try {
    resetState()
    state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
    const plugin = await makePlugin({ device_mode: true }) // machine 模式
    const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
    const succ = await az.callback(manualCookie)
    const auth = authOf(succ)
    const l = await plugin.auth.loader(async () => auth)
    const res = await l.fetch(GATEWAY + "/chat/completions", { method: "POST", body: "{}" })
    assert.equal(res.status, 502)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    const j = await res.json()
    assert.match(j.error.message, /设备 ID 不可用/)
    assert.equal(await plugin.auth.refresh(auth), undefined)
    const cat = await plugin.provider.models({}, { auth })
    assert.ok(cat["deepseek-v41-flash"], "设备不可用 → 静态兜底")
  } finally {
    process.chdir(prevCwd)
    Object.defineProperty(process, "platform", { value: prevPlatform, configurable: true })
    process.env.USERPROFILE = prevHome
    process.env.HOME = prevHome
    process.env.DUMATE_USER_DATA_DIR = FIXTURE
  }
})

// 第二条确定性路径：宿主注入 ctx.dumate.deviceIdFor 返回空 → loader 同样 502（107-109 + 501-513）
test("loader：ctx.dumate.deviceIdFor 返回空 → 502 kept", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin({}, { dumate: { deviceIdFor: async () => "" } })
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  const l = await plugin.auth.loader(async () => auth)
  const res = await l.fetch(GATEWAY + "/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 502)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

// ════════════ 组 6：usage / checkin 装配（534-539 / 128-134）════════════
test("usage：登录 → 积分窗口 used%（consoleApiFor 装配）", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  const u = await plugin.auth.usage(async () => auth, {})
  assert.ok(u.windows?.length >= 1)
  assert.equal(u.windows[0].used, 25)
  assert.match(u.note, /剩余/)
})

test("usage：未登录 → error signIn expired", T, async () => {
  const plugin = await makePlugin()
  const u = await plugin.auth.usage(async () => null, {})
  assert.equal(u.signIn, "expired")
})

test("checkin：今日已签到 + 关任务/抽奖 → claimed", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin({ auto_tasks: false, auto_draw: false })
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  const r = await plugin.auth.checkin(async () => auth, {})
  assert.equal(r.outcome, "claimed")
  assert.match(r.message, /今日已签到/)
})

test("checkin：未登录 → ineligible", T, async () => {
  const plugin = await makePlugin()
  const r = await plugin.auth.checkin(async () => null, {})
  assert.equal(r.outcome, "ineligible")
})

// ════════════ 组 7：provider.models（571-573 / show_all / 三态）════════════
test("models：live 成功 → 默认只列主力（过滤 non-main）", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin({ show_all_models: false })
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  const cat = await plugin.provider.models({}, { auth })
  assert.ok(cat["deepseek-v41-flash"])
  assert.equal(cat["some-non-main"], undefined, "默认过滤非主力")
  assert.equal(cat[Symbol.for("magpie.fellBack")], undefined, "live 成功不应挂 fellBack")
})

test("models：show_all_models=true → 含非主力", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin({ show_all_models: true })
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  const cat = await plugin.provider.models({}, { auth })
  assert.ok(cat["some-non-main"], "show_all 应列全部 live")
})

test("models：/models 401 → throw signIn expired（571）", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  state.models = () => new Response("{}", { status: 401 })
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  await assert.rejects(() => plugin.provider.models({}, { auth }), (e) => e?.signIn === "expired")
})

test("models：/models 500 → 静态兜底 fellBack（572）", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  state.models = () => new Response("{}", { status: 500 })
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  const cat = await plugin.provider.models({}, { auth })
  assert.ok(cat["deepseek-v41-flash"])
  assert.equal(cat[Symbol.for("magpie.fellBack")], true)
})

test("models：live 全非主力 → 过滤后空 → 静态兜底（566）", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  state.models = () => okJson({ data: [{ id: "some-non-main", name: "x", limit: { input: 1000, output: 100 }, modalities: { input: ["text"], output: ["text"] } }] })
  const plugin = await makePlugin({ show_all_models: false })
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  const cat = await plugin.provider.models({}, { auth })
  assert.ok(cat["deepseek-v41-flash"])
  assert.equal(cat[Symbol.for("magpie.fellBack")], true)
})

test("models：无 auth → 静态兜底（554）", T, async () => {
  const plugin = await makePlugin()
  const cat = await plugin.provider.models({}, {})
  assert.ok(cat["deepseek-v41-flash"])
  assert.equal(cat[Symbol.for("magpie.fellBack")], true)
})

test("models：换 token 网络失败（非 expired）→ catch 静态兜底（572-573）", T, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  state.token = () => { throw Object.assign(new Error("net down"), { network: true, signIn: "kept", status: 0 }) }
  const plugin = await makePlugin()
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const auth = authOf(await az.callback(manualCookie))
  const cat = await plugin.provider.models({}, { auth })
  assert.ok(cat["deepseek-v41-flash"])
  assert.equal(cat[Symbol.for("magpie.fellBack")], true)
})

// ════════════ 组 8：chat.headers（579-581）════════════
test("chat.headers：dumate + sessionID → 写 x-dumate-session-id", T, async () => {
  const plugin = await makePlugin()
  const output = { headers: {} }
  await plugin["chat.headers"]({ model: { providerID: "dumate" }, sessionID: "sess-abc" }, output)
  assert.equal(output.headers["x-dumate-session-id"], "sess-abc")
})

test("chat.headers：超长 sessionID 截断 128", T, async () => {
  const plugin = await makePlugin()
  const output = { headers: {} }
  await plugin["chat.headers"]({ provider: { info: { id: "dumate" } }, sessionID: "x".repeat(300) }, output)
  assert.equal(output.headers["x-dumate-session-id"].length, 128)
})

test("chat.headers：非 dumate / 无 sessionID → 不写", T, async () => {
  const plugin = await makePlugin()
  const o1 = { headers: {} }
  await plugin["chat.headers"]({ model: { providerID: "other" }, sessionID: "s" }, o1)
  assert.equal(o1.headers["x-dumate-session-id"], undefined)
  const o2 = { headers: {} }
  await plugin["chat.headers"]({ model: { providerID: "dumate" } }, o2)
  assert.equal(o2.headers["x-dumate-session-id"], undefined)
})

// ════════════ 组 9：device_mode 选项分支 ════════════
test("device_mode=true → machine 模式（win32 经 MachineGuid 派生，virtual:false）", { ...T, skip: process.platform !== "win32" }, async () => {
  resetState()
  state.userInfo = () => okJson({ bceAccountId: "uidm", displayName: "手动号" })
  const plugin = await makePlugin({ device_mode: true })
  const az = await plugin.auth.methods[2].authorize({ cookie: manualCookie })
  const succ = await az.callback(manualCookie)
  assert.equal(succ.type, "success")
  // machine 模式设备 ID 形如 1|windows.<64hex>
  const dev = await import(pathToFileURL(join(REPO, "src", "device.mjs")).href)
  const r = await dev.getDeviceIdForAccount("uidm", { mode: "machine" })
  assert.equal(r.virtual, false)
  assert.match(r.id, /^1\|windows\.[0-9a-f]{64}$/)
})
