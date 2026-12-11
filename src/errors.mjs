export const CODES = Object.freeze({
  UNAUTHORIZED: "unauthorized",
  NOT_SIGNED_IN: "not_signed_in",
  BAD_TOKEN: "invalid_token",
  DEVICE_EXPIRED: "device_code_expired",
  DEVICE_DENIED: "device_code_denied",
  LOCAL_NOT_FOUND: "local_token_not_found",
  NETWORK: "network_error",
  TIMEOUT: "timeout",
  UPSTREAM: "upstream_error",
  MODEL_NOT_FOUND: "model_not_found",
  PROVIDER_ERROR: "provider_error",
  RATE_LIMITED: "rate_limited",
  CREDITS_EXHAUSTED: "credits_exhausted",
})

export class AgentOneError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = "AgentOneError"
    this.code = code
    Object.assign(this, extra)
  }
}

export function errorBody(code, message, type = "invalid_request_error") {
  return { error: { message, type, code } }
}

export function errorResponse(code, message, status = 400, extraHeaders = {}) {
  return new Response(JSON.stringify(errorBody(code, message)), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  })
}

export function retryAfterHeaders(seconds = 3) {
  // Symbol/对象会让 Number() 抛 TypeError：只接受 number/string，其余回退默认。
  const parsed = typeof seconds === "number" || typeof seconds === "string" ? Number(seconds) : NaN
  const safe = Number.isFinite(parsed) && parsed > 0 ? parsed : 3
  return { "retry-after": String(Math.max(1, Math.round(safe))) }
}

/**
 * 上游 Retry-After 归一：数字秒只走数字分支（不被 Date.parse 误解析），
 * 非数字才试 HTTP-date；缺失/0/负/非法回退 fallback。统一 clamp 到 [1, cap]。
 */
export function retryAfterSeconds(raw, options = {}) {
  // options 显式传 null 时解构会抛：兜成 {}。
  const { fallback = 60, cap = 60, now = Date.now() } = options ?? {}
  const text = String(raw ?? "").trim()
  const clamp = (value) => Math.min(cap, Math.max(1, Math.round(value)))
  if (!text) return clamp(fallback)
  if (/^-?\d+(\.\d+)?$/.test(text)) {
    const value = Number(text)
    if (!Number.isFinite(value) || value <= 0) return clamp(fallback)
    return clamp(value)
  }
  const ms = Date.parse(text)
  if (!Number.isFinite(ms)) return clamp(fallback)
  const seconds = (ms - now) / 1000
  if (!(seconds > 0)) return clamp(fallback)
  return clamp(seconds)
}

export function retryAfterOf(headers, options) {
  const raw = typeof headers?.get === "function" ? headers.get("retry-after") : headers?.["retry-after"]
  return retryAfterSeconds(raw, options)
}

export function upstreamMessage(payload, fallback = "") {
  if (payload && typeof payload === "object") {
    const err = payload.error
    if (typeof err === "string" && err.trim()) return err.trim()
    if (err && typeof err === "object") {
      const text = err.message ?? err.error_description ?? err.code
      if (typeof text === "string" && text.trim()) return text.trim()
    }
    for (const key of ["message", "error_description", "detail"]) {
      const text = payload[key]
      if (typeof text === "string" && text.trim()) return text.trim()
    }
  }
  return String(fallback ?? "").trim()
}

export function errorText(error) {
  const message = error?.message ?? String(error ?? "")
  const cause = error?.cause?.message
  return cause && !message.includes(cause) ? `${message} (${cause})` : message
}

export function deviceTokenError(payload) {
  const err = payload?.error
  if (typeof err === "string") return err.trim()
  // 对象形 OAuth 错误（{error:{code:"expired_token"}}）也要认，否则会一直轮询到设备码过期。
  if (err && typeof err === "object") {
    for (const key of ["code", "error", "type"]) {
      const text = err[key]
      if (typeof text === "string" && text.trim()) return text.trim()
    }
  }
  const top = payload?.code ?? payload?.error_code
  return typeof top === "string" ? top.trim() : ""
}
