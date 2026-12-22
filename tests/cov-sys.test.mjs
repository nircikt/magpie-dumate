// tests/sys-cov.test.mjs —— 覆盖率驱动只读审计（cov-sys）
// 目标：驱动 device/cli/schema-fix/usage/body-slim 的精确未覆盖行；顺带验证契约。
// 铁律：仓库零写入；home 全部隔离到临时目录；不跑真实 addon、不读真实注册表（PATH 桩）、不发网络。
import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, chmodSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { createCipheriv, createHmac, randomBytes } from "node:crypto"

const REPO = fileURLToPath(new URL("..", import.meta.url))
const NODE = process.execPath
const CLI = join(REPO, "scripts", "cli.mjs")
const imp = (rel) => import(pathToFileURL(join(REPO, rel)).href)

// ---- home 隔离：必须在 dynamic import 之前 ----
// 钉死 TEMP/TMP 与 cwd：宿主后台任务会把 TEMP 重定向到工作区，且工作区根有一个 0 字节
// package.json（Invalid package config）；eval worker 的 require 会按 cwd 查包配置，
// cwd 落在工作区时假 addon 一律被这个坏 package.json 炸掉。
// 自建临时根：不能钉死某个会话的临时目录（那个目录被清理后本文件直接 ENOENT 崩，
// clean clone 复现不出全绿）。
const TMP_ROOT = mkdtempSync(join(tmpdir(), "cov-sys-root-"))
process.env.TEMP = TMP_ROOT
process.env.TMP = TMP_ROOT
process.chdir(TMP_ROOT)
const home = mkdtempSync(join(tmpdir(), "cov-sys-home-"))
process.env.USERPROFILE = home
process.env.HOME = home
process.env.APPDATA = join(home, "AppData", "Roaming")
process.env.MAGPIE_HOME = join(home, ".config", "magpie")
delete process.env.DUMATE_USER_DATA_DIR

const device = await imp("src/device.mjs")
const schemaFix = await imp("src/schema-fix.mjs")
const usageMod = await imp("src/usage.mjs")
const slim = await imp("src/body-slim.mjs")

const VALID_ID = "1|windows." + "ab".repeat(32)
const hmacOf = (guid) => `1|windows.${createHmac("sha256", guid).update("qianfan").digest("hex")}`
const T = { timeout: 15000 }

