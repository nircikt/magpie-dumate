// tests/round16-draw.test.mjs —— 审计报告 round16 定点红证/回归：
// P0-6  抽奖 remaining_draws 未知 != 0（有界尝试 1 次，不谎称无免费次数）
// P1-11 302 / 非 ok / 错误响应早退路径统一 cancelBody
// P1-12 独立超时定时器（Promise.race + AbortController.abort + 504），不依赖宿主吞 signal
// P2-17 consolePostRaw 正文 256KB 有界读取 + 空闲超时 + finally cancel
// P2-9  静态模型表 limit 保守化（注释注明「静态保守兜底，非实测上限」）
// P2-10 版本/UA 支持 MAGPIE_DUMATE_CLIENT_VERSION 覆盖 + /client-version min 协商（不强冒 latest）
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"

// draw.mjs 超时/空闲阈值在模块加载期固化，先设环境再动态 import。
process.env.MAGPIE_DUMATE_DRAW_TIMEOUT_MS = "120"
process.env.MAGPIE_DUMATE_DRAW_BODY_IDLE_MS = "80"
// 版本协商缓存单测显式控制 TTL，避免读写真实用户缓存目录影响用例隔离。
process.env.MAGPIE_DUMATE_CLIENT_VERSION_TTL_MS = "0"

const REPO = fileURLToPath(new URL("..", import.meta.url))
const imp = (rel) => import(pathToFileURL(`${REPO}/${rel}`).href)

const {
  drawLoop,
  consolePostRaw,
  MAX_DRAW_BODY_BYTES,
} = await imp("src/draw.mjs")
const context = await imp("src/context.mjs")

const CREDS = { cookieHeader: "bce-sessionid=x", csrftoken: "cs", uid: "u" }
const DRAW_PATH = "/api/dumate/activity/growth-plan/draw"
const DRAW_STATUS = "/api/dumate/activity/growth-plan/draw/status"
const enc = new TextEncoder()

/** 可观察 cancel 的响应体流。 */
function observableStream({ chunk = "", stalls = false, cancelFlag } = {}) {
  return new ReadableStream({
    start(ctrl) {
      if (chunk) ctrl.enqueue(enc.encode(chunk))
      if (!stalls) ctrl.close()
    },
    cancel() {
      if (cancelFlag) cancelFlag.cancelled = true
    },
  })
}

