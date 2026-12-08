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

test("空 tools 数组 → 删掉 tools 与 tool_choice", () => {
  const body = { messages: [], tools: [], tool_choice: "auto" }
  const b = parse(fixChatBody(JSON.stringify(body)).text)
  assert.equal("tools" in b, false)
  assert.equal("tool_choice" in b, false)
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
  assert.equal("tool_choice" in b, false)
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
