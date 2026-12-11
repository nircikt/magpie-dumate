import assert from "node:assert/strict"
import test from "node:test"

import { DumateAuthPlugin, _internal } from "../index.mjs"
import { filterMainModels, liveEntryOf, MAIN_CHAT_MODEL_IDS } from "../src/models.mjs"

const DEVICE_ID = "1|windows." + "a".repeat(64)
const authOf = (source = "browser") => ({
  type: "success",
  access: "cookie:BAIDUID=a; bce-sessionid=b",
  refresh: "",
  expires: Date.now() + 1_000,
  accountId: "dfgdflkjl",
  uid: "u1",
  metadata: {
    kind: "cookie",
    cookieHeader: "BAIDUID=a; bce-sessionid=b",
    bceAccountId: "u1",
    displayName: "dfgdflkjl",
    source,
    csrftoken: "csrf",
    cookies: [{ name: "BAIDUID", value: "a" }, { name: "bce-sessionid", value: "b" }],
  },
})

async function withFetch(fn, body) {
  const old = globalThis.fetch
  globalThis.fetch = fn
  try {
    return await body()
  } finally {
    globalThis.fetch = old
  }
}

test("show_all_models 关：filterMainModels 只保留主力聊天模型", () => {
  const fake = Object.fromEntries(MAIN_CHAT_MODEL_IDS.map((id) => [id, { id }]))
  fake["qwen3.5-27b"] = { id: "qwen3.5-27b" } // 非主力 live 模型
  assert.deepEqual(Object.keys(filterMainModels(fake)), [...MAIN_CHAT_MODEL_IDS])
  assert.deepEqual(Object.keys(fake), [...MAIN_CHAT_MODEL_IDS, "qwen3.5-27b"])
})

test("静态兜底表只含实测可用主力，剔除网关拒绝的死模型与不存在的 GPT", () => {
  const models = _internal.staticModels()
  assert.equal(Object.keys(models).length, MAIN_CHAT_MODEL_IDS.length)
  assert.equal(models["gpt-6-sol"], undefined)
  assert.equal(models["gpt-4o"], undefined, "上游无 GPT 系列，不得列出")
  // 网关回 400「required headers invalid」的死模型不得进默认表
  for (const dead of ["BG-6-S", "BG-6.1-S", "BG-6.2-A", "BG-6.2-S", "minimax-m4"]) {
    assert.equal(models[dead], undefined, `死模型 ${dead} 不应进静态兜底`)
  }
  for (const id of MAIN_CHAT_MODEL_IDS) {
    assert.ok(models[id], `静态快照缺少主力 ${id}`)
  }
})

test("静态兜底：收图/视频的主力 attachment 与 input 模态按实测为真", () => {
  const models = _internal.staticModels()
  const vision = ["deepseek-v41-flash", "kimi-k31", "kimi-k3", "qwen4-max", "qwen3.8-max", "qwen38-flash", "glm-53-flash"]
  for (const id of vision) {
    assert.equal(models[id].attachment, true, `${id} 收图应 attachment=true`)
    assert.equal(models[id].capabilities.input.image, true, `${id} input.image 应为真`)
    assert.equal(models[id].capabilities.attachment, true)
  }
  // 纯文本主力不得误标收图
  for (const id of ["deepseek-v4-pro", "glm-53", "glm-5", "doubao-seed-2-0-pro"]) {
    assert.equal(models[id].attachment, false, `${id} 纯文本不应 attachment=true`)
    assert.equal(models[id].capabilities.input.image, false)
  }
})

