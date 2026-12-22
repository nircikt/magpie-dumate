// index.mjs —— 百度搭子 DuMate 的 magpie 供应商插件（装配层）
//
// 九项：
//   ① config(cfg)                      provider.dumate + 静态兜底模型
//   ② auth.methods[].authorize()       桌面导入 / 浏览器 CDP / 手动粘贴 Cookie
//   ③ auth.refresh(auth)               仅 desktop 源重读（合并语义）
//   ④ auth.loader(getAuth)             baseURL/apiKey/fetch
//   ⑤ auth.usage(getAuth)              积分额度
//   ⑥ auth.checkin(getAuth)            每日签到
//   ⑦ provider.models(provider,{auth}) live /models + 快照三态
//   ⑧ "chat.headers"(input, output)    会话头
//   ⑨ 数据字段                          accountId/uid、icon、options
//
// 登录修复要点（2026-12-06 实测事故）：
//   · 登录成功对象用顶层字段（type/access/refresh/expires/accountId/uid），metadata 精简，
//     对齐本机已验证可保存的插件形状（loomy/zcode）。
//   · 登录成功时同步写一份凭据副本到 ~/.cache/magpie（src/auth-store.mjs），
//     宿主重启/回写丢失凭据后可 `magpie-plugin dumate restore` 一键恢复。
//   · credsOf 三级回退（access 的 cookie: 前缀 → metadata.cookieHeader → cookies 重组）。

import { createHash } from "node:crypto"
import {
  PROVIDER,
  PROVIDER_NAME,
  GATEWAY_BASE,
  CONSOLE_BASE,
  LOGIN_URL,
  ICON,
  MODELS,
  staticModels,
  DESKTOP_SESSION_TTL_MS,
  BROWSER_SESSION_TTL_MS,
  negotiateClientVersion,
} from "./src/context.mjs"
import { buildCookieHeader, cookieFingerprint, extractCsrfToken, hasRequiredCookies, parseCookieHeader, pickEssentialCookies } from "./src/cookie.mjs"
import {
  desktopUserDataDir,
  hasDesktopLogin,
  readDesktopProfiles,
  matchProfile,
  browserCookieLogin,
} from "./src/desktop.mjs"
import { getDeviceIdForAccount } from "./src/device.mjs"
import { createConsoleApi, fetchUserInfo } from "./src/console-api.mjs"
import { createTokenManager } from "./src/token.mjs"
import { loadModels, snapshotModels, filterMainModels } from "./src/models.mjs"
import { createChatFetch } from "./src/chat.mjs"
import { credsOf as credsOfRaw, metadataOf } from "./src/credential.mjs"
import { saveAuthBackup } from "./src/auth-store.mjs"
import { createUsage } from "./src/usage.mjs"
import { createCheckin } from "./src/checkin.mjs"
import { CODES, errorResponse } from "./src/http.mjs"

const CONSOLE_HOST = new URL(CONSOLE_BASE).hostname

/** 登录成功对象：顶层字段 + 精简 metadata。 */
function successOf({ cookieHeader, cookies, uid, displayName, profileId, source, csrftoken }) {
  const expires = source === "desktop"
    ? Date.now() + DESKTOP_SESSION_TTL_MS
    : Date.now() + BROWSER_SESSION_TTL_MS
  return {
    access: `cookie:${cookieHeader}`,
    refresh: "",
    expires,
    accountId: displayName || "",
    uid,
    metadata: {
      kind: "cookie",
      cookieHeader,
      cookies: pickEssentialCookies(cookies),
      bceAccountId: uid,
      displayName: displayName || "",
      profileId: profileId || "",
      source,
      csrftoken: csrftoken || "",
    },
    type: "success", // 最后写：防任何后续展开覆盖（契约 B2）
  }
}

