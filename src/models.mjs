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
const EXPIRED_TEXT = /登录凭证已过期|请重新登录|not\s+logged\s+in|未登录|会话已?失效/i
const positive = (n) => Number.isSafeInteger(n) && n > 0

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
    tool_call: toolcall !== false,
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
  const context = Number(row?.limit?.input)
  const output = Number(row?.limit?.output)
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
    if (entry) out[entry.id] = entry
  }
  if (!Object.keys(out).length) return null
  return out
}

/** 静态快照（config 钩子 / 目录失败兜底）。 */
export function snapshotModels() {
  return staticModels()
}
