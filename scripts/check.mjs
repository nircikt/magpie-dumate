#!/usr/bin/env node
// scripts/check.mjs — 发布前静态自检 + 语法检查 + 全量测试
// 用法: node scripts/check.mjs [--no-tests]
// 退出码 0 = 全部通过；1 = 有失败项。
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs"
import { join, dirname, relative, extname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { spawnSync } from "node:child_process"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const args = new Set(process.argv.slice(2))
const ok = []
const problems = []
const check = (cond, label) => { if (cond) ok.push(label); else problems.push(label); return !!cond }
const rel = (p) => relative(root, p).replace(/\\/g, "/")

// ---------- 1. package.json 元信息 ----------
let pkg
try {
  pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
} catch (e) {
  console.error("package.json 解析失败:", e?.message ?? e)
  process.exit(1)
}
check(pkg.name === "magpie-dumate", "package.json name=magpie-dumate")
check(/^\d+\.\d+\.\d+$/.test(pkg.version ?? ""), `package.json version 为 semver（当前 ${pkg.version}）`)
check(pkg.type === "module", "package.json type=module")
check(pkg.main === "./index.mjs" && pkg.exports === "./index.mjs", "main/exports 指向 ./index.mjs")
check(typeof pkg.magpie?.name === "string" && pkg.magpie.name.length > 0, `magpie.name 存在（${pkg.magpie?.name}）`)
check(typeof pkg.magpie?.icon === "string" && pkg.magpie.icon.startsWith("data:image/png;base64,"), "magpie.icon 为 PNG data URI")
check(pkg.repository === "github:nircikt/magpie-dumate", "repository=github:nircikt/magpie-dumate")
check(pkg.bugs?.url === "https://github.com/nircikt/magpie-dumate/issues", "bugs.url 指向仓库 issues")
check(pkg.homepage === "https://github.com/nircikt/magpie-dumate#readme", "homepage 指向仓库 README")
const scripts = pkg.scripts ?? {}
check(String(scripts.test ?? "").includes("node --test") && String(scripts.test ?? "").includes("tests/**/*.test.mjs"), "scripts.test 覆盖 tests/**/*.test.mjs")
check(String(scripts.check ?? "").includes("tests/**/*.test.mjs"), "scripts.check 覆盖 tests/**/*.test.mjs")
check(scripts["verify-release"] === "node scripts/verify-release.mjs", "scripts.verify-release 指向 node scripts/verify-release.mjs")

// magpie.name / icon 与源码真值一致
let context = null
try {
  context = await import(pathToFileURL(join(root, "src/context.mjs")).href)
} catch (e) {
  problems.push(`无法加载 src/context.mjs：${e?.message ?? e}`)
}
if (context) {
  check(pkg.magpie?.name === context.PROVIDER_NAME, `magpie.name 与源码 PROVIDER_NAME 一致（${context.PROVIDER_NAME}）`)
  check(context.PROVIDER === "dumate", "源码 PROVIDER=dumate")
  check(pkg.magpie?.icon === context.ICON, "package.json magpie.icon 与源码 ICON 一致")
}

// ---------- 2. files 白名单完整 ----------
const files = Array.isArray(pkg.files) ? pkg.files : []
const requiredFiles = ["index.mjs", "src", "vendor", "scripts", "README.md", "DETAILS.md", "LICENSE", "NOTICE.md"]
for (const f of requiredFiles) {
  check(files.includes(f), `files 白名单含 ${f}`)
  check(existsSync(join(root, f)), `files 条目存在：${f}`)
}
for (const bad of ["fakebin", "pf86", "empty", "home", "tests", "node_modules"]) check(!files.includes(bad), `files 白名单不含 ${bad}`)
check(typeof pkg.bin?.["magpie-plugin"] === "string" && existsSync(join(root, pkg.bin["magpie-plugin"])), "bin.magpie-plugin 指向存在的 scripts/cli.mjs")
const gi = existsSync(join(root, ".gitignore")) ? readFileSync(join(root, ".gitignore"), "utf8") : ""
for (const pat of ["fakebin/", "pf86/", "empty/", "home/", "*.tmp-*", "dumate-login-*"]) {
  check(gi.split(/\r?\n/).some((l) => l.trim() === pat), `.gitignore 含 ${pat}`)
}

// ---------- 3. 文本扫描：UTF-8/U+FFFD/控制字符 + 本机绝对路径/真 token ----------
const SKIP_DIRS = new Set([".git", "node_modules", "vendor", "dist", "coverage"])
const TEXT_EXT = new Set([".mjs", ".js", ".cjs", ".md", ".json", ".yml", ".yaml", ".txt"])
const textFiles = []
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) { if (!SKIP_DIRS.has(name)) walk(p); continue }
    if (!st.isFile()) continue
    if (TEXT_EXT.has(extname(name).toLowerCase()) || name === ".gitignore") textFiles.push(p)
  }
}
walk(root)
check(textFiles.length > 0, `扫描文本文件 ${textFiles.length} 个（源码/注释/测试/文档/脚本/工作流）`)
const forbidden = [
  [/D:\\DSH\b/i, "本机绝对路径 D:\\DSH"],
  [/C:\\Users\\/i, "本机绝对路径 C:\\Users"],
  [/\/Users\/[A-Za-z0-9._-]+\//, "本机绝对路径 /Users/<name>/"],
  [/[\\/]_audit-dumate-\d+[\\/]/, "审计会话临时目录"],
  [/\bsk-[A-Za-z0-9_-]{20,}/, "疑似真 API key（sk-）"],
  [/\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/, "疑似 JWT"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, "疑似 GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}/, "疑似 GitHub PAT"],
  [/\bAKIA[0-9A-Z]{16}\b/, "疑似 AWS Access Key"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "私钥 PEM"],
  [/\bBDUSS=[A-Za-z0-9+/=_-]{64,}/, "疑似真实 BDUSS"],
  [/\bbce-sessionid=[A-Za-z0-9+/=_-]{64,}/, "疑似真实 bce-sessionid"],
]
const replacement = String.fromCodePoint(0xFFFD)
const ctrlRe = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/
let encodingBad = 0
let secretBad = 0
for (const file of textFiles) {
  const relPath = rel(file)
  let text
  try { text = readFileSync(file, "utf8") } catch (e) { problems.push(`${relPath} 读取失败：${e?.message ?? e}`); continue }
  if (text.includes(replacement)) { encodingBad++; problems.push(`${relPath} 含 U+FFFD（编码损坏）`) }
  const ctrl = text.match(ctrlRe)
  if (ctrl) { encodingBad++; problems.push(`${relPath} 含控制字符 U+${ctrl[0].codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`) }
  for (const [re, label] of forbidden) {
    if (re.test(text)) { secretBad++; problems.push(`${relPath} 命中 ${label}`) }
  }
}
check(encodingBad === 0, `UTF-8/U+FFFD/控制字符扫描：${textFiles.length} 个文件无损坏`)
check(secretBad === 0, `本机绝对路径/真 token 扫描：${textFiles.length} 个文件无命中`)

// ---------- 4. 文档关键真值（以当前源码为准） ----------
const details = existsSync(join(root, "DETAILS.md")) ? readFileSync(join(root, "DETAILS.md"), "utf8") : ""
const readme = existsSync(join(root, "README.md")) ? readFileSync(join(root, "README.md"), "utf8") : ""
const envNames = new Set()
const srcFiles = readdirSync(join(root, "src")).filter((n) => n.endsWith(".mjs")).map((n) => join(root, "src", n))
for (const file of [join(root, "index.mjs"), ...srcFiles]) {
  const t = readFileSync(file, "utf8")
  for (const m of t.matchAll(/MAGPIE_DUMATE_[A-Z0-9_]+/g)) envNames.add(m[0])
}
for (const name of [...envNames].sort()) check(details.includes(name), `DETAILS.md 环境变量表覆盖 ${name}`)
for (const stale of ["所有网络请求只发往百度官方域名", "默认只列 11 个主力", "模型自动回退", "gpt-6-"]) {
  check(!details.includes(stale), `DETAILS.md 不含过时表述「${stale}」`)
}
check(details.includes("github:nircikt/magpie-dumate"), "DETAILS.md 安装命令使用 github:nircikt/magpie-dumate")
check(details.includes("allow_remote_images"), "DETAILS.md 说明 allow_remote_images 开关")
check(details.includes("默认拒绝"), "DETAILS.md 声明远程图片默认拒绝")
check(details.includes(pkg.version), `DETAILS.md 首部同步 ${pkg.version}`)
let mainIds = null
try {
  mainIds = (await import(pathToFileURL(join(root, "src/models.mjs")).href)).MAIN_CHAT_MODEL_IDS
} catch (e) {
  problems.push(`无法加载 src/models.mjs：${e?.message ?? e}`)
}
if (mainIds) {
  check(Array.isArray(mainIds) && mainIds.length === 14, `源码 MAIN_CHAT_MODEL_IDS 为 14 个（实际 ${mainIds?.length}）`)
  check(details.includes(`${mainIds.length} 个主力`), `DETAILS.md 主力模型数量与源码一致（${mainIds.length}）`)
  for (const id of mainIds) check(details.includes(id), `DETAILS.md 列出主力模型 ${id}`)
}
check(readme.includes("github:nircikt/magpie-dumate"), "README.md 安装命令使用 github:nircikt/magpie-dumate")
check(readme.includes(pkg.version), `README.md 同步版本 ${pkg.version}`)
check(readme.includes("allow_remote_images") && /rejected by default|默认拒绝/i.test(readme), "README.md 声明远程图片默认拒绝与开关")
check(details.includes("10 秒") || details.includes("10s") || details.includes("10000"), "DETAILS.md 基础间隔按源码 10s 表述")

// ---------- 5. package version ↔ tag 离线一致性 ----------
const gitOut = (a) => spawnSync("git", a, { cwd: root, encoding: "utf8" })
const tagName = `v${pkg.version}`
const tagsRes = gitOut(["tag", "--list", tagName])
if (tagsRes.status === 0) {
  check(tagsRes.stdout.trim().split(/\r?\n/).includes(tagName), `本地存在与 package version 一致的 tag：${tagName}`)
  const atHead = gitOut(["tag", "--points-at", "HEAD"]).stdout.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^v\d/.test(s))
  if (atHead.length) {
    check(atHead.every((t) => t === tagName), `HEAD 上的版本 tag 与 package version 一致（${atHead.join(",")}）`)
  } else {
    ok.push(`HEAD 暂无版本 tag（提交后需打 ${tagName}；HEAD==tag 由 verify-release 严格校验）`)
  }
} else {
  ok.push("git tag 不可用（非 git 检出），跳过版本↔tag 离线检查")
}
const tracked = gitOut(["ls-files", "--", "fakebin", "pf86"])
if (tracked.status === 0) check(tracked.stdout.trim() === "", "git 索引不含 fakebin/ 与 pf86/ 测试夹具")

// ---------- 6. node --check：全 src + index + cli + 自检脚本 ----------
const syntaxFiles = [join(root, "index.mjs"), join(root, "scripts/cli.mjs"), ...srcFiles]
for (const extra of ["scripts/check.mjs", "scripts/verify-release.mjs", "scripts/e2e-live.mjs"]) {
  if (existsSync(join(root, extra))) syntaxFiles.push(join(root, extra))
}
let syntaxBad = 0
for (const file of syntaxFiles) {
  const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" })
  if (r.status !== 0) {
    syntaxBad++
    problems.push(`node --check 失败：${rel(file)}：${(r.stderr || r.stdout || "").split(/\r?\n/).slice(0, 3).join(" ")}`)
  }
}
check(syntaxBad === 0, `node --check 通过：src ${srcFiles.length} 个 + index.mjs + scripts/cli.mjs + 自检脚本（共 ${syntaxFiles.length} 个）`)

// ---------- 7. 执行 node --test ----------
if (!args.has("--no-tests")) {
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "tests/**/*.test.mjs"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: 15 * 60 * 1000,
  })
  const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`
  const num = (k) => Number((out.match(new RegExp(`^# ${k} (\\d+)`, "m")) || [])[1] ?? NaN)
  const tests = num("tests")
  const pass = num("pass")
  const fail = num("fail")
  if (r.status === 0 && fail === 0 && tests > 0) {
    ok.push(`node --test：${pass}/${tests} pass`)
  } else {
    problems.push(`node --test 失败：status=${r.status} tests=${Number.isFinite(tests) ? tests : "?"} pass=${Number.isFinite(pass) ? pass : "?"} fail=${Number.isFinite(fail) ? fail : "?"}${r.error ? ` error=${r.error.message}` : ""}`)
    const lines = out.split(/\r?\n/)
    const failLines = lines.filter((l) => /^not ok |^\s+not ok |^\s+error: |^\s+code: |^\s+expected: |^\s+actual: /.test(l)).slice(0, 40)
    if (failLines.length) console.log("---- 失败摘要 ----\n" + failLines.join("\n") + "\n----")
  }
} else {
  ok.push("--no-tests：已跳过 node --test")
}

// ---------- 报告 ----------
console.log("PASS:")
for (const x of ok) console.log("  ✓", x)
if (problems.length) {
  console.log("\nFAIL:")
  for (const x of problems) console.log("  ✗", x)
  console.log(`\n结果：${ok.length} 项通过，${problems.length} 项失败`)
  process.exit(1)
}
console.log(`\n全部 ${ok.length} 项通过。`)
