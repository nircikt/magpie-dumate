import assert from "node:assert/strict"
import test from "node:test"

import { dedupeMessages, slimChatBody } from "../src/body-slim.mjs"

test("① 相邻完全相同消息只留一条", () => {
  const m = [
    { role: "user", content: "A" },
    { role: "user", content: "A" },
    { role: "assistant", content: "B" },
  ]
  const out = dedupeMessages(m)
  assert.equal(out.length, 2)
  assert.deepEqual(out, [
    { role: "user", content: "A" },
    { role: "assistant", content: "B" },
  ])
})

test("② 多份相同 system 只留一份，不同 system 保留", () => {
  const m = [
    { role: "system", content: "你是助手" },
    { role: "system", content: "你是助手" },
    { role: "user", content: "hi" },
  ]
  const out = dedupeMessages(m)
  assert.equal(out.length, 2)
  assert.equal(out[0].content, "你是助手")
  assert.equal(out[1].content, "hi")
})

test("③ 整体重复（前半==后半）砍半", () => {
  const m = [
    { role: "user", content: "Q1" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "Q1" },
    { role: "assistant", content: "A1" },
  ]
  const out = dedupeMessages(m)
  assert.equal(out.length, 2)
  assert.deepEqual(out, [
    { role: "user", content: "Q1" },
    { role: "assistant", content: "A1" },
  ])
})

test("不重复时返回原数组（引用相等，不改动）", () => {
  const m = [
    { role: "user", content: "Q1" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "Q2" },
  ]
  assert.equal(dedupeMessages(m), m)
})

test("相邻重复但整体不等长：只折叠相邻", () => {
  const m = [
    { role: "user", content: "Q1" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "Q1" },
    { role: "user", content: "Q1" },
  ]
  const out = dedupeMessages(m)
  assert.equal(out.length, 3)
})

test("slimChatBody：小 body 快路径直接 null（不解析）", () => {
  assert.equal(slimChatBody("not json at all", { minBytes: 10 }), null)
  assert.equal(slimChatBody(JSON.stringify({ messages: [{ role: "user", content: "x" }] }), { minBytes: 999999 }), null)
})

test("slimChatBody：有重复时改写并保留其它字段", () => {
  const body = {
    model: "qwen4-max",
    max_tokens: 1024,
    messages: [
      { role: "system", content: "S" },
      { role: "system", content: "S" },
      { role: "user", content: "hi" },
    ],
  }
  const text = JSON.stringify(body)
  const out = slimChatBody(text, { minBytes: 1 })
  assert.ok(out !== null)
  const parsed = JSON.parse(out)
  assert.equal(parsed.model, "qwen4-max")
  assert.equal(parsed.max_tokens, 1024)
  assert.equal(parsed.messages.length, 2)
})

test("slimChatBody：无重复返回 null；非 JSON 返回 null；无 messages 返回 null", () => {
  const clean = JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }] })
  assert.equal(slimChatBody(clean, { minBytes: 1 }), null)
  assert.equal(slimChatBody("hello", { minBytes: 1 }), null)
  assert.equal(slimChatBody('{"model":"x"}', { minBytes: 1 }), null)
})

test("默认阈值 1024：2KB 重复请求会被处理，500B 请求走快路径不解析", () => {
  const pad = "长".repeat(600) // ~1.8KB 文本
  const big = JSON.stringify({
    model: "qwen4-max",
    messages: [
      { role: "system", content: pad },
      { role: "system", content: pad },
      { role: "user", content: "hi" },
    ],
  })
  assert.ok(big.length > 1024, `构造的 body 应大于 1KB，实际 ${big.length}`)
  const out = slimChatBody(big)
  assert.ok(out !== null)
  assert.equal(JSON.parse(out).messages.length, 2)

  const small = JSON.stringify({
    model: "qwen4-max",
    messages: [
      { role: "system", content: "S" },
      { role: "system", content: "S" },
      { role: "user", content: "hi" },
    ],
  })
  assert.ok(small.length < 1024)
  assert.equal(slimChatBody(small), null, "低于默认阈值应走快路径")
})
