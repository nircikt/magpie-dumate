// src/body-slim.mjs —— 请求体无损瘦身（body_dedupe 选项，默认开）
//
// DuMate 按 token 计费（2026-12-07 实测：小请求 0.37-0.6 积分、3.2 万字符 ~99 积分），
// 网关无会话记忆 → 历史必须全量携带，不能像 ToDesk 那样截断。
// 这里只做「可证明重复字节」的折叠：删除的内容逐字节等于保留的内容，
// 丢的是纯重复，不是信息。规则：
//   ① 相邻消息完全相同（同 role 同完整字段）→ 只留一条
//   ② 多份完全相同的 system/developer 消息 → 只留一份
//   ③ 消息数组恰好「前半段 == 后半段」（整体重复粘贴，magpie#3654 类）→ 砍半
// 禁区：tool/function 结果带 tool_call_id，assistant 带 tool_calls 时同 content
// 也可能是不同调用 —— 这些消息一律不折叠（0.3.7 实测曾把两个同内容工具结果
// 误删一个，留下悬空 tool_call_id，不是无损）。
// 快路径：请求体小于 minBytes（默认 1024 字节，解一次这么小的 JSON 是微秒级）
// 直接返回 null，不解析。

function stableKey(value) {
  // JSON.stringify 把 Infinity/-Infinity/NaN 一律写成 "null"，把 -0 写成 "0"：
  // 语义不同的两条消息会算出同一个 key 而被折叠，违反「删除内容逐字节等于保留内容」。
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return `#num:${String(value)}`
    if (Object.is(value, -0)) return "#num:-0"
    return JSON.stringify(value)
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableKey(value[k])}`).join(",")}}`
}

function messageKey(message) {
  const role = String(message?.role ?? "")
  return role + "\u0000" + stableKey(message)
}

/** 工具结果 / 工具调用消息不能按内容折叠：同 content 仍可能是不同 call id。 */
function isDeduplicable(message) {
  const role = String(message?.role ?? "")
  if (role === "tool" || role === "function") return false
  if (Array.isArray(message?.tool_calls) && message.tool_calls.length) return false
  if (message?.function_call) return false
  return true
}

/** 纯函数：折叠可证明重复的消息。返回新数组或原数组（引用相等 = 没改动）。 */
export function dedupeMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 2) return messages

  let changed = false
  const out = []
  const seenSystem = new Set()
  let prevKey = ""

  for (const message of messages) {
    const deduplicable = isDeduplicable(message)
    const key = messageKey(message)
    const isSystem = deduplicable && (message?.role === "system" || message?.role === "developer")
    if (deduplicable && key === prevKey) {
      changed = true // ① 相邻重复（完整对象一致）
      continue
    }
    if (isSystem) {
      if (seenSystem.has(key)) {
        changed = true // ② 重复 system
        continue
      }
      seenSystem.add(key)
    }
    out.push(message)
    prevKey = deduplicable ? key : ""
  }

  // ③ 整段重复：数组恰好前半 == 后半 → 留前半；含工具消息时不参与。
  if (out.length >= 4 && out.length % 2 === 0 && out.every(isDeduplicable)) {
    const half = out.length / 2
    let duplicated = true
    for (let i = 0; i < half; i++) {
      if (messageKey(out[i]) !== messageKey(out[i + half])) {
        duplicated = false
        break
      }
    }
    if (duplicated) {
      out.length = half
      changed = true
    }
  }

  return changed ? out : messages
}

/**
 * 纯函数：对 chat/completions 请求体做无损瘦身。
 * @param {string} bodyText 原始请求体（JSON 文本）
 * @param {{minBytes?:number}} [opts] 低于 minBytes 不解析（快路径）
 * @returns {string|null} 改写过的新文本；没得改返回 null（调用方原样转发）
 */
export function slimChatBody(bodyText, { minBytes = 1024 } = {}) {
  if (typeof bodyText !== "string" || !bodyText) return null
  if (bodyText.length < minBytes) return null

  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return null
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  if (!Array.isArray(body.messages)) return null

  const deduped = dedupeMessages(body.messages)
  if (deduped === body.messages) return null
  return JSON.stringify({ ...body, messages: deduped })
}

export const _internal = { messageKey }
