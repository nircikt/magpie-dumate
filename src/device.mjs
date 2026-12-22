// src/device.mjs —— DuMate 设备 ID（X-Dumate-Device-Id）
// 形状：`1|windows.<64hex>`。官方算法：hex(HMAC-SHA256(key=MachineGuid, msg="qianfan"))。
// 默认每账号独立虚拟设备（反风控隔离）：首次为某 uid 生成随机 GUID → HMAC 派生 → 持久化。
// machine 模式才走本机真实链（addon → 纯 JS HMAC → 客户端落盘 → 自持久化）。
// 只写 ~/.cache/magpie（0600 原子写），不写客户端目录，不发网络请求。

import { createHash, createHmac, randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Worker } from "node:worker_threads"
import { USER_DATA_DIR_NAME } from "./context.mjs"
import { writeJson } from "./store.mjs"

export const ADDON_PATH = fileURLToPath(new URL("../vendor/device_info.node", import.meta.url))
export const DEVICE_ID_RE = /^1\|windows\.[0-9a-f]{64}$/

const ADDON_TIMEOUT_MS = 5_000
const DEVICE_CLAIM_WAIT_MS = 20
const DEVICE_CLAIM_ATTEMPTS = 25

export function persistedDeviceFile() {
  return join(homedir(), ".cache", "magpie", "dumate-device.json")
}

export function deviceUserDataDir() {
  if (process.env.DUMATE_USER_DATA_DIR) return process.env.DUMATE_USER_DATA_DIR
  const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming")
  return join(appData, USER_DATA_DIR_NAME)
}

export function clientDeviceIdFile(userDataDir = deviceUserDataDir()) {
  return join(userDataDir, "qianfan_desk_xdg", "data", "sts", "device_id.json")
}

export function deriveDeviceIdFromGuid(machineGuid) {
  const guid = String(machineGuid ?? "").trim()
  if (!guid) throw new Error("MachineGuid 为空")
  return `1|windows.${createHmac("sha256", guid).update("qianfan").digest("hex")}`
}

export function readMachineGuid() {
  if (process.platform !== "win32") return ""
  try {
    const out = execFileSync(
      "reg",
      ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid", "/reg:64"],
      { encoding: "utf8", timeout: 5_000, windowsHide: true },
    )
    const line = out.split("\n").find((l) => /MachineGuid/i.test(l) && /REG_SZ/i.test(l))
    return line?.split("REG_SZ")[1]?.trim() ?? ""
  } catch {
    return ""
  }
}

/** 在 worker 里加载官方 addon（纯 N-API），5s 超时保护。 */
export function deriveWithAddon(addonPath = ADDON_PATH) {
  return new Promise((resolve, reject) => {
    if (!existsSync(addonPath)) {
      reject(new Error(`device_info.node 不存在：${addonPath}`))
      return
    }
    const code = `
      const { parentPort, workerData } = require("node:worker_threads");
      (async () => {
        try {
          const addon = require(workerData.addonPath);
          if (typeof addon.deriveDeviceID !== "function") throw new Error("addon 缺少 deriveDeviceID 导出");
          const id = await addon.deriveDeviceID();
          parentPort.postMessage({ ok: true, id: String(id ?? "") });
        } catch (e) {
          parentPort.postMessage({ ok: false, error: String(e && e.message ? e.message : e) });
        }
      })();
    `
    let worker
    try {
      worker = new Worker(code, { eval: true, workerData: { addonPath } })
    } catch (e) {
      reject(e)
      return
    }
    let settled = false
    const settle = (fn, v) => { if (!settled) { settled = true; fn(v) } }
    const timer = setTimeout(() => {
      worker.terminate().catch(() => {})
      settle(reject, new Error(`device_info.node 派生超时（>${ADDON_TIMEOUT_MS}ms）`))
    }, ADDON_TIMEOUT_MS)
    worker.once("message", (msg) => {
      clearTimeout(timer)
      worker.terminate().catch(() => {})
      if (msg?.ok && DEVICE_ID_RE.test(msg.id)) settle(resolve, msg.id)
      else settle(reject, new Error(msg?.error || `addon 返回形状非法：${String(msg?.id ?? "").slice(0, 24)}…`))
    })
    worker.once("error", (e) => {
      clearTimeout(timer)
      settle(reject, e)
    })
    worker.once("exit", (code) => {
      clearTimeout(timer)
      // worker 静默 exit(0)（addon 崩了没 postMessage）也必须落定，
      // 否则 Promise 永挂 → getDeviceId → loader 整条登录/请求链卡死。
      settle(reject, new Error(`device worker 退出码 ${code}（未返回设备 ID）`))
    })
  })
}

export function readClientDeviceId(file = clientDeviceIdFile()) {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"))
    const id = String(v?.device_id ?? "")
    return DEVICE_ID_RE.test(id) ? id : ""
  } catch {
    return ""
  }
}

export function readPersistedDeviceId(file = persistedDeviceFile()) {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"))
    const id = String(v?.id ?? "")
    return DEVICE_ID_RE.test(id) ? id : ""
  } catch {
    return ""
  }
}

