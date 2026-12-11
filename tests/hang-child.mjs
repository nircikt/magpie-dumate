// 子进程驱动器：复现 acquireFileLock 在「无法删除的 stale 锁」上的同步死循环。
// 锁路径被一个目录占据：openSync wx=EEXIST → lockIsStale(readFileSync EISDIR)=true
// → unlinkSync(目录)=EPERM 被吞 → continue → 再 EEXIST …… 无 await、无 sleep、无次数上限，
// 事件循环被彻底饿死。父进程用哨兵超时判定；本进程绝不真挂。
import { mkdirSync } from "node:fs"
import { pathToFileURL } from "node:url"

const repo = process.argv[2]
const gateDir = process.argv[3]
process.env.MAGPIE_DUMATE_GATE_DIR = gateDir
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "50"
process.env.MAGPIE_DUMATE_BACKOFF_BASE_MS = "100"

const chat = await import(pathToFileURL(repo + "/src/chat.mjs").href)
const account = "hang-acct"
const { lock } = chat._gatePaths(account)
mkdirSync(lock, { recursive: true }) // 锁路径变成目录 → unlink 必 EPERM

const fetchFn = chat.createChatFetch({
  tokenManager: { getBearer: async () => "b", invalidate() {} },
  deviceId: "d", accountId: account,
  getCreds: async () => ({ cookieHeader: "c", bceAccountId: account }),
  fetchImpl: async () => new Response("{}", { status: 200 }),
})
const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] })
const r = await fetchFn("https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions", { method: "POST", body })
console.log("DONE " + r.status)