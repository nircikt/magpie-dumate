// src/schema-fix.mjs —— 修 DuMate 网关会 400 的请求体形状（纯函数，无网络）
//
// 起因（2026-12-08 17:29 实测三条 400）：
//   kimi-k31  → {"code":"malformed_json","message":"Invalid request: tools.function.parameters.type must be \"object\", got ..."}
//   deepseek-v41-flash / qwen4-max → {"code":"invalid_argument","message":"Invalid Argument"}
// DuMate 网关（尤其千帆 / tp.sdns 兼容模式后端）比 OpenAI 官方严格：
//   · 每个 tool.function.parameters 必须是 {"type":"object","properties":{…}}
//   · 不接受 type 为数组、不接受布尔 schema、不接受 required 里出现非字符串
//   · tool_calls[].function.arguments 必须是字符串
// 这里只做「让它合法」的等价改写，不改语义、不删用户内容。

/** 递归把 JSON Schema 修成后端认的形状。返回新对象（不改原对象）。 */
export function fixJsonSchema(schema, depth = 0) {
  if (depth > 12) return { type: "object", properties: {} }
  // 布尔 schema（true / false）在 OpenAI 里合法，这些后端不认
  if (schema === true || schema === false || schema === null || schema === undefined) {
    return { type: "object", properties: {} }
  }
  if (typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} }
  }
  const out = { ...schema }

  // type：数组 → 取第一个非 null 的具体类型；"null" 单独 → object
  if (Array.isArray(out.type)) {
    const first = out.type.find((t) => typeof t === "string" && t !== "null")
    out.type = typeof first === "string" ? first : "object"
  }
  if (typeof out.type !== "string" || !out.type) {
    // 有 properties/required 就一定是 object；有 items 是 array；否则按 object 兜底
    out.type = out.properties || out.required ? "object" : out.items !== undefined ? "array" : "string"
  }

  if (out.properties && typeof out.properties === "object" && !Array.isArray(out.properties)) {
    const props = {}
    for (const [k, v] of Object.entries(out.properties)) {
      props[k] = fixJsonSchema(v, depth + 1)
    }
    out.properties = props
  } else if (out.type === "object") {
    out.properties = {}
  } else {
    delete out.properties
  }

  // items：tuple（数组）逐项修并保留数组；单 schema 递归修。
  if (Array.isArray(out.items)) {
    out.items = out.items.map((s) => fixJsonSchema(s, depth + 1))
  } else if (out.items !== undefined) {
    out.items = fixJsonSchema(out.items, depth + 1)
  }

  // 组合键必须是数组才 map；畸形非数组直接删，避免 .map 抛错炸掉整条请求。
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    if (out[key] === undefined) continue
    if (Array.isArray(out[key])) out[key] = out[key].map((s) => fixJsonSchema(s, depth + 1))
    else delete out[key]
  }

  // required 只能是字符串数组
  if (out.required !== undefined) {
    const req = Array.isArray(out.required) ? out.required.filter((x) => typeof x === "string") : []
    if (req.length) out.required = req
    else delete out.required
  }

  // 这几个键这些后端不认，且无实际约束力
  delete out.$schema
  delete out.$id
  delete out.$defs
  delete out.definitions
  delete out.examples
  delete out.exclusiveMinimum
  delete out.exclusiveMaximum

  return out
}

/** 内联本地 $ref（#/$defs/… 或 #/definitions/…），再交给 fixJsonSchema 删 defs。
 *  否则删了 defs 却留下 $ref → 悬空引用，网关 400。带环守卫；解不开的 $ref 删除降级。 */
