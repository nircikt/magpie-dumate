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

/** 用赋值语义写键会把 "__proto__" 交给 Object.prototype 的 setter：键本身丢失、
 *  目标对象的原型被改（参数名 / def 名由外部输入决定，JSON.parse 会把它带成自有键）。
 *  必须建成自有属性，否则 required 里还留着这个名字 → 严格后端必 400。 */
function setOwn(target, key, value) {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
  } else {
    target[key] = value
  }
}

/** Recursive schema compatibility transform; returns a new object. */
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

  // type：数组 → 取第一个非 null 的具体类型。
  // 注意 {"type":"null"} 必须原样保留：它是 anyOf:[T,null] 里合法的「可为空」分支，
  // 改成 object 会把联合语义改掉。
  // type:["null"]（等价 {"type":"null"}）同理：找不到非 null 具体类型时，
  // 含 "null" 就保留 "null"，兜底 "object" 会让唯一合法载荷 null 永远不满足 schema。
  if (Array.isArray(out.type)) {
    const first = out.type.find((t) => typeof t === "string" && t !== "null")
    if (typeof first === "string") out.type = first
    else if (out.type.includes("null")) out.type = "null"
    else out.type = "object"
  }
  if (typeof out.type !== "string" || !out.type) {
    // 有 properties/required 就一定是 object；有 items 是 array；
    // 有组合键就从分支推断，分支类型不一致（string|number 这种联合）就**不设 type**：
    // 硬塞 "string" 会与 anyOf:[number,null] 矛盾成不可满足 schema（网关照样 400，
    // 而且模型再也产不出合法参数），oneOf 的另一半分支也会被静默砍掉。
    // 没有 type 的 JSON Schema 本身合法；顶层 parameters 的 object 由 fixTool 保证。
    const combo = ["anyOf", "oneOf", "allOf"].find((k) => Array.isArray(out[k]) && out[k].length)
    if (out.properties || out.required) out.type = "object"
    else if (out.items !== undefined) out.type = "array"
    else if (combo) {
      // 组合键自身就是约束；不再添加 type（包括 nullable 联合，不能在外层排除 null）。
      delete out.type
    } else if (out.enum !== undefined || out.const !== undefined) {
      // enum/const 自带取值约束。{enum:[1,2]} 被塞 type:"string" 后永远满足不了，
      // 模型再也产不出合法参数。按取值推断；类型不一致就不设 type。
      const vals = Array.isArray(out.enum) ? out.enum : [out.const]
      const kinds = [...new Set(vals.map((v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v)))]
        .filter((k) => ["string", "number", "boolean", "object", "array"].includes(k))
      if (kinds.length === 1) out.type = kinds[0]
      else delete out.type
    } else out.type = "string"
  }

  if (out.properties && typeof out.properties === "object" && !Array.isArray(out.properties)) {
    const props = {}
    for (const [k, v] of Object.entries(out.properties)) {
      setOwn(props, k, fixJsonSchema(v, depth + 1))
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
    let req = Array.isArray(out.required) ? out.required.filter((x) => typeof x === "string") : []
    // 严格工具（additionalProperties:false）或压根没声明属性时，required 指向未声明的
    // 属性会被后端判非法 → 整条请求 400。删掉这类悬空名字，别留着一个永远满足不了的约束。
    if (out.properties && typeof out.properties === "object" && !Array.isArray(out.properties)) {
      const declared = Object.keys(out.properties)
      if (out.additionalProperties === false || declared.length === 0) {
        req = req.filter((k) => declared.includes(k))
      }
    }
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
    // 指针可能指向 def 的子路径（#/$defs/Box/properties/count）。整串当 def 名会解不开，
    // 参数被降级成 {} 再兜底成 string，工具静默废掉。按 "/" 切段后逐段走。
    // 转义 ~1 = "/"、~0 = "~"（顺序不能反），必须在切段之后逐段解，否则名字含 / 的 def 会切错。
    const segs = m[1].split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"))
    let cur = defs
    for (const seg of segs) {
      // 只认自有属性：defs["__proto__"] / ["constructor"] 会命中 Object.prototype。
      if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, seg)) return undefined
      cur = cur[seg]
    }
    return cur
  }
  const walk = (node, seen) => {
    if (!node || typeof node !== "object") return node
    if (Array.isArray(node)) return node.map((n) => walk(n, seen))
    if (typeof node.$ref === "string") {
      const { $ref, ...rest } = node
      // siblings 也要递归：只 walk target 会把兄弟节点里的 $ref 原样留下，
      // 而 fixJsonSchema 随后删掉 $defs → 悬空引用，网关 400。
      const walkedRest = walk(rest, seen)
      if (seen.has(node.$ref)) return walkedRest // 环：去掉 ref
      const target = resolve(node.$ref)
      if (target && typeof target === "object") {
        return { ...walk(target, new Set([...seen, node.$ref])), ...walkedRest }
      }
      return walkedRest // 解不开：删 ref 降级
    }
    const out = {}
    for (const [k, v] of Object.entries(node)) setOwn(out, k, walk(v, seen))
    return out
  }
  return walk(schema, new Set())
}

