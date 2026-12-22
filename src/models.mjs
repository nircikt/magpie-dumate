// src/models.mjs —— DuMate 模型目录（live /models 为主，静态快照兜底）
// 三态降级：整接口失败 → 静态快照；单条非文本 → 不列；登录失效 → 抛 signIn:"expired"。

import { GATEWAY_BASE, SDK, GATEWAY_UA } from "./context.mjs"
import { staticModels } from "./context.mjs"

const MODELS_URL = `${GATEWAY_BASE}/models`
const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_CONTEXT_LIMIT = 32_768
const TOOLCALL_ID_PREFIXES = [
  "deepseek-v4", "kimi-k3", "qwen4-", "qwen3.8-", "qwen38-",
  "glm-53", "glm-5", "doubao-seed-2-0-pro", "ernie-4.5-turbo-vl-32k",
]

const EXCLUDED_INTERNAL_IDS = new Set([
  "llm-mock", "model-aiassist", "model-artifact-validate", "model-coding-routing",
  "model-followup", "model-gui-use", "model-meeting-notes", "model-mm",
  "model-mm-fallback", "model-ppt-validate", "model-reason-summary", "model-routing",
  "model-routing2", "model-tm-deepseek", "model-tm-qwen-small", "model-wiki",
  "tmp1-model-text", "qianfan-ocr", "qwen3-embedding-4b", "qwen3-reranker-4b",
  "dumate-image0.1",
])

const INTERNAL_PATTERN = /(?:embedding|reranker|ocr|^llm-mock$|^dumate-image|^tmp\d+-)/i
const positive = (n) => Number.isSafeInteger(n) && n > 0

/** 上游 limit 字段拒布尔/数组：Number(true)===1、Number(["128000"])===128000，
 *  裸 Number 会把它们当合法窗口，产出 context=1 这种把请求截成碎片的目录条目。 */
function strictPositiveInt(value) {
  if (value === null || value === undefined) return NaN
  if (typeof value === "boolean" || typeof value === "object") return NaN
  if (typeof value === "string" && !value.trim()) return NaN
  const n = Number(value)
  return positive(n) ? n : NaN
}

function firstPositive(...values) {
  for (const value of values) {
    const n = strictPositiveInt(value)
    if (positive(n)) return n
  }
  return NaN
}

function hasToolcall(id, row) {
  const known = TOOLCALL_ID_PREFIXES.some((prefix) => id.startsWith(prefix))
  if (!known) return false
  const declared = row?.toolcall ?? row?.capabilities?.toolcall ?? row?.tools
  return declared !== false && declared !== 0 && declared !== "false"
}

function cancelBody(res) {
  try {
    const body = res?.body
    if (!body) return
    if (typeof body.cancel === "function") {
      const p = body.cancel()
      if (p && typeof p.catch === "function") p.catch(() => {})
      return
    }
    const reader = body.getReader?.()
    if (typeof reader?.cancel === "function") {
      const p = reader.cancel()
      if (p && typeof p.catch === "function") p.catch(() => {})
    }
  } catch {}
}

function withDeadline(promise, ms, onTimeout) {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { onTimeout?.() } catch {}
      reject(Object.assign(new Error(`模型目录请求超时（>${ms}ms）`), {
        status: 504, code: "upstream_timeout", signIn: "kept", network: true,
      }))
    }, ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

/** 用赋值语义写键会把 "__proto__" 交给 Object.prototype 的 setter：模型从目录里消失，
 *  且目录对象原型被改 —— 宿主拿 catalog["name"] 之类任意键查询会命中原型上的值。
 *  模型 id 是上游输入，必须建成自有属性。 */
function setOwn(target, key, value) {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
  } else {
    target[key] = value
  }
}

function isInternal(id) {
  if (EXCLUDED_INTERNAL_IDS.has(id)) return true
  if (id.startsWith("model-") && id !== "model-text") return true
  return INTERNAL_PATTERN.test(id)
}

const modalityList = (list) =>
  Array.isArray(list)
    ? [...new Set(list.filter((x) => ["text", "image", "audio", "video", "pdf"].includes(x)))]
    : []

function entryOf(id, { name, context, output, limitSource, input, outputMods, reasoning, toolcall }) {
  const attachment = input.some((m) => m !== "text")
  const bools = (mods) => ({
    text: mods.includes("text"),
    image: mods.includes("image"),
    audio: mods.includes("audio"),
    video: mods.includes("video"),
    pdf: mods.includes("pdf"),
  })
  return {
    id,
    name: name || id,
    api: { id, url: GATEWAY_BASE, npm: SDK },
    status: "active",
    limit: { context, output, source: limitSource },
    toolcall: !!toolcall,
    reasoning: !!reasoning,
    attachment,
    modalities: { input, output: outputMods.length ? outputMods : ["text"] },
    capabilities: {
      temperature: true,
      reasoning: !!reasoning,
      toolcall: !!toolcall,
      attachment,
      input: { text: true, ...bools(input) },
      output: bools(outputMods.length ? outputMods : ["text"]),
    },
  }
}

