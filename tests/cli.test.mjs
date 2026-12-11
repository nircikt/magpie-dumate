// tests/cli.test.mjs —— 0.3.11 全面自检回归（C2：CLI 退出码）
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const CLI = fileURLToPath(new URL("../scripts/cli.mjs", import.meta.url))
const home = mkdtempSync(join(tmpdir(), "dum-cli-"))

function run(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, MAGPIE_HOME: home },
    encoding: "utf8",
  })
}

test("C2 未知命令退出码 2（非 0）", () => {
  const r = run(["dumate", "bogus-command"])
  assert.equal(r.status, 2)
})

test("C2 status 正常退出码 0", () => {
  const r = run(["dumate", "status"])
  assert.equal(r.status, 0)
})

test("C2 restore 无凭据副本退出码 1（非 0）", () => {
  // 空 MAGPIE_HOME 不影响 listAuthBackups（读 ~/.cache/magpie）；若本机恰有副本则跳过断言。
  const r = run(["dumate", "restore"])
  if (/没有可恢复的凭据副本/.test(r.stdout)) assert.equal(r.status, 1)
  else assert.ok(r.status === 0 || r.status === 1)
})

// 清理必须挂 after()：模块顶层的 rmSync 会在测试真正运行前执行，
// CLI 随后重建 MAGPIE_HOME → dum-cli-* 目录泄漏在 %TEMP%。
after(() => rmSync(home, { recursive: true, force: true }))