// ---- CLI 子进程驱动：每个测试独立 home ----
function mkHome() {
  const dir = mkdtempSync(join(tmpdir(), "cov-sys-cli-"))
  const magpie = join(dir, ".config", "magpie")
  const cache = join(dir, ".cache", "magpie")
  mkdirSync(magpie, { recursive: true })
  mkdirSync(cache, { recursive: true })
  const authFile = join(magpie, "plugin-auth.json")
  const run = (args, extraEnv = {}) => spawnSync(NODE, [CLI, ...args], {
    env: {
      ...process.env,
      USERPROFILE: dir, HOME: dir, MAGPIE_HOME: magpie,
      APPDATA: join(dir, "AppData", "Roaming"),
      ...extraEnv,
    },
    encoding: "utf8",
    timeout: 12000,
  })
  return { dir, magpie, cache, authFile, run }
}
function writeBackup(h, { uid, cookieHeader, displayName = "", source = "restore", expires = 0 }) {
  const safe = String(uid ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "default"
  writeFileSync(join(h.cache, `dumate-auth-${safe}.json`), JSON.stringify({
    uid: String(uid ?? ""), cookieHeader, csrftoken: "", bceAccountId: String(uid ?? ""),
    displayName, source, profileId: "", expires, savedAt: new Date().toISOString(),
  }))
}
function encryptCookies(cookies, key) {
  const iv = randomBytes(12)
  const c = createCipheriv("aes-256-gcm", key, iv)
  const ct = Buffer.concat([c.update(JSON.stringify(cookies), "utf8"), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64")
}
function mkDesktop(h, profiles) {
  const dir = join(h.dir, "desktop")
  mkdirSync(dir, { recursive: true })
  const key = randomBytes(32)
  writeFileSync(join(dir, ".cookie-key"), key)
  writeFileSync(join(dir, "auth.json"), JSON.stringify({
    activeProfileId: profiles[0]?.profileId ?? "",
    accountProfiles: profiles.map((p) => ({
      profileId: p.profileId, bceAccountId: p.bceAccountId ?? "", displayName: p.displayName ?? "",
      loginType: "bce", encryptedCookies: encryptCookies(p.cookies, key),
    })),
  }))
  return dir
}
const SESSION_COOKIES = [
  { name: "bce-sessionid", value: "S-IMPORT", domain: ".bce.baidu.com", path: "/" },
  { name: "bce-user-info", value: "csrf-tok", domain: ".bce.baidu.com", path: "/" },
]

// ================= device.mjs =================

test("device 路径助手：persistedDeviceFile / deviceUserDataDir / clientDeviceIdFile（23-34）", T, () => {
  assert.equal(device.persistedDeviceFile(), join(home, ".cache", "magpie", "dumate-device.json"))
  process.env.DUMATE_USER_DATA_DIR = join(home, "udd")
  try { assert.equal(device.deviceUserDataDir(), join(home, "udd")) } finally { delete process.env.DUMATE_USER_DATA_DIR }
  assert.equal(device.deviceUserDataDir(), join(home, "AppData", "Roaming", "qianfan-desktop-app"))
  const savedAppdata = process.env.APPDATA
  delete process.env.APPDATA
  try { assert.equal(device.deviceUserDataDir(), join(home, "AppData", "Roaming", "qianfan-desktop-app")) } finally { process.env.APPDATA = savedAppdata }
  assert.equal(device.clientDeviceIdFile(join(home, "x")), join(home, "x", "qianfan_desk_xdg", "data", "sts", "device_id.json"))
})

test("device readMachineGuid：reg 不可用时回退空串（53-54，PATH 桩不碰真实注册表）", T, () => {
  const savedPath = process.env.PATH
  process.env.PATH = join(home, "no-bin")
  try { assert.equal(device.readMachineGuid(), "") } finally { process.env.PATH = savedPath }
})

test("device deriveWithAddon：addon 不存在立即 reject（61-63）", T, async () => {
  await assert.rejects(device.deriveWithAddon(join(home, "missing.node")), /不存在/)
})

test("device deriveWithAddon：假 addon 返回合法 ID（worker 正常链）", T, async () => {
  const p = join(home, "fake-good.cjs")
  writeFileSync(p, `exports.deriveDeviceID = async () => ${JSON.stringify(VALID_ID)};`)
  assert.equal(await device.deriveWithAddon(p), VALID_ID)
})

test("device deriveWithAddon：addon 永挂 → 5s 超时 reject（87-88）", T, async () => {
  const p = join(home, "fake-hang.cjs")
  // 必须挂一个长 timer 撑住 worker 事件循环：纯 pending Promise 不保持活动句柄，
  // worker 会立即静默 exit(0)（那是 100-105 行的分支，不是超时分枝）。
  writeFileSync(p, `exports.deriveDeviceID = () => { setTimeout(() => {}, 60000); return new Promise(() => {}); };`)
  await assert.rejects(device.deriveWithAddon(p), /超时/)
})

test("device deriveWithAddon：worker 异步未捕获异常 → error 事件 reject（97-98）", T, async () => {
  const p = join(home, "fake-boom.cjs")
  writeFileSync(p, `setTimeout(() => { throw new Error("async-boom") }, 20); exports.deriveDeviceID = () => new Promise(() => {});`)
  await assert.rejects(device.deriveWithAddon(p), /async-boom/)
})

test("device readClientDeviceId：合法/非法形状/缺文件（110-117）", T, () => {
  const f = join(home, "client-device.json")
  writeFileSync(f, JSON.stringify({ device_id: VALID_ID }))
  assert.equal(device.readClientDeviceId(f), VALID_ID)
  writeFileSync(f, JSON.stringify({ device_id: "bogus" }))
  assert.equal(device.readClientDeviceId(f), "")
  assert.equal(device.readClientDeviceId(join(home, "nope.json")), "")
})

test("device getDeviceId：addon → HMAC → 客户端 → 缓存 四级降级链（134-156）", T, async () => {
  const missing = join(home, "missing.node")
  const goodAddon = join(home, "fake-good.cjs")
  const dir = join(home, "chain")
  // ① addon 命中
  const r1 = await device.getDeviceId({ addonPath: goodAddon, persistFile: join(dir, "a.json") })
  assert.equal(r1.id, VALID_ID)
  assert.equal(r1.hex, VALID_ID.slice("1|windows.".length))
  assert.equal(JSON.parse(readFileSync(join(dir, "a.json"), "utf8")).id, VALID_ID)
  // ② addon 缺失 → opts.guid HMAC
  const r2 = await device.getDeviceId({ addonPath: missing, guid: "guid-x", persistFile: join(dir, "b.json") })
  assert.equal(r2.id, hmacOf("guid-x"))
  // ③ guid 空 → 客户端落盘
  const clientFile = join(dir, "client.json")
  writeFileSync(clientFile, JSON.stringify({ device_id: VALID_ID }))
  const r3 = await device.getDeviceId({ addonPath: missing, guid: "", clientFile, persistFile: join(dir, "c.json") })
  assert.equal(r3.id, VALID_ID)
  // ④ 客户端缺失 → 本地缓存
  const persistFile = join(dir, "d.json")
  writeFileSync(persistFile, JSON.stringify({ id: VALID_ID }))
  const r4 = await device.getDeviceId({ addonPath: missing, guid: "", clientFile: join(dir, "nope.json"), persistFile })
  assert.equal(r4.id, VALID_ID)
})

test("device getDeviceId：四级全不可用 → 抛错（158-159）", T, async () => {
  await assert.rejects(device.getDeviceId({
    addonPath: join(home, "missing.node"), guid: "",
    clientFile: join(home, "nope.json"), persistFile: join(home, "empty", "nope.json"),
  }), /全部不可用/)
})

test("device getDeviceIdForAccount：machine 模式走真实链且 virtual:false（205-207）", T, async () => {
  const r = await device.getDeviceIdForAccount("acct", {
    mode: "machine", addonPath: join(home, "missing.node"), guid: "g-machine",
    persistFile: join(home, "machine.json"),
  })
  assert.equal(r.id, hmacOf("g-machine"))
  assert.equal(r.virtual, false)
})

test("device getVirtualDeviceId：落盘失败退回机器级稳定种子，跨调用不换指纹（197-200）", T, async () => {
  const blocker = join(home, "blocker")
  writeFileSync(blocker, "x") // 父路径是文件 → writeJson 必失败
  const pf = join(blocker, "sub", "dev.json")
  const savedPath = process.env.PATH
  process.env.PATH = join(home, "no-bin") // readMachineGuid → ""，种子 = homedir():uid
  try {
    const a1 = await device.getVirtualDeviceId("acct-A", { persistFile: pf })
    const a2 = await device.getVirtualDeviceId("acct-A", { persistFile: pf })
    assert.equal(a1.virtual, true)
    assert.equal(a1.id, a2.id, "同账号落盘失败时跨调用必须同指纹")
    assert.equal(a1.id, hmacOf(`${home}:acct-A`))
    const b = await device.getVirtualDeviceId("acct-B", { persistFile: pf })
    assert.notEqual(a1.id, b.id, "不同账号不得共享指纹")
  } finally { process.env.PATH = savedPath }
})

// ================= cli.mjs（子进程驱动） =================

test("cli status：列出宿主 dumate 账号（168-169）", T, () => {
  const h = mkHome()
  writeBackup(h, { uid: "u1", cookieHeader: "bce-sessionid=S1" })
  writeFileSync(h.authFile, JSON.stringify({ dumate: { uid: "u1", type: "oauth", expires: 123 }, "other-provider": { uid: "x" } }))
  const r = h.run(["dumate", "status"])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /dumate\s+uid=u1\s+type=oauth\s+expires=123/)
  assert.match(r.stdout, /uid=u1/)
})

test("cli status：宿主无 dumate 但有副本 → 提示 restore（171-172）", T, () => {
  const h = mkHome()
  writeBackup(h, { uid: "u1", cookieHeader: "bce-sessionid=S1" })
  writeFileSync(h.authFile, JSON.stringify({ "other-provider": { uid: "x" } }))
  const r = h.run(["dumate", "status"])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /宿主里没有 dumate 账号，但插件有凭据副本/)
})

test("cli 宿主 auth 非对象形状（[]）：status/restore 都中止且不写回（45-46）", T, () => {
  const h = mkHome()
  writeBackup(h, { uid: "u1", cookieHeader: "bce-sessionid=S1" })
  writeFileSync(h.authFile, "[]")
  const rs = h.run(["dumate", "status"])
  assert.equal(rs.status, 1)
  assert.match(rs.stdout, /不是对象形状/)
  const rr = h.run(["dumate", "restore"])
  assert.equal(rr.status, 1)
  assert.match(rr.stdout, /不是对象形状/)
  assert.equal(readFileSync(h.authFile, "utf8"), "[]", "损坏的宿主 auth 必须原样保留")
})

test("cli restore：无凭据副本退出码 1（178-181）", T, () => {
  const h = mkHome()
  const r = h.run(["dumate", "restore"])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /没有可恢复的凭据副本/)
})

