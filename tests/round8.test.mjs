// tests/round8.test.mjs -- round 8 full self-audit regressions (R8-1..R8-13)
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createCipheriv, randomBytes } from "node:crypto"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { extractCsrfToken, parseCookieHeader } from "../src/cookie.mjs"
import { fetchUserInfo } from "../src/console-api.mjs"
import { prizeNoteOf, isNonPointsPrize, drawLoop } from "../src/draw.mjs"
import { computeUsage } from "../src/usage.mjs"
import { DumateAuthPlugin } from "../index.mjs"
import { browserCookieLogin } from "../src/desktop.mjs"

const CLI = fileURLToPath(new URL("../scripts/cli.mjs", import.meta.url))
const DEVICE_ID = "1|windows." + "a".repeat(64)
const temps = []
const mkTemp = (p) => { const d = mkdtempSync(join(tmpdir(), p)); temps.push(d); return d }
after(() => { for (const d of temps) { try { rmSync(d, { recursive: true, force: true }) } catch {} } })

const seedBackup = (home, uid = "u1") => {
  const cache = join(home, ".cache", "magpie")
  mkdirSync(cache, { recursive: true })
  writeFileSync(join(cache, "dumate-auth-" + uid + ".json"), JSON.stringify({
    uid, cookieHeader: "bce-sessionid=S", csrftoken: "c", bceAccountId: uid,
    displayName: "n", source: "browser", profileId: "", expires: Date.now() + 86400000,
  }), "utf8")
}

test("R8-1 extractCsrfToken: pasted header cookies have no domain, must still yield bce-user-info", () => {
  const cookies = parseCookieHeader("BAIDUID=A; bce-sessionid=S; bce-user-info=REAL_CSRF")
  assert.equal(extractCsrfToken(cookies, "console.bce.baidu.com"), "REAL_CSRF")
})

