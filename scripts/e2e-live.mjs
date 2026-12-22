#!/usr/bin/env node
// scripts/e2e-live.mjs —— 真机端到端回归（需真实百度账号登录态，显式 --live 才执行）。
//
//   node scripts/e2e-live.mjs --live [--no-rewards]
//
// 默认读取 magpie 宿主登录态 ~/.config/magpie/plugin-auth.json 的 dumate 槽；
// 可用 MAGPIE_E2E_AUTH_FILE 指向同结构文件（或仅含 auth 对象的文件）。
// 阶段：模型目录(live) → 聊天(真实网关 SSE) → 积分额度 → 签到/任务板/抽奖 → 版本协商。
// 只输出脱敏摘要；报告写到 MAGPIE_E2E_REPORT 或系统临时目录，不写仓库、不打印 Cookie/token。
import { readFileSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { negotiateClientVersion } from "../src/context.mjs"

export function redact(value, max = 400) {
  let s = String(value ?? "")
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[已脱敏]")
  s = s.replace(/((?:bce-sessionid|bce-long-term-sessionid|BAIDUID|bce-user-info|csrfToken|csrftoken|cookieHeader|access_token|refresh_token)=)[^;\s"']+/gi, "$1[已脱敏]")
  s = s.replace(/((?:cookie|authorization)["']?\s*[:=]\s*["']?)[^;"'\r\n]+/gi, "$1[已脱敏]")
  return s.length > max ? `${s.slice(0, max)}…` : s
}

const hasText = (s) => typeof s === "string" && s.trim().length > 0

export async function readChatResponse(res) {
  if (!res || !res.ok) {
    let body = ""
    try { body = await res?.text?.() } catch {}
    const err = new Error(`HTTP ${res?.status ?? "?"} ${redact(body, 240)}`)
    err.status = res?.status
    throw err
  }
  const ct = String(res.headers?.get?.("content-type") ?? "")
  if (!ct.includes("event-stream")) {
    const j = await res.json()
    const content = j?.choices?.[0]?.message?.content ?? j?.choices?.[0]?.delta?.content ?? ""
    if (j?.error) throw new Error(`网关错误信封：${redact(JSON.stringify(j.error), 240)}`)
    if (!hasText(content)) throw new Error("响应成功但无文本内容")
    return { content, chunks: 1, stream: false }
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  let content = ""
  let chunks = 0
  let doneSeen = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line || line.startsWith(":") || !line.startsWith("data:")) continue
        const payload = line.slice(5).trim()
        if (payload === "[DONE]") { doneSeen = true; continue }
        let j
        try { j = JSON.parse(payload) } catch { continue }
        if (j?.error) throw new Error(`流内错误：${redact(JSON.stringify(j.error), 240)}`)
        const delta = j?.choices?.[0]?.delta?.content ?? j?.choices?.[0]?.message?.content
        if (hasText(delta)) { content += delta; chunks += 1 }
      }
    }
  } finally {
    try { reader.releaseLock?.() } catch {}
  }
  if (!hasText(content)) throw new Error(`SSE 无文本内容（chunks=${chunks} done=${doneSeen}）`)
  return { content, chunks, stream: true, doneSeen }
}

/** 可注入 plugin / auth 的纯函数，便于单测覆盖脱敏与各阶段错误语义。 */
export async function runLiveE2E({ plugin, auth, includeRewards = true, fetchImpl = fetch, modelHint = "deepseek-v41-flash" }) {
  const getAuth = async () => auth
  const stages = {}
  const runStage = async (name, fn) => {
    const t0 = Date.now()
    try {
      const detail = await fn()
      stages[name] = { ok: true, ms: Date.now() - t0, detail }
    } catch (e) {
      stages[name] = { ok: false, ms: Date.now() - t0, error: redact(e?.message ?? e), status: e?.status ?? e?.errorStatus, code: e?.code ?? e?.errorCode }
    }
  }

  let chosenModel = modelHint
  await runStage("models", async () => {
    const models = await plugin.provider.models({}, { auth })
    const ids = Object.keys(models ?? {}).filter((k) => typeof k === "string" && k !== "__proto__")
    if (!ids.length) throw new Error("模型目录为空")
    if (models?.[Symbol.for("magpie.fellBack")] === true) throw new Error("模型目录回退到静态快照（live 接口失败）")
    if (ids.includes(modelHint)) chosenModel = modelHint
    else chosenModel = ids[0]
    return { count: ids.length, chosen: chosenModel, sample: ids.slice(0, 6) }
  })

  await runStage("chat", async () => {
    const loader = await plugin.auth.loader(getAuth)
    if (!loader || typeof loader.fetch !== "function") throw new Error("loader 未返回 fetch")
    const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: chosenModel,
        stream: true,
        stream_options: { include_usage: true },
        // 推理型模型会先花 token 写 reasoning_content；预算太小会出现「只有 [DONE]、content 为空」。
        max_tokens: 256,
        messages: [{ role: "user", content: "Reply with exactly: E2E_OK" }],
      }),
    })
    const parsed = await readChatResponse(res)
    return { model: chosenModel, status: res.status, stream: parsed.stream, chunks: parsed.chunks, doneSeen: parsed.doneSeen ?? null, chars: parsed.content.length, preview: redact(parsed.content.replace(/\s+/g, " ").trim(), 80) }
  })

  await runStage("usage", async () => {
    const u = await plugin.auth.usage(getAuth)
    if (!u || typeof u !== "object") throw new Error("usage 未返回对象")
    return { note: redact(u.note ?? "", 80), label: redact(u.label ?? "", 80), hasBalance: Number.isFinite(Number(u.remaining ?? u.balance ?? u.used ?? NaN)) }
  })

  if (includeRewards) {
    await runStage("rewards", async () => {
      const r = await plugin.auth.checkin(getAuth)
      if (!r || typeof r !== "object") throw new Error("checkin 未返回对象")
      const msg = redact(r.message ?? "", 300)
      if (r.outcome !== "claimed") throw new Error(`outcome=${r.outcome} ${msg}`)
      return { outcome: r.outcome, message: msg, hasTasks: /任务×\d+|任务列表|任务失败/.test(msg), hasDraw: /抽奖×\d+|抽奖失败/.test(msg) }
    })
  }

  await runStage("clientVersion", async () => {
    const v = await negotiateClientVersion(fetchImpl, { force: true })
    if (!/^\d+\.\d+\.\d+/.test(v)) throw new Error(`非法版本 ${redact(v, 40)}`)
    return { effective: v }
  })

  const order = Object.keys(stages)
  const ok = order.every((k) => stages[k].ok)
  return { ok, at: new Date().toISOString(), stages }
}