test("cli restore：--uid 缺值退出码 1（184-187）", T, () => {
  const h = mkHome()
  writeBackup(h, { uid: "u1", cookieHeader: "bce-sessionid=S1" })
  const r = h.run(["dumate", "restore", "--uid"])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /--uid 缺少值/)
})

test("cli restore：--uid 无匹配副本退出码 1（191-194）", T, () => {
  const h = mkHome()
  writeBackup(h, { uid: "u1", cookieHeader: "bce-sessionid=S1" })
  const r = h.run(["dumate", "restore", "--uid", "u9"])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /没有 uid=u9 的凭据副本/)
})

test("cli restore：宿主已占 dumate 键 → 随机后缀新键，旧账号不动（76-78）", T, () => {
  const h = mkHome()
  const original = { dumate: { uid: "other", type: "oauth", access: "cookie:bce-sessionid=OTHER", metadata: { cookieHeader: "bce-sessionid=OTHER" } } }
  writeFileSync(h.authFile, JSON.stringify(original))
  writeBackup(h, { uid: "u2", cookieHeader: "bce-sessionid=S2" })
  const r = h.run(["dumate", "restore"])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /已写入 dumate#/)
  const host = JSON.parse(readFileSync(h.authFile, "utf8"))
  assert.deepEqual(host.dumate, original.dumate, "既有账号不得被覆盖")
  const nk = Object.keys(host).find((k) => k.startsWith("dumate#"))
  assert.ok(nk, "必须生成 dumate# 后缀新键")
  assert.equal(host[nk].uid, "u2")
  assert.equal(host[nk].type, "oauth")
  assert.ok(readdirSync(join(h.cache, "_backups")).some((f) => f.startsWith("plugin-auth.json.bak-dumate-")), "覆盖前必须有备份")
})

