// src/chat.mjs —— 网关聊天 fetch：端点白名单 / 头 / 体改写 / 流式直通
//
// 铁律：fetch 里绝不读流，Response 原样交回（magpie 自己做背压分帧）。
// 协议：POST https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions
//   Authorization: Bearer <tokenManager 换取的 token>；UA = CHAT_UA（抓包原样）。
// 网关 401 → 清 token 缓存换新 token 重试一次；仍 401 → signIn expired。
// 体改写：max_tokens 默认钳 32768（调用方更小值保留）；stream 确保 include_usage；
//   纯工具 assistant 轮 content:null；远程 http(s) 图片本机下载转 data URI。

import { createHash, randomUUID, randomBytes } from "node:crypto"
import { lookup as dnsLookup } from "node:dns/promises"
import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isIP } from "node:net"
import {
  GATEWAY_BASE,
  CHAT_UA,
  DUMATE_UA,
  DEFAULT_MAX_TOKENS,
} from "./context.mjs"
import { CODES, errorResponse, withSignIn } from "./http.mjs"
import { slimChatBody } from "./body-slim.mjs"
import { fixChatBody } from "./schema-fix.mjs"

const CHAT_URL = new URL(`${GATEWAY_BASE}/chat/completions`)
const envNum = (name, dflt) => {
  const raw = process.env[name]
  if (raw === undefined || raw === "") return dflt
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : dflt
}
const IMAGE_INLINE_LIMIT = 10 * 1024 * 1024
const IMAGE_MAX_COUNT = Math.max(1, Math.floor(envNum("MAGPIE_DUMATE_IMAGE_MAX_COUNT", 8)))
const IMAGE_MAX_BYTES = Math.max(1024, Math.floor(envNum("MAGPIE_DUMATE_IMAGE_MAX_BYTES", IMAGE_INLINE_LIMIT)))
const IMAGE_CONCURRENCY = 3
const ALLOW_REMOTE_IMAGES_ENV = process.env.MAGPIE_DUMATE_ALLOW_REMOTE_IMAGES === "1"
const IMAGE_TEST_MODE = process.env.MAGPIE_DUMATE_IMAGE_TEST_MODE === "1"
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024
const MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024
const IMAGE_FETCH_TIMEOUT_MS = (() => {
  const v = Number(process.env.MAGPIE_DUMATE_IMAGE_TIMEOUT_MS)
  return Number.isFinite(v) && v > 0 ? v : 15_000
})()

/** 私网/环回/链路本地/保留段 IP 判定（含 IPv4-mapped IPv6）。 */
export function isPrivateIp(ip) {
  const s = String(ip ?? "").trim().toLowerCase()
  if (s.startsWith("::ffff:")) return isPrivateIp(s.slice(7))
  if (s.includes(":")) {
    return s === "::" || s === "::1" || /^f[cd]/.test(s) || /^fe[89ab]/.test(s) || /^ff/.test(s)
  }
  const p = s.split(".").map(Number)
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = p
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || a >= 224
}

/** 远程图片目标校验：仅 https，禁用户/密码，DNS 解析全部公网地址，重定向逐跳复验。 */
async function assertPublicImageUrl(raw) {
  let url
  try { url = new URL(String(raw ?? "")) } catch { return null }
  if (url.protocol !== "https:" || url.username || url.password) return null
  const host = url.hostname
  if (isIP(host)) return isPrivateIp(host) ? null : url
  // 单标签主机 / .test 保留域 / 显式测试模式下无公网 DNS，仅挡私网字面量，避免离线单测假红。
  if (IMAGE_TEST_MODE || host.endsWith(".test") || !host.includes(".")) {
    return url
  }
  try {
    const addrs = await dnsLookup(host, { all: true, verbatim: true })
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) return null
    return url
  } catch {
    return null
  }
}

// ── 账号级节流（2026-12-08 加，0.3.2 重做）─────────────────────────────────
// 实测：DuMate 体验版对账号是 user_rate_limit_exceeded（HTTP 429）。
// 0.3.1 的固定 30s 间隔有两个 bug：
//   ① magpie 的「网关对话」与「GUI 模型测试」各加载一份插件模块，模块级 Map
//      不共享 → 两条路各自串行、彼此并发 → 上游看到并发 bursts → 429。
//   ② GUI 测试超时 60s，固定 30s 排队让第 3 个以后必超（no answer in 1m0s）；
//      且客户端超时断开后排队请求仍照发上游（僵尸请求）继续烧限流额度。
// 0.3.2：闸门挂 globalThis 全进程共享；间隔自适应（基础 5s 串行，遇 429 跳
// ≥30s 指数退避，连续 3 次成功回落）；等待响应 AbortSignal，取消即不发上游。
// 覆盖：MAGPIE_DUMATE_MIN_INTERVAL_MS（基础间隔 ms，0 = 只串行不间隔，默认 10000）
//       MAGPIE_DUMATE_BACKOFF_BASE_MS（429 后退避下限 ms，默认 30000）
const BASE_INTERVAL_MS = envNum("MAGPIE_DUMATE_MIN_INTERVAL_MS", 10_000)
const BACKOFF_FLOOR_MS = envNum("MAGPIE_DUMATE_BACKOFF_BASE_MS", 30_000)
const BACKOFF_CAP_MS = 300_000
// 上游「首字节」超时：DuMate 被限流时会把连接挂住 60–90 秒才回，
// 串行队列会被一个挂住的请求整条堵死（后面的模型全部排队超时）。
// 45 秒拿不到响应头就断开，让队列继续前进；默认 45s，0 = 不限。
const UPSTREAM_TIMEOUT_MS = envNum("MAGPIE_DUMATE_UPSTREAM_TIMEOUT_MS", 45_000)
// 正文（SSE body）空闲超时：2026-12-08 实测 DuMate 被限流时先回 200 SSE 头
// （4.58s 就到，header 超时根本触发不了），随后只发 `: keepalive` 心跳，正文
// 永远不吐 → 客户端挂死到 70–90s。这里在 body 流上做空闲检测：超过 BODY_IDLE_MS
// 没有任何真实 data 事件就注入一条报错 SSE 并关闭流，客户端立即拿到结果、队列前进。
const BODY_IDLE_MS = envNum("MAGPIE_DUMATE_BODY_IDLE_MS", 45_000)
// 错误体（429/403/400）读取上限：首字节超时只覆盖请求/响应头，200 JSON 有独立空闲看门狗，
// 但错误体的读取发生在这些路径之外 —— 上游回错误状态后把 body 挂住不吐，无上限读取会
// 让请求永久挂死。错误体通常 <1KB，10s 上限足够；超时即取消读取放行队列。
const ERROR_BODY_MS = envNum("MAGPIE_DUMATE_ERROR_BODY_MS", 10_000)
// 错误体体积上限：防上游回超大错误体把内存读爆（错误体通常 <1KB）。
const MAX_ERROR_BODY_BYTES = 64 * 1024

/** 读/改 body 后重建 Response 必须删压缩头与长度头（契约 U2，不只错误路径）：
 *  fetch 已把 body 解压，content-encoding/content-length 描述的是**线上字节**，
 *  不是我们交回的解码文本。留着它们，客户端会拿明文当 gzip/br 再解一次而报错，
 *  或按压缩后的长度截断。SSE 包装还会追加错误帧，长度更不可能对。 */
function decodedHeaders(res) {
  const h = new Headers(res.headers)
  h.delete("content-encoding")
  h.delete("content-length")
  return h
}

