// tests/round12.test.mjs -- permanent sub-step failure must not fail an otherwise successful day
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "dum-home-r12-"))
process.env.USERPROFILE = home
process.env.HOME = home
test.after(() => rmSync(home, { recursive: true, force: true }))

const { createCheckin } = await import("../src/checkin.mjs")
const { TASK_PATHS } = await import("../src/tasks.mjs")

// error shapes exactly as src/console-api.mjs apiError() produces them
const httpErr = (status, msg) => Object.assign(new Error(msg), { status, code: status >= 500 ? "upstream_unavailable" : "upstream_error", signIn: "kept" })
const netErr = (msg) => Object.assign(new Error(msg), { status: 0, code: "upstream_unavailable", signIn: "kept", network: true })

function harness({ api, option }) {
  return createCheckin({
    credsOf: () => ({ cookieHeader: "c", uid: "u12", csrftoken: "t", bceAccountId: "u12" }),
    consoleApiFor: () => api,
    deviceIdFor: async () => "dev-1", deviceId: "dev-1",
    option, fetchImpl: async () => new Response("{}", { status: 200 }),
    tokenManager: { getBearer: async () => "b" },
  })
}
const run = (h) => h(async () => ({ access: "cookie:c" }))
const signedOk = (extraGet, extraPost) => ({
  get: async (p) => extraGet ? extraGet(p) : { totalPoints: 600, claimedToday: true },
  post: async (p) => extraPost ? extraPost(p) : {},
})

// R12-1 the draw activity is gone for good (404). Sign-in already succeeded, so
// the day IS claimed; reporting failed makes the host retry a pointless call all day.
test("R12-1 permanent draw 404 must not fail a day whose sign-in succeeded", async () => {
  const api = signedOk((p) => {
    if (String(p).includes("/draw/status")) throw httpErr(404, "活动不存在")
    return { totalPoints: 600, claimedToday: true }
  })
  const r = await run(harness({ api, option: (k) => k === "auto_draw" }))
  assert.equal(r.outcome, "claimed", "permanent 404 causes endless same-day retries of a completed day")
})

// R12-2 a transient draw failure must still fail so the host retries
test("R12-2 transient draw network error must still report failed", async () => {
  const api = signedOk((p) => {
    if (String(p).includes("/draw/status")) throw netErr("connection reset")
    return { totalPoints: 600, claimedToday: true }
  })
  const r = await run(harness({ api, option: (k) => k === "auto_draw" }))
  assert.equal(r.outcome, "failed")
})

// R12-3 growth plan not available to this account (404) -- permanent
test("R12-3 permanent task-list 404 must not fail a successful day", async () => {
  const api = signedOk(null, (p) => {
    if (String(p).includes(TASK_PATHS.tasks)) throw httpErr(404, "成长计划未开放")
    return {}
  })
  const r = await run(harness({ api, option: (k) => k === "auto_tasks" }))
  assert.equal(r.outcome, "claimed", "permanent task 404 causes endless same-day retries")
})

// R12-4 transient task-list failure must still fail
test("R12-4 transient task-list 503 must still report failed", async () => {
  const api = signedOk(null, (p) => {
    if (String(p).includes(TASK_PATHS.tasks)) throw httpErr(503, "upstream busy")
    return {}
  })
  const r = await run(harness({ api, option: (k) => k === "auto_tasks" }))
  assert.equal(r.outcome, "failed")
})

// R12-5 a permanent sub-step failure must still be visible in the message
test("R12-5 permanent failure must still be reported in the message text", async () => {
  const api = signedOk((p) => {
    if (String(p).includes("/draw/status")) throw httpErr(404, "活动不存在")
    return { totalPoints: 600, claimedToday: true }
  })
  const r = await run(harness({ api, option: (k) => k === "auto_draw" }))
  assert.match(r.message, /抽奖/, "permanent failure silently hidden from the user")
})

// R12-6 a bare "console HTTP 404" (no upstream message) must still classify as
// permanent -- classification must be structural, not prose matching.
test("R12-6 permanent classification must work without an upstream message", async () => {
  const api = signedOk((p) => {
    if (String(p).includes("/draw/status")) throw httpErr(404, "console HTTP 404")
    return { totalPoints: 600, claimedToday: true }
  })
  const r = await run(harness({ api, option: (k) => k === "auto_draw" }))
  assert.equal(r.outcome, "claimed", "404 without a message body still triggers endless retries")
})