test("cli restore：宿主 auth 只读 → 写入失败退出码 1 且原文件不动（211-213）", { ...T, skip: process.platform !== "win32" }, () => {
  const h = mkHome()
  writeFileSync(h.authFile, "{}")
  chmodSync(h.authFile, 0o444)
  writeBackup(h, { uid: "u1", cookieHeader: "bce-sessionid=S1" })
  let r
  try { r = h.run(["dumate", "restore"]) } finally { chmodSync(h.authFile, 0o666) }
  assert.equal(r.status, 1, `stdout=${r.stdout}\nstderr=${r.stderr}`)
  assert.match(r.stdout, /写入失败/)
  assert.equal(readFileSync(h.authFile, "utf8"), "{}", "写入失败时宿主 auth 必须原样")
})

test("cli import：无桌面登录态退出码 1（218-221）", T, () => {
  const h = mkHome()
  const empty = join(h.dir, "empty-desktop")
  mkdirSync(empty, { recursive: true })
  const r = h.run(["dumate", "import"], { DUMATE_USER_DATA_DIR: empty })
  assert.equal(r.status, 1)
  assert.match(r.stdout, /未找到 DuMate 桌面客户端登录态/)
})

test("cli import：登录态解密失败退出码 1（224-227）", T, () => {
  const h = mkHome()
  const dir = join(h.dir, "bad-desktop")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, ".cookie-key"), randomBytes(32))
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ accountProfiles: [{ profileId: "p1", loginType: "bce", encryptedCookies: "@@@@@" }] }))
  const r = h.run(["dumate", "import"], { DUMATE_USER_DATA_DIR: dir })
  assert.equal(r.status, 1)
  assert.match(r.stdout, /解密失败或为空/)
})

