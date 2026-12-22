// tests/schema-fix.test.mjs —— 验证 400 修复：网关要求的请求体形状
import test from "node:test"
import assert from "node:assert/strict"
import { fixChatBody, fixJsonSchema } from "../src/schema-fix.mjs"

const parse = (t) => JSON.parse(t)

test("tools.function.parameters 缺 type → 补 object", () => {
  const body = {
    model: "kimi-k31",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "read", description: "r", parameters: { properties: { path: { type: "string" } } } } }],
  }
  const out = fixChatBody(JSON.stringify(body))
  assert.equal(out.changed, true)
  const b = parse(out.text)
  assert.equal(b.tools[0].function.parameters.type, "object")
  assert.equal(b.tools[0].function.parameters.properties.path.type, "string")
})

test("嵌套属性的 type 是数组 → 收敛成单类型", () => {
  const body = {
    messages: [],
    tools: [{ type: "function", function: { name: "t", parameters: { type: "object", properties: { v: { type: ["string", "null"] } } } } }],
  }
  const b = parse(fixChatBody(JSON.stringify(body)).text)
  assert.equal(b.tools[0].function.parameters.type, "object")
  assert.equal(b.tools[0].function.parameters.properties.v.type, "string")
})

test("布尔 schema / null parameters → 合法 object", () => {
  const body = {
    messages: [],
    tools: [
      { type: "function", function: { name: "a", parameters: true } },
      { type: "function", function: { name: "b", parameters: null } },
      { type: "function", function: { name: "c" } },
    ],
  }
  const b = parse(fixChatBody(JSON.stringify(body)).text)
  for (const t of b.tools) {
    assert.equal(t.function.parameters.type, "object")
    assert.deepEqual(t.function.parameters.properties, {})
  }
})

test("空 tools 数组 → 删 tools，保留合法字符串 tool_choice（0.3.26）", () => {
  const body = { messages: [], tools: [], tool_choice: "auto" }
  const b = parse(fixChatBody(JSON.stringify(body)).text)
  assert.equal("tools" in b, false)
  assert.equal(b.tool_choice, "auto")
})

test("tool_calls.function.arguments 是对象 → 转字符串", () => {
  const body = {
    messages: [
      { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "read", arguments: { path: "/x" } } }] },
    ],
  }
  const b = parse(fixChatBody(JSON.stringify(body)).text)
  assert.equal(typeof b.messages[0].tool_calls[0].function.arguments, "string")
  assert.deepEqual(JSON.parse(b.messages[0].tool_calls[0].function.arguments), { path: "/x" })
})

test("name 为空的 tool 丢弃，且 tool_choice 指向它时一并删掉", () => {
  const body = {
    messages: [],
    tools: [{ type: "function", function: { name: "" } }, { type: "function", function: { name: "ok", parameters: { type: "object", properties: {} } } }],
    tool_choice: { type: "function", function: { name: "" } },
  }
  const out = fixChatBody(JSON.stringify(body))
  const b = parse(out.text)
  assert.equal(b.tools.length, 1)
  assert.equal(b.tools[0].function.name, "ok")
  assert.equal(b.tool_choice, undefined) // 对象形式指向被丢弃的工具 → 删（字符串枚举另测）
  assert.deepEqual(out.dropped, [""])
})

test("required 里的非字符串被剔除，$schema/$defs 被删", () => {
  const s = fixJsonSchema({ $schema: "x", $defs: { a: {} }, type: "object", properties: { a: { type: "string" } }, required: ["a", 3, null] })
  assert.equal("$schema" in s, false)
  assert.equal("$defs" in s, false)
  assert.deepEqual(s.required, ["a"])
})

test("已合法的请求体不改动（changed=false）", () => {
  const body = {
    model: "qwen4-max",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: { p: { type: "string" } }, required: ["p"] } } }],
  }
  const out = fixChatBody(JSON.stringify(body))
  assert.equal(out.changed, false)
  assert.equal(out.text, JSON.stringify(body))
})

test("非 JSON 原样返回，不抛", () => {
  const out = fixChatBody("not json")
  assert.equal(out.changed, false)
  assert.equal(out.text, "not json")
})

// ── 0.3.11 全面自检回归（S1-S7）─────────────────────────────────────────────
test("S1 畸形 anyOf/oneOf/allOf 非数组不炸请求", () => {
  const body = { messages: [], tools: [{ type: "function", function: { name: "t", parameters: { type: "object", anyOf: { x: 1 }, properties: {} } } }] }
  const out = fixChatBody(JSON.stringify(body)) // 不得抛
  const b = parse(out.text)
  assert.equal("anyOf" in b.tools[0].function.parameters, false)
})

test("S2 本地 $ref 内联后再删 $defs，不留悬空引用", () => {
  const body = { messages: [], tools: [{ type: "function", function: { name: "t", parameters: { type: "object", $defs: { A: { type: "string" } }, properties: { p: { $ref: "#/$defs/A" } } } } }] }
  const b = parse(fixChatBody(JSON.stringify(body)).text)
  const params = b.tools[0].function.parameters
  assert.equal("$defs" in params, false)
  assert.equal("$ref" in params.properties.p, false)
  assert.equal(params.properties.p.type, "string")
})

test("S3 空字符串 arguments 归一成 {}", () => {
  const body = { messages: [{ role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "noop", arguments: "" } }] }] }
  const b = parse(fixChatBody(JSON.stringify(body)).text)
  assert.equal(b.messages[0].tool_calls[0].function.arguments, "{}")
})

test("S4 缺 type 但有 items 推断为 array", () => {
  const s = fixJsonSchema({ items: { type: "string" } })
  assert.equal(s.type, "array")
  assert.equal(s.items.type, "string")
})

test("S5 tuple 型 items 数组保留数组并逐项修", () => {
  const s = fixJsonSchema({ type: "array", items: [{ type: "string" }, { properties: { n: { type: "number" } } }] })
  assert.equal(Array.isArray(s.items), true)
  assert.equal(s.items.length, 2)
  assert.equal(s.items[1].type, "object")
})

test("S6 非法工具名规范化 + 规范化碰撞用 hash 后缀保两个工具", () => {
  const body = { messages: [], tools: [
    { type: "function", function: { name: "bad name!", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "bad_name_", parameters: { type: "object", properties: {} } } },
  ] }
  const out = fixChatBody(JSON.stringify(body))
  const b = parse(out.text)
  assert.equal(b.tools[0].function.name, "bad_name_")
  assert.equal(b.tools.length, 2, "规范化碰撞（bad name! 与 bad_name_ 都压成 bad_name_）不得丢工具")
  assert.notEqual(b.tools[0].function.name, b.tools[1].function.name)
  assert.deepEqual(out.dropped, [])
  // 完全相同的原始工具名仍是真重名，去重逻辑不变。
  const dup = { messages: [], tools: [
    { type: "function", function: { name: "x_y", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "x_y", parameters: { type: "object", properties: {} } } },
  ] }
  const dupOut = fixChatBody(JSON.stringify(dup))
  assert.equal(parse(dupOut.text).tools.length, 1)
  assert.deepEqual(dupOut.dropped, ["x_y"])
})

test("S7 扁平 tool 形状归一成嵌套，不被整体丢弃", () => {
  const body = { messages: [], tools: [{ type: "function", name: "flat", parameters: { type: "object", properties: { p: { type: "string" } } } }] }
  const out = fixChatBody(JSON.stringify(body))
  const b = parse(out.text)
  assert.equal(b.tools.length, 1)
  assert.equal(b.tools[0].function.name, "flat")
  assert.equal(b.tools[0].function.parameters.properties.p.type, "string")
})