test("refresh：browser/manual 源用有效 Cookie 实测后顺延 expires（合并语义，不带 type）", async () => {
  for (const source of ["browser", "manual"]) {
    const plugin = await DumateAuthPlugin({ dumate: { deviceIdFor: async () => DEVICE_ID } }, {})
    const auth = authOf(source)
    const fresh = await withFetch(
      async () => new Response(JSON.stringify({ code: 0, result: { bceAccountId: "u1", displayName: "dfgdflkjl" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      async () => plugin.auth.refresh(auth),
    )
    assert.ok(fresh, `${source} 源应在 Cookie 有效时返回续期`)
    assert.ok(fresh.expires > auth.expires + 6 * 24 * 3600_000)
    assert.equal(fresh.type, undefined)
    assert.equal(fresh.access, undefined)
  }
})

test("refresh：登录真失效时抛 signIn:expired，让宿主停止重试", async () => {
  const plugin = await DumateAuthPlugin({ dumate: { deviceIdFor: async () => DEVICE_ID } }, {})
  const auth = authOf("browser")
  await assert.rejects(
    withFetch(
      async () => new Response(JSON.stringify({ code: 10001, message: "登录凭证已过期" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      async () => plugin.auth.refresh(auth),
    ),
    (e) => e?.signIn === "expired",
  )
})

test("provider.models：show_all_models 默认关只列主力，开则列全部", async () => {
  const modelRow = (id, name = id) => ({
    id,
    name,
    limit: { input: 1000, output: 100 },
    modalities: { input: ["text"], output: ["text"], tool_result: ["text"] },
    thinking: { mode: "never" },
  })
  const sentinel = MAIN_CHAT_MODEL_IDS[0]
  const rows = [...MAIN_CHAT_MODEL_IDS.map((id) => modelRow(id, id === sentinel ? "LIVE-SENTINEL" : id)), modelRow("qwen3.5-27b")]
  const stub = async (url) => {
    const u = String(url)
    if (u.includes("/api/dumate/app/token/get")) {
      return new Response(JSON.stringify({ code: 0, result: { token: "t", expired_at: new Date(Date.now() + 3_600_000).toISOString() } }), {
        status: 200, headers: { "content-type": "application/json" },
      })
    }
    if (u.endsWith("/models")) {
      return new Response(JSON.stringify({ object: "list", data: rows }), {
        status: 200, headers: { "content-type": "application/json" },
      })
    }
    throw new Error(`unexpected fetch: ${u}`)
  }
  const n = MAIN_CHAT_MODEL_IDS.length
  for (const [showAll, expected] of [[false, n], [true, n + 1]]) {
    // tokenManager 在工厂创建时绑定 fetch，桩必须在创建插件前装好
    const models = await withFetch(stub, async () => {
      const plugin = await DumateAuthPlugin({
        magpie: { option: (_id, key) => key === "show_all_models" && showAll },
        dumate: { deviceIdFor: async () => DEVICE_ID },
      }, {})
      return plugin.provider.models({}, { auth: authOf("browser") })
    })
    assert.equal(Object.keys(models).length, expected, `showAll=${showAll} 模型数量`)
    assert.equal(models[sentinel].name, "LIVE-SENTINEL", "应走 live 目录而非静态兜底")
  }
})

test("动态模型顶层用 toolcall（无下划线），不是静态的 tool_call", () => {
  const entry = liveEntryOf({
    id: "deepseek-v41-flash",
    name: "DeepSeek",
    limit: { input: 1000, output: 100 },
    modalities: { input: ["text"], output: ["text"] },
    thinking: { mode: "never" },
  })
  assert.equal(entry.toolcall, true)
  assert.equal(entry.tool_call, undefined)
  assert.equal(entry.capabilities.toolcall, true)
})

test("静态快照 capabilities.output 写全五类布尔", () => {
  const models = _internal.staticModels()
  for (const m of Object.values(models)) {
    assert.deepEqual(m.capabilities.output, { text: true, image: false, audio: false, video: false, pdf: false })
  }
})

test("provider.models：live 主力 ID 全部改名时退回静态快照，而不是暴露全部 live", async () => {
  const rows = [{
    id: "totally-new-id",
    name: "New",
    limit: { input: 1000, output: 100 },
    modalities: { input: ["text"], output: ["text"] },
    thinking: { mode: "never" },
  }]
  const stub = async (url) => {
    const u = String(url)
    if (u.includes("/api/dumate/app/token/get")) {
      return new Response(JSON.stringify({ code: 0, result: { token: "t", expired_at: new Date(Date.now() + 3_600_000).toISOString() } }), {
        status: 200, headers: { "content-type": "application/json" },
      })
    }
    if (u.endsWith("/models")) {
      return new Response(JSON.stringify({ object: "list", data: rows }), {
        status: 200, headers: { "content-type": "application/json" },
      })
    }
    throw new Error(`unexpected fetch: ${u}`)
  }
  const models = await withFetch(stub, async () => {
    const plugin = await DumateAuthPlugin({
      magpie: { option: () => false },
      dumate: { deviceIdFor: async () => DEVICE_ID },
    }, {})
    return plugin.provider.models({}, { auth: authOf("browser") })
  })
  assert.equal(Object.keys(models).length, MAIN_CHAT_MODEL_IDS.length)
  assert.ok(models[MAIN_CHAT_MODEL_IDS[0]])
  assert.equal(models[MAIN_CHAT_MODEL_IDS[0]].toolcall, true)
  assert.equal(models["totally-new-id"], undefined)
})

test("refresh：user/info 返回另一个 bceAccountId 时不续期，避免串号", async () => {
  const plugin = await DumateAuthPlugin({ dumate: { deviceIdFor: async () => DEVICE_ID } }, {})
  const auth = authOf("browser")
  const fresh = await withFetch(
    async () => new Response(JSON.stringify({ code: 0, result: { bceAccountId: "OTHER", displayName: "other" } }), {
      status: 200, headers: { "content-type": "application/json" },
    }),
    async () => plugin.auth.refresh(auth),
  )
  assert.equal(fresh, undefined)
})

test("refresh：user/info 5xx 保留旧态，不��� expired", async () => {
  const plugin = await DumateAuthPlugin({ dumate: { deviceIdFor: async () => DEVICE_ID } }, {})
  const auth = authOf("browser")
  const fresh = await withFetch(
    async () => new Response("oops", { status: 500 }),
    async () => plugin.auth.refresh(auth),
  )
  assert.equal(fresh, undefined)
})
