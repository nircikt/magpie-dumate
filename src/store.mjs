// src/store.mjs —— 只写 ~/.cache/magpie 的原子 JSON 存储
// 临时文件 + rename（Windows 并发写 EPERM 时退避重试 6 次，失败返回 false 不抛）。

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

const BACKOFF_MS = [0, 1, 2, 4, 8, 16]

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return fallback
  }
}

export function writeJson(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
    for (const ms of BACKOFF_MS) {
      try {
        renameSync(tmp, file)
        return true
      } catch {
        if (ms === 0) continue
        const until = Date.now() + ms
        while (Date.now() < until) { /* busy wait 微秒级 */ }
      }
    }
    // rename 全部失败也要清掉 tmp，否则 ~/.cache/magpie 积累 *.tmp-<pid>-<ts> 垃圾。
    try { rmSync(tmp, { force: true }) } catch {}
    return false
  } catch {
    try { rmSync(tmp, { force: true }) } catch {}
    return false
  }
}