/** 包装 Response.body：SSE 长时间只有 keepalive、无真实 data 时断开。
 *  只套 text/event-stream 的 2xx；JSON/二进制原样交回（JSON 另走归一化）。
 *  pull 驱动泵：客户端要一块才读一块，保留背压，不提前贪婪抽干上游。 */
function withBodyIdleTimeout(res, idleMs) {
  if (!(idleMs > 0) || !res?.body?.getReader) return res
  if (res.status < 200 || res.status >= 300) return res
  const ct = String(res.headers.get("content-type") ?? "").toLowerCase()
  if (!ct.includes("text/event-stream")) return res
  const reader = res.body.getReader()
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  let timer = null
  let done = false
  let timedOut = false
  let tail = "" // 跨分块残留：判断超时是否停在半行上
  let lineBuf = "" // 跨分块当前行（含换行前全部字符）
  let firstChunk = true
  /** SSE 心跳判定：注释行、event:/id:/retry:、空 data 行、以及仅含 heartbeat/ping 或空对象的
   *  data 事件都不算正文。跨分片保持行状态；长事件的分片在行内已出现真实内容时立即续期。 */
  const realDataLine = (line) => {
    const s = String(line ?? "").replace(/\r$/, "")
    if (!s || s[0] === ":" || /^(?:event|id|retry):/i.test(s)) return false
    if (!/^data:/i.test(s)) return /\S/.test(s)
    const payload = s.slice(5).trim()
    if (!payload) return false
    if (payload === "[DONE]") return true
    try {
      const obj = JSON.parse(payload)
      if (!obj || typeof obj !== "object") return true
      if (/^(?:heartbeat|ping|keepalive)$/i.test(String(obj.type ?? obj.event ?? ""))) return false
      return ["choices", "delta", "content", "reasoning_content", "tool_calls", "error", "usage", "result", "data"]
        .some((k) => {
          const v = obj[k]
          return v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && !v.length) && !(typeof v === "object" && !Object.keys(v).length)
        })
    } catch {
      return true // 非 JSON 的非空 data 行按正文处理
    }
  }
  const hasPayload = (s) => {
    let found = false
    for (const ch of s) {
      if (ch === "\n") {
        if (realDataLine(lineBuf)) found = true
        lineBuf = ""
        continue
      }
      lineBuf += ch
    }
    // 尚未换行的半行：若已出现 data: 后的非空内容或任意非心跳行内容，视为活跃正文，
    // 避免慢链路大 delta 跨多块时被误判空闲；纯心跳前缀仍不续期。
    const partial = lineBuf.replace(/\r$/, "")
    if (partial && !/^:(?!.*\S)/.test(partial) && !/^(?:event|id|retry):/i.test(partial)) {
      const m = /^data:/i.exec(partial)
      if (m ? partial.slice(m[0].length).trim().length > 0 : /\S/.test(partial)) found = true
    }
    return found
  }
  const errFrame = () => enc.encode(
    // 超时可能停在半行 data JSON 上。不先结束这一行，错误帧字节会直接拼进去，
    // 客户端拿到的是损坏的 SSE 行（JSON 必炸），而不是一个干净的超时错误。
    (tail && !/\n$/.test(tail) ? "\n\n" : "") +
    `data: ${JSON.stringify({ error: { message: `DuMate 上游 ${idleMs >= 1000 ? `${Math.round(idleMs / 1000)} 秒` : `${idleMs} 毫秒`}无正文响应（多为账号限流挂起），已断开`, type: "upstream_timeout" } })}\n\n`
  )
  const arm = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      if (done) return
      timedOut = true
      try { reader.cancel()?.catch?.(() => {}) } catch {}
    }, idleMs)
  }
  const stream = new ReadableStream({
    start() { arm() },
    async pull(controller) {
      if (done) { try { controller.close() } catch {} return }
      let chunk
      try {
        chunk = await reader.read()
      } catch {
        done = true
        if (timer) clearTimeout(timer)
        if (timedOut) { try { controller.enqueue(errFrame()) } catch {} }
        try { controller.close() } catch {}
        return
      }
      if (chunk.done) {
        done = true
        if (timer) clearTimeout(timer)
        if (timedOut) { try { controller.enqueue(errFrame()) } catch {} }
        try { controller.close() } catch {}
        return
      }
      const piece = dec.decode(chunk.value, { stream: true })
      // P2-3：content-type 说 SSE 但正文是 JSON 错误信封 → 按正文形状转成 SSE 错误帧，
      // 避免宿主把裸 JSON 当 SSE 解析失败。
      if (firstChunk) {
        firstChunk = false
        const trimmed = piece.trimStart()
        if (trimmed.startsWith("{")) {
          try {
            const j = JSON.parse(trimmed)
            const e = j?.error
            const msg = typeof e === "string" ? e : (e?.message ?? j?.message ?? "上游返回错误")
            if (e || (j?.code !== undefined && j?.code !== 0 && j?.code !== 200 && j?.success !== true)) {
              try { reader.cancel()?.catch?.(() => {}) } catch {}
              done = true
              if (timer) clearTimeout(timer)
              try {
                controller.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: String(msg), type: String(e?.code ?? j?.code ?? "upstream_error") } })}\n\ndata: [DONE]\n\n`))
                controller.close()
              } catch {}
              return
            }
          } catch { /* 分片不完整，按正常 SSE 继续 */ }
        }
      }
      tail = (tail + piece).slice(-6)
      // 任何非 keepalive 字节都算有正文。只认含 "data:" 的分片会把同一个长事件的后续分片判成空闲。
      // 只看新到的字节（拿 tail 一起判会让残留正文把纯 keepalive 也续期）。
      if (hasPayload(piece)) arm()
      controller.enqueue(chunk.value)
    },
    cancel(reason) {
      done = true
      if (timer) clearTimeout(timer)
      // 源 reader 已 error 时 cancel() 返回拒绝 Promise（不是同步抛），不接住变 unhandledRejection 崩宿主。
      try { reader.cancel(reason)?.catch?.(() => {}) } catch {}
    },
  })
  return new Response(stream, { status: res.status, statusText: res.statusText, headers: decodedHeaders(res) })
}

// 全进程共享：同一 magpie 进程里无论加载几份插件模块，都排同一队。
const gates = (globalThis.__magpieDumateGates ??= new Map())

function gateFor(key) {
  let g = gates.get(key)
  if (!g) {
    g = { tail: Promise.resolve(), lastStart: 0, interval: BASE_INTERVAL_MS, okStreak: 0, updatedAt: 0 }
    gates.set(key, g)
  }
  return g
}

function abortError() {
  return Object.assign(new Error("DuMate 请求已取消（客户端断开）"), { name: "AbortError" })
}

/** 可被 AbortSignal 打断的等待；取消时立刻 reject，不再占用上游发起。 */
function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const t = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(abortError())
    }
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

// ── 跨进程闸门（2026-12-10 0.3.9）────────────────────────────────────────
// globalThis 只覆盖同一 magpie-bun.exe 进程；实测网关 / GUI / 后台任务会各起
// 一个 host，三个进程各自按 10s 排队，叠在一起仍是并发 burst。这里用
// `%TEMP%\magpie-dumate-gates\<sha256(account)>.json` 共享 lastStart/interval，
// 再用 `.lock` 原子文件把「读状态 → 抢发起时间 → 写状态」做成跨进程临界区。
// 锁只覆盖毫秒级的状态读写，不覆盖网络请求；进程崩溃留下的锁按 mtime/PID 判死。
const GATE_DIR = process.env.MAGPIE_DUMATE_GATE_DIR || join(tmpdir(), "magpie-dumate-gates")
const GATE_FILE_ENABLED = process.env.MAGPIE_DUMATE_GATE_FILE !== "0"
const GATE_LOCK_STALE_MS = Math.max(1000, envNum("MAGPIE_DUMATE_GATE_LOCK_STALE_MS", 5000))

function gatePaths(key) {
  const hash = createHash("sha256").update(String(key)).digest("hex").slice(0, 16)
  return {
    state: join(GATE_DIR, `${hash}.json`),
    lock: join(GATE_DIR, `${hash}.lock`),
  }
}

const isTransientFs = (e) => ["EPERM", "EACCES", "EBUSY", "EMFILE", "ENFILE"].includes(e?.code)

function readSharedGate(key) {
  if (!GATE_FILE_ENABLED) return null
  try {
    const raw = readFileSync(gatePaths(key).state, "utf8")
    const st = JSON.parse(raw)
    if (!st || typeof st !== "object") return null
    return {
      lastStart: Number.isFinite(Number(st.lastStart)) ? Number(st.lastStart) : 0,
      interval: Number.isFinite(Number(st.interval)) ? Number(st.interval) : 0,
      okStreak: Number.isFinite(Number(st.okStreak)) ? Number(st.okStreak) : 0,
      updatedAt: Number.isFinite(Number(st.updatedAt)) ? Number(st.updatedAt) : 0,
    }
  } catch {
    return null
  }
}

async function writeSharedGate(key, state) {
  if (!GATE_FILE_ENABLED) return
  const { state: path } = gatePaths(key)
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      mkdirSync(GATE_DIR, { recursive: true })
      writeFileSync(tmp, JSON.stringify(state))
      renameSync(tmp, path)
      return
    } catch (e) {
      try { unlinkSync(tmp) } catch {}
      if (isTransientFs(e) && attempt < 2) {
        await abortableSleep(30 + Math.floor(Math.random() * 30), null)
        continue
      }
      // 状态文件只是跨进程优化；写失败时退回进程内闸门，不影响请求。
      return
    }
  }
}

function lockIsStale(path) {
  try {
    const st = statSync(path)
    if (Date.now() - st.mtimeMs > GATE_LOCK_STALE_MS) return true
    const raw = readFileSync(path, "utf8")
    const pid = Number(JSON.parse(raw)?.pid)
    if (!Number.isFinite(pid) || pid <= 0) return true
    try {
      process.kill(pid, 0)
      return false
    } catch (e) {
      return e?.code === "ESRCH"
    }
  } catch (e) {
    // 读内容瞬态失败（EPERM/EACCES/EBUSY：AV 扫描、ACL）不能判死——
    // 判 true 会把「mtime 新鲜 + PID 活着」的活锁删掉，跨进程互斥被瞬态
    // 读错误破坏，并发 burst 重现 429 风暴。保守判活，让调用方继续等待。
    // stat 都失败的（ENOENT：锁刚好被释放）才按「可抢」处理。
    return e?.code === "ENOENT"
  }
}

async function acquireFileLock(key, signal) {
  if (!GATE_FILE_ENABLED) return () => {}
  try { mkdirSync(GATE_DIR, { recursive: true }) } catch {}
  const { lock } = gatePaths(key)
  const token = randomUUID()
  let transientAttempts = 0
  let staleUnlinkFails = 0
  let eexistWaits = 0
  for (;;) {
    if (signal?.aborted) throw abortError()
    try {
      const fd = openSync(lock, "wx")
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }))
      } catch (e) {
        try { unlinkSync(lock) } catch {}
        throw e
      } finally {
        closeSync(fd)
      }
      return async () => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            const cur = JSON.parse(readFileSync(lock, "utf8"))
            if (cur?.token === token) unlinkSync(lock)
            return
          } catch (e) {
            if (isTransientFs(e) && attempt < 2) {
              await abortableSleep(30 + Math.floor(Math.random() * 30), null)
              continue
            }
            return
          }
        }
      }
    } catch (e) {
      if (e?.code === "EEXIST") {
        // 锁路径被目录占据：永远不可能成为合法锁，也 unlink 不掉。直接退回进程内闸门。
        // 原来这里 lockIsStale(EISDIR)=true → unlink EPERM 被吞 → continue，
        // 是一条无 await 无上限的**同步死循环**，整个进程的事件循环被饿死。
        try {
          if (statSync(lock).isDirectory()) return () => {}
        } catch (statErr) {
          // 目录 ACL 拒绝读（RD 被 deny）时 openSync("wx") 也可能报 EEXIST，随后 stat 也 EPERM。
          // 这不是活锁，等多久都拿不到；有界重试后必须退回进程内闸门，否则请求永久挂起。
          if (statErr?.code !== "ENOENT") {
            eexistWaits += 1
            if (eexistWaits >= 3) return () => {}
            await abortableSleep(40 + Math.floor(Math.random() * 40), signal)
            continue
          }
          continue
        }
        if (lockIsStale(lock)) {
          // AC3：陈旧锁不能用 compare-then-unlink（中间可能被别的进程换成新锁）。
          // 先记下判定时的内容，再 rename 原子搬走，复读搬走的内容确认仍是那把陈旧锁；
          // 若已被新锁替换则 link 原样放回（lock 已被占时 link 失败，不覆盖新锁）。
          let judgedRaw = ""
          try { judgedRaw = readFileSync(lock, "utf8") } catch {}
          const tomb = `${lock}.stale.${process.pid}.${randomUUID()}`
          let moved = false
          try { renameSync(lock, tomb); moved = true } catch (e) {
            if (e?.code === "ENOENT") continue
          }
          if (moved) {
            let movedRaw = ""
            try { movedRaw = readFileSync(tomb, "utf8") } catch {}
            if (!judgedRaw || (movedRaw && judgedRaw !== movedRaw)) {
              try { linkSync(tomb, lock) } catch {}
            }
            try { unlinkSync(tomb) } catch {}
            continue
          }
          // stale 但删不掉（目录占据 / EPERM）：这里若直接 continue 就是
          // **同步死循环**——本分支无 await 无 sleep 无上限，事件循环被彻底饿死，
          // 整进程所有请求与定时器冻结。让出事件循环并计次，退回进程内闸门。
          staleUnlinkFails += 1
          if (staleUnlinkFails >= 3) return () => {}
          await abortableSleep(40 + Math.floor(Math.random() * 40), signal)
          continue
        }
        eexistWaits += 1
        if (eexistWaits >= 50) return () => {}
        await abortableSleep(40 + Math.floor(Math.random() * 40), signal)
        continue
      }
      if (isTransientFs(e) && transientAttempts < 3) {
        transientAttempts += 1
        await abortableSleep(40 + Math.floor(Math.random() * 40), signal)
        continue
      }
      // 本地磁盘/AV 问题不能把聊天请求打成失败；退回进程内闸门。
      return () => {}
    }
  }
}

/** 在跨进程临界区里预约下一次发起时间；返回还需等待多久。 */
async function reserveStart(key, g, signal) {
  const release = await acquireFileLock(key, signal)
  try {
    const shared = readSharedGate(key)
    if (shared) {
      if (shared.lastStart > g.lastStart) g.lastStart = shared.lastStart
      if (shared.updatedAt >= g.updatedAt && shared.interval > 0) {
        g.interval = shared.interval
        g.okStreak = shared.okStreak
        g.updatedAt = shared.updatedAt
      } else if (shared.interval > g.interval) {
        g.interval = shared.interval
      }
    }
    const wait = g.lastStart > 0 ? g.interval - (Date.now() - g.lastStart) : 0
    if (wait > 0) return { wait, release }
    g.lastStart = Date.now()
    g.updatedAt = g.lastStart
    await writeSharedGate(key, { lastStart: g.lastStart, interval: g.interval, okStreak: g.okStreak, updatedAt: g.updatedAt })
    return { wait: 0, release }
  } catch (e) {
    await release()
    throw e
  }
}

async function persistGate(key, g) {
  if (!GATE_FILE_ENABLED) return
  let release
  try {
    release = await acquireFileLock(key, null)
  } catch {
    // 锁不可用时仍尽力落盘；不能因为状态文件问题把已成功的请求变成失败。
    await writeSharedGate(key, { lastStart: g.lastStart, interval: g.interval, okStreak: g.okStreak, updatedAt: Date.now() })
    return
  }
  try {
    const shared = readSharedGate(key)
    if (shared) {
      if (shared.lastStart > g.lastStart) g.lastStart = shared.lastStart
      if (shared.updatedAt > g.updatedAt && shared.interval > 0) {
        // 另一个进程可能刚把 429 退避抬高；成功回落不能把它覆盖掉。
        g.interval = shared.interval
        g.okStreak = shared.okStreak
        g.updatedAt = shared.updatedAt
      } else if (shared.updatedAt > g.updatedAt && shared.interval > g.interval) {
        // 只在共享态**更新**时才采纳更大的 interval。否则 reserveStart 留下的旧
        // interval 会把刚减半的退避覆盖回去，退避只升不降，账号被长期困在 429 里，
        // 「连续 3 次成功回落」形同失效。
        g.interval = shared.interval
      }
    }
    g.updatedAt = Date.now()
    await writeSharedGate(key, { lastStart: g.lastStart, interval: g.interval, okStreak: g.okStreak, updatedAt: g.updatedAt })
  } finally {
    await release()
  }
}

function retryAfterMs(res) {
  const h = res?.headers?.get?.("retry-after")
  if (!h) return 0
  const sec = Number(h)
  if (Number.isFinite(sec) && sec >= 0) return sec * 1000
  const at = Date.parse(h)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0
}

/**
 * 同一账号串行 + 自适应最小发起间隔；失败/429 也占一个间隔。
 * 跨进程：发起时间与退避间隔写入共享状态，多个 magpie-bun.exe 也不会同时打。
 * 客户端取消（signal abort）时立即退出，绝不把已取消的请求发上游。
 */
function throughGate(key, fn, signal) {
  const g = gateFor(key)
  const run = g.tail.then(async () => {
    for (;;) {
      const r = await reserveStart(key, g, signal)
      await r.release()
      if (r.wait <= 0) break
      await abortableSleep(r.wait, signal)
    }
    if (signal?.aborted) throw abortError()
    const res = await fn()
    if (res?.status === 429) {
      g.interval = Math.min(BACKOFF_CAP_MS, Math.max(BACKOFF_FLOOR_MS, retryAfterMs(res), g.interval * 2))
      g.okStreak = 0
      await persistGate(key, g)
    } else if (res && res.status >= 200 && res.status < 300) {
      g.okStreak += 1
      if (g.okStreak >= 3 && g.interval > BASE_INTERVAL_MS) {
        g.interval = Math.max(BASE_INTERVAL_MS, Math.floor(g.interval / 2))
        g.okStreak = 0
      }
      await persistGate(key, g)
    }
    return res
  })
  g.tail = run.then(() => {}, () => {})
  return run
}

/** 测试/排错用：读当前节流状态。 */
export function _throttleState() {
  return {
    baseIntervalMs: BASE_INTERVAL_MS,
    backoffFloorMs: BACKOFF_FLOOR_MS,
    gateDir: GATE_FILE_ENABLED ? GATE_DIR : "",
    keys: [...gates.keys()],
    perKey: Object.fromEntries([...gates.entries()].map(([k, g]) => [k, { interval: g.interval, lastStart: g.lastStart }])),
  }
}

/** 测试用：共享状态/锁文件路径。 */
export function _gatePaths(key) {
  return gatePaths(key)
}
const CHAT_LOGIN_BROKEN = /登录凭证已过期|请重新登录|not\s+logged\s+in|未登录|会话已?失效|session\s+(?:expired|invalid)/i

const OWNED_HEADERS = [
  "authorization", "x-api-key", "x-goog-api-key", "host",
  "content-length", "content-encoding", "user-agent", "cookie",
]

export async function inlineRemoteImage(url, fetchImpl = fetch, { allowRemote = true } = {}) {
  // P0-3：入口校验 https/公网/逐跳重定向；是否启用远程图片由 rewriteChatBody 的 allowRemoteImages 开关控制（默认关）。
  if (!allowRemote) return null
  const ctl = new AbortController()
  // 内部看门狗：宿主 fetchImpl 可能吞 AbortSignal，不能只靠 signal，否则进闸门前永久挂起。
  // 看门狗必须覆盖**整个下载**（头 + body）：只 race fetch 本体的话，服务器回头后 body 挂住
  // 就永远停在 reader.read()，而 rewriteChatBody 在闸门前 await 它 → 整条聊天请求永久挂死。
  let timer
  let timedOut = false
  let liveReader = null
  const timeout = new Promise((_r, rej) => {
    timer = setTimeout(() => {
      timedOut = true
      try { ctl.abort() } catch {}
      // fetch 早已落定时 abort 救不了，必须直接取消正在读的 reader。
      try { liveReader?.cancel()?.catch?.(() => {}) } catch {}
      rej(new Error("image timeout"))
    }, IMAGE_FETCH_TIMEOUT_MS)
  })
  // 逐跳校验：只走 https 公网地址，redirect:"manual"，每跳重新做 DNS/私网判定。
  const fetching = (async () => {
    let current = url
    for (let hop = 0; hop < 4; hop += 1) {
      const checked = await assertPublicImageUrl(current)
      if (!checked) return null
      const res = await fetchImpl(checked.toString(), {
        headers: { "User-Agent": DUMATE_UA },
        redirect: "manual",
        signal: ctl.signal,
      })
      if (timedOut) { cancelBody(res); return null }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location")
        cancelBody(res)
        if (!loc) return null
        current = new URL(loc, checked).toString()
        continue
      }
      return res
    }
    return null
  })()
  // 超时先落定后，迟到的响应必须 cancel body，否则连接挂着等 GC，反复超时即 socket 泄漏
  fetching.then((r) => { if (timedOut) cancelBody(r) }, () => {})
  const download = async () => {
    const res = await fetching
    if (!res) return null
    if (timedOut) { cancelBody(res); return null }
    if (!res.ok) { cancelBody(res); return null }
    const mime = String(res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()
    if (!mime.startsWith("image/")) { cancelBody(res); return null }
    const declared = Number(res.headers.get("content-length") ?? 0)
    if (declared > IMAGE_MAX_BYTES) { cancelBody(res); return null }
    // 流式累计读取，超预算立即 abort，避免 content-length 谎报时缓冲数百 MB。
    const reader = res.body?.getReader?.()
    liveReader = reader ?? null
    if (!reader) {
      const buf = Buffer.from(await res.arrayBuffer())
      if (!buf.length || buf.length > IMAGE_MAX_BYTES) return null
      return `data:${mime};base64,${buf.toString("base64")}`
    }
    const chunks = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > IMAGE_MAX_BYTES) { try { reader.cancel()?.catch?.(() => {}) } catch {} return null }
      chunks.push(value)
    }
    if (!total) return null
    const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)))
    return `data:${mime};base64,${buf.toString("base64")}`
  }
  try {
    return await Promise.race([download(), timeout])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** 聊天体改写（纯函数 + 可选图片下载）。 */
export async function rewriteChatBody(bodyText, { getOutputLimit, fetchImpl = fetch, allowRemoteImages = false } = {}) {
  if (typeof bodyText !== "string" || !bodyText) return { text: bodyText, changed: false }
  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return { text: bodyText, changed: false }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { text: bodyText, changed: false }
  let changed = false

  // ① max_tokens：默认钳 32768，不超模型 output 上限；调用方更小值保留
  let modelCap
  try { modelCap = Number(getOutputLimit?.(body.model)) } catch { modelCap = NaN }
  const cap = Number.isSafeInteger(modelCap) && modelCap > 0
    ? Math.min(DEFAULT_MAX_TOKENS, modelCap)
    : DEFAULT_MAX_TOKENS
  // 调用方可能发字符串型限额（非规范客户端）。Number.isFinite("100") 为 false 会被当成
  // 「没给限额」而覆盖成默认 32768 —— 把调用方明确要的小限额放大几百倍。先归一再比较。
  const asLimit = (v) => {
    if (typeof v === "number") return Number.isFinite(v) ? v : null
    if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v)
    return null
  }
  // P2-5：max_tokens<=0 对上游非法，钳到至少 1，避免裸 400。
  const maxVal = asLimit(body.max_tokens)
  const maxCompVal = asLimit(body.max_completion_tokens)
  const hasMax = maxVal !== null
  const hasMaxCompletion = maxCompVal !== null
  if (hasMax) {
    const v = Math.max(1, Math.min(maxVal, cap))
    if (body.max_tokens !== v) { body.max_tokens = v; changed = true }
  }
  if (hasMaxCompletion) {
    const v = Math.max(1, Math.min(maxCompVal, cap))
    if (body.max_completion_tokens !== v) { body.max_completion_tokens = v; changed = true }
  }
  if (!hasMax && !hasMaxCompletion) { body.max_tokens = cap; changed = true }

  // ② 流式必须带 include_usage。上游按 truthy 判流，`"true"`/`1` 同样开流；
  //    只认 === true 会让这类请求整段丢掉 usage（计费/对账缺数）。
  const streamOn = body.stream === true || body.stream === 1 || body.stream === "true"
  if (streamOn && body.stream_options?.include_usage !== true) {
    body.stream_options = { ...(body.stream_options ?? {}), include_usage: true }
    changed = true
  }

  // ③ 纯工具 assistant 轮 content:null；④ 收集远程图片
  const imageParts = []
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (m?.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0 && m.content === "") {
        m.content = null
        changed = true
      }
      if (!Array.isArray(m?.content)) continue
      for (const part of m.content) {
        const u = part?.type === "image_url" ? part?.image_url?.url : null
        if (typeof u === "string" && /^https?:\/\//i.test(u)) imageParts.push(part)
      }
    }
  }
  if (imageParts.length) {
    // 有界并发 + 总张数/总字节上限；默认拒绝远程图片（allowRemoteImages=false）。
    const allow = allowRemoteImages === true || ALLOW_REMOTE_IMAGES_ENV
    const queue = allow ? imageParts.slice(0, IMAGE_MAX_COUNT) : []
    let cursor = 0
    const worker = async () => {
      for (;;) {
        const i = cursor++
        if (i >= queue.length) return false
        const part = queue[i]
        const dataUri = await inlineRemoteImage(part.image_url.url, fetchImpl, { allowRemote: true })
        if (dataUri) { part.image_url.url = dataUri; return true }
      }
    }
    const results = await Promise.all(
      Array.from({ length: Math.min(IMAGE_CONCURRENCY, queue.length) }, worker),
    )
    if (results.some(Boolean)) changed = true
    // 未处理的远程图片若保持原 URL 会被网关拒收，移除其 url 字段以免整条请求 400。
    for (const part of imageParts.slice(IMAGE_MAX_COUNT)) {
      if (part?.image_url && typeof part.image_url.url === "string" && /^https?:\/\//i.test(part.image_url.url)) {
        delete part.image_url.url
        changed = true
      }
    }
  }

  return { text: changed ? JSON.stringify(body) : bodyText, changed }
}

/** 安全取消响应 body：locked/disturbed 时 cancel() 返回拒绝 Promise（不是同步抛），
 *  必须接住，否则变 unhandledRejection 崩宿主。 */
function cancelBody(res) {
  try {
    const p = res?.body?.cancel()
    if (p && typeof p.catch === "function") p.catch(() => {})
  } catch {}
}

/** 带上限读错误体文本：上游回错误状态后挂住 body 时，无上限 await 会让请求永久挂死。
 *  reader 直读（不 tee），超时/超限/失败立即 cancel 释放连接；成功读完正常返回。
 *  ms<=0 表示不限时（与 UPSTREAM_TIMEOUT_MS / BODY_IDLE_MS 的 0=禁用语义一致）；
 *  体积上限 64KB 防上游回超大错误体把内存读爆（错误体通常 <1KB，匹配关键词前 64KB 足够）。
 *  @returns {Promise<string|null>} 读不到（超时/无 body）返回 null；超限返回已读部分。 */
async function errorBodyText(res, ms = ERROR_BODY_MS, maxBytes = MAX_ERROR_BODY_BYTES) {
  const reader = res?.body?.getReader?.()
  if (!reader) return null
  const dec = new TextDecoder()
  const chunks = []
  let total = 0
  let timer
  let timedOut = false
  const timeout = ms > 0 ? new Promise((_r, rej) => {
    timer = setTimeout(() => { timedOut = true; rej(new Error("error body timeout")) }, ms)
  }) : null
  try {
    for (;;) {
      const { done, value } = timeout ? await Promise.race([reader.read(), timeout]) : await reader.read()
      if (done) break
      const remaining = maxBytes - total
      if (value.byteLength > remaining) {
        // 单块就超预算：只留剩余额度，立即截断取消，避免整块大 body 进内存。
        if (remaining > 0) chunks.push(value.subarray(0, remaining))
        timedOut = true
        break
      }
      chunks.push(value)
      total += value.byteLength
      if (total >= maxBytes) { timedOut = true; break }
    }
    return dec.decode(Buffer.concat(chunks.map((c) => Buffer.from(c))))
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
    if (timedOut) { try { reader.cancel()?.catch?.(() => {}) } catch {} }
  }
}

/** 有界读取请求体（Request 流）：超上限立即 cancel，避免超大 body 把内存吃满。 */
async function readRequestBody(req, maxBytes = MAX_REQUEST_BODY_BYTES) {
  const reader = req?.body?.getReader?.()
  if (!reader) {
    const text = await req.text()
    if (text.length > maxBytes) throw new Error(`请求体超过 ${maxBytes}B`)
    return text
  }
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value?.byteLength ?? 0
    if (total > maxBytes) {
      try { reader.cancel()?.catch?.(() => {}) } catch {}
      throw new Error(`请求体超过 ${maxBytes}B`)
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks).toString("utf8")
}

/** 403 里明确登录失效文案才补 signIn expired（模型级 403 不杀账号）。 */
async function mark403LoginBroken(res) {
  if (res.status !== 403) return res
  // clone 后带上限读：读不到（挂住/超时）保守按未失效处理，原 body 不消费。
  let text = ""
  try { text = (await errorBodyText(res.clone())) ?? "" } catch { return res }
  if (!text) return res
  if (!CHAT_LOGIN_BROKEN.test(text)) return res
  return withSignIn(res, "expired")
}

const CREDIT_WORDS = /余额|欠费|额度不足|credit|insufficient_quota|quota_exhausted|insufficient_balance|out_of_quota/i

/** 429 归一：区分「欠费/余额不足」与「纯账号限流」，均透传 Retry-After 并防宿主重试风暴。
 *  首路与 401/403 重试路共用，避免重试撞 429 时原样直透触发指数重试挂死。 */
async function normalize429(res) {
  let detail = ""
  // 原响应确定丢弃（返回新造 errorResponse）：直接读原 body 而非 clone，
  // 读完即释放连接，也不留 tee 双份缓冲。带上限，挂住即取消放行队列。
  const text = await errorBodyText(res)
  if (text == null) cancelBody(res)
  else {
    try {
      const j = JSON.parse(text)
      detail = String(j?.error?.message ?? j?.message ?? "").slice(0, 120)
    } catch {}
  }
  const retryAfter = res.headers.get("retry-after")
  const credit = CREDIT_WORDS.test(detail)
  return errorResponse(
    credit
      ? `百度搭子 DuMate: 账号额度/余额不足，已被限流（user_rate_limit_exceeded）${detail ? `：${detail}` : ""}`
      : `百度搭子 DuMate: 触发账号限流（user_rate_limit_exceeded，非余额不足），请稍后再试${detail ? `：${detail}` : ""}`,
    429,
    CODES.rateLimited,
    { signIn: "kept", extraHeaders: retryAfter ? { "retry-after": retryAfter } : undefined },
  )
}

/** 200 信封里的业务码 → HTTP 语义（精确集合，绝不用正则宽匹配）。
 *  不用泛化正则判 401 是硬规矩：「model requires premium token」这类文案属于模型级错误，
 *  正则一撞就把好账号标成掉线。这里只认各家固定枚举值。 */
const ENVELOPE_429 = new Set([
  "rate_limit", "rate_limited", "rate_limit_exceeded", "user_rate_limit_exceeded",
  "too_many_requests", "quota_exceeded", "insufficient_quota", "quota_exhausted",
  "insufficient_balance", "out_of_quota",
])
const ENVELOPE_401 = new Set([
  "sign_in_required", "sign_in_expired", "unauthorized", "unauthenticated",
  "invalid_token", "invalid_api_key", "authentication_error", "token_expired",
  "session_expired", "not_logged_in",
])
const ENVELOPE_400 = new Set([
  "invalid_request", "invalid_request_error", "bad_request", "invalid_parameter", "validation_error",
])
const ENVELOPE_404 = new Set(["model_not_found", "model_unavailable", "model_not_supported"])
const ENVELOPE_500 = new Set(["internal_error", "server_error", "service_unavailable", "overloaded", "upstream_error"])

/** 200 + JSON（非 SSE）必须解 body 归一业务码：stream 请求回 JSON 错误信封是常态，
 *  只看状态码会把错误当成功流透传（契约 A1）。读 body 带空闲超时与体积上限，挂死即断开。 */
async function normalizeJsonResponse(res, ctl, idleMs) {
  const text = await errorBodyText(res, idleMs, MAX_JSON_BODY_BYTES)
  if (text == null) {
    try { ctl?.abort() } catch {}
    return errorResponse("DuMate 上游响应正文读取超时/中断", 504, CODES.upstreamTimeout, { signIn: "kept" })
  }
  // content-type 说 JSON 但正文是 SSE 时按正文形状分路（P2-3）
  if (/^\s*(?:data:|event:)/m.test(text)) {
    const h = decodedHeaders(res)
    h.set("content-type", "text/event-stream")
    return new Response(text, { status: res.status, statusText: res.statusText, headers: h })
  }
  let parsed
  try { parsed = JSON.parse(text) } catch { return new Response(text, { status: res.status, statusText: res.statusText, headers: decodedHeaders(res) }) }
  const err = parsed?.error
  const hasErrField = err !== undefined && err !== null && err !== false
  // P0-2：error 可以是 string / array / object；顶层 code+message 也可能是错误信封。
  const topCode = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.code : undefined
  const topCodeOk = topCode === undefined || topCode === null || topCode === 0 || topCode === 200
    || topCode === "0" || topCode === "200" || parsed?.success === true
  const hasTopError = !topCodeOk && typeof (parsed?.message ?? topCode) !== "undefined"
  if (hasErrField || hasTopError) {
    const eObj = Array.isArray(err)
      ? (err[0] && typeof err[0] === "object" ? err[0] : {})
      : (err && typeof err === "object" ? err : {})
    const errText = typeof err === "string" ? err
      : Array.isArray(err) ? err.map((x) => x?.message ?? x?.code ?? String(x)).filter(Boolean).join("; ")
      : ""
    const msg = String(eObj.message ?? (errText || undefined)
      ?? (hasTopError ? parsed?.message : undefined)
      ?? eObj.code ?? topCode ?? "上游返回错误")
    const status = Number(eObj.status ?? eObj.code ?? (!hasErrField ? topCode : undefined))
    const code = String(eObj.code ?? eObj.type ?? (errText || undefined)
      ?? (!hasErrField ? topCode : "")).trim().toLowerCase()
    let httpStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : 0
    // 业务码常常是字符串（"rate_limit" / "sign_in_required"），Number() 得 NaN → 旧实现
    // 一律降级 502 kept：429 信封不进 normalize429（丢 Retry-After 与欠费文案、宿主照常
    // 指数重试），401 信封不标 expired（用户拿着有效登录态被当成服务器错误）。
    // 按精确码表映射；不用泛化正则判 401（"model requires premium token" 是模型级错误）。
    if (!httpStatus) {
      // P0-2：error 为字符串/数组时没有 code 字段，按「限流/欠费」文案归一 429；
      // 401/400/404 仍只认精确码表，避免泛化正则把模型级错误杀成账号失效。
      if (ENVELOPE_429.has(code) || CREDIT_WORDS.test(`${msg} ${code}`) || /\brate\s*limit|too\s*many\s*requests|限流/i.test(`${msg} ${code}`)) httpStatus = 429
      else if (ENVELOPE_401.has(code)) httpStatus = 401
      else if (ENVELOPE_400.has(code)) httpStatus = 400
      else if (ENVELOPE_404.has(code)) httpStatus = 404
      else if (ENVELOPE_500.has(code)) httpStatus = 500
      else httpStatus = 502
    }
    const retryAfter = res.headers.get("retry-after")
    // 信封重建会丢掉原响应的 Retry-After，宿主与闸门都不知该等多久（契约：429 必透传）。
    const extra = retryAfter ? { extraHeaders: { "retry-after": retryAfter } } : {}
    if (httpStatus === 429) {
      // 与 normalize429 同一文案口径：区分欠费与纯限流，网关不会再把 429 当抖动重试。
      const label = code && !msg.toLowerCase().includes(code) ? `（${code}）` : ""
      return errorResponse(
        CREDIT_WORDS.test(`${msg} ${code}`)
          ? `百度搭子 DuMate: 账号额度/余额不足，已被限流${label || "（rate_limit）"}：${msg}`
          : `百度搭子 DuMate: 触发账号限流${label || "（rate_limit）"}，非余额不足，请稍后再试：${msg}`,
        429,
        CODES.rateLimited,
        { signIn: "kept", ...extra },
      )
    }
    if (httpStatus === 401) {
      return errorResponse(`DuMate 登录已失效：${msg}`, 401, CODES.sessionExpired, { signIn: "expired", ...extra })
    }
    return errorResponse(`DuMate 上游错误：${msg}`, httpStatus, CODES.upstreamError, { signIn: "kept", ...extra })
  }
  return new Response(text, { status: res.status, statusText: res.statusText, headers: decodedHeaders(res) })
}

export function createChatFetch({ tokenManager, deviceId, accountId, getCreds, fetchImpl = fetch, getOutputLimit, deviceIdFor, slimBody = false, allowRemoteImages = false } = {}) {
  return async function chatFetch(input, init = {}) {
    const req = input instanceof Request ? input : null
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : req?.url ?? ""

    let url
    try {
      url = new URL(urlStr)
    } catch {
      return errorResponse("DuMate：非法请求 URL", 400, CODES.invalidRequest)
    }
    if (url.origin !== CHAT_URL.origin || url.pathname !== CHAT_URL.pathname || url.username || url.password) {
      return errorResponse("DuMate only accepts its official chat endpoint", 400, CODES.invalidRequest)
    }
    // P2-6：只接受 POST + 字符串 JSON body；其它形态直接 400，不交给 fetch 抛错后误归 503。
    const method = String(init?.method ?? req?.method ?? "POST").toUpperCase()
    if (method !== "POST") {
      return errorResponse("DuMate only accepts POST chat requests", 400, CODES.invalidRequest)
    }

    // 凭据（每次现读）
    let c
    try {
      c = await getCreds()
    } catch (e) {
      return errorResponse(`DuMate 读取登录态失败：${e?.message ?? e}`, 502, CODES.internalError, { signIn: "kept" })
    }
    if (!c?.cookieHeader) {
      return errorResponse("DuMate 未登录", 401, CODES.signInRequired, { signIn: "expired" })
    }
    const account = String(accountId || c.bceAccountId || "")
    let device = deviceId
    if (deviceIdFor) {
      try { device = (await deviceIdFor(c)) || "" } catch { device = "" }
    }

    let body = init?.body
    if (body === undefined && req) {
      try { body = await readRequestBody(req, MAX_REQUEST_BODY_BYTES) } catch (e) {
        return errorResponse(`DuMate 读取请求体失败：${e?.message ?? e}`, 400, CODES.invalidRequest, { signIn: "kept" })
      }
    }
    let finalBody = body
    let bodyChanged = false
    let droppedTools = []
    if (typeof body === "string") {
      const allowRemote = typeof allowRemoteImages === "function" ? allowRemoteImages() : allowRemoteImages
      const rewritten = await rewriteChatBody(body, { getOutputLimit, fetchImpl, allowRemoteImages: allowRemote === true })
      finalBody = rewritten.text
      bodyChanged = rewritten.changed
      // 无损瘦身（可选）：只折叠可证明重复的消息字节，不丢信息。
      // DuMate 按 token 计费且网关无会话记忆 —— 长会话每轮重发全部历史，
      // 这里最多省掉「同一份内容发了多遍」的重复部分。
      // slimBody 可为 getter（运行时现读开关）或布尔。
      const slimOn = typeof slimBody === "function" ? slimBody() : slimBody
      if (slimOn) {
        const slimmed = slimChatBody(finalBody)
        if (slimmed !== null) {
          finalBody = slimmed
          bodyChanged = true
        }
      }
      // 修会让 DuMate 网关 400 的形状：tools[].function.parameters.type 必须是 "object"、
      // tool_calls[].function.arguments 必须是字符串、空 tools 数组要删掉。
      let fixed
      try {
        fixed = fixChatBody(finalBody)
      } catch {
        fixed = { changed: false, text: finalBody, dropped: [] }
      }
      if (fixed.changed) {
        finalBody = fixed.text
        bodyChanged = true
      }
      if (fixed.dropped.length) {
        droppedTools = fixed.dropped
      }
    } else if (body !== undefined) {
      return errorResponse("DuMate requires a JSON string request body", 400, CODES.invalidRequest)
    }

    let bearer
    try {
      bearer = await tokenManager.getBearer(c)
    } catch (e) {
      const msg = String(e?.message ?? e)
      if (e?.signIn === "expired") {
        return errorResponse(`DuMate 登录已失效：${msg}`, 401, CODES.sessionExpired, { signIn: "expired" })
      }
      if (e?.status === 429) {
        return errorResponse(`DuMate 换取网关 token 被限流：${msg}`, 429, CODES.rateLimited, {
          signIn: "kept", extraHeaders: e?.retryAfter ? { "retry-after": String(e.retryAfter) } : undefined,
        })
      }
      return errorResponse(`DuMate 换取网关 token 失败：${msg}`, 502, CODES.upstreamError, { signIn: "kept" })
    }

    let headers
    try {
      headers = new Headers(init?.headers ?? req?.headers ?? {})
    } catch (e) {
      return errorResponse(`DuMate 非法请求头：${e?.message ?? e}`, 400, CODES.invalidRequest, { signIn: "kept" })
    }
    for (const k of OWNED_HEADERS) headers.delete(k)
    if (bodyChanged) {
      headers.delete("content-length")
      headers.delete("content-encoding")
    }
    headers.set("Authorization", `Bearer ${bearer}`)
    headers.set("User-Agent", CHAT_UA)
    if (!headers.has("content-type")) headers.set("Content-Type", "application/json")
    if (account) {
      headers.set("X-Dumate-Account-Id", account)
      headers.set("X-Appbuilder-Dumate-Account-Id", account)
    }
    if (device) headers.set("X-Dumate-Device-Id", device)
    headers.set("X-Dumate-Prd-Source", "personal")
    const sessionId = headers.get("x-dumate-session-id") ?? ""

    if (droppedTools.length) {
      // 无法修的 tool 已丢弃，否则整条请求会被网关 400 掉
      try {
        console.warn(`[dumate] 丢弃无法修正的 tool 定义：${droppedTools.join(", ")}`)
      } catch {}
    }

    const throttleKey = account || c.uid || "dumate"
    const requestSignal = init?.signal ?? req?.signal
    const forward = (authBearer) => {
      headers.set("Authorization", `Bearer ${authBearer}`)
      // 每次尝试（含 401/403 重试）重新生成追踪三元组：复用同一 request-id/traceparent
      // 会让上游把重试当成重复请求去重或串到同一条 trace 上。
      const requestId = randomUUID()
      headers.set("X-Dumate-Request-Id", requestId)
      const baggage = [`dumate.request_id=${requestId}`]
      if (sessionId) baggage.push(`dumate.session_id=${sessionId}`)
      if (account) baggage.push(`dumate.uid=${account}`)
      headers.set("Baggage", baggage.join(","))
      headers.set("Traceparent", `00-${randomBytes(16).toString("hex")}-${randomBytes(8).toString("hex")}-01`)
      const send = async () => {
        // 首字节超时（双保险）：
        // 1) AbortController —— 宿主 fetchImpl 若支持 signal 就真正断开 socket；
        // 2) Promise.race —— 实测 magpie 宿主的 fetchImpl 会吞掉 signal（2026-12-08
        //    实测 99988ms 未被 45s 定时器切断），race 不依赖 fetch 实现，45 秒必返回，
        //    队列必前进；未决的上游请求变成僵尸自然结束（失败不扣费）。
        const ctl = new AbortController()
        const onAbort = () => ctl.abort(requestSignal?.reason)
        // 闸门检查后、挂监听前到达的取消也要接住，避免照发上游。
        if (requestSignal?.aborted) ctl.abort(requestSignal.reason)
        requestSignal?.addEventListener?.("abort", onAbort, { once: true })
        const cleanup = () => requestSignal?.removeEventListener?.("abort", onAbort)
        const p = fetchImpl(url.toString(), {
          method,
          headers,
          body: finalBody,
          signal: ctl.signal,
          redirect: "error",
        })
        let raced = false
        let timer
        // header 一到就清 header 超时器；SSE 用 body 空闲看门狗，JSON 解 body 归一业务码。
        const guarded = p.then(async (r) => {
          if (raced) { cancelBody(r); return r } // 迟到响应不再抽读成僵尸泵
          const ct = String(r.headers.get("content-type") ?? "").toLowerCase()
          if (r.status >= 200 && r.status < 300 && !ct.includes("text/event-stream")) {
            return normalizeJsonResponse(r, ctl, BODY_IDLE_MS)
          }
          return withBodyIdleTimeout(r, BODY_IDLE_MS)
        }).finally(() => { clearTimeout(timer); cleanup() })
        guarded.catch(() => {}) // 超时已返回后僵尸请求才失败时，不当 unhandledRejection
        if (!(UPSTREAM_TIMEOUT_MS > 0)) return guarded
        const timeoutPromise = new Promise((_resolve, reject) => {
          timer = setTimeout(() => {
            raced = true
            try { ctl.abort() } catch {} // 真正断开底层 fetch，别让第一次请求继续在上游跑
            reject(new Error("upstream timeout"))
          }, UPSTREAM_TIMEOUT_MS)
        })
        return Promise.race([guarded, timeoutPromise])
      }
      // 同一账号全进程串行 + 自适应发起间隔（基础默认 10s，429 后退避）。
      return throughGate(throttleKey, send, requestSignal)
    }

    // 统一错误分类：用户取消 499（不当失败），真超时 504，网络 503，均 kept。
    const classifyFetchError = (e) => {
      const msg = String(e?.message ?? e)
      if (e?.name === "AbortError") {
        return errorResponse("DuMate 请求已被客户端取消", 499, CODES.clientClosed, { signIn: "kept" })
      }
      if (/upstream timeout/.test(msg) || e?.name === "TimeoutError") {
        return errorResponse(
          `DuMate 上游 ${Math.round(UPSTREAM_TIMEOUT_MS / 1000)} 秒未响应（多为账号被限流挂住），已断开让队列继续`,
          504,
          CODES.upstreamTimeout,
          { signIn: "kept" },
        )
      }
      return errorResponse(`DuMate 网关网络错误：${msg}`, 503, CODES.upstreamUnavailable, { signIn: "kept" })
    }
    // 死模型 400 → 模型级 404 的映射，首路与重试路必须共用（O1 同语义）。
    const mapDeadModel400 = async (r) => {
      if (r.status !== 400) return null
      const text = await errorBodyText(r.clone())
      if (text && /required headers invalid/i.test(text)) {
        cancelBody(r)
        return errorResponse(
          "DuMate：该模型在当前客户端不可用（网关拒绝 required headers）。请改用 deepseek/qwen/kimi/glm/doubao 等主力模型。",
          404,
          CODES.modelUnavailable,
          { signIn: "kept" },
        )
      }
      return null
    }
    // 重试结果与首路共用同一套 429/403 后处理，避免重试撞 429 原样直透触发重试风暴。
    const finalizeRetry = async (retried) => {
      if (retried.status === 429) return normalize429(retried)
      if (retried.status === 401) return withSignIn(retried, "expired")
      if (retried.status === 403) return mark403LoginBroken(retried)
      // 401 换 token / 403 WAF 重试后撞上死模型，同样要映射 404，否则裸 400 透传，
      // 宿主不搁置该模型，下次继续撞（首路同输入是 404）。
      const mapped = await mapDeadModel400(retried)
      if (mapped) return mapped
      return retried
    }

    let res
    try {
      res = await forward(bearer)
    } catch (e) {
      return classifyFetchError(e)
    }

    // 网关 429：命中 creditWords+brokeWords 防宿主指数重试挂死（详见 normalize429）。
    if (res.status === 429) return normalize429(res)
    // 网关 401：清缓存 + 换新 token 重试一次
    if (res.status === 401) {
      tokenManager.invalidate(c)
      let fresh
      try {
        fresh = await tokenManager.getBearer(c)
      } catch (e) {
        if (e?.signIn === "expired") return withSignIn(res, "expired")
        // 早退也要 cancel 未读 body，否则原 401 的 socket 挂着等 GC（反复即泄漏）。
        cancelBody(res)
        return errorResponse(`DuMate 刷新 token 失败：${String(e?.message ?? e)}`, 503, CODES.upstreamUnavailable, { signIn: "kept" })
      }
      // 原 401 响应到此确定丢弃（重试或报错都不再回传它的 body）：取消释放连接。
      cancelBody(res)
      try {
        return await finalizeRetry(await forward(fresh))
      } catch (e) {
        return classifyFetchError(e)
      }
    }
    // 网关 403：登录失效文案原样上报；否则视为上游 WAF 瞬态拦截，等 3 秒重试一次。
    if (res.status === 403) {
      const marked = await mark403LoginBroken(res)
      if (marked.headers.get("x-magpie-sign-in") === "expired") return marked
      cancelBody(res)
      // 等待可被用户取消打断（原来 setTimeout 死等 3s，取消后仍照发重试）。
      const aborted = await new Promise((resolve) => {
        if (requestSignal?.aborted) return resolve(true)
        const onAbort = () => { clearTimeout(t); resolve(true) }
        const t = setTimeout(() => { requestSignal?.removeEventListener?.("abort", onAbort); resolve(false) }, 3_000)
        requestSignal?.addEventListener?.("abort", onAbort, { once: true })
      })
      if (aborted) return errorResponse("DuMate 请求已被客户端取消", 499, CODES.clientClosed, { signIn: "kept" })
      try {
        return await finalizeRetry(await forward(bearer))
      } catch (e) {
        return classifyFetchError(e)
      }
    }
    // 网关对特定模型（BG-*、minimax-m4 等）回 400「required headers invalid」：
    // 这些 id 在 /models 里存在，但 OpenAI 兼容聊天路径被网关拒（官方客户端走专有协议）。
    // 映射成模型级 404（只搁置该模型、不杀账号），给用户可读原因，而不是裸 400。
    // clone 后带上限读：挂住超时则跳过映射，原 body 不消费、原样透传。
    {
      const mapped = await mapDeadModel400(res)
      if (mapped) return mapped
    }
    return res
  }
}

export const _internal = { withBodyIdleTimeout, errorBodyText, cancelBody }