export function inlineLocalRefs(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema
  const defs = { ...(schema.$defs ?? {}), ...(schema.definitions ?? {}) }
  const resolve = (ref) => {
    if (typeof ref !== "string") return undefined
    const m = ref.match(/^#\/(?:\$defs|definitions)\/(.+)$/)
    if (!m) return undefined
    return defs[m[1]]
  }
  const walk = (node, seen) => {
    if (!node || typeof node !== "object") return node
    if (Array.isArray(node)) return node.map((n) => walk(n, seen))
    if (typeof node.$ref === "string") {
      if (seen.has(node.$ref)) { const { $ref, ...rest } = node; return rest } // 环：去掉 ref
      const target = resolve(node.$ref)
      if (target && typeof target === "object") {
        const { $ref, ...rest } = node
        return { ...walk(target, new Set([...seen, node.$ref])), ...rest }
      }
      const { $ref, ...rest } = node // 解不开：删 ref 降级
      return rest
    }
    const out = {}
    for (const [k, v] of Object.entries(node)) out[k] = walk(v, seen)
    return out
  }
  return walk(schema, new Set())
}

/** 修单个 tool。返回 null 表示这个 tool 无法修（没有名字），应丢弃。 */
export function fixTool(tool) {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return null
  // 扁平形状 {type:"function",name,parameters} 归一成嵌套 {type:"function",function:{…}}
  let fn
  if (tool.function && typeof tool.function === "object") {
    fn = { ...tool.function }
  } else if (typeof tool.name === "string") {
    fn = { name: tool.name, description: tool.description, parameters: tool.parameters, strict: tool.strict }
  } else {
    return null
  }
  let name = typeof fn.name === "string" ? fn.name : ""
  // 工具名只允许 ^[A-Za-z0-9_-]{1,64}$：非法字符规范化为 _，超长截断；空名丢弃。
  name = name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64)
  if (!name) return null
  fn.name = name
  if (fn.description !== undefined && typeof fn.description !== "string") {
    fn.description = String(fn.description)
  }
  const fixed = fixJsonSchema(inlineLocalRefs(fn.parameters))
  // 顶层必须是 object
  fixed.type = "object"
  if (!fixed.properties || typeof fixed.properties !== "object" || Array.isArray(fixed.properties)) {
    fixed.properties = {}
  }
  fn.parameters = fixed
  if (fn.strict !== undefined && typeof fn.strict !== "boolean") delete fn.strict
  return { type: "function", function: fn }
}

/** 修 tool_calls 里的 arguments（必须是字符串）。 */
function fixToolCall(tc) {
  if (!tc || typeof tc !== "object") return tc
  const fn = tc.function
  if (!fn || typeof fn !== "object") return tc
  if (typeof fn.arguments === "string") {
    // 无参工具常发 arguments:""，后端要求合法 JSON 对象字符串 → 归一成 "{}"
    if (!fn.arguments.trim()) return { ...tc, function: { ...fn, arguments: "{}" } }
    return tc
  }
  if (fn.arguments === undefined || fn.arguments === null) {
    return { ...tc, function: { ...fn, arguments: "{}" } }
  }
  let text
  try {
    text = JSON.stringify(fn.arguments)
  } catch {
    text = "{}"
  }
  return { ...tc, function: { ...fn, arguments: text } }
}

/**
 * 修整个 chat/completions 请求体。返回 { text, changed, dropped }。
 * dropped：被丢弃的 tool 名（无法修的），便于排错。
 */
export function fixChatBody(bodyText) {
  if (typeof bodyText !== "string" || !bodyText) return { text: bodyText, changed: false, dropped: [] }
  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return { text: bodyText, changed: false, dropped: [] }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { text: bodyText, changed: false, dropped: [] }
  }

  let changed = false
  const dropped = []

  // ① tools：空数组/非数组一律删掉（空数组也会 400）
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.length === 0) {
      delete body.tools
      if (body.tool_choice !== undefined) delete body.tool_choice
      changed = true
    } else {
      const fixedTools = []
      const seenNames = new Set()
      for (const t of body.tools) {
        const f = fixTool(t)
        if (!f) { dropped.push(t?.function?.name ?? t?.name ?? t?.type ?? "<unnamed>"); continue }
        // 重名工具会让网关 400：保留首个，丢弃后续重名。
        if (seenNames.has(f.function.name)) { dropped.push(f.function.name); continue }
        seenNames.add(f.function.name)
        fixedTools.push(f)
      }
      if (!fixedTools.length) {
        delete body.tools
        delete body.tool_choice
        changed = true
      } else {
        if (JSON.stringify(fixedTools) !== JSON.stringify(body.tools)) changed = true
        body.tools = fixedTools
      }
    }
  }

  // ② tool_choice 指向被丢弃的工具时删掉，免得后端报未知工具
  if (body.tool_choice && typeof body.tool_choice === "object") {
    const n = body.tool_choice?.function?.name
    if (typeof n === "string" && dropped.includes(n)) {
      delete body.tool_choice
      changed = true
    }
  }

  // ③ messages[].tool_calls[].function.arguments 必须是字符串
  if (Array.isArray(body.messages)) {
    const msgs = body.messages.map((m) => {
      if (!m || typeof m !== "object" || !Array.isArray(m.tool_calls) || !m.tool_calls.length) return m
      const tcs = m.tool_calls.map(fixToolCall)
      if (JSON.stringify(tcs) === JSON.stringify(m.tool_calls)) return m
      changed = true
      return { ...m, tool_calls: tcs }
    })
    body.messages = msgs
  }

  // ④ parallel_tool_calls 这些后端不认
  if (body.parallel_tool_calls !== undefined) {
    delete body.parallel_tool_calls
    changed = true
  }

  return { text: changed ? JSON.stringify(body) : bodyText, changed, dropped }
}

export const _internal = { fixJsonSchema, fixTool, fixToolCall, inlineLocalRefs }