function readHostAuth(file) {
  const j = JSON.parse(readFileSync(file, "utf8"))
  const a = j?.dumate ?? j
  if (!a || typeof a !== "object" || !a.metadata && !a.access) throw new Error(`未在 ${file} 找到 dumate 登录态`)
  return a
}

async function main() {
  const args = process.argv.slice(2)
  if (!args.includes("--live")) {
    console.error("用法: node scripts/e2e-live.mjs --live [--no-rewards]（会真实调用上游并消耗额度/领取今日奖励）")
    process.exit(2)
  }
  const includeRewards = !args.includes("--no-rewards")
  const authFile = process.env.MAGPIE_E2E_AUTH_FILE || join(homedir(), ".config", "magpie", "plugin-auth.json")
  let auth
  try { auth = readHostAuth(authFile) } catch (e) {
    console.error(`读取登录态失败：${redact(e?.message ?? e)}`)
    process.exit(2)
  }
  const { DumateAuthPlugin } = await import("../index.mjs")
  const opts = { auto_tasks: includeRewards, auto_draw: includeRewards, show_all_models: false, body_dedupe: true, allow_remote_images: false, device_mode: false }
  const plugin = await DumateAuthPlugin({ magpie: { option: (_p, k) => opts[k] } }, {})
  const report = await runLiveE2E({ plugin, auth, includeRewards })
  const out = process.env.MAGPIE_E2E_REPORT || join(tmpdir(), "magpie-dumate-e2e-report.json")
  try { writeFileSync(out, JSON.stringify(report, null, 2) + "\n", "utf8") } catch {}
  for (const [name, s] of Object.entries(report.stages)) {
    const detail = s.ok ? JSON.stringify(s.detail) : s.error
    console.log(`${s.ok ? "PASS" : "FAIL"} ${name} (${s.ms}ms) ${redact(detail, 360)}`)
  }
  console.log(`RESULT: ${report.ok ? "PASS" : "FAIL"}  report=${out}`)
  process.exit(report.ok ? 0 : 1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`e2e 异常：${redact(e?.message ?? e)}`); process.exit(1) })
}