export const DumateAuthPlugin = async (ctx = {}, options) => {
  const option = (key) => ctx?.magpie?.option?.(PROVIDER, key) === true
  // 宿主 optionValue 恒返回布尔（用户值或声明默认）；这里仍容错取原始值，显式关才 false。
  const optionRaw = (key) => {
    try { return ctx?.magpie?.option?.(PROVIDER, key) } catch { return undefined }
  }
  // 宿主注入 fetch 携带代理/路由处理；每请求现读，勿模块级快照（契约铁律 #3）。
  const injectedFetch = (...args) => {
    const f = options?.fetch
    return (typeof f === "function" ? f : fetch)(...args)
  }
  // 模型客户端版本协商：宿主注入 fetch 时在插件启动阶段跑一次；结果按短 TTL
  // 缓存在内存与 ~/.cache/magpie/dumate-client-version.json，后续启动直接命中缓存。
  // 失败完全 best-effort，不阻断插件加载。
  if (typeof options?.fetch === "function" && ctx?.magpie && typeof ctx.magpie.option === "function") {
    try { await negotiateClientVersion(injectedFetch) } catch {}
  }
  const deviceMode = () => {
    let v
    try { v = ctx?.magpie?.option?.(PROVIDER, "device_mode") } catch { v = undefined }
    if (v === "machine" || v === true) return "machine"
    return "virtual"
  }

  // 设备 ID：默认每账号独立虚拟设备
  let device = null
  try {
    device = await getDeviceIdForAccount("", { mode: deviceMode() })
  } catch {}
  const deviceId = device?.id ?? ""

  const deviceCache = new Map()
  const deviceIdFor = async (creds) => {
    const uid = String(creds?.uid || creds?.bceAccountId || "")
    if (typeof ctx?.dumate?.deviceIdFor === "function") {
      try { return String((await ctx.dumate.deviceIdFor(creds)) || "") } catch { return "" }
    }
    const mode = deviceMode()
    const key = `${mode}\n${uid}`
    let p = deviceCache.get(key)
    if (!p) {
      p = getDeviceIdForAccount(uid, { mode }).then((r) => r?.id || "")
      deviceCache.set(key, p)
    }
    try {
      return (await p) || deviceId
    } catch {
      deviceCache.delete(key)
      return deviceId
    }
  }

  // P0-7：2xx Set-Cookie 轮换表（旧 Cookie 指纹 → 新 header/csrf）。
  // 宿主 auth 记录可能跨进程滞后，同进程内所有请求先查此表，并同步自持备份。
  const rotatedHeaders = new Map()
  const credsOf = (auth) => {
    const c = credsOfRaw(auth)
    const rot = rotatedHeaders.get(cookieFingerprint(c?.cookieHeader))
    if (rot && rot.cookieHeader) {
      return { ...c, cookieHeader: rot.cookieHeader, csrftoken: rot.csrftoken || c.csrftoken }
    }
    return c
  }
  const onCookieRotate = (creds, { cookieHeader: before, nextHeader, csrftoken }) => {
    if (!nextHeader || nextHeader === before) return
    rotatedHeaders.set(cookieFingerprint(before), { cookieHeader: nextHeader, csrftoken, at: Date.now() })
    const uid = String(creds?.uid || creds?.bceAccountId || "")
    const ok = saveAuthBackup({
      uid,
      cookieHeader: nextHeader,
      csrftoken,
      bceAccountId: uid,
      source: metadataOf(creds?.auth)?.source || "",
      expires: Date.now() + BROWSER_SESSION_TTL_MS,
    })
    if (!ok) console.warn("[dumate] Cookie 轮换后自持备份写入失败")
  }

  const tokenManager = createTokenManager({ deviceId, deviceIdFor, fetchImpl: injectedFetch, onCookieRotate })

  const consoleApiFor = (creds) =>
    createConsoleApi({
      cookieHeader: creds?.cookieHeader ?? "",
      csrftoken: creds?.csrftoken ?? "",
      deviceId,
      deviceIdFor: () => deviceIdFor(creds),
      fetchImpl: injectedFetch,
      onCookieRotate: (rot) => onCookieRotate(creds, rot),
    })

  // 任务提问只用一个「当前账号实际可访问」的免费/低成本模型：
  // 旧版硬编码 deepseek-v41-flash，上游收回该模型权限后任务板会整批 403
  // （model_access_denied）。这里用 live 目录做白名单选择，仍不做失败换模型重发。
  const liveModelsByAccount = new Map()
  const TASK_MODEL_PREFERENCE = [
    // 2026-12-23 真机实测：任务提问只需「行为发生」，优先选首包/完成最快的可访问模型。
    "qwen3.5-35b-a3b", "qwen3.5-397b-a17b", "glm-5", "qwen38-flash",
    "deepseek-v41-flash", "glm-53-flash", "glm-53", "kimi-k3", "kimi-k31",
  ]
  const accountKeyOf = (creds) => String(creds?.uid || creds?.bceAccountId || "")
  const chooseFreeTaskModel = (creds) => {
    const key = accountKeyOf(creds)
    const ids = liveModelsByAccount.get(key) || liveModelsByAccount.get("*") || []
    for (const pref of TASK_MODEL_PREFERENCE) if (ids.includes(pref)) return pref
    return ids[0] || ""
  }

  const deps = { consoleApiFor, credsOf, deviceId, deviceIdFor, option, tokenManager, fetchImpl: injectedFetch, getFreeTaskModel: chooseFreeTaskModel }
  const usageFn = createUsage(deps)
  const checkinFn = createCheckin(deps)

  const outputLimits = new Map() // accountKey -> Map<model, outputLimit>

  // ── 登录收尾：先打 user/info 校验（redirect manual + Set-Cookie 合并重试）──
  async function finishLogin({ cookies, source, profileId = "", bceAccountId = "", displayName = "" }) {
    if (!hasRequiredCookies(cookies)) {
      return { type: "failed", error: "缺少 bce-sessionid / bce-long-term-sessionid 会话 Cookie" }
    }
    let cookieHeader = buildCookieHeader(cookies, CONSOLE_HOST)
    const csrftoken = extractCsrfToken(cookies, CONSOLE_HOST)
    const loginDevice = (await deviceIdFor({ uid: bceAccountId })) || deviceId
    let info
    try {
      info = await fetchUserInfo({ cookieHeader, csrftoken, deviceId: loginDevice, fetchImpl: injectedFetch })
    } catch (e) {
      return { type: "failed", error: `登录校验失败：${e?.message ?? e}` }
    }
    cookieHeader = info.cookieHeader
    const uid = String(info.result?.bceAccountId ?? bceAccountId ?? "")
    if (!uid) return { type: "failed", error: "user/info 未返回 bceAccountId，无法确定账号身份" }
    const name = String(info.result?.displayName ?? displayName ?? "")
    const success = successOf({
      cookieHeader,
      cookies: pickEssentialCookies(parseCookieHeader(cookieHeader)), // P1-3：必须写轮换后的 cookies
      uid,
      displayName: name,
      profileId,
      source,
      csrftoken: info.csrftoken || csrftoken || uid,
    })
    // 凭据自持备份（修复「登录了读取不到登录状态」；失败不阻塞登录）
    try {
      const ok = saveAuthBackup({
        uid,
        cookieHeader,
        csrftoken: success.metadata.csrftoken,
        bceAccountId: uid,
        displayName: name,
        source,
        profileId,
        expires: success.expires,
      })
      success.metadata.backupOk = ok === true
      if (ok !== true) console.warn("[dumate] 凭据备份写入失败（不影响登录）")
    } catch (e) {
      success.metadata.backupOk = false
      console.warn("[dumate] 凭据备份写入失败（不影响登录）:", e?.message ?? e)
    }
    return success
  }

  // refresh 轮换 Cookie 后同步自持备份：备份是同一凭据的副本，不跟着更新的话，
  // 宿主凭据丢失后 restore 会写回已失效的旧 Cookie，自愈流程反而修不好。
  function syncBackup(fields) {
    try {
      const ok = saveAuthBackup(fields)
      if (ok !== true) console.warn("[dumate] 凭据备份同步失败（不影响续期）: writeJson 返回 false")
    } catch (e) {
      console.warn("[dumate] 凭据备份同步失败（不影响续期）:", e?.message ?? e)
    }
  }

  return {
    // ① 声明 provider + 静态兜底表
    config(cfg) {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER] ?? {}
      cfg.provider[PROVIDER] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: GATEWAY_BASE,
        ...was,
        // P2-11：宿主缓存里的 models 可能是字符串/数组，非纯对象绝不展开成垃圾键。
        models: {
          ...snapshotModels(),
          ...(was.models && typeof was.models === "object" && !Array.isArray(was.models) ? was.models : {}),
        },
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,
      refreshLead: 5 * 60_000,

      options: [
        {
          key: "auto_tasks",
          label: "自动任务",
          description: "签到后顺手完成成长计划任务（零成本任务直接上报；提问类任务会用 deepseek-v41-flash 代答，每次成本约 1-2 积分，奖励高于成本）。",
          default: true,
        },
        {
          key: "auto_draw",
          label: "自动抽奖",
          description: "每日签到后顺手抽掉当天的免费抽奖次数（中奖自动入账；实物/月卡只提示需在客户端领取）。",
          default: true,
        },
        {
          key: "device_mode",
          label: "与本机同设备",
          description: "关闭（默认）：每账号独立虚拟设备指纹（推荐）；开启：与本机官方客户端同设备。",
          default: false,
        },
        {
          key: "show_all_models",
          label: "显示全部模型",
          description: "开启后列出自动路由/文心等全部上游模型；默认只列主力聊天模型。",
          default: false,
        },
        {
          key: "body_dedupe",
          label: "请求体无损去重",
          description: "（默认开）对聊天请求做无损瘦身：只折叠逐字节相同的重复消息（相邻重复、重复 system、整段历史重复粘贴），删的是纯重复、不丢任何信息。DuMate 按 token 计费，重复部分不再重复扣费。",
          default: true,
        },
        {
          key: "allow_remote_images",
          label: "允许远程图片",
          description: "（默认关）仅允许 https 公网图片经本机下载内联；关闭时远程图片不被下载，防止消息内 URL 触发本机 SSRF。",
          default: false,
        },
      ],

      // ② 三种登录方式
      methods: [
        {
          type: "oauth",
          label: "从 DuMate 桌面客户端导入",
          get prompts() {
            const profiles = readDesktopProfiles()
            if (profiles.length <= 1) return []
            return [
              {
                type: "select",
                key: "profileId",
                message: "选择要导入的账号",
                options: profiles.map((p) => ({
                  label: p.displayName || p.bceAccountId || p.profileId,
                  value: p.profileId,
                })),
              },
            ]
          },
          async ask(inputs = {}) {
            if (!Object.hasOwn(inputs, "profileId")) {
              const profiles = readDesktopProfiles()
              if (profiles.length > 1) {
                return {
                  type: "select",
                  key: "profileId",
                  message: "选择要导入的账号",
                  options: profiles.map((p) => ({
                    label: p.displayName || p.bceAccountId || p.profileId,
                    value: p.profileId,
                  })),
                }
              }
            }
            return null
          },
          async authorize(inputs) {
            return {
              url: "https://console.bce.baidu.com/",
              instructions: "将只读导入本机 DuMate 客户端的登录态（不写客户端目录）。",
              method: "auto",
              opened: true,
              async callback() {
                if (!hasDesktopLogin()) {
                  return { type: "failed", error: "未找到 DuMate 桌面客户端登录态（auth.json / .cookie-key）" }
                }
                const profiles = readDesktopProfiles()
                if (!profiles.length) return { type: "failed", error: "桌面客户端登录态解密失败或为空" }
                const chosen = inputs?.profileId
                  ? profiles.find((p) => p.profileId === inputs.profileId)
                  : profiles.find((p) => p.active) ?? profiles[0]
                if (!chosen) return { type: "failed", error: "所选账号不存在" }
                return finishLogin({
                  cookies: chosen.cookies,
                  source: "desktop",
                  profileId: chosen.profileId,
                  bceAccountId: chosen.bceAccountId,
                  displayName: chosen.displayName,
                })
              },
            }
          },
        },
        {
          type: "oauth",
          label: "浏览器登录/注册（自动抓 Cookie）",
          async authorize() {
            return {
              url: LOGIN_URL,
              instructions:
                "会打开你系统默认浏览器的一个隔离临时配置窗口（不碰日常浏览器数据）；" +
                "在其中登录百度账号（无账号可先注册，需手机验证码）；登录成功后会跳到 DuMate 网页。" +
                "窗口在账号导入成功之后才自动关闭——导入失败时窗口保留，顶部会写明原因。",
              method: "auto",
              opened: true,
              async callback(_code, { signal } = {}) {
                try {
                  const { result } = await browserCookieLogin({
                    url: LOGIN_URL,
                    signal,
                    onCapture: async ({ cookies }) => {
                      const r = await finishLogin({ cookies, source: "browser" })
                      if (r?.type === "success") return { done: true, result: r }
                      return { done: false, error: String(r?.error ?? "账号导入失败") }
                    },
                  })
                  return result
                } catch (e) {
                  return { type: "failed", error: String(e?.message ?? e) }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "手动粘贴 Cookie",
          prompts: [
            {
              type: "text",
              key: "cookie",
              message: "Cookie 请求头",
              placeholder: "BAIDUID=…; bce-sessionid=…（console.bce.baidu.com 的完整 Cookie）",
            },
          ],
          async authorize(inputs) {
            return {
              // url 置空：宿主不再打开/打印登录页，直接走 prompts + callback 粘贴流程
              url: "",
              instructions: "在浏览器登录 console.bce.baidu.com 后，从开发者工具复制完整 Cookie 请求头粘贴。",
              method: "auto",
              opened: true,
              async callback(code) {
                const cookies = parseCookieHeader(code ?? inputs?.cookie ?? "")
                return finishLogin({ cookies, source: "manual" })
              },
            }
          },
        },
      ],

      // ③ 续期：desktop 源重读桌面；browser/manual 源用现有 Cookie 重新校验 user/info 后顺延。
      //    refresh 是合并语义：只给变化字段，绝不带 type:"success"。
      async refresh(auth) {
        const meta = metadataOf(auth)
        if (meta.source === "desktop") {
          const uid = String(meta.bceAccountId ?? auth?.uid ?? "")
          const profileId = String(meta.profileId ?? "")
          if (!uid && !profileId) return undefined
          const profiles = readDesktopProfiles()
          const match = matchProfile(profiles, { uid, profileId })
          if (!match) return undefined
          // P1-2：桌面续期前必须确认会话 cookie 仍在，否则把无 session 的 header 续期 12h。
          if (!hasRequiredCookies(match.cookies)) return undefined
          const header = buildCookieHeader(match.cookies, CONSOLE_HOST)
          const raw = String(auth?.access ?? "")
          const old = raw.startsWith("cookie:") ? raw.slice("cookie:".length) : ""
          if (!header) return undefined
          const expires = Date.now() + DESKTOP_SESSION_TTL_MS
          if (header === old) {
            // 桌面客户端没轮换 Cookie ≠  会话失效。这里返回 undefined 会让 expires 不顺延，
            // 账号每 DESKTOP_SESSION_TTL_MS 被宿主判死一次（用户没重开客户端就 12h 掉线）。
            // browser/manual 分支对「Cookie 未变但仍有效」是显式续期的，desktop 必须同语义。
            syncBackup({
              uid: uid || match.bceAccountId,
              cookieHeader: header,
              csrftoken: meta.csrftoken || uid,
              bceAccountId: meta.bceAccountId || uid,
              displayName: meta.displayName || "",
              source: "desktop",
              profileId: meta.profileId || profileId,
              expires,
            })
            return { expires }
          }
          const nextMeta = {
            ...meta,
            cookieHeader: header,
            cookies: pickEssentialCookies(match.cookies),
            bceAccountId: match.bceAccountId || uid,
            displayName: match.displayName || meta.displayName || "",
            profileId: match.profileId || profileId,
            csrftoken: extractCsrfToken(match.cookies, CONSOLE_HOST) || meta.csrftoken || uid,
          }
          syncBackup({
            uid: uid || match.bceAccountId,
            cookieHeader: header,
            csrftoken: nextMeta.csrftoken,
            bceAccountId: nextMeta.bceAccountId,
            displayName: nextMeta.displayName,
            source: "desktop",
            profileId: nextMeta.profileId,
            expires,
          })
          return {
            access: `cookie:${header}`,
            refresh: "",
            expires,
            accountId: match.displayName || auth?.accountId || "",
            uid: uid || match.bceAccountId,
            metadata: nextMeta,
          }
        }

        // browser / manual：Cookie 可能仍然有效，不能只因 7 天经验 TTL 到了就丢账号。
        const creds = credsOf(auth)
        if (!creds.cookieHeader) return undefined
        let dev = ""
        try { dev = await deviceIdFor(creds) } catch { return undefined }
        if (!dev) return undefined
        let info
        try {
          info = await fetchUserInfo({
            cookieHeader: creds.cookieHeader,
            csrftoken: creds.csrftoken,
            deviceId: dev,
            fetchImpl: injectedFetch,
          })
        } catch (e) {
          if (e?.signIn === "expired") {
            throw Object.assign(new Error(`DuMate 登录已失效：${e?.message ?? e}`), { signIn: "expired" })
          }
          return undefined // 网络/5xx：保留旧登录态，宿主 30s 后重试
        }
        const nextUid = String(info?.result?.bceAccountId ?? "")
        const oldUid = String(meta.bceAccountId ?? auth?.uid ?? "")
        // Cookie 被换成另一个百度账号时，不能把 A 的账号记录接到 B 的 Cookie 上。
        if (nextUid && oldUid && nextUid !== oldUid) return undefined
        const header = String(info?.cookieHeader ?? "")
        if (!header) return undefined
        const csrf = String(info?.csrftoken ?? "") || creds.csrftoken
        const fresh = { expires: Date.now() + BROWSER_SESSION_TTL_MS }
        const metaNext = { ...meta }
        // P1-4：老账号旧 uid 为空时，续期拿到真实 uid 必须写回身份字段。
        if (!oldUid && nextUid) {
          fresh.uid = nextUid
          metaNext.bceAccountId = nextUid
        }
        if (header !== creds.cookieHeader) {
          fresh.access = `cookie:${header}`
          metaNext.cookieHeader = header
          metaNext.cookies = pickEssentialCookies(parseCookieHeader(header))
        }
        if (csrf && csrf !== meta.csrftoken) metaNext.csrftoken = csrf
        if (JSON.stringify(metaNext) !== JSON.stringify(meta)) fresh.metadata = metaNext
        // 每次成功续期都要同步自持备份，不能绑死在「Cookie 头轮换」上：
        // Cookie 长期稳定时 fresh.expires 每次滚动续期，备份的 expires 却冻结在
        // 登录时刻+7d。宿主丢凭据后 CLI restore 用 `expires || now+7d`，备份里
        // 已过期的 expires 是 truthy → 原样写回一条立即过期的记录，救不活账号。
        // desktop 分支每次续期都同步备份，这里必须同语义（O1）。
        syncBackup({
          uid: oldUid || nextUid,
          cookieHeader: header,
          csrftoken: metaNext.csrftoken || csrf,
          bceAccountId: metaNext.bceAccountId || oldUid || nextUid,
          displayName: metaNext.displayName || "",
          source: meta.source || "browser",
          profileId: metaNext.profileId || "",
          expires: fresh.expires,
        })
        return fresh
      },

      // ④ 请求接管
      async loader(getAuth) {
        // P1-1：宿主 IPC/窗口重载瞬态抛错必须转成干净响应，不能让 loader reject 杀掉插件。
        let auth
        try {
          auth = await getAuth()
        } catch (e) {
          return {
            baseURL: GATEWAY_BASE,
            apiKey: "dumate",
            headers: {},
            fetch: async () =>
              errorResponse(`DuMate 读取登录态失败（宿主 IPC 瞬态）：${e?.message ?? e}`, 503, CODES.internalError, { signIn: "kept" }),
          }
        }
        const creds = credsOf(auth)
        // 未登录/凭据丢失必须显式接管回 401：返回 {} = 不接管，宿主会拿占位 apiKey
        // 直连上游，用户看到上游裸鉴权错误体而不是「请重新登录」（契约 V4）。
        if (!auth || !creds.cookieHeader) {
          return {
            baseURL: GATEWAY_BASE,
            apiKey: "dumate",
            headers: {},
            fetch: async () =>
              errorResponse("DuMate 未登录", 401, CODES.signInRequired, { signIn: "expired" }),
          }
        }
        const dev = await deviceIdFor(creds)
        if (!dev) {
          return {
            baseURL: GATEWAY_BASE,
            apiKey: "dumate",
            headers: {},
            fetch: async () =>
              errorResponse(
                "DuMate 设备 ID 不可用（插件内部故障，非登录失效）：请重启宿主重试",
                502,
                CODES.internalError,
                { signIn: "kept" },
              ),
          }
        }
        const limitKey = String(creds.uid || creds.bceAccountId || "")
        return {
          baseURL: GATEWAY_BASE,
          apiKey: "dumate",
          headers: {},
          fetch: createChatFetch({
            tokenManager,
            deviceId: dev,
            deviceIdFor,
            accountId: creds.bceAccountId,
            getCreds: async () => credsOf(await getAuth()),
            getOutputLimit: (model) => outputLimits.get(limitKey)?.get(model),
            fetchImpl: injectedFetch,
            // getter：loader 结果按账号缓存、选项变更不重跑 loader，传布尔会快照旧值，
            // 运行时切换「请求体无损去重」不生效。每请求现读。
            slimBody: () => optionRaw("body_dedupe") !== false,
            allowRemoteImages: () => optionRaw("allow_remote_images") === true || process.env.MAGPIE_DUMATE_ALLOW_REMOTE_IMAGES === "1",
          }),
        }
      },

      async usage(getAuth, provider) {
        return usageFn(getAuth, provider)
      },

      async checkin(getAuth, provider) {
        return checkinFn(getAuth, provider)
      },
    },

    // ⑦ 每账号模型目录：live 为主，三态降级
    provider: {
      id: PROVIDER,
      async models(_provider, { auth } = {}) {
        const showAll = option("show_all_models")
        const fallback = snapshotModels()
        // live 失败回退静态时挂 fellBack 标记，宿主才不当成真实 live 目录持久化/裁剪。
        const fellBack = () => {
          Object.defineProperty(fallback, Symbol.for("magpie.fellBack"), { value: true, enumerable: false, configurable: true })
          return fallback
        }
        if (!auth) return fellBack()
        const creds = credsOf(auth)
        if (!creds.cookieHeader) return fellBack()
        const dev = await deviceIdFor(creds)
        if (!dev) return fellBack()
        try {
          const bearer = await tokenManager.getBearer(creds)
          const models = await loadModels({ bearer, deviceId: dev, accountId: creds.bceAccountId, fetchImpl: injectedFetch })
          if (!models || !Object.keys(models).length) return fellBack()
          const catalog = showAll ? models : filterMainModels(models)
          // 过滤后为空说明上游又改名/下线了主力 ID；退回静态快照，
          // 而不把全部 live 模型当成「默认主力」暴露出去。
          if (!Object.keys(catalog).length) return fellBack()
          const limitKey = String(creds.uid || creds.bceAccountId || "")
          outputLimits.set(limitKey, new Map(Object.entries(catalog).map(([id, m]) => [id, m.limit?.output])))
          // 任务板模型选择只认真实 live 目录（按账号隔离，并保留 * 兜底给最早一次的目录）。
          liveModelsByAccount.set(limitKey, Object.keys(models))
          liveModelsByAccount.set("*", Object.keys(models))
          return catalog
        } catch (e) {
          if (e?.signIn === "expired") throw e
          return fellBack()
        }
      },
    },

    // ⑧ 每请求会话头
    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== PROVIDER || !input?.sessionID) return
      // P2-6：按 UTF-8 字节截断，避免把 UTF-16 代理对劈成半字符导致 Headers 抛错；
      // 超长 ID 用稳定 hash 后缀避免前 128 字节相同串会话。
      const raw = String(input.sessionID)
      const buf = Buffer.from(raw, "utf8")
      output.headers["x-dumate-session-id"] = buf.length <= 128
        ? raw
        : (/^[\x00-\x7F]*$/.test(raw)
            ? raw.slice(0, 128)
            : `${buf.subarray(0, 96).toString("utf8").replace(/\uFFFD+$/, "")}-${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`)
    },
  }
}

// 供测试引用
export const _internal = {
  PROVIDER,
  MODELS,
  staticModels,
  successOf,
}