/** 用 O_EXCL 原子占位，赢家写入；输家只能等待/重读，绝不再生成自己的随机 ID 覆盖。 */
function claimPersistedDeviceId(id, file) {
  let fd
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    fd = openSync(file, "wx", 0o600)
  } catch {
    return false
  }
  try {
    writeSync(fd, JSON.stringify({ id, at: new Date().toISOString() }, null, 2), 0, "utf8")
    return true
  } catch {
    return false
  } finally {
    try { closeSync(fd) } catch {}
  }
}

/** 占位失败（文件已存在/正在写）时轮询到合法 ID；不合法则不覆盖，交回调用方走稳定兜底。 */
async function waitForPersistedDeviceId(file) {
  for (let i = 0; i < DEVICE_CLAIM_ATTEMPTS; i++) {
    const id = readPersistedDeviceId(file)
    if (id) return id
    if (i + 1 < DEVICE_CLAIM_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, DEVICE_CLAIM_WAIT_MS))
    }
  }
  return ""
}

export function persistDeviceId(id, file = persistedDeviceFile()) {
  return writeJson(file, { id, at: new Date().toISOString() })
}

export async function getDeviceId(opts = {}) {
  const persistFile = opts.persistFile ?? persistedDeviceFile()
  const attempt = async (fn) => {
    try {
      const id = await fn()
      if (id && DEVICE_ID_RE.test(id)) {
        persistDeviceId(id, persistFile)
        return { id, hex: id.slice("1|windows.".length) }
      }
    } catch {}
    return null
  }

  const viaAddon = await attempt(() => deriveWithAddon(opts.addonPath ?? ADDON_PATH))
  if (viaAddon) return viaAddon
  const viaHmac = await attempt(() => {
    const guid = opts.guid !== undefined ? opts.guid : readMachineGuid()
    return guid ? deriveDeviceIdFromGuid(guid) : ""
  })
  if (viaHmac) return viaHmac
  const viaClient = await attempt(() => readClientDeviceId(opts.clientFile ?? clientDeviceIdFile()))
  if (viaClient) return viaClient
  const viaPersisted = await attempt(() => readPersistedDeviceId(persistFile))
  if (viaPersisted) return viaPersisted

  throw new Error("无法获取 DuMate 设备 ID：addon / MachineGuid / 客户端落盘 / 本地缓存全部不可用")
}

/** 旧口径文件名：有损 sanitize + 截断，"acct:1" 与 "acct_1" 会撞同一个文件。
 *  仅用于读取历史落盘，保证升级后既有账号的设备 ID 不被孤立。 */
export function legacyPerAccountDeviceFile(uid) {
  const safe = String(uid ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "default"
  return join(homedir(), ".cache", "magpie", `dumate-device-${safe}.json`)
}

/** 每账号设备文件名：uid 哈希保证单射。
 *  原来 replace+slice 是有损映射，两个不同 uid 会共享同一「独立虚拟设备」，
 *  上游看到两账号同指纹，反风控隔离失效。保留短 sanitize 前缀仅为可读。 */
export function perAccountDeviceFile(uid) {
  const raw = String(uid ?? "")
  if (!raw) return join(homedir(), ".cache", "magpie", "dumate-device-default.json")
  const prefix = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 24)
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 32)
  return join(homedir(), ".cache", "magpie", `dumate-device-${prefix}-${hash}.json`)
}

export async function getVirtualDeviceId(uid, opts = {}) {
  const file = opts.persistFile ?? perAccountDeviceFile(uid)
  const mk = (id) => ({ id, hex: id.slice("1|windows.".length), virtual: true })
  const existing = readPersistedDeviceId(file)
  if (existing) return mk(existing)
  // 升级兼容：新哈希名没有就读旧有损名，沿用既有设备 ID，别让老账号换指纹。
  if (!opts.persistFile) {
    const legacy = readPersistedDeviceId(legacyPerAccountDeviceFile(uid))
    if (legacy) {
      claimPersistedDeviceId(legacy, file)
      const migrated = await waitForPersistedDeviceId(file)
      return mk(migrated || legacy)
    }
  }
  const id = deriveDeviceIdFromGuid(opts.guid !== undefined ? opts.guid : randomUUID())
  if (claimPersistedDeviceId(id, file)) return mk(id)
  // 另一个进程抢到了占位：等它写完并复用同一个 ID，绝不覆盖。
  const shared = await waitForPersistedDeviceId(file)
  if (shared) return mk(shared)
  // 落盘失败（缓存目录不可写/被占用/父路径是文件）时 writeJson 只静默返回 false。
  // 若照旧返回随机 guid 派生的 id，每个新进程都会换一个新设备 ID ——「每账号稳定虚拟设备」
  // 失效，上游看到指纹频繁跳变。退回机器级稳定种子派生：跨进程可复现，仍是虚拟号段。
  let machineSeed = ""
  try { machineSeed = readMachineGuid() } catch { machineSeed = "" }
  const stableGuid = opts.guid !== undefined ? opts.guid : `${machineSeed || homedir()}:${String(uid ?? "")}`
  return mk(deriveDeviceIdFromGuid(stableGuid))
}

export async function getDeviceIdForAccount(uid, opts = {}) {
  if (opts.mode === "machine") {
    const r = await getDeviceId(opts)
    return { ...r, virtual: false }
  }
  return getVirtualDeviceId(uid, opts)
}