/**
 * 工具名规范化单一真源（0.3.26）。
 *
 * 旧版 `name.replace(/[^A-Za-z0-9_-]/g,"_")` 对全中文名会把「查询天气」「查询股票」
 * 都压成 `____`：后者被重名去重丢弃，而 tool_choice 的名字也 norm 成 `____`，
 * 反而命中保留下来的前者 → 强制调用了错误的工具。中文是本插件主场景，必踩。
 *
 * 新口径：合法字符原样保留；非法字符编码成 `_uXXXX_`（可逆、不同中文名不同）；
 * 编码后仍超 64 时，尾部换成稳定 hash 后缀，避免截断碰撞。工具名与 tool_choice
 * 必须走同一个函数，否则「名字同步」无从谈起。
 */
function normalizeToolName(raw) {
  let name = typeof raw === "string" ? raw : ""
  // ASCII 非法字符保持旧口径压成 `_`（get.weather → get_weather 兼容既有调用方）；
  // 只有非 ASCII 字符（中文/emoji 等）才编码成 `_uXXXX_`，避免出现
  // 「查询天气」「查询股票」都被压成 `____` 的碰撞。
  // 必须带 `u` 标志：不带标志时回调按 UTF-16 码元触发，代理对会被拆成两个 `_ud83d__ude00_`，
  // 每个 emoji 膨胀 14 字符（更容易撞 64 截断），`cp > 0xffff` 分支也永远不可达。
  name = name.replace(/[^A-Za-z0-9_-]/gu, (ch) => {
    const cp = ch.codePointAt(0)
    return cp <= 127
      ? "_"
      : cp <= 0xffff
        ? `_u${cp.toString(16).padStart(4, "0")}_`
        : `_u${cp.toString(16)}_` // 星平面字符（emoji）整码位编码，不拆代理对
  })
  if (name.length > 64) {
    // FNV-1a 32bit，稳定且无依赖；保留前 53 位 + `_h` + 8 位 hash = 63 字符。
    let h = 0x811c9dc5
    for (let i = 0; i < name.length; i++) {
      h ^= name.charCodeAt(i)
      h = Math.imul(h, 0x01000193) >>> 0
    }
    name = `${name.slice(0, 53)}_h${h.toString(16).padStart(8, "0")}`
  }
  return name
}

/** 稳定 hash 后缀（FNV-1a 32bit），用于规范化碰撞时保住两个不同工具。 */
function hashSuffix(raw) {
  let h = 0x811c9dc5
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return `_h${h.toString(16).padStart(8, "0")}`
}

/** 在已占用名字集合里为规范化后的工具名分配唯一名。
 *  P0-1：ASCII 非法字符压成 `_` 会让 `a.b` 与 `a_b` 撞名；旧口径直接丢弃后者，
 *  而 tool_choice 按 norm 后名字查存活时会命中前者 → 强制调用错工具。
 *  这里保留首个原名，碰撞者加稳定 hash 后缀，两个工具都保住，并返回「原始名/规范化名→最终名」映射供 tool_choice 同步。 */