function jsonResponse(payload, status = 200, cancelFlag) {
  const flag = cancelFlag ?? { cancelled: false }
  return new Response(observableStream({ chunk: JSON.stringify(payload), cancelFlag: flag }), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function withEnv(key, value, fn) {
  const old = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
  return Promise.resolve().then(fn).finally(() => {
    if (old === undefined) delete process.env[key]
    else process.env[key] = old
  })
}

// ═══════════ P0-6：remaining_draws 未知 != 0 ═══════════
for (const [label, status] of [
  ["null", { remaining_draws: null }],
  ["字段缺失", {}],
  ["undefined", { remaining_draws: undefined }],
  ["空白串", { remaining_draws: "  " }],
  ["null 串", { remaining_draws: "null" }],
  ["布尔", { remaining_draws: true }],
  ["负数", { remaining_draws: -1 }],
]) {
  test(`P0-6 status.remaining_draws=${label} → 有界尝试 1 次，不声称「今日无免费抽奖次数」`, async () => {
    let posts = 0
    const r = await drawLoop({
      api: { get: async () => status },
      fetchImpl: async () => {
        posts += 1
        return jsonResponse({ code: 0, success: true, result: { prize_name: "300积分", prize_type: "POINTS", remaining_draws: 0 } })
      },
      creds: CREDS,
      deviceId: "d",
      maxDraws: 10,
    })
    assert.equal(posts, 1, "未知剩余次数必须只尝试 1 次")
    assert.equal(r.draws, 1)
    assert.deepEqual(r.notes, ["抽中300积分"])
    assert.equal(r.error, undefined)
    assert.doesNotMatch(r.notes.join("|"), /无免费抽奖次数/)
  })
}

test("P0-6 未知状态 + 单次抽奖失败 → draws=0 但带 error，不谎称无免费次数", async () => {
  let posts = 0
  const r = await drawLoop({
    api: { get: async () => ({}) },
    fetchImpl: async () => { posts += 1; return { status: 302 } },
    creds: CREDS,
    deviceId: "d",
  })
  assert.equal(posts, 1)
  assert.equal(r.draws, 0)
  assert.equal(r.errorStatus, 302)
  assert.doesNotMatch(r.notes.join("|"), /无免费抽奖次数/)
})

test("P0-6 明确 remaining_draws=0 → 0 次请求 + 今日无免费抽奖次数（原有契约不回退）", async () => {
  let posts = 0
  const r = await drawLoop({
    api: { get: async () => ({ remaining_draws: 0 }) },
    fetchImpl: async () => { posts += 1; throw new Error("不应调用") },
    creds: CREDS,
    deviceId: "d",
  })
  assert.equal(posts, 0)
  assert.equal(r.draws, 0)
  assert.deepEqual(r.notes, ["今日无免费抽奖次数"])
})

test("P0-6 明确正数时仍以服务端 result.remaining_draws 为递减依据", async () => {
  const serverRemaining = [4, 2, 0]
  let posts = 0
  const r = await drawLoop({
    api: { get: async () => ({ remaining_draws: 2 }) },
    fetchImpl: async () => {
      const next = serverRemaining[posts] ?? 0
      posts += 1
      return jsonResponse({ code: 0, success: true, result: { prize_name: "300积分", prize_type: "POINTS", remaining_draws: next } })
    },
    creds: CREDS,
    deviceId: "d",
  })
  assert.equal(posts, 3, "首抽返回 remaining=4 应继续以服务端为准，直到返回 0")
  assert.equal(r.draws, 3)
})

// ═══════════ P1-11：早退路径统一 cancelBody ═══════════
test("P1-11 consolePostRaw 302 → session_expired 且 body 被 cancel", async () => {
  const flag = { cancelled: false }
  await assert.rejects(
    () => consolePostRaw(
      async () => new Response(observableStream({ chunk: "<html>login</html>", cancelFlag: flag }), { status: 302 }),
      CREDS, "dev", DRAW_PATH, {},
    ),
    (e) => e.status === 302 && e.code === "session_expired" && e.signIn === "expired",
  )
  assert.equal(flag.cancelled, true, "302 早退必须 cancelBody")
})

test("P1-11 consolePostRaw 非 ok（401/429/500）→ cancelBody 且保留 HTTP 状态", async () => {
  for (const [status, code, signIn] of [[401, "session_expired", "expired"], [429, "upstream_error", "kept"], [500, "upstream_error", "kept"]]) {
    let cancelled = false
    const res = {
      status,
      ok: false,
      body: {
        cancel() { cancelled = true; return Promise.resolve() },
        getReader() {
          let done = false
          return {
            read: async () => (done ? { done: true } : (done = true, { done: false, value: enc.encode(`{"message":"http ${status}"}`) })),
            cancel: () => { cancelled = true; return Promise.resolve() },
          }
        },
      },
    }
    await assert.rejects(
      () => consolePostRaw(async () => res, CREDS, "dev", DRAW_PATH, {}),
      (e) => e.status === status && e.code === code && e.signIn === signIn,
    )
    assert.equal(cancelled, true, `HTTP ${status} 早退必须 cancelBody`)
  }
})

test("P1-11 业务错误信封 / 非 JSON 也释放 body 且带分类", async () => {
  let cancelled = false
  const payload = JSON.stringify({ code: 1, success: false, message: "抽奖太频繁" })
  const res = {
    status: 200,
    ok: true,
    body: {
      cancel() { cancelled = true; return Promise.resolve() },
      getReader() {
        let done = false
        return {
          read: async () => (done ? { done: true } : (done = true, { done: false, value: enc.encode(payload) })),
          cancel: () => { cancelled = true; return Promise.resolve() },
        }
      },
    },
  }
  await assert.rejects(
    () => consolePostRaw(
      async () => res,
      CREDS, "dev", DRAW_PATH, {},
    ),
    /抽奖太频繁/,
  )
  assert.equal(cancelled, true, "错误信封早退必须 cancelBody")
})

// ═══════════ P1-12：独立超时定时器，不依赖宿主吞 AbortSignal ═══════════
test("P1-12 fetchImpl 忽略 signal 且永不返回 → Promise.race 独立定时器 504 + abort", async () => {
  let receivedSignal
  const t0 = Date.now()
  await assert.rejects(
    () => consolePostRaw(
      async (_url, init) => { receivedSignal = init.signal; return new Promise(() => {}) },
      CREDS, "dev", DRAW_PATH, {},
    ),
    (e) => e.status === 504 && e.code === "upstream_timeout" && e.signIn === "kept",
  )
  assert.ok(Date.now() - t0 < 1000, "应在 120ms 独立定时器内超时")
  assert.equal(receivedSignal?.aborted, true, "超时必须主动 AbortController.abort")
})

// ═══════════ P2-17：256KB 有界读取 + 空闲超时 + finally cancel ═══════════
test("P2-17 上限收窄到 256KB（不再是 2MiB）", () => {
  assert.equal(MAX_DRAW_BODY_BYTES, 256 * 1024)
})

test("P2-17 响应体超过 256KB → 拒读、cancel、504/upstream_unavailable", async () => {
  const flag = { cancelled: false }
  const big = "x".repeat(MAX_DRAW_BODY_BYTES + 1024)
  // 不提前 close：超限时流仍可读，cancel 必须触达 underlying source。
  const stream = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(enc.encode("x".repeat(128 * 1024)))
      ctrl.enqueue(enc.encode(big))
    },
    cancel() { flag.cancelled = true },
  })
  await assert.rejects(
    () => consolePostRaw(
      async () => new Response(stream, { status: 200 }),
      CREDS, "dev", DRAW_PATH, {},
    ),
    (e) => e.status === 504 && e.code === "upstream_unavailable" && e.signIn === "kept" && /响应体过大/.test(e.message),
  )
  assert.equal(flag.cancelled, true, "超限必须 cancel")
})

