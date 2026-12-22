#!/usr/bin/env node
// scripts/verify-release.mjs — 发布七项门：一条命令证明发布是真实的。
//
//   node scripts/verify-release.mjs [--offline] <repoDir> <tag> [magpieSpec子串]
//   例: node scripts/verify-release.mjs . v0.3.31 github:nircikt/magpie-dumate#<sha>
//       node scripts/verify-release.mjs --offline . v0.3.31
//
// 七项门：
//   1. 工作树干净（git status --porcelain 为空）
//   2. HEAD == 本地 tag 指向的 commit
//   3. package.json version == tag 去掉前缀 v
//   4. GitHub Release 存在且非 draft
//   5. 远端 tag 指向的 commit == 本地 HEAD
//   6. magpie 已注册该插件且为 on，声明的 provider 已开启
//   7. 装机版本 == 发布版本（本地路径读装机 package.json；github spec 读
//      ~/.config/magpie/plugins/node_modules/<pkg>/package.json 并核对 spec sha）
//
// --offline：只跑本地仓库项 1–3（用于提交前自检 / CI，不访问 GitHub，不查 magpie）。
// 任一项失败 exit 1；参数错误 exit 2；全部通过 exit 0。
import { execFileSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

const rawArgs = process.argv.slice(2)
const offline = rawArgs.includes("--offline")
const positional = rawArgs.filter((a) => a !== "--offline")
const [repoDir, tag, specNeedle] = positional
if (!repoDir || !tag) {
  console.error("用法: node scripts/verify-release.mjs [--offline] <repoDir> <tag> [magpieSpec子串]")
  console.error("示例: node scripts/verify-release.mjs . v0.3.31 github:nircikt/magpie-dumate#<sha>")
  console.error("      node scripts/verify-release.mjs --offline . v0.3.31")
  process.exit(2)
}

const fails = []
const ok = (m) => console.log("  ok   " + m)
const bad = (m) => { fails.push(m); console.log("  FAIL " + m) }
const check = (cond, m) => (cond ? ok(m) : bad(m))
const stripAnsi = (s) => String(s ?? "").replace(/\x1b\[[0-9;]*m/g, "")
const firstLine = (e) => String(e?.stderr || e?.stdout || e?.message || e).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] ?? "unknown error"
const git = (...a) => stripAnsi(execFileSync("git", a, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })).trim()
const cleanEnv = { ...process.env, HTTPS_PROXY: "", HTTP_PROXY: "", ALL_PROXY: "", https_proxy: "", http_proxy: "", all_proxy: "" }
const sh = (cmd, args) => stripAnsi(execFileSync(cmd, args, { encoding: "utf8", env: cleanEnv, stdio: ["ignore", "pipe", "pipe"] })).trim()

console.log(`== verify-release（${offline ? "offline：仅本地仓库门 1–3" : "完整七项门"}）==`)
console.log(`repo: ${repoDir}  tag: ${tag}`)

// 门 1：工作树干净
console.log("== 1. 工作树干净 ==")
let dirty = null
try { dirty = git("status", "--porcelain") } catch (e) { bad("git status 失败：" + firstLine(e)) }
if (dirty !== null) {
  check(dirty === "", dirty === "" ? "工作树干净" : "工作树不干净（请先提交/清理）:\n" + dirty)
}

// 门 2：HEAD == tag commit
console.log("== 2. HEAD == tag commit ==")
let head = ""
let tagSha = ""
try { head = git("rev-parse", "HEAD") } catch (e) { bad("git rev-parse HEAD 失败：" + firstLine(e)) }
try { tagSha = git("rev-list", "-n1", tag) } catch (e) { bad(`本地找不到 tag ${tag}：` + firstLine(e)) }
if (head && tagSha) check(head === tagSha, `HEAD ${head.slice(0, 12)} == ${tag} ${tagSha.slice(0, 12)}`)

