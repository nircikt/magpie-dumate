// src/http.mjs —— 统一错误出口（OpenAI 兼容错误体 + sign-in 头）

export const CODES = {
  invalidRequest: "invalid_request_error",
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  upstreamError: "upstream_error",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
  rateLimited: "rate_limited",
  internalError: "internal_error",
}

/** 构造 OpenAI 兼容错误 Response。signIn: "kept" | "expired" 写进 X-Magpie-Sign-In 头。 */
export function errorResponse(message, status = 500, code = CODES.upstreamError, { signIn = "kept" } = {}) {
  const body = JSON.stringify({
    error: { message: String(message ?? ""), type: "error", code },
  })
  return new Response(body, {
    status,
    headers: {
      "content-type": "application/json",
      "x-magpie-sign-in": signIn,
    },
  })
}

/** 给已有 Response 补 sign-in 头（body 按引用转移，不消费）。 */
export function withSignIn(res, signIn) {
  const headers = new Headers(res.headers)
  headers.set("x-magpie-sign-in", signIn)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}
