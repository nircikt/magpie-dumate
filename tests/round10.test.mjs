// tests/round10.test.mjs -- tenth audit: regressions introduced by round 9 + residual defects
import test from "node:test"
import assert from "node:assert/strict"

const { buildCookieHeader, parseCookieHeader, extractCsrfToken } = await import("../src/cookie.mjs")
const { mergeSetCookies } = await import("../src/console-api.mjs")
const { computeUsage } = await import("../src/usage.mjs")
const { fixChatBody, fixJsonSchema } = await import("../src/schema-fix.mjs")

// R10-1 CRITICAL: buildCookieHeader does not quote apostrophes, so a value like
// O'Brien must not open a quote state that swallows every following cookie.
test("R10-1 apostrophe in a cookie value must not swallow later cookies", () => {
  const cs = [{ name: "nick", value: "O'Brien" }, { name: "BDUSS", value: "SECRET" }, { name: "bce-user-info", value: "CSRF" }]
  const back = parseCookieHeader(buildCookieHeader(cs))
  assert.deepEqual(back, cs)
})

test("R10-1b csrf must survive an apostrophe in an earlier cookie", () => {
  const h = buildCookieHeader([{ name: "nick", value: "O'Brien" }, { name: "bce-user-info", value: "REAL_CSRF" }])
  assert.equal(extractCsrfToken(parseCookieHeader(h)), "REAL_CSRF")
})

test("R10-1c quoted semicolon value still round-trips (round-9 fix must not regress)", () => {
  const cs = [{ name: "bce-user-info", value: "a;b=c" }, { name: "BDUSS", value: "xyz" }]
  assert.deepEqual(parseCookieHeader(buildCookieHeader(cs)), cs)
})

test("R10-1d mergeSetCookies must keep cookies after an apostrophe value", () => {
  const merged = mergeSetCookies("nick=O'Brien; BDUSS=OLD", ["BDUSS=NEW"])
  assert.equal(merged, "nick=O'Brien; BDUSS=NEW")
})

// R10-2 expiry alert must not disappear just because usedPoints is unknown
test("R10-2 known expiry date must still be reported when pool usedPoints is null", () => {
  const u = computeUsage({ incremental: [{ product: "dumate", status: "active", totalPoints: 500, usedPoints: null, pointsExpireDate: 1800000000 }] })
  const w = (u.windows ?? [])[0]
  assert.ok(w?.runsOutAt, "expiry warning dropped: user loses points without notice")
})

// R10-3 top-level union parameters must not be emptied by the forced object type
test("R10-3 union parameters must keep their declared properties", () => {
  const body = JSON.stringify({ tools: [{ type: "function", function: { name: "t", parameters: { anyOf: [{ type: "object", properties: { a: { type: "string" } }, required: ["a"] }, { type: "null" }] } } }] })
  const p = JSON.parse(fixChatBody(body).text).tools[0].function.parameters
  assert.ok(p.properties && Object.hasOwn(p.properties, "a"), "all tool parameters silently dropped")
})

// R10-4 tool_choice with no tools at all is a dangling reference
test("R10-4 tool_choice must be removed when the request carries no tools", () => {
  const out = JSON.parse(fixChatBody(JSON.stringify({ messages: [], tool_choice: { type: "function", function: { name: "gone" } } })).text)
  assert.equal(out.tool_choice, undefined, "tool_choice points at a tool that does not exist")
})

// R10-5 required naming an undeclared property is rejected by strict backends
test("R10-5 required must not reference undeclared properties", () => {
  const r = fixJsonSchema({ required: ["a"] })
  assert.deepEqual(r.required ?? [], [], "required references a property absent from properties")
  const r2 = fixJsonSchema({ type: "object", properties: { a: { type: "string" } }, required: ["a", "ghost"], additionalProperties: false })
  assert.deepEqual(r2.required, ["a"])
})

// R10-6 boolean/array points must not become a fabricated reward number
test("R10-6 newuser benefit must reject boolean/array points", async () => {
  const { claimNewUserBenefit, NEWUSER_PATHS } = await import("../src/newuser.mjs")
  const { mkdtempSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "dum-nu-r10-"))
  const prevProfile = process.env.USERPROFILE
  const prevHome = process.env.HOME
  process.env.USERPROFILE = dir
  process.env.HOME = dir
  const api = {
    get: async () => ({}),
    post: async (p) => String(p).includes("activate") ? { status: "activated", points: true } : {},
  }
  let r
  try {
    r = await claimNewUserBenefit({ api, creds: { uid: "r10nu", cookieHeader: "c" } })
  } finally {
    process.env.USERPROFILE = prevProfile
    process.env.HOME = prevHome
    rmSync(dir, { recursive: true, force: true })
  }
  assert.notEqual(r.granted, true, "Number(true)===1 reported as a real +1 point reward")
})

// R10-7 Set-Cookie whose value is quoted and contains a semicolon
test("R10-7 Set-Cookie quoted value with semicolon must not be torn", () => {
  const merged = mergeSetCookies("other=1", ['bce-user-info="a;b=c"; Path=/; Max-Age=3600'])
  assert.equal(merged, 'other=1; bce-user-info="a;b=c"')
})

// R10-8 two accounts with empty uid must not share one backup file
test("R10-8 empty-uid accounts must get distinct backup files", async () => {
  const { saveAuthBackup, listAuthBackups } = await import("../src/auth-store.mjs")
  const { mkdtempSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "dum-bk-r10-"))
  saveAuthBackup({ uid: "", cookieHeader: "BDUSS=AAA", csrftoken: "c1" }, dir)
  saveAuthBackup({ uid: "", cookieHeader: "BDUSS=BBB", csrftoken: "c2" }, dir)
  const all = listAuthBackups(dir)
  rmSync(dir, { recursive: true, force: true })
  assert.equal(all.length, 2, "second empty-uid account overwrote the first backup")
  assert.deepEqual(all.map((b) => b.cookieHeader).sort(), ["BDUSS=AAA", "BDUSS=BBB"])
})