test("P2-17 响应体读到一半挂住 → 空闲超时 504/upstream_timeout 且 cancel", async () => {
  const flag = { cancelled: false }
  const t0 = Date.now()
  await assert.rejects(
    () => consolePostRaw(
      async () => new Response(observableStream({ chunk: '{"code":', stalls: true, cancelFlag: flag }), { status: 200 }),
      CREDS, "dev", DRAW_PATH, {},
    ),
    (e) => e.status === 504 && e.code === "upstream_timeout" && e.signIn === "kept",
  )
  assert.ok(Date.now() - t0 < 1000, "空闲超时应在 80ms 量级触发")
  assert.equal(flag.cancelled, true, "空闲超时必须 cancel")
})

// ═══════════ P2-9：静态模型表可疑 limit 保守化 ═══════════
test("P2-9 静态表 limit 全部为保守兜底，kimi-k3 不再是 1M/1M", () => {
  const src = readFileSync(`${REPO}/src/context.mjs`, "utf8")
  assert.match(src, /静态保守兜底，非实测上限/)
  const models = context.staticModels()
  for (const [id, m] of Object.entries(models)) {
    assert.ok(m.limit.output <= 32_768, `${id} output=${m.limit.output} 超保守值 32768`)
    assert.notEqual(m.limit.context, 1_048_576, `${id} context 不应保留可疑的 1048576`)
  }
  assert.equal(models["kimi-k3"].limit.context, 128_000)
  assert.equal(models["kimi-k3"].limit.output, 32_768)
  assert.equal(models["kimi-k31"].limit.output, 32_768)
})

