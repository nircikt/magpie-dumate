import { test } from "node:test"
import assert from "node:assert/strict"
import { DumateAuthPlugin, _internal } from "../index.mjs"

test("入口：只导出一个函数工厂 + _internal", () => {
  assert.equal(typeof DumateAuthPlugin, "function")
  const exported = Object.entries({ DumateAuthPlugin, _internal }).filter(([, v]) => typeof v === "function")
  assert.equal(exported.length, 1)
})

test("_config: provider.dumate 有 static 模型兜底", async () => {
  const plugin = await DumateAuthPlugin({}, {})
  const cfg = {}
  plugin.config(cfg)
  assert.equal(cfg.provider.dumate.name, "百度搭子 DuMate")
  assert.equal(cfg.provider.dumate.api, "https://dumate-svc.baidu.com/gateway/apis/v1")
  const models = Object.keys(cfg.provider.dumate.models)
  assert.ok(models.length >= 6, `模型兜底至少 6 个，实得 ${models.length}`)
  assert.ok(models.includes("deepseek-v41-flash"))
})

test("auth.methods: 三种登录方式 + 立即返回形态", async () => {
  const plugin = await DumateAuthPlugin({}, {})
  const auth = plugin.auth
  assert.equal(auth.provider, "dumate")
  assert.equal(auth.methods.length, 3)
  for (const m of auth.methods) {
    assert.equal(m.type, "oauth")
    assert.equal(typeof m.authorize, "function")
  }
  // 浏览器登录 authorize 返回 method:"auto" + opened:true + callback（宿主直接等 callback，不卡 Code 输入）
  const browser = auth.methods.find((m) => m.label.includes("浏览器"))
  const ret = await browser.authorize()
  assert.equal(ret.method, "auto")
  assert.equal(ret.opened, true)
  assert.equal(typeof ret.callback, "function")
})

test("successOf 形状：顶层字段 + 精简 metadata", () => {
  const { successOf } = _internal
  const s = successOf({
    cookieHeader: "bce-sessionid=x",
    cookies: [
      { name: "BAIDUID", value: "a" },
      { name: "unknown", value: "b" },
    ],
    uid: "u1",
    displayName: "小明",
    profileId: "",
    source: "browser",
    csrftoken: "csrf",
  })
  assert.equal(s.type, "success")
  assert.equal(s.access, "cookie:bce-sessionid=x")
  assert.equal(s.refresh, "")
  assert.equal(s.accountId, "小明")
  assert.equal(s.uid, "u1")
  assert.ok(s.expires > Date.now())
  assert.equal(s.metadata.kind, "cookie")
  assert.equal(s.metadata.cookieHeader, "bce-sessionid=x")
  assert.deepEqual(s.metadata.cookies.map((c) => c.name), ["BAIDUID"])
})

test("九钩子齐备", async () => {
  const plugin = await DumateAuthPlugin({}, {})
  assert.equal(typeof plugin.config, "function")
  assert.equal(typeof plugin.auth.authorize, "undefined") // 登录在 methods 里
  assert.equal(typeof plugin.auth.refresh, "function")
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.usage, "function")
  assert.equal(typeof plugin.auth.checkin, "function")
  assert.equal(typeof plugin.provider.models, "function")
  assert.equal(typeof plugin["chat.headers"], "function")
})