// R12-7 a 429 must stay transient: retrying later is exactly the right move
test("R12-7 rate limiting must stay transient", async () => {
  const api = signedOk((p) => {
    if (String(p).includes("/draw/status")) throw Object.assign(new Error("console 限流（429）"), { status: 429, code: "rate_limited", signIn: "kept" })
    return { totalPoints: 600, claimedToday: true }
  })
  const r = await run(harness({ api, option: (k) => k === "auto_draw" }))
  assert.equal(r.outcome, "failed")
})

// ── cookie quoting symmetry (found by a 28-value round-trip sweep) ──────────
const { buildCookieHeader, parseCookieHeader, extractCsrfToken } = await import("../src/cookie.mjs")
const trio = (v) => [{ name: "nick", value: v }, { name: "BDUSS", value: "SECRET" }, { name: "bce-user-info", value: "CSRF" }]

test("R12-8 a value containing double quotes must round-trip intact", () => {
  const cs = trio('say "hi"')
  assert.deepEqual(parseCookieHeader(buildCookieHeader(cs)), cs)
})

test("R12-9 a lone quote character must not empty the cookie value", () => {
  for (const q of ['"', "'"]) {
    const cs = trio(q)
    assert.deepEqual(parseCookieHeader(buildCookieHeader(cs)), cs, "value " + JSON.stringify(q) + " vanished")
  }
})

test("R12-10 a value with both = and double quotes must round-trip", () => {
  const cs = trio('="x"')
  assert.deepEqual(parseCookieHeader(buildCookieHeader(cs)), cs)
})

test("R12-11 csrf extraction must use the same unquoting rule as the header", () => {
  const cs = [{ name: "bce-user-info", value: 'a"b' }]
  assert.equal(extractCsrfToken(cs), 'a"b')
  assert.equal(parseCookieHeader(buildCookieHeader(cs))[0].value, 'a"b')
})

// Deliberate official-client behaviour, locked so it cannot drift silently:
// a value wrapped in a MATCHING outer quote pair carries transport quoting, and
// those quotes are stripped (same rule as extractCsrfToken).
test("R12-12 matching outer quote pair is transport quoting and is stripped by design", () => {
  assert.equal(parseCookieHeader(buildCookieHeader([{ name: "n", value: '"quoted"' }]))[0].value, "quoted")
  assert.equal(parseCookieHeader(buildCookieHeader([{ name: "n", value: "'sq'" }]))[0].value, "sq")
})

// ── from audit-login: browser detection + lossless dedup ────────────────────
const { exeFromCommand, defaultBrowser, selectCookies } = await import("../src/browser-login.mjs")
const { slimChatBody, dedupeMessages } = await import("../src/body-slim.mjs")

test("R12-13 unquoted browser path with spaces must not be truncated", () => {
  const full = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
  assert.equal(exeFromCommand(full + " --single-argument %1"), full)
  const x86 = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
  assert.equal(exeFromCommand(x86 + ' "%1"'), x86)
})

test("R12-14 defaultBrowser must find an unquoted spaced path", () => {
  const full = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
  const b = defaultBrowser({
    platform: "win32",
    readReg: (k, v) => v === "ProgId" ? "ChromeHTML" : full + " --single-argument %1",
    exists: (p) => p === full,
    lookup: () => "",
  })
  assert.equal(b?.path, full, "system default browser silently missed")
})

test("R12-15 prototype-named cookie must survive selection", () => {
  const r = selectCookies([{ name: "__proto__", value: "tok" }], ["__proto__"])
  assert.equal(r.header, "__proto__=tok")
})

test("R12-16 non-finite numbers must not collapse with null in lossless dedup", () => {
  const pad = "x".repeat(1200)
  const body = `{"model":"m","messages":[{"role":"user","content":"${pad}","meta":1e999},{"role":"user","content":"${pad}","meta":null}]}`
  const out = slimChatBody(body)
  if (out) assert.equal(JSON.parse(out.text ?? out).messages.length, 2, "semantically different messages merged")
  const pair = [{ role: "user", content: "hi", meta: { v: Infinity } }, { role: "user", content: "hi", meta: { v: null } }]
  assert.equal(dedupeMessages(pair).length, 2)
})

test("R12-17 genuinely identical messages must still collapse", () => {
  const pair = [{ role: "user", content: "hi" }, { role: "user", content: "hi" }]
  assert.equal(dedupeMessages(pair).length, 1)
})

