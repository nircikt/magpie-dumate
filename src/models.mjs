// src/models.mjs —— DuMate 模型目录（live /models 为主，静态快照兜底）
// 三态降级：整接口失败 → 静态快照；单条缺字段 → 不列；登录失效 → 抛 signIn:"expired"。

import { GATEWAY_BASE, SDK, GATEWAY_UA } from "./context.mjs"
import { staticModels } from "./context.mjs"

const MODELS_URL = `${GATEWAY_BASE}/models`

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

function entryOf(id, { name, context, output, input, outputMods, reasoning, toolcall }) {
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
    limit: { context, output },
    toolcall: toolcall !== false,
    reasoning: !!reasoning,
    attachment,
    modalities: { input, output: outputMods.length ? outputMods : ["text"] },
    capabilities: {
      temperature: true,
      reasoning: !!reasoning,
      toolcall: toolcall !== false,
      attachment,
      input: { text: true, ...bools(input) },
      output: bools(outputMods.length ? outputMods : ["text"]),
    },
  }
}

/** live 条目 → magpie 条目；缺字段返回 null（不列）。 */
export function liveEntryOf(row) {
  const id = String(row?.id ?? "")
  if (!id || isInternal(id)) return null
  const context = strictPositiveInt(row?.limit?.input)
  const output = strictPositiveInt(row?.limit?.output)
  if (!positive(context) || !positive(output)) return null
  const input = modalityList(row?.modalities?.input)
  if (!input.includes("text")) return null
  const outputMods = modalityList(row?.modalities?.output)
  return entryOf(id, {
    name: row?.name,
    context,
    output,
    input,
    outputMods,
    reasoning: id === "deepseek-v41-flash" || typeof row?.thinking?.mode === "string" && row.thinking.mode !== "" && row.thinking.mode !== "never",
    toolcall: true,
  })
}

/** 拉取 live 模型目录。失败返回 null（调用方回退快照）；登录失效抛 signIn:"expired"。 */
export async function loadModels({ bearer, deviceId, accountId, fetchImpl = fetch }) {
  let res
  try {
    res = await fetchImpl(MODELS_URL, {
      headers: {
        "Authorization": `Bearer ${bearer}`,
        "X-Dumate-Api-Protocol": "openai",
        "X-Dumate-Device-Id": deviceId ?? "",
        ...(accountId ? { "X-Dumate-Account-Id": accountId } : {}),
        "User-Agent": GATEWAY_UA,
        "Accept": "application/json",
      },
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    return null
  }
  if (res.status === 401) {
    throw Object.assign(new Error("模型目录 401：登录已失效"), { status: 401, signIn: "expired" })
  }
  if (!res.ok) return null
  let body
  try {
    body = await res.json()
  } catch {
    return null
  }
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
