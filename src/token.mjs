// src/token.mjs —— 网关 Bearer token 管理（Cookie → token → Bearer）
// GET <console>/api/dumate/app/token/get → {code:0, result:{token, expired_at}}
// 提前 5 分钟刷新；单飞缓存按 cookie 指纹（每账号一把）；网关 401 → invalidate。
// 备用发行 host 仅网络错误 / 5xx / 2xx 非 JSON 才切。

import { CONSOLE_BASE, WEB_BASES, TOKEN_LEAD_MS, TOKEN_FALLBACK_TTL_MS, CHANNEL } from "./context.mjs"
import { createConsoleApi } from "./console-api.mjs"
import { cookieFingerprint } from "./cookie.mjs"

const TOKEN_PATH = "/api/dumate/app/token/get"

export function createTokenManager({ fetchImpl = fetch, deviceId, deviceIdFor, channel = CHANNEL, onCookieRotate } = {}) {
  const cache = new Map()
  const MAX_CACHE = 64

  function pruneCache(now = Date.now()) {
    for (const [k, v] of cache) {
      if (v?.expiresAt && v.expiresAt <= now) cache.delete(k)
    }
    while (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  async function fetchToken(creds, base) {
    const api = createConsoleApi({
      cookieHeader: creds.cookieHeader,
      csrftoken: creds.csrftoken,
      deviceId: deviceIdFor ? await deviceIdFor(creds) : deviceId,
      base,
      fetchImpl,
      channel,
      onCookieRotate: (rot) => onCookieRotate?.(creds, rot),
    })
    const result = await api.get(TOKEN_PATH)
    const token = String(result?.token ?? "")
    if (!token) {
      throw Object.assign(new Error("token/get 未返回 token"), {
        status: 200, code: "internal_error", signIn: "kept",
      })
    }
    const parsed = Date.parse(String(result?.expired_at ?? ""))
    const expiresAt = Number.isFinite(parsed)
      ? parsed - TOKEN_LEAD_MS
      : Date.now() + TOKEN_FALLBACK_TTL_MS
    return { token, expiresAt }
  }

  async function getBearer(creds) {
    pruneCache()
    const header = String(creds?.cookieHeader ?? "")
    if (!header) {
      throw Object.assign(new Error("DuMate 未登录（无 Cookie 凭据）"), {
        status: 401, code: "sign_in_required", signIn: "expired",
      })
    }
    const key = cookieFingerprint(header)
    const hit = cache.get(key)
    if (hit?.token && Date.now() < hit.expiresAt) return hit.token
    if (hit?.inflight) return hit.inflight

    const entry = {}
    const promise = (async () => {
      try {
        let acquired = null
        let lastError = null
        // 主站 → 两个备用 host：仅网络错误 / 非 JSON / 5xx 才切，业务拒绝不切。
        for (const base of [CONSOLE_BASE, ...WEB_BASES]) {
          try {
            acquired = await fetchToken(creds, base)
            break
          } catch (e) {
            // nonJson 必须限定 2xx：永久 403/400 的 HTML（封禁/WAF）换 host 也一样被拒，
            // 原条件不看状态码，一次拒绝要连打 3 个 host 才报错，放大请求量还拖慢归因。
            const status = Number(e?.status)
            const switchable = e?.network === true || status >= 500
              || (e?.nonJson === true && status >= 200 && status < 300)
            if (e?.signIn === "expired" || !switchable) throw e
            lastError = e
          }
        }
        if (!acquired) throw lastError ?? new Error("token/get 所有 host 均不可用")
        cache.set(key, { token: acquired.token, expiresAt: acquired.expiresAt })
        return acquired.token
      } finally {
        if (cache.get(key) === entry) cache.delete(key)
      }
    })()
    entry.inflight = promise
    cache.set(key, entry)
    return promise
  }

  function invalidate(creds) {
    cache.delete(cookieFingerprint(String(creds?.cookieHeader ?? "")))
  }

  return { getBearer, invalidate }
}
