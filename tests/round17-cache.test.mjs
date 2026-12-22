// tests/round17-cache.test.mjs —— 模型版本协商短 TTL 缓存（内存 + 磁盘 + in-flight 去重 + 陈旧兜底）
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const cacheDir = mkdtempSync(join(tmpdir(), "dumate-cv-cache-"))
const cacheFile = join(cacheDir, "dumate-client-version.json")
process.env.MAGPIE_DUMATE_CLIENT_VERSION_CACHE_FILE = cacheFile
delete process.env.MAGPIE_DUMATE_CLIENT_VERSION
delete process.env.MAGPIE_DUMATE_CLIENT_VERSION_URL

const context = await import("../src/context.mjs")
const { negotiateClientVersion, clearClientVersionCache, CLIENT_VERSION_MIN_GLOBAL } = context

const jsonResponse = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" } })
const reset = () => {
  clearClientVersionCache()
  delete globalThis[CLIENT_VERSION_MIN_GLOBAL]
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test("R17-1 首次协商写磁盘缓存，第二次命中内存不再 fetch；清内存模拟重启后仍命中磁盘", async () => {
  reset()
  try { writeFileSync(cacheFile, "") } catch {}
  let calls = 0
  const impl = async () => { calls += 1; return jsonResponse({ min: "1.0.123", latest: "9.9.9" }) }
  assert.equal(await negotiateClientVersion(impl, { ttlMs: 60_000 }), "1.0.123")
  assert.equal(await negotiateClientVersion(impl, { ttlMs: 60_000 }), "1.0.123")
  assert.equal(calls, 1, "TTL 内第二次必须命中内存缓存")
  const disk = JSON.parse(readFileSync(cacheFile, "utf8"))
  assert.equal(disk.min, "1.0.123")
  assert.equal(disk.key, context.CLIENT_VERSION_URLS.join("|"))
  assert.ok(disk.expiresAt > Date.now())
  clearClientVersionCache() // 模拟新进程：内存清空、磁盘仍在
  delete globalThis[CLIENT_VERSION_MIN_GLOBAL]
  assert.equal(await negotiateClientVersion(impl, { ttlMs: 60_000 }), "1.0.123")
  assert.equal(calls, 1, "新进程必须命中磁盘缓存，不再请求上游")
})

test("R17-2 并发协商共享同一在途 Promise（只发一次上游请求）", async () => {
  reset()
  try { writeFileSync(cacheFile, "") } catch {}
  let calls = 0
  const impl = async () => { calls += 1; await sleep(30); return jsonResponse({ result: { minVersion: "1.0.130" } }) }
  const got = await Promise.all(Array.from({ length: 6 }, () => negotiateClientVersion(impl, { ttlMs: 60_000 })))
  assert.ok(got.every((v) => v === "1.0.130"))
  assert.equal(calls, 1, "并发 6 次只允许一次上游请求")
  assert.equal(globalThis[CLIENT_VERSION_MIN_GLOBAL], "1.0.130")
})

test("R17-3 TTL 过期后重新协商并刷新缓存", async () => {
  reset()
  try { writeFileSync(cacheFile, "") } catch {}
  let calls = 0
  const impl = async () => { calls += 1; return jsonResponse({ min: calls === 1 ? "1.0.140" : "1.0.141" }) }
  assert.equal(await negotiateClientVersion(impl, { ttlMs: 25 }), "1.0.140")
  await sleep(45)
  assert.equal(await negotiateClientVersion(impl, { ttlMs: 25 }), "1.0.141")
  assert.equal(calls, 2)
  assert.equal(JSON.parse(readFileSync(cacheFile, "utf8")).min, "1.0.141")
})

test("R17-4 ttlMs=0 关闭缓存：每次调用都请求，且不落盘", async () => {
  reset()
  try { writeFileSync(cacheFile, "") } catch {}
  let calls = 0
  const impl = async () => { calls += 1; return jsonResponse({ min: "1.0.150" }) }
  await negotiateClientVersion(impl, { ttlMs: 0 })
  await negotiateClientVersion(impl, { ttlMs: 0 })
  assert.equal(calls, 2)
  assert.equal(readFileSync(cacheFile, "utf8"), "")
})

test("R17-5 上游全失败时 TTL 内用陈旧磁盘缓存兜底；成功后刷新", async () => {
  reset()
  try { writeFileSync(cacheFile, "") } catch {}
  const ok = async () => jsonResponse({ min: "1.0.160" })
  assert.equal(await negotiateClientVersion(ok, { ttlMs: 20 }), "1.0.160")
  await sleep(35)
  clearClientVersionCache() // 模拟重启且缓存已过期
  delete globalThis[CLIENT_VERSION_MIN_GLOBAL]
  let failCalls = 0
  const out = await negotiateClientVersion(async () => { failCalls += 1; throw new Error("ENETUNREACH") }, { ttlMs: 20 })
  assert.equal(out, "1.0.160", "网络失败必须回退陈旧缓存 min")
  assert.equal(failCalls, 2, "候选 URL 都尝试后才回退")
})

test("R17-6 无缓存且失败保留本地基线；损坏缓存被忽略；不同 URL 缓存 key 隔离", async () => {
  reset()
  try { writeFileSync(cacheFile, "{not-json") } catch {}
  assert.equal(await negotiateClientVersion(async () => new Response("bad", { status: 500 }), { ttlMs: 60_000 }), context.CLIENT_VERSION)
  assert.equal(globalThis[CLIENT_VERSION_MIN_GLOBAL], undefined)
  reset()
  writeFileSync(cacheFile, JSON.stringify({ key: "other|url", min: "1.0.999", expiresAt: Date.now() + 60_000 }))
  let calls = 0
  const out = await negotiateClientVersion(async () => { calls += 1; return jsonResponse({ min: "1.0.170" }) }, { ttlMs: 60_000 })
  assert.equal(out, "1.0.170")
  assert.equal(calls, 1, "不同 URL 集合不得误用缓存")
})

test("R17-7 插件启动时在宿主注入 fetch 下自动协商；跨插件实例命中磁盘缓存", async () => {
  reset()
  try { writeFileSync(cacheFile, "") } catch {}
  const { DumateAuthPlugin } = await import("../index.mjs")
  let cvCalls = 0
  const injected = async (url) => {
    if (String(url).includes("/client-version")) {
      cvCalls += 1
      return jsonResponse({ code: 0, result: { min: "1.0.180" } })
    }
    return new Response("{}", { status: 404 })
  }
  await DumateAuthPlugin({ magpie: { option: () => undefined }, dumate: { deviceIdFor: async () => "1|windows." + "a".repeat(64) } }, { fetch: injected })
  assert.equal(cvCalls, 1)
  assert.equal(globalThis[CLIENT_VERSION_MIN_GLOBAL], "1.0.180")
  clearClientVersionCache()
  delete globalThis[CLIENT_VERSION_MIN_GLOBAL]
  await DumateAuthPlugin({ magpie: { option: () => undefined }, dumate: { deviceIdFor: async () => "1|windows." + "a".repeat(64) } }, { fetch: injected })
  assert.equal(cvCalls, 1, "第二个插件实例必须命中磁盘缓存，不再请求 /client-version")
  assert.equal(globalThis[CLIENT_VERSION_MIN_GLOBAL], "1.0.180")
})