// 门 3：package version == tag 版本
console.log("== 3. package version == tag 版本 ==")
const want = tag.replace(/^v/, "")
let pkg = null
try { pkg = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8")) } catch (e) { bad("读取 package.json 失败：" + firstLine(e)) }
if (pkg) check(pkg.version === want, `package.json version ${pkg.version} == ${want}`)

if (offline) {
  console.log("\n（offline：跳过门 4 Release、门 5 远端 tag、门 6 magpie 注册、门 7 装机版本）")
  console.log(`\nRESULT: ${fails.length} fail`)
  process.exit(fails.length ? 1 : 0)
}

// 门 4/5：GitHub Release 与远端 tag
console.log("== 4/5. GitHub Release 与远端 tag ==")
let remote = ""
try { remote = git("config", "--get", "remote.origin.url") } catch (e) { bad("缺少 remote.origin.url：" + firstLine(e)) }
const slug = (remote.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i) || [])[1] || ""
if (remote && !slug) bad("无法从 remote.origin.url 解析 GitHub slug：" + remote)
if (slug) {
  let rel = null
  try {
    // gh CLI 2.105 起 `release view --json` 不接受 isPublished（仅 release list 有）；
    // 用 isDraft=false + publishedAt 非空判定正式发布，兼容新旧 gh。
    rel = JSON.parse(sh("gh", ["release", "view", tag, "--repo", slug, "--json", "tagName,isDraft,publishedAt,url"]))
  } catch (e) {
    bad(`GitHub Release ${tag} 查询失败（gh release view）：` + firstLine(e))
  }
  if (rel) {
    check(rel.isDraft === false, `Release 已发布且非 draft：${rel.url ?? tag}`)
    if (!rel.publishedAt) bad("Release publishedAt 为空（仍未正式发布）")
  }
  try {
    const ref = JSON.parse(sh("gh", ["api", `repos/${slug}/git/ref/tags/${tag}`]))
    let remoteSha = ref.object.sha
    if (ref.object.type === "tag") {
      remoteSha = JSON.parse(sh("gh", ["api", `repos/${slug}/git/tags/${remoteSha}`])).object.sha
    }
    check(remoteSha === head, `远端 tag commit ${String(remoteSha).slice(0, 12)} == 本地 HEAD ${head.slice(0, 12)}`)
  } catch (e) {
    bad("远端 tag 查询失败（gh api）：" + firstLine(e))
  }
}

// 门 6/7：magpie 注册/开启与装机版本
console.log("== 6/7. magpie 注册/开启与装机版本 ==")
let spec = ""
try {
  const list = sh("magpie", ["plugin", "list"])
  const lines = list.split(/\r?\n/)
  const needle = specNeedle || pkg?.name || "magpie-dumate"
  const idx = lines.findIndex((l) => l.includes(needle) && !l.includes("keepalive"))
  if (idx < 0) {
    bad(`magpie 未注册该插件（查找子串：${needle}）`)
  } else {
    const line = lines[idx]
    check(/\bon\b/.test(line), "插件已注册且为 on：" + line.trim())
    const parsed = line.trim().match(/^(.*?)(?:\s+\(([^)]*)\))?\s+(on|off)\s*$/)
    spec = parsed ? parsed[1].trim() : line.trim()
    const shown = parsed && parsed[2] ? (parsed[2].match(/(\d+\.\d+\.\d+)/) || [])[1] : undefined
    if (shown) check(shown === want, `magpie 显示版本 ${shown} == ${want}`)
    else bad("无法从 magpie plugin list 行解析已注册版本：" + line.trim())
    const pid = pkg?.name?.replace(/^magpie-/, "") || "dumate"
    try {
      const provLines = sh("magpie", ["providers"]).split(/\r?\n/)
      const pl = provLines.find((l) => new RegExp(`(^|\\s)${pid}(\\s|$)`).test(l))
      if (!pl) bad(`magpie providers 未列出 provider ${pid}`)
      else check(!/switched off|\bdisabled\b|\boff\b/i.test(pl), `provider ${pid} 已开启`)
    } catch (e) {
      bad("magpie providers 查询失败：" + firstLine(e))
    }
  }
} catch (e) {
  bad("magpie plugin list 查询失败：" + firstLine(e))
}

if (spec) {
  if (/^([A-Za-z]:[\\/]|\\\\|\/)/.test(spec)) {
    try {
      const installed = JSON.parse(readFileSync(join(spec, "package.json"), "utf8"))
      check(installed.version === want, `本地路径装机 package.json ${installed.version} == ${want}`)
      try {
        const ih = execFileSync("git", ["rev-parse", "HEAD"], { cwd: spec, encoding: "utf8" }).trim()
        check(ih === head, "本地路径装机工作树 HEAD == 发布 commit")
      } catch {
        bad("本地路径装机目录不是 git 检出，无法核对 commit")
      }
    } catch (e) {
      bad("读取装机目录 package.json 失败：" + firstLine(e))
    }
  } else {
    const sha = (spec.match(/#([0-9a-f]{7,40})/i) || [])[1]
    if (sha) check(head.startsWith(sha.toLowerCase()), `注册 spec 的 sha ${sha} 匹配 HEAD ${head.slice(0, 12)}`)
    else bad("注册 spec 不含 commit sha：" + spec)
    const installedPj = join(homedir(), ".config", "magpie", "plugins", "node_modules", pkg?.name || "magpie-dumate", "package.json")
    if (!existsSync(installedPj)) {
      bad("装机 package.json 不存在：" + installedPj)
    } else {
      try {
        const installed = JSON.parse(readFileSync(installedPj, "utf8"))
        check(installed.version === want, `装机版本 ${installed.version} == 发布版本 ${want}`)
      } catch (e) {
        bad("解析装机 package.json 失败：" + firstLine(e))
      }
    }
  }
} else if (!fails.length) {
  bad("未解析到已注册 spec，无法核对装机版本")
}

console.log(`\nRESULT: ${fails.length} fail`)
process.exit(fails.length ? 1 : 0)