test("R12-18 negative zero must not collapse with positive zero", () => {
  const pair = [{ role: "user", content: "hi", n: -0 }, { role: "user", content: "hi", n: 0 }]
  assert.equal(dedupeMessages(pair).length, 2)
})

// REG_EXPAND_SZ: App Paths / shell command stored as %ProgramFiles%\... must not
// be read as "browser not installed". Both registry readers share these helpers.
const { regLineValue, expandEnvVars } = await import("../src/browser-login.mjs")

test("R12-19 registry parser must accept REG_EXPAND_SZ as well as REG_SZ", () => {
  const sz = "    (默认)    REG_SZ    C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\r\n"
  const expand = "    (默认)    REG_EXPAND_SZ    %ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe\r\n"
  assert.equal(regLineValue(sz), "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe")
  assert.equal(regLineValue(expand), "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe")
  // the old expression, verbatim, on the same input:
  const old = (out) => out.split("\n").find((l) => /REG_SZ/i.test(l))?.split("REG_SZ")[1]?.trim() ?? ""
  assert.equal(old(expand), "", "old parser must be shown to fail on REG_EXPAND_SZ")
})

test("R12-20 percent variables must be expanded before existence checks", () => {
  process.env.DUM_TEST_PF = "C:\\Program Files"
  try {
    assert.equal(expandEnvVars("%DUM_TEST_PF%\\Google\\Chrome\\Application\\chrome.exe"),
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe")
    assert.equal(expandEnvVars("%DUM_TEST_NOPE_XYZ%\\x.exe"), "%DUM_TEST_NOPE_XYZ%\\x.exe")
  } finally { delete process.env.DUM_TEST_PF }
})

// ── from audit-wiring + audit-io ────────────────────────────────────────────
const { readConsoleResponse } = await import("../src/console-api.mjs")
const { withSignIn } = await import("../src/http.mjs")
const { perAccountDeviceFile, legacyPerAccountDeviceFile, getVirtualDeviceId } = await import("../src/device.mjs")
const { createTokenManager } = await import("../src/token.mjs")
const { randomBytes, createCipheriv } = await import("node:crypto")
const { gzipSync } = await import("node:zlib")
const { writeFileSync, mkdirSync, readFileSync, existsSync, readdirSync } = await import("node:fs")
const { spawnSync } = await import("node:child_process")
const { fileURLToPath } = await import("node:url")

const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

test("R12-21 error envelope with a non-numeric code must not be read as success 0", async () => {
  for (const code of [null, "", [], false, "   "]) {
    await assert.rejects(
      () => readConsoleResponse(jsonRes({ code, message: "系统繁忙，请稍后再试" })),
      (e) => e.signIn === "kept",
      "code=" + JSON.stringify(code) + " swallowed as success",
    )
  }
})

test("R12-22 legitimate success envelopes must still pass", async () => {
  for (const body of [{ code: 0, result: { a: 1 } }, { code: "0", result: { a: 1 } }, { code: 200, result: { a: 1 } }, { code: "200", result: { a: 1 } }, { result: { a: 1 } }, { success: true }]) {
    await readConsoleResponse(jsonRes(body))
  }
})

test("R12-23 withSignIn must strip stale compression headers", async () => {
  const plain = JSON.stringify({ error: { message: "登录凭证已过期，请重新登录。".repeat(20) } })
  const gz = gzipSync(Buffer.from(plain))
  const res = new Response(plain, { status: 403, headers: { "content-encoding": "gzip", "content-length": String(gz.length) } })
  const out = withSignIn(res, "expired")
  assert.equal(out.headers.get("content-encoding"), null)
  assert.equal(out.headers.get("content-length"), null)
  assert.equal(out.headers.get("x-magpie-sign-in"), "expired")
  assert.deepEqual(JSON.parse(Buffer.from(await out.arrayBuffer()).toString("utf8")), JSON.parse(plain))
})

test("R12-24 distinct uids must never share one device file", () => {
  assert.notEqual(perAccountDeviceFile("acct:1"), perAccountDeviceFile("acct_1"))
  assert.notEqual(perAccountDeviceFile("u".repeat(64) + "A"), perAccountDeviceFile("u".repeat(64) + "B"))
  assert.notEqual(perAccountDeviceFile("a.b"), perAccountDeviceFile("a_b"))
})

test("R12-25 upgrade must keep the existing device id from the legacy file", async () => {
  const uid = "legacy:acct"
  mkdirSync(join(home, ".cache", "magpie"), { recursive: true })
  writeFileSync(legacyPerAccountDeviceFile(uid), JSON.stringify({ id: "1|windows." + "a".repeat(64), at: new Date().toISOString() }), "utf8")
  const r = await getVirtualDeviceId(uid)
  assert.equal(r.id, "1|windows." + "a".repeat(64), "existing account got a new fingerprint on upgrade")
  assert.ok(existsSync(perAccountDeviceFile(uid)), "migrated file not written")
})

test("R12-26 permanent 403 HTML must not burn every backup host", async () => {
  const calls = []
  const tm = createTokenManager({ deviceId: "1|windows." + "b".repeat(64), fetchImpl: async (url) => { calls.push(String(url)); return new Response("<html>forbidden</html>", { status: 403 }) } })
  await assert.rejects(tm.getBearer({ cookieHeader: "bce-sessionid=s1" }))
  assert.equal(calls.length, 1, "permanent rejection retried across all hosts")
})

test("R12-27 desktop refresh must extend TTL when the cookie is unchanged", async () => {
  const dir = join(home, "desktop")
  mkdirSync(dir, { recursive: true })
  const key = randomBytes(32)
  writeFileSync(join(dir, ".cookie-key"), key)
  const cookies = [
    { name: "bce-sessionid", value: "S", domain: ".baidu.com" },
    { name: "bce-user-info", value: "csrf1", domain: ".baidu.com" },
  ]
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(cookies), "utf8"), cipher.final()])
  const blob = Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64")
  writeFileSync(join(dir, "auth.json"), JSON.stringify({
    activeProfileId: "p1",
    accountProfiles: [{ profileId: "p1", loginType: "bce", bceAccountId: "12345", bceUserId: "u1", displayName: "n", encryptedCookies: blob }],
  }), "utf8")
  process.env.DUMATE_USER_DATA_DIR = dir
  try {
    const { buildCookieHeader } = await import("../src/cookie.mjs")
    const header = buildCookieHeader(cookies, "console.bce.baidu.com")
    const { DumateAuthPlugin } = await import("../index.mjs")
    const plugin = await DumateAuthPlugin({}, { fetch: async () => new Response("{}", { status: 200 }) })
    const auth = {
      type: "oauth", access: "cookie:" + header, expires: Date.now() + 60_000, uid: "12345",
      metadata: { source: "desktop", bceAccountId: "12345", profileId: "p1", cookieHeader: header, csrftoken: "csrf1" },
    }
    const r = await plugin.auth.refresh(auth)
    assert.ok(r && r.expires > auth.expires, "desktop account dies at TTL despite a valid session")
  } finally { delete process.env.DUMATE_USER_DATA_DIR }
})

