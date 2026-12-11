// scripts/coverage-map.mjs —— 真实并集覆盖率
//
// 为什么不用 `node --test --experimental-test-coverage` 的聚合表：
// node --test 默认按文件进程隔离，实测**聚合表不跨进程求并集**——
// 单跑 round13 得 chat.mjs 76.38%、单跑 throttle 得 73.62%，全量却报 55.11%。
// 拿那张表当"未覆盖"会把已被测到的分支当成盲区，追幻影。
//
// 这里直接读 NODE_V8_COVERAGE 产出的每进程原始 JSON，按字符区间求并集，
// 再落到行：一行只要有非空白字符被命中过，就算覆盖。
//
// 用法：
//   $env:NODE_V8_COVERAGE=<dir>; node --test tests/*.test.mjs; Remove-Item Env:\NODE_V8_COVERAGE
//   node scripts/coverage-map.mjs <dir> [--json]

import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const dir = process.argv[2]
if (!dir) {
  console.error("usage: node scripts/coverage-map.mjs <NODE_V8_COVERAGE dir> [--json]")
  process.exit(2)
}

/** 目标源文件：src/*.mjs + index.mjs + scripts/*.mjs（排除本脚本自身） */
const targets = new Map()
const add = (rel) => {
  const abs = join(ROOT, rel)
  let text
  try { text = readFileSync(abs, "utf8") } catch { return }
  targets.set(pathToFileURL(abs).href, { rel, text, hits: new Uint8Array(text.length) })
}
add("index.mjs")
for (const f of readdirSync(join(ROOT, "src"))) if (f.endsWith(".mjs")) add(join("src", f))
for (const f of readdirSync(join(ROOT, "scripts"))) {
  if (f.endsWith(".mjs") && f !== "coverage-map.mjs") add(join("scripts", f))
}

// 逐进程、逐函数、逐区间涂命中。V8 的区间是嵌套的：外层函数区间先涂，
// 内层块区间后涂并覆盖外层，这样「函数进过但某分支没进」才能正确落成未命中。
let entries = 0
for (const f of readdirSync(dir)) {
  if (!f.endsWith(".json")) continue
  let data
  try { data = JSON.parse(readFileSync(join(dir, f), "utf8")) } catch { continue }
  for (const script of data.result ?? []) {
    const t = targets.get(script.url)
    if (!t) continue
    entries++
    // 必须先按「本进程」算完再并进全局：直接往全局涂会让后一个进程用它没执行到的
    // count:0 区间把前一个进程的命中清零，并集就废了（实测把 95% 的文件算成 2%）。
    const local = new Uint8Array(t.text.length)
    const ranges = []
    for (const fn of script.functions ?? []) {
      for (const r of fn.ranges ?? []) ranges.push(r)
    }
    // 按起点升序、同起点按跨度降序 → 外层先涂，内层后涂覆盖：
    // 「函数进过但某分支没进」才能正确落成未命中。
    ranges.sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset)
    for (const r of ranges) {
      const v = r.count > 0 ? 1 : 0
      const end = Math.min(r.endOffset, local.length)
      for (let i = Math.max(0, r.startOffset); i < end; i++) local[i] = v
    }
    for (let i = 0; i < local.length; i++) if (local[i]) t.hits[i] = 1
  }
}
if (!entries) {
  console.error("no coverage entries matched; was NODE_V8_COVERAGE set for the test run?")
  process.exit(2)
}

/** 行号 → 该行是否有非空白字符被命中；纯空白/注释外的空行不计入分母 */
function lineStats(t) {
  const covered = []
  const uncovered = []
  let offset = 0
  const lines = t.text.split("\n")
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]
    const start = offset
    offset += line.length + 1
    const trimmed = line.trim()
    // 空行与纯注释行不算可执行行
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue
    let hit = false
    let executable = false
    for (let i = start; i < start + line.length; i++) {
      const ch = t.text[i]
      if (ch === " " || ch === "\t" || ch === "\r") continue
      executable = true
      if (t.hits[i]) { hit = true; break }
    }
    if (!executable) continue
    ;(hit ? covered : uncovered).push(n + 1)
  }
  return { covered, uncovered }
}

const rows = []
for (const t of targets.values()) {
  const { covered, uncovered } = lineStats(t)
  const total = covered.length + uncovered.length
  rows.push({
    file: t.rel.replace(/\\/g, "/"),
    lines: total,
    covered: covered.length,
    pct: total ? (covered.length / total) * 100 : 100,
    uncovered,
  })
}
rows.sort((a, b) => a.pct - b.pct)

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(rows, null, 1))
} else {
  const fmtRanges = (ns) => {
    const out = []
    let s = null
    let p = null
    for (const n of ns) {
      if (s === null) { s = p = n; continue }
      if (n === p + 1) { p = n; continue }
      out.push(s === p ? `${s}` : `${s}-${p}`)
      s = p = n
    }
    if (s !== null) out.push(s === p ? `${s}` : `${s}-${p}`)
    return out.join(" ")
  }
  let tc = 0
  let tt = 0
  console.log("file                          exec   cov    pct   uncovered")
  for (const r of rows) {
    tc += r.covered
    tt += r.lines
    console.log(
      r.file.padEnd(28) + String(r.lines).padStart(5) + String(r.covered).padStart(6) +
      r.pct.toFixed(1).padStart(7) + "   " + fmtRanges(r.uncovered),
    )
  }
  console.log("-".repeat(70))
  console.log(`TOTAL exec=${tt} covered=${tc} pct=${((tc / tt) * 100).toFixed(2)}%`)
}