test("cli import：profile 无控制台域 cookie → 无可导入退出码 1（251-254）", T, () => {
  const h = mkHome()
  const dir = mkDesktop(h, [{ profileId: "p1", bceAccountId: "u1", cookies: [{ name: "foo", value: "bar", domain: ".example.com" }] }])
  writeFileSync(h.authFile, JSON.stringify({ "other-provider": { uid: "x" } }))
  const before = readFileSync(h.authFile, "utf8")
  const r = h.run(["dumate", "import"], { DUMATE_USER_DATA_DIR: dir })
  assert.equal(r.status, 1)
  assert.match(r.stdout, /没有可导入的账号/)
  assert.equal(readFileSync(h.authFile, "utf8"), before, "无可导入时不得写宿主 auth")
})

test("cli import：成功导入（对照组，type=oauth + cookie access）", T, () => {
  const h = mkHome()
  const dir = mkDesktop(h, [{ profileId: "p1", bceAccountId: "u-imp", displayName: "导入号", cookies: SESSION_COOKIES }])
  const r = h.run(["dumate", "import"], { DUMATE_USER_DATA_DIR: dir })
  assert.equal(r.status, 0, r.stderr)
  const host = JSON.parse(readFileSync(h.authFile, "utf8"))
  const e = host.dumate
  assert.equal(e.uid, "u-imp")
  assert.equal(e.type, "oauth")
  assert.match(e.access, /^cookie:bce-sessionid=S-IMPORT/)
  assert.equal(e.metadata.csrftoken, "csrf-tok")
  assert.equal(e.metadata.source, "desktop")
})

test("cli import：宿主 auth 只读 → 写入失败退出码 1 且原文件不动（259-261）", { ...T, skip: process.platform !== "win32" }, () => {
  const h = mkHome()
  const dir = mkDesktop(h, [{ profileId: "p1", bceAccountId: "u-imp", cookies: SESSION_COOKIES }])
  writeFileSync(h.authFile, "{}")
  chmodSync(h.authFile, 0o444)
  let r
  try { r = h.run(["dumate", "import"], { DUMATE_USER_DATA_DIR: dir }) } finally { chmodSync(h.authFile, 0o666) }
  assert.equal(r.status, 1, `stdout=${r.stdout}\nstderr=${r.stderr}`)
  assert.match(r.stdout, /写入失败/)
  assert.equal(readFileSync(h.authFile, "utf8"), "{}")
})

// ================= schema-fix.mjs =================

test("schema 非对象 schema（字符串/数组/数字）→ object 空壳（31-32）", T, () => {
  for (const s of ["x", [1, 2], 42]) {
    assert.deepEqual(schemaFix.fixJsonSchema(s), { type: "object", properties: {} })
  }
})

test("schema 解不开的 $ref 删引用降级（152-153）", T, () => {
  const out = schemaFix.inlineLocalRefs({ type: "object", properties: { a: { $ref: "#/$defs/Missing", description: "d" } } })
  assert.deepEqual(out.properties.a, { description: "d" })
  assert.deepEqual(schemaFix.inlineLocalRefs({ $ref: "#/definitions/Nope" }), {})
  // 指向布尔 def 也解不开
  const out2 = schemaFix.inlineLocalRefs({ $defs: { B: true }, properties: { a: { $ref: "#/$defs/B" } } })
  assert.deepEqual(out2.properties.a, {})
})

test("schema fixTool：无名字丢弃（171-172）", T, () => {
  assert.equal(schemaFix.fixTool({ type: "function" }), null)
  assert.equal(schemaFix.fixTool({ type: "function", function: { parameters: {} } }), null)
  assert.equal(schemaFix.fixTool(null), null)
})

test("schema fixTool：非字符串 description 归一成字符串（179-180）", T, () => {
  const out = schemaFix.fixTool({ type: "function", function: { name: "t", description: 123, parameters: { type: "object", properties: {} } } })
  assert.equal(out.function.description, "123")
})

test("schema tool_calls：非空字符串 arguments 原样保留（225-226）", T, () => {
  const body = { messages: [{ role: "assistant", tool_calls: [{ id: "1", type: "function", function: { name: "f", arguments: '{"a":1}' } }] }] }
  const text = JSON.stringify(body)
  const r = schemaFix.fixChatBody(text)
  assert.equal(r.changed, false)
  assert.equal(r.text, text)
})