test("R12-28 CLI restore must not overwrite host auth when the backup write fails", () => {
  const cliHome = join(home, "clihome")
  const magpieHome = join(home, "climagpie")
  const cache = join(cliHome, ".cache", "magpie")
  mkdirSync(cache, { recursive: true })
  mkdirSync(magpieHome, { recursive: true })
  const authFile = join(magpieHome, "plugin-auth.json")
  const original = JSON.stringify({ other: { type: "oauth", access: "key:KEEP" } })
  writeFileSync(authFile, original, "utf8")
  writeFileSync(join(cache, "dumate-auth-12345.json"), JSON.stringify({
    uid: "12345", cookieHeader: "bce-sessionid=S", csrftoken: "c", bceAccountId: "12345",
    displayName: "n", source: "desktop", profileId: "p1", expires: Date.now() + 86_400_000,
  }), "utf8")
  writeFileSync(join(cache, "_backups"), "not a directory", "utf8")
  const cli = fileURLToPath(new URL("../scripts/cli.mjs", import.meta.url))
  const p = spawnSync(process.execPath, [cli, "restore"], {
    env: { ...process.env, USERPROFILE: cliHome, HOME: cliHome, MAGPIE_HOME: magpieHome },
    encoding: "utf8",
  })
  const after = readFileSync(authFile, "utf8")
  const changed = after !== original
  const backupDir = join(cache, "_backups")
  let hasBackup = false
  try { hasBackup = existsSync(backupDir) && readdirSync(backupDir).length > 0 } catch {}
  if (changed && !hasBackup) assert.fail("host auth overwritten with NO backup. stdout:\n" + p.stdout)
  assert.equal(changed, false, "must abort instead of writing without a backup")
  assert.notEqual(p.status, 0, "must signal failure")
})