function assignUniqueToolName(raw, used, alias) {
  const base = normalizeToolName(raw)
  let final = base
  if (used.has(final)) {
    const suffix = hashSuffix(raw)
    const head = base.slice(0, Math.max(1, 64 - suffix.length))
    final = `${head}${suffix}`
    let n = 2
    while (used.has(final)) {
      const s = `${hashSuffix(`${raw}#${n}`)}`
      final = `${head.slice(0, Math.max(1, 64 - s.length))}${s}`
      n += 1
    }
  }
  used.add(final)
  if (!alias.has(base)) alias.set(base, final)
  return { base, final }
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
  name = normalizeToolName(name)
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
  // 顶层是联合（anyOf/oneOf/allOf）时 fixJsonSchema 不会凭空造 properties，
  // 留空就把工具的全部参数悄悄清空了（模型再也传不了参，工具静默废掉）。
  // 取第一个带 properties 的分支提上来保住参数定义，组合键本身保留。
  if (!Object.keys(fixed.properties).length) {
    for (const key of ["anyOf", "oneOf", "allOf"]) {
      const branches = (Array.isArray(fixed[key]) ? fixed[key] : [])
        .filter((b) => b && typeof b === "object" && !Array.isArray(b)
          && b.properties && typeof b.properties === "object" && Object.keys(b.properties).length)
      if (!branches.length) continue
      // 并所有分支的属性：只取第一个分支时，严格根（additionalProperties:false）会把
      // 其它分支的属性判成非法，等于砍掉一半联合。properties 本身不强制存在，合并只放宽。
      const merged = {}
      for (const b of branches) for (const [k, v] of Object.entries(b.properties)) setOwn(merged, k, v)
      fixed.properties = merged
      // required 绝不能从联合分支提到根：anyOf:[{a必填},{b必填}] 提了 a 之后，
      // 选 b 分支的合法载荷 {b:1} 在根层就被判缺 a —— 联合被静默改成必须带 a。
      // 只有 allOf（所有分支都要满足）才可以合并 required。
      if (key === "allOf" && !fixed.required) {
        const req = [...new Set(branches.flatMap((b) => (Array.isArray(b.required) ? b.required : [])))]
          .filter((k) => typeof k === "string" && Object.hasOwn(merged, k))
        if (req.length) fixed.required = req
      }
      break
    }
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
  const toolNames = new Set()      // 最终保留的工具名
  const rawToFinal = new Map()     // 原始工具名 → 最终保留名
  const normToFinal = new Map()    // 规范化名 → 首个最终保留名

  // ① tools：空数组/非数组一律删掉（空数组也会 400）
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.length === 0) {
      delete body.tools
      changed = true
    } else {
      const fixedTools = []
      for (const t of body.tools) {
        const rawName = String(t?.function?.name ?? t?.name ?? "")
        const f = fixTool(t)
        if (!f) { dropped.push(t?.function?.name ?? t?.name ?? t?.type ?? "<unnamed>"); continue }
        // 完全相同的原始工具名才是真重复（网关会 400），直接丢弃后续重名。
        if (rawName && rawToFinal.has(rawName)) { dropped.push(f.function.name); continue }
        // 规范化碰撞（含 ASCII 非法字符）通过稳定后缀消除，不再丢弃第二个工具。
        const assigned = assignUniqueToolName(rawName, toolNames, normToFinal)
        if (assigned.final !== f.function.name) {
          f.function.name = assigned.final
          changed = true
        }
        if (rawName) rawToFinal.set(rawName, assigned.final)
        fixedTools.push(f)
      }
      if (!fixedTools.length) {
        delete body.tools
        changed = true
      } else {
        if (JSON.stringify(fixedTools) !== JSON.stringify(body.tools)) changed = true
        body.tools = fixedTools
      }
    }
  }

  // ② tool_choice：名字必须与「规范化 + 截断」后的工具名同步，且只有指向最终没被保留的
  //    工具时才删。原来按 dropped.includes(原名) 判有两处错：
  //    · 重名工具丢掉第二个时 dropped 里就有保留工具的名字 → 仍然有效的强制选工具被误删成 auto；
  //    · 工具名被规范化（get.weather → get_weather）或截断到 64 字符时完全不同步 →
  //      tool_choice 指向不存在的工具，网关 400（正是本模块要防的事故）。
  // 0.3.26：字符串形式 "none"/"auto"/"required" 是 OpenAI 合法枚举，与工具名无关，
  // 必须原样保留。旧版无差别 delete 会把 "none" 变成默认 auto → 模型越权调工具。
  // 0.3.27：唯一例外是「没有工具却要求 required」——"required" 的语义是「必须调用某个
  //   工具」，tools 已被删空时它自相矛盾，网关 400，整轮请求失败。这正是本模块要消的
  //   悬空引用，所以 tools 为空时必须删；"none"/"auto" 无工具时语义自洽，仍保留。
  //   统一在收口处判定，避免三处分支各写一遍口径漂移。
  {
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0
    const tc = body.tool_choice
    if (tc !== undefined) {
      if (typeof tc === "string") {
        if (!hasTools && tc === "required") { delete body.tool_choice; changed = true }
      } else if (!hasTools || !tc || typeof tc !== "object") {
        // 请求里根本没有 tools（或已被删空）时，对象形式的 tool_choice 是悬空引用，
        // 后端报未知工具（contract：无 tools 必删 tool_choice）。
        delete body.tool_choice
        changed = true
      } else {
        // fixTool 同时兼容 {function:{name}} 与扁平 {type,name}；tool_choice 必须同口径，
        // 否则扁平形式原样透传成悬空引用（0.3.27 补齐，与 ①② 同一规范化函数）。
        const flat = !tc.function && typeof tc.name === "string"
        const n = flat ? tc.name : tc?.function?.name
        if (typeof n === "string") {
          const norm = normalizeToolName(n)
          // 先按原始名精确映射，再按规范化名映射，最后按已分配名本身命中：
          // 三者同口径，确保 tool_choice 永远指向真实保留下来的那个工具。
          const final = rawToFinal.get(n) ?? normToFinal.get(norm) ?? (toolNames.has(norm) ? norm : "")
          const kept = !!final && body.tools.some((t) => t?.function?.name === final)
          if (!kept) {
            delete body.tool_choice
            changed = true
          } else if (final !== n) {
            body.tool_choice = flat
              ? { ...tc, name: final }
              : { ...tc, function: { ...tc.function, name: final } }
            changed = true
          }
        }
      }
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