test("schema tool_calls：arguments null/undefined → \"{}\"（228-229）", T, () => {
  const body = { messages: [{ role: "assistant", tool_calls: [
    { id: "1", type: "function", function: { name: "f", arguments: null } },
    { id: "2", type: "function", function: { name: "g" } },
  ] }] }
  const r = schemaFix.fixChatBody(JSON.stringify(body))
  assert.equal(r.changed, true)
  const tcs = JSON.parse(r.text).messages[0].tool_calls
  assert.equal(tcs[0].function.arguments, "{}")
  assert.equal(tcs[1].function.arguments, "{}")
})

test("schema tool_calls：循环引用 arguments → \"{}\"（234-235）", T, () => {
  const circ = {}
  circ.self = circ
  const out = schemaFix._internal.fixToolCall({ id: "1", function: { name: "f", arguments: circ } })
  assert.equal(out.function.arguments, "{}")
})

test("schema fixChatBody：非对象 body 原样返回（252-253）", T, () => {
  for (const text of ["[1,2]", "null", "42", '"str"']) {
    const r = schemaFix.fixChatBody(text)
    assert.equal(r.changed, false)
    assert.equal(r.text, text)
  }
})

test("schema fixChatBody：tools 全丢 → 删 tools，保留合法字符串 tool_choice（0.3.26）", T, () => {
  const r = schemaFix.fixChatBody(JSON.stringify({ tools: [{ type: "function" }], tool_choice: "auto", messages: [] }))
  assert.equal(r.changed, true)
  assert.equal(r.dropped.length, 1)
  const body = JSON.parse(r.text)
  assert.equal(body.tools, undefined)
  assert.equal(body.tool_choice, "auto") // 0.3.26：字符串枚举合法，保留
})

test("schema fixChatBody：parallel_tool_calls 删除（324-326）", T, () => {
  const r = schemaFix.fixChatBody(JSON.stringify({ messages: [], parallel_tool_calls: true }))
  assert.equal(r.changed, true)
  assert.equal(JSON.parse(r.text).parallel_tool_calls, undefined)
})

test("schema O6 回归：__proto__ 参数名建成自有属性且 required 保留", T, () => {
  const schema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"],"additionalProperties":false}')
  const out = schemaFix.fixJsonSchema(schema)
  assert.ok(Object.hasOwn(out.properties, "__proto__"))
  assert.deepEqual(out.required, ["__proto__"])
  assert.equal(Object.getPrototypeOf(out.properties), Object.prototype)
  assert.ok(JSON.stringify(out).includes("__proto__"))
})

test("DEFECT schema：type:[\"null\"] 被改成 object，null-only 语义被砍（38-41）", T, () => {
  const out = schemaFix.fixJsonSchema({ type: ["null"] })
  // 36-37 行注释明确 {"type":"null"} 必须原样保留；["null"] 是等价的 null-only 联合。
  // 改成 object 后，唯一合法载荷 null 永远不满足 schema（与已修的 enum/const 硬塞 type 同类）。
  assert.equal(out.type, "null", `type:["null"] 语义=只允许 null，实际被改成 ${JSON.stringify(out.type)}`)
})

// ================= usage.mjs =================

test("usage getAuth 抛错 → 读取登录态失败 signIn:kept（135-136）", T, async () => {
  const u = usageMod.createUsage({ credsOf: () => ({ cookieHeader: "x" }), consoleApiFor: () => ({ get: async () => ({}) }) })
  const r = await u(async () => { throw new Error("no auth") })
  assert.deepEqual(r, { error: "读取登录态失败", signIn: "kept" })
})

test("usage 普通错误缓存 5s：二次调用命中错误缓存不再打 API（144、160-162）", T, async () => {
  let calls = 0
  const u = usageMod.createUsage({
    credsOf: (a) => a.creds,
    consoleApiFor: () => ({ get: async () => { calls += 1; throw new Error("boom") } }),
  })
  const auth = { creds: { uid: "err-cache-uid", cookieHeader: "bce-sessionid=E1" } }
  const r1 = await u(async () => auth)
  assert.match(r1.error, /额度读取失败：boom/)
  assert.equal(r1.signIn, "kept")
  const r2 = await u(async () => auth)
  assert.equal(r2, r1, "5s 内必须命中同一错误缓存对象")
  assert.equal(calls, 1)
})