test("R8-2 fetchUserInfo: after 302 Set-Cookie rotation csrftoken must take the new value", async () => {
  let n = 0
  const fetchImpl = async () => {
    n += 1
    if (n === 1) {
      return new Response("", { status: 302, headers: { "set-cookie": "bce-user-info=ROTATED_CSRF; Path=/", location: "https://passport.baidu.com/" } })
    }
    return new Response(JSON.stringify({ code: 0, result: { bceAccountId: "u1" } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const info = await fetchUserInfo({ cookieHeader: "bce-sessionid=S; bce-user-info=OLD_CSRF", csrftoken: "OLD_CSRF", deviceId: DEVICE_ID, fetchImpl })
  assert.match(info.cookieHeader, /bce-user-info=ROTATED_CSRF/)
  assert.equal(info.csrftoken, "ROTATED_CSRF")
})

test("R8-3 prizeNoteOf: lowercase physical must be labelled physical + contact info (same rule as isNonPointsPrize)", () => {
  const note = prizeNoteOf({ prize_type: "physical", prize_name: "MacBook Air" })
  assert.ok(note.includes("\u5b9e\u7269"), note)
  assert.ok(note.includes("\u8054\u7cfb\u65b9\u5f0f"), note)
})

test("R8-4 isNonPointsPrize/prizeNoteOf: null result must not throw (default arg only guards undefined)", () => {
  assert.equal(isNonPointsPrize(null), false)
  assert.equal(prizeNoteOf(null), "")
})

test("R8-5 drawLoop: success envelope with result:null must not report a finished draw as failure", async () => {
  let posts = 0
  const r = await drawLoop({
    api: { get: async () => ({ remaining_draws: 2 }) },
    fetchImpl: async () => {
      posts += 1
      return new Response(JSON.stringify({ code: 0, result: null }), { status: 200, headers: { "content-type": "application/json" } })
    },
    creds: { cookieHeader: "bce-sessionid=S", csrftoken: "c" },
    deviceId: DEVICE_ID,
  })
  assert.equal(r.error, undefined, "result:null should not yield error: " + JSON.stringify(r))
  assert.equal(r.draws, 2)
  assert.equal(posts, 2)
})

test("R8-6 computeUsage: one malformed expiry must not destroy the whole quota card", () => {
  const u = computeUsage({
    totalPoints: 100, usedPoints: 10,
    subscription: [{ product: "dumate", status: "active", packageType: "plan_pro", totalPoints: 100, usedPoints: 10, pointsExpireDate: 1e20 }],
  })
  assert.equal(u.windows[0].amount, 90)
  assert.equal(u.windows[0].limit, 100)
  assert.equal(Object.hasOwn(u.windows[0], "runsOutAt"), false)
})

test("R8-7 computeUsage: explicit null usedPoints is not 0; booleans are not numbers", () => {
  const u = computeUsage({
    totalPoints: 100, usedPoints: null,
    subscription: [{ product: "dumate", status: "active", packageType: "plan_pro", totalPoints: 100, usedPoints: 40 }],
  })
  assert.equal(u.windows[0].used, 40, JSON.stringify(u.windows[0]))
  assert.equal(u.windows[0].amount, 60)
  const b = computeUsage({ totalPoints: true, usedPoints: true, subscription: [] })
  assert.equal(b.windows[0].display, "\u989d\u5ea6\u672a\u77e5", JSON.stringify(b.windows[0]))
})

test("R8-8 loader: signed-out must take over and answer 401 sign_in_required, not return {}", async () => {
  const plugin = await DumateAuthPlugin({ dumate: { deviceIdFor: async () => DEVICE_ID } }, {})
  for (const auth of [null, { type: "oauth", access: "", metadata: {} }]) {
    const l = await plugin.auth.loader(async () => auth)
    assert.equal(typeof l.fetch, "function", "signed-out loader must expose fetch: " + JSON.stringify(l))
    const res = await l.fetch("https://dumate.example/v1/chat/completions", { method: "POST", body: "{}" })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
    assert.equal((await res.json()).error.code, "sign_in_required")
  }
})

test("R8-9 provider.models: no-auth / no-creds / no-device early returns must carry fellBack marker", async () => {
  const mark = Symbol.for("magpie.fellBack")
  const plugin = await DumateAuthPlugin({ dumate: { deviceIdFor: async () => DEVICE_ID } }, {})
  const noAuth = await plugin.provider.models({}, {})
  assert.equal(noAuth[mark], true, "no-auth early return lacks fellBack")
  const noCreds = await plugin.provider.models({}, { auth: { type: "oauth", access: "", metadata: {} } })
  assert.equal(noCreds[mark], true, "no-cookieHeader early return lacks fellBack")
  const noDev = await DumateAuthPlugin({ dumate: { deviceIdFor: async () => "" } }, {})
  const noDevice = await noDev.provider.models({}, { auth: { type: "oauth", access: "cookie:bce-sessionid=S", uid: "u1", metadata: { cookieHeader: "bce-sessionid=S", bceAccountId: "u1" } } })
  assert.equal(noDevice[mark], true, "no-device early return lacks fellBack")
})

test("R8-10 browserCookieLogin: existing-but-unexecutable browser path must reject with no uncaughtException", async () => {
  const dir = mkTemp("dum-spawn8-")
  const seen = []
  const onUncaught = (e) => seen.push(e)
  process.on("uncaughtException", onUncaught)
  let rejected = false
  try {
    await browserCookieLogin({
      url: "https://example.com/", browser: { path: dir }, timeoutMs: 800,
      onCapture: async () => ({ done: false }),
    }).then(() => {}, () => { rejected = true })
  } finally {
    process.off("uncaughtException", onUncaught)
  }
  assert.equal(rejected, true, "spawn failure must reject the login promise")
  assert.equal(seen.length, 0, "unhandled spawn error became uncaughtException: " + seen.map((e) => e?.code || e?.message).join(","))
})

test("R8-11 CLI restore: corrupt plugin-auth.json must abort, never wipe other providers", () => {
  const home = mkTemp("dum-cli8-")
  const cfg = join(home, ".config", "magpie")
  mkdirSync(cfg, { recursive: true })
  const corrupt = '{"other-provider":{"type":"api","key":"sk-KEEP-ME"'
  writeFileSync(join(cfg, "plugin-auth.json"), corrupt, "utf8")
  seedBackup(home)
  const r = spawnSync(process.execPath, [CLI, "dumate", "restore"], {
    env: { ...process.env, MAGPIE_HOME: cfg, USERPROFILE: home, HOME: home }, encoding: "utf8",
  })
  assert.notEqual(r.status, 0, "corrupt auth file must exit non-zero: " + r.stdout + r.stderr)
  assert.equal(readFileSync(join(cfg, "plugin-auth.json"), "utf8"), corrupt, "original file must stay untouched")
})

test("R8-12 CLI import: legacy empty-uid profile imported twice must not duplicate the account", () => {
  const home = mkTemp("dum-imp8-")
  const cfg = join(home, ".config", "magpie")
  mkdirSync(cfg, { recursive: true })
  const dataDir = join(home, "desktop")
  mkdirSync(dataDir, { recursive: true })
  const key = randomBytes(32)
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  const payload = Buffer.from(JSON.stringify([{ name: "bce-sessionid", value: "S", domain: ".baidu.com" }]), "utf8")
  const ct = Buffer.concat([cipher.update(payload), cipher.final()])
  writeFileSync(join(dataDir, "auth.json"), JSON.stringify({ cookies: Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64") }), "utf8")
  writeFileSync(join(dataDir, ".cookie-key"), key)
  const env = { ...process.env, MAGPIE_HOME: cfg, USERPROFILE: home, HOME: home, DUMATE_USER_DATA_DIR: dataDir }
  const run = () => spawnSync(process.execPath, [CLI, "dumate", "import"], { env, encoding: "utf8" })
  const a = run()
  assert.equal(a.status, 0, "first import should succeed: " + a.stdout + a.stderr)
  const b = run()
  assert.equal(b.status, 0, "second import should succeed: " + b.stdout + b.stderr)
  const host = JSON.parse(readFileSync(join(cfg, "plugin-auth.json"), "utf8"))
  const keys = Object.keys(host).filter((k) => k === "dumate" || k.startsWith("dumate#"))
  assert.equal(keys.length, 1, "duplicate accounts created: " + keys.join(","))
})

test("R8-13 CLI backup must live outside MAGPIE_HOME (H3: foreign bak inside gets cleaned)", () => {
  const home = mkTemp("dum-bak8-")
  const cfg = join(home, ".config", "magpie")
  mkdirSync(cfg, { recursive: true })
  writeFileSync(join(cfg, "plugin-auth.json"), JSON.stringify({ other: { type: "api", key: "sk-OTHER" } }), "utf8")
  seedBackup(home)
  const r = spawnSync(process.execPath, [CLI, "dumate", "restore"], {
    env: { ...process.env, MAGPIE_HOME: cfg, USERPROFILE: home, HOME: home }, encoding: "utf8",
  })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const inCfg = readdirSync(cfg).filter((f) => f.includes(".bak-dumate-"))
  assert.equal(inCfg.length, 0, "backup must not stay in MAGPIE_HOME root: " + inCfg.join(","))
  const host = JSON.parse(readFileSync(join(cfg, "plugin-auth.json"), "utf8"))
  assert.ok(host.other, "other provider account must be preserved")
})
