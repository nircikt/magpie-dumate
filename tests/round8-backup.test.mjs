// tests/round8-backup.test.mjs -- R8-14: refresh must sync the self-held credential backup
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "dum-bk8-"))
const oldProfile = process.env.USERPROFILE
const oldHome = process.env.HOME
process.env.USERPROFILE = home
process.env.HOME = home
mkdirSync(join(home, ".cache", "magpie"), { recursive: true })

const { DumateAuthPlugin } = await import("../index.mjs")
const { saveAuthBackup, readAuthBackup } = await import("../src/auth-store.mjs")

after(() => {
  process.env.USERPROFILE = oldProfile
  process.env.HOME = oldHome
  try { rmSync(home, { recursive: true, force: true }) } catch {}
})

const DEVICE_ID = "1|windows." + "a".repeat(64)

test("R8-14 refresh: rotated cookie must update the self-held backup so restore cannot write back a dead session", async () => {
  saveAuthBackup({ uid: "u1", cookieHeader: "bce-sessionid=OLD", csrftoken: "OLD_CSRF", bceAccountId: "u1", displayName: "n", source: "browser", expires: Date.now() + 1000 })
  const auth = {
    type: "oauth", access: "cookie:bce-sessionid=OLD", refresh: "", expires: Date.now() + 1000,
    accountId: "n", uid: "u1",
    metadata: { kind: "cookie", cookieHeader: "bce-sessionid=OLD", bceAccountId: "u1", displayName: "n", source: "browser", csrftoken: "OLD_CSRF", cookies: [{ name: "bce-sessionid", value: "OLD" }] },
  }
  let n = 0
  const fetchImpl = async () => {
    n += 1
    if (n === 1) return new Response("", { status: 302, headers: { "set-cookie": "bce-sessionid=NEW; Path=/", location: "https://passport.baidu.com/" } })
    return new Response(JSON.stringify({ code: 0, result: { bceAccountId: "u1", displayName: "n" } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const plugin = await DumateAuthPlugin({ dumate: { deviceIdFor: async () => DEVICE_ID } }, { fetch: fetchImpl })
  const fresh = await plugin.auth.refresh(auth)
  assert.ok(fresh?.access?.includes("bce-sessionid=NEW"), "refresh should absorb rotated cookie: " + JSON.stringify(fresh))
  const bak = readAuthBackup("u1")
  assert.ok(bak, "backup should exist")
  assert.match(bak.cookieHeader, /bce-sessionid=NEW/, "backup still holds the old cookie: " + bak.cookieHeader)
})