// ═══════════ P2-10：版本覆盖与 /client-version min 协商 ═══════════
test("P2-10 clientVersion() 支持 MAGPIE_DUMATE_CLIENT_VERSION 覆盖，非法值回落基线", async () => {
  await withEnv("MAGPIE_DUMATE_CLIENT_VERSION", "1.0.105", () => {
    assert.equal(context.clientVersion(), "1.0.105")
  })
  await withEnv("MAGPIE_DUMATE_CLIENT_VERSION", "bad version!", () => {
    assert.equal(context.clientVersion(), context.CLIENT_VERSION)
  })
})

test("P2-10 negotiateClientVersion 读取 /client-version min 存 globalThis，取 max(基线,min)，不强冒 latest", async () => {
  const oldMin = globalThis[context.CLIENT_VERSION_MIN_GLOBAL]
  delete globalThis[context.CLIENT_VERSION_MIN_GLOBAL]
  const urls = []
  try {
    await withEnv("MAGPIE_DUMATE_CLIENT_VERSION", undefined, async () => {
      const effective = await context.negotiateClientVersion(async (url) => {
        urls.push(String(url))
        return jsonResponse({ min: "1.0.120", latest: "1.0.999" })
      })
      assert.ok(urls.some((u) => u.endsWith("/client-version")))
      assert.equal(globalThis[context.CLIENT_VERSION_MIN_GLOBAL], "1.0.120")
      assert.equal(effective, "1.0.120", "只取 min，不强冒 latest=1.0.999")
      assert.equal(context.clientVersion(), "1.0.120")
      assert.match(context.appVersion(), /^1\.0\.120\./)
      assert.match(context.chatUa(), /DumateApp\/1\.0\.120\./)
      assert.match(context.gatewayUa(), /^DumateApp\/1\.0\.120\./)
      assert.match(context.desktopUa(), /qianfan-desktop-app\/1\.0\.120/)
      assert.match(context.dumateUa(), /DuMate\/1\.0\.120/)
    })
    // 本地 env 高于上游 min 时保留本地版本
    await withEnv("MAGPIE_DUMATE_CLIENT_VERSION", "1.0.200", () => {
      assert.equal(context.clientVersion(), "1.0.200")
      assert.match(context.chatUa(), /DumateApp\/1\.0\.200\./)
    })
    // 现有导出常量未被破坏
    assert.equal(context.APP_VERSION, "1.0.100.585")
    assert.equal(context.GATEWAY_UA, "DumateApp/1.0.100.585")
    assert.match(context.CHAT_UA, /DumateApp\/1\.0\.100\.585/)
  } finally {
    if (oldMin === undefined) delete globalThis[context.CLIENT_VERSION_MIN_GLOBAL]
    else globalThis[context.CLIENT_VERSION_MIN_GLOBAL] = oldMin
  }
})

test("P2-10 协商失败 / 只给 latest 不报错、不写 globalThis", async () => {
  const oldMin = globalThis[context.CLIENT_VERSION_MIN_GLOBAL]
  delete globalThis[context.CLIENT_VERSION_MIN_GLOBAL]
  try {
    assert.equal(await context.negotiateClientVersion(async () => jsonResponse({ latest: "1.0.999" })), context.CLIENT_VERSION)
    assert.equal(globalThis[context.CLIENT_VERSION_MIN_GLOBAL], undefined)
    assert.equal(await context.negotiateClientVersion(async () => { throw new Error("ENETUNREACH") }), context.CLIENT_VERSION)
  } finally {
    if (oldMin === undefined) delete globalThis[context.CLIENT_VERSION_MIN_GLOBAL]
    else globalThis[context.CLIENT_VERSION_MIN_GLOBAL] = oldMin
  }
})

test("P2-10 compareVersions 数字段按数值比较", () => {
  assert.equal(context.compareVersions("1.0.100", "1.0.99"), 1)
  assert.equal(context.compareVersions("1.0.100", "1.0.100"), 0)
  assert.equal(context.compareVersions("1.0.100-beta", "1.0.100"), -1)
})
