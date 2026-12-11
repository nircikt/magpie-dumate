// src/http.mjs —— 统一错误出口（OpenAI 兼容错误体 + sign-in 头）

export const CODES = {
  invalidRequest: "invalid_request_error",
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  upstreamError: "upstream_error",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
  rateLimited: "rate_limited",
  modelUnavailable: "model_unavailable",
  internalError: "internal_error",
  clientClosed: "client_closed_request",
}

/** 构造 OpenAI 兼容错误 Response。signIn: "kept" | "expired" 写进 X-Magpie-Sign-In 头。
 *  extraHeaders 可透传上游头（如 429 的 Retry-After）。 */
export function errorResponse(message, status = 500, code = CODES.upstreamError, { signIn = "kept", extraHeaders } = {}) {
  const body = JSON.stringify({
    error: { message: String(message ?? ""), type: "error", code },
  })
  const headers = {
    "content-type": "application/json",
    "x-magpie-sign-in": signIn,
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v !== undefined && v !== null && v !== "") headers[String(k).toLowerCase()] = String(v)
    }
  }
  return new Response(body, { status, headers })
}

/** 给已有 Response 补 sign-in 头（body 按引用转移，不消费）。 */
export function withSignIn(res, signIn) {
  const headers = new Headers(res.headers)
  headers.set("x-magpie-sign-in", signIn)
  // fetch 已把 body 解压，但 content-encoding/content-length 仍描述线上字节。
  // 带着头回传，下游按头解压报 incorrect header check、按长度截断得到半个 JSON。
  // 与 chat.mjs decodedHeaders 同口径（body 按引用转移，删头无副作用）。
  headers.delete("content-encoding")
  headers.delete("content-length")
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}