test("usage 登录失效错误不缓存：二次调用重新打 API（156-158）", T, async () => {
  let calls = 0
  const u = usageMod.createUsage({
    credsOf: (a) => a.creds,
    consoleApiFor: () => ({ get: async () => { calls += 1; const e = new Error("401"); e.signIn = "expired"; throw e } }),
  })
  const auth = { creds: { uid: "expired-uid", cookieHeader: "bce-sessionid=X1" } }
  const r1 = await u(async () => auth)
  assert.deepEqual(r1, { error: "登录已失效：401", signIn: "expired" })
  const r2 = await u(async () => auth)
  assert.equal(r2.signIn, "expired")
  assert.equal(calls, 2, "expired 不得缓存，必须重试")
})

test("DEFECT usage：顶层明确报 0/0 被当成「额度未知」（O5 没报≠报了0；O1 与分池路径不一致）", T, () => {
  const top = usageMod.computeUsage({ totalPoints: 0, usedPoints: 0 })
  const pooled = usageMod.computeUsage({ subscription: [{ product: "dumate", status: "active", packageType: "plan_pro", totalPoints: 0, usedPoints: 0 }] })
  // 分池路径对 0/0 如实报「已用 0 / 0 积分」；顶层 authoritative 的 topTotal>0 把显式 0 当缺失。
  assert.notEqual(top.note, "额度未知", "厂商明确报 totalPoints=0/usedPoints=0 是「报了 0」，不是「没报」")
  assert.equal(top.windows[0].display, pooled.windows[0].display, "O1：同语义（总账 0/0）两条路径必须一致")
})

test("DEFECT usage：空 uid 账号缓存键=cookie 前 24 字符，共享 BAIDUID 的两账号互串额度（O5）", T, async () => {
  const shared = "BAIDUID=0123456789ABCDEF0123456789ABCDEF" // 前 24 字符两账号相同（同机浏览器 BAIDUID 相同是常态）
  const seen = []
  const u = usageMod.createUsage({
    credsOf: (a) => a.creds,
    consoleApiFor: (creds) => ({ get: async () => {
      seen.push(creds.cookieHeader)
      return { totalPoints: creds.cookieHeader.includes("SESSION-A") ? 100 : 200, usedPoints: 10 }
    } }),
  })
  const a = { creds: { uid: "", cookieHeader: shared + "; bce-sessionid=SESSION-A" } }
  const b = { creds: { uid: "", cookieHeader: shared + "; bce-sessionid=SESSION-B" } }
  const ra = await u(async () => a)
  const rb = await u(async () => b)
  assert.match(ra.windows[0].display, /100/)
  assert.match(rb.windows[0].display, /200/, "账号 B 必须报自己的额度；cookie 前 24 字符相同 ≠ 同账号，不得命中 A 的缓存")
  assert.equal(seen.length, 2, "两个不同账号必须各打一次 quota")
})

// ================= body-slim.mjs =================

test("slim 重复 system/developer 折叠（63-65）", T, () => {
  const sys = { role: "system", content: "S" }
  const dev = { role: "developer", content: "D" }
  const user = { role: "user", content: "U" }
  const out = slim.dedupeMessages([sys, user, { ...sys }, dev, { ...dev }])
  assert.deepEqual(out, [sys, user, dev])
})

test("slim 前半≠后半：不折叠，原引用返回（78-80）", T, () => {
  const msgs = [
    { role: "user", content: "a" }, { role: "assistant", content: "b" },
    { role: "user", content: "c" }, { role: "assistant", content: "d" },
  ]
  assert.equal(slim.dedupeMessages(msgs), msgs)
})

test("slim 整段重复粘贴：砍半（73-86 回归）", T, () => {
  const a = { role: "user", content: "a" }
  const b = { role: "assistant", content: "b" }
  assert.deepEqual(slim.dedupeMessages([a, b, { ...a }, { ...b }]), [a, b])
})

test("slim 无损回归：-0/0、Infinity/null 不得折叠；tool 消息不参与", T, () => {
  const m1 = [{ role: "user", content: "x", n: -0 }, { role: "user", content: "x", n: 0 }]
  assert.equal(slim.dedupeMessages(m1), m1)
  const m2 = [{ role: "user", v: Infinity }, { role: "user", v: null }]
  assert.equal(slim.dedupeMessages(m2), m2)
  const t1 = { role: "tool", tool_call_id: "c1", content: "same" }
  const t2 = { role: "tool", tool_call_id: "c2", content: "same" }
  const m3 = [t1, t2]
  assert.equal(slim.dedupeMessages(m3), m3)
})
