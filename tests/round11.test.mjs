// tests/round11.test.mjs -- daily automation must not report success when a step failed
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "dum-home-r11-"))
process.env.USERPROFILE = home
process.env.HOME = home
test.after(() => rmSync(home, { recursive: true, force: true }))

const { createCheckin } = await import("../src/checkin.mjs")
const { TASK_PATHS } = await import("../src/tasks.mjs")

function harness({ api, option = () => false, fetchImpl = async () => new Response("{}", { status: 200 }) }) {
  return createCheckin({
    credsOf: () => ({ cookieHeader: "c", uid: "u11", csrftoken: "t", bceAccountId: "u11" }),
    consoleApiFor: () => api,
    deviceIdFor: async () => "dev-1", deviceId: "dev-1",
    option, fetchImpl, tokenManager: { getBearer: async () => "b" },
  })
}
const run = (h) => h(async () => ({ access: "cookie:c" }))

// R11-1 a failed sign-in POST must not be reported as claimed: the host would
// mark the day done and never retry, losing that day's points for good.
test("R11-1 sign-in failure must report failed so the host retries today", async () => {
  const api = {
    get: async () => ({ totalPoints: 100, claimedToday: false }),
    post: async () => { throw new Error("upstream 503") },
  }
  const r = await run(harness({ api }))
  assert.equal(r.outcome, "failed", "sign-in failed but host is told claimed -> no retry, points lost")
})

// R11-2 partial draw success: keep the prize text AND report failed for the rest
test("R11-2 draw error must report failed while keeping won prizes", async () => {
  let n = 0
  const fetchImpl = async () => {
    n += 1
    if (n === 1) return new Response(JSON.stringify({ code: 0, result: { prize_type: "POINTS", prize_name: "50 points", remaining_draws: 1 } }), { status: 200, headers: { "content-type": "application/json" } })
    throw new Error("network down")
  }
  const api = {
    get: async (p) => String(p).includes("/draw/status") ? { remaining_draws: 2 } : { totalPoints: 100, claimedToday: true },
    post: async () => ({}),
  }
  const r = await run(harness({ api, option: (k) => (k === "auto_draw" ? true : false), fetchImpl }))
  assert.match(r.message, /50 points/, "won prize must survive")
  assert.equal(r.outcome, "failed", "remaining free draws lost with no retry")
})

// R11-3 task list unreadable must not be reported as a clean day
test("R11-3 task list failure must report failed", async () => {
  const api = {
    get: async () => ({ totalPoints: 100, claimedToday: true }),
    post: async (p) => {
      if (String(p).includes(TASK_PATHS.tasks)) throw new Error("upstream 503")
      return {}
    },
  }
  const r = await run(harness({ api, option: (k) => (k === "auto_tasks" ? true : false) }))
  assert.equal(r.outcome, "failed", "task rewards lost with no retry")
})

// R11-4 clean day stays claimed
test("R11-4 fully successful day must stay claimed", async () => {
  let reads = 0
  const api = {
    get: async (p) => {
      if (String(p).includes("/draw/status")) return { remaining_draws: 0 }
      reads += 1
      return { totalPoints: reads === 1 ? 100 : 600, claimedToday: false }
    },
    post: async () => ({}),
  }
  const r = await run(harness({ api, option: (k) => (k === "auto_draw" ? true : false) }))
  assert.equal(r.outcome, "claimed")
  assert.match(r.message, /500/)
})

// R11-5 an idempotent retry (already signed, no draws left) must stay claimed,
// otherwise the host would retry a completed day forever.
test("R11-5 already-claimed day must stay claimed on retry", async () => {
  const api = {
    get: async (p) => String(p).includes("/draw/status") ? { remaining_draws: 0 } : { totalPoints: 600, claimedToday: true },
    post: async () => ({}),
  }
  const r = await run(harness({ api, option: (k) => (k === "auto_draw" ? true : false) }))
  assert.equal(r.outcome, "claimed", "completed day must not be retried forever")
})