/** live 条目 → magpie 条目；只有非文本模态/内部模型才不列，limit 缺失走兜底。 */
export function liveEntryOf(row) {
  const id = String(row?.id ?? "")
  if (!id || isInternal(id)) return null
  // P2-8 只对「缺失」的 limit 兜底；显式给了非法 limit（true/["128000"]/0/负数）仍拒绝整条，
  // 不能把坏数据洗成看似正常的默认窗口（R9-17 回归）。
  const explicitLimits = [
    row?.limit?.input, row?.limit?.context, row?.context,
    row?.limit?.output, row?.limit?.max_output, row?.limit?.max_tokens,
  ]
  if (explicitLimits.some((v) => v !== null && v !== undefined && !positive(strictPositiveInt(v)))) return null
  const contextRaw = firstPositive(row?.limit?.input, row?.limit?.context, row?.context)
  const outputRaw = firstPositive(row?.limit?.output, row?.limit?.max_output, row?.limit?.max_tokens)
  const context = positive(contextRaw) ? contextRaw : DEFAULT_CONTEXT_LIMIT
  const output = positive(outputRaw) ? outputRaw : context
  const limitSource = {
    context: positive(contextRaw) ? "live" : "default",
    output: positive(outputRaw) ? "live" : positive(contextRaw) ? "context" : "default",
  }
  const input = modalityList(row?.modalities?.input)
  if (!input.includes("text")) return null
  const outputMods = modalityList(row?.modalities?.output)
  return entryOf(id, {
    name: row?.name,
    context,
    output,
    limitSource,
    input,
    outputMods,
    reasoning: id === "deepseek-v41-flash" || typeof row?.thinking?.mode === "string" && row.thinking.mode !== "" && row.thinking.mode !== "never",
    toolcall: hasToolcall(id, row),
  })
}

/** 拉取 live 模型目录。失败返回 null（调用方回退快照）；登录失效抛 signIn:"expired"。 */
export async function loadModels({ bearer, deviceId, accountId, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const ctl = new AbortController()
  let fetchPromise
  let res
  try {
    fetchPromise = Promise.resolve(fetchImpl(MODELS_URL, {
      headers: {
        "Authorization": `Bearer ${bearer}`,
        "X-Dumate-Api-Protocol": "openai",
        "X-Dumate-Device-Id": deviceId ?? "",
        ...(accountId ? { "X-Dumate-Account-Id": accountId } : {}),
        "User-Agent": GATEWAY_UA,
        "Accept": "application/json",
      },
      // AbortSignal 只是辅助；宿主可能吞 signal，所以另有下面的独立 Promise.race 定时器。
      signal: ctl.signal,
    }))
    res = await withDeadline(fetchPromise, timeoutMs, () => {
      ctl.abort()
      // 迟到的响应也必须取消，否则宿主永远不释放 socket。
      fetchPromise.then((late) => cancelBody(late), () => {})
    })
  } catch (e) {
    cancelBody(res)
    if (e?.status === 504) throw e
    return null
  }
  if (res.status === 401) {
    cancelBody(res)
    throw Object.assign(new Error("模型目录 401：登录已失效"), { status: 401, signIn: "expired" })
  }
  if (!res.ok) {
    cancelBody(res)
    return null
  }
  let body
  try {
    body = await withDeadline(Promise.resolve(res.json()), timeoutMs, () => cancelBody(res))
  } catch (e) {
    cancelBody(res)
    if (e?.status === 504) throw e
    return null
  }
  cancelBody(res)
  const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : []
  if (!rows.length) return null
  const out = {}
  for (const row of rows) {
    const entry = liveEntryOf(row)
    if (entry) setOwn(out, entry.id, entry)
  }
  if (!Object.keys(out).length) return null
  return out
}

// 默认只列实测可用的主力聊天模型；show_all_models 打开时返回全部 live 目录。
// 2026-12-11：剔除网关 400「required headers invalid」的死模型（BG-*、minimax-m4），
// 补入实测 200 可用模型；与 context.mjs 静态兜底表一致。
export const MAIN_CHAT_MODEL_IDS = Object.freeze([
  "deepseek-v41-flash", "deepseek-v4-pro",
  "kimi-k31", "kimi-k3",
  "qwen4-max", "qwen3.8-max", "qwen38-flash",
  "glm-53", "glm-53-flash", "glm-5",
  "doubao-seed-2-0-pro",
  "qwen3.5-397b-a17b", "qwen3.5-35b-a3b",
  "ernie-4.5-turbo-vl-32k",
])

export function filterMainModels(models) {
  const out = {}
  for (const id of MAIN_CHAT_MODEL_IDS) if (models?.[id]) out[id] = models[id]
  return out
}

/** 静态快照（config 钩子 / 目录失败兜底）。 */
export function snapshotModels() {
  return staticModels()
}
