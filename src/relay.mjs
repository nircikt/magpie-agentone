import { CODES, errorResponse, errorText, retryAfterHeaders, retryAfterOf, upstreamMessage } from "./errors.mjs"
import { MODEL_ID, SSE_IDLE_TIMEOUT_MS } from "./constants.mjs"
import { stripProviderPrefix } from "./model.mjs"
import { contentToSse, sseStreamWithModelFixup, sseTextToCompletion } from "./sse.mjs"

const CHAT_RE = /\/chat\/completions\/?$/
const MODEL_UNAVAILABLE_RE = /model unavailable|model not found|unknown model|unsupported model/i
const RATE_RE = /rate\s*limit|too many|limit exceeded|请求过多|频率|限流|per\s*(minute|hour|day)|rpm|tpm|retry after/i
/** 强额度词：命中即判额度耗尽，优先于限流（"credit limit exceeded" 不能被当成临时限流）。 */
const CREDIT_STRONG_RE = /余额不足|余额|欠费|充值|insufficient|exhausted|payment required|credits?\b|balance/i
const CREDIT_WEAK_RE = /积分|quota/i
const PROVIDER_RE = /provider|internal|upstream|unavailable|didn't go through|try again/i

const HOP_HEADERS = ["content-length", "content-encoding", "transfer-encoding", "connection", "keep-alive"]

export function readBodyText(body) {
  if (body == null) return ""
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
  return ""
}

function urlOf(input) {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.toString()
  if (input && typeof input === "object" && typeof input.url === "string") return input.url
  return String(input ?? "")
}

function requestOf(input) {
  if (input && typeof input === "object" && typeof input.url === "string" && typeof input.clone === "function") return input
  return null
}

function mergeHeaders(...sources) {
  const out = new Headers()
  for (const source of sources) {
    if (!source) continue
    for (const [key, value] of new Headers(source).entries()) {
      if (HOP_HEADERS.includes(key.toLowerCase())) continue
      out.set(key, value)
    }
  }
  return out
}

function htmlLike(contentType) {
  const value = String(contentType ?? "").toLowerCase()
  return value.includes("text/html") || value.includes("application/xhtml")
}

function parseJson(text) {
  if (!text) return null
  try {
    const value = JSON.parse(text)
    return value && typeof value === "object" ? value : null
  } catch {
    return null
  }
}

export function classifyRejection(status, text, payload) {
  const said = upstreamMessage(payload, text)
  const type = String(payload?.error?.type ?? payload?.error?.code ?? "")
  const haystack = `${type} ${said}`
  if (CREDIT_STRONG_RE.test(haystack)) return { kind: "credit", said }
  if (RATE_RE.test(haystack)) return { kind: "rate", said }
  if (CREDIT_WEAK_RE.test(haystack)) return { kind: "credit", said }
  if (PROVIDER_RE.test(haystack)) return { kind: "provider", said }
  if (status === 402) return { kind: "credit", said }
  return { kind: "rate", said }
}

/**
 * 网关按错误体文案分类 429（retry-after 头不参与判定）：
 * - credit 体必须同时命中 creditWords + brokeWords → 立即透传不重试；
 * - rate 体必须含 rate/limit 且不含 credit 词 → 指数退避重试。
 */
function rejectionResponse(kind, status, said, { retryAfter } = {}) {
  if (kind === "provider") {
    return errorResponse(
      CODES.PROVIDER_ERROR,
      `AgentOne 上游临时故障：${said || `HTTP ${status}`}（已按网关故障处理，可直接重试或换账号）`,
      502,
      retryAfterHeaders(retryAfter ?? 3)
    )
  }
  if (kind === "credit") {
    return errorResponse(
      CODES.CREDITS_EXHAUSTED,
      `AgentOne credits 已用尽：账号额度/余额不足，请充值（insufficient balance / credits exhausted）：${said || `HTTP ${status}`}`,
      429,
      retryAfterHeaders(retryAfter ?? 3600)
    )
  }
  return errorResponse(
    CODES.RATE_LIMITED,
    `AgentOne 限流（rate limit / user_rate_limit_exceeded）：${said || `HTTP ${status}`}`,
    429,
    retryAfterHeaders(retryAfter ?? 60)
  )
}

export function normalizeModel(payload) {
  if (!payload || typeof payload !== "object") return { ok: true, payload }
  const wanted = stripProviderPrefix(payload.model)
  if (wanted && wanted !== MODEL_ID) {
    return {
      ok: false,
      message: `AgentOne 只有一个模型 ${MODEL_ID}（收到 ${wanted}）：它在服务端自动路由到上游模型`,
    }
  }
  return { ok: true, payload: { ...payload, model: MODEL_ID } }
}

export function prepareChatBody(text) {
  const payload = parseJson(text)
  if (!payload) return { ok: true, body: text, stream: false }
  const model = normalizeModel(payload)
  if (!model.ok) return { ok: false, message: model.message }

  const next = model.payload
  if (next.stream === true && (next.stream_options === undefined || next.stream_options === null)) {
    next.stream_options = { include_usage: true }
  }
  return { ok: true, body: JSON.stringify(next), stream: next.stream === true }
}

export function createRelay({
  fetchImpl = globalThis.fetch,
  token = "",
  clientHeaders = {},
  modelFixup = true,
  idleTimeoutMs = SSE_IDLE_TIMEOUT_MS,
} = {}) {
  const relay = async (input, init = {}) => {
    const url = urlOf(input)
    const request = requestOf(input)
    const method = String(init.method ?? request?.method ?? "GET").toUpperCase()
    const isChat = CHAT_RE.test(url.split("?")[0])

    let body = init.body ?? null
    if (body == null && request && method !== "GET" && method !== "HEAD") {
      try {
        body = await request.clone().text()
      } catch {
        body = null
      }
    }

    let stream = false
    if (isChat && body != null) {
      const raw = readBodyText(body)
      if (raw) {
        const prepared = prepareChatBody(raw)
        if (!prepared.ok) return errorResponse(CODES.MODEL_NOT_FOUND, prepared.message, 404)
        body = prepared.body
        stream = prepared.stream
      }
    }

    if (isChat && !token) {
      return errorResponse(CODES.NOT_SIGNED_IN, "AgentOne 还没有登录：请先在插件里登录一次", 401)
    }

    const headers = mergeHeaders(request?.headers, init.headers)
    if (token) headers.set("authorization", `Bearer ${token}`)
    for (const [key, value] of Object.entries(clientHeaders ?? {})) headers.set(key, value)

    const signal = init.signal ?? request?.signal

    let res
    try {
      res = await fetchImpl(url, {
        ...init,
        method,
        headers,
        ...(signal ? { signal } : {}),
        ...(method === "GET" || method === "HEAD" ? {} : { body }),
      })
    } catch (error) {
      if (signal?.aborted) throw error
      return errorResponse(CODES.NETWORK, `连接 AgentOne 失败：${errorText(error)}`, 502, retryAfterHeaders(2))
    }

    return normalizeResponse(res, { stream, modelFixup, idleTimeoutMs })
  }

  return relay
}

export async function normalizeResponse(res, { stream = false, modelFixup = true, idleTimeoutMs = SSE_IDLE_TIMEOUT_MS } = {}) {
  const contentType = String(res.headers?.get?.("content-type") ?? "")
  const status = res.status

  if (contentType.toLowerCase().includes("text/event-stream")) {
    if (!res.body) return errorResponse(CODES.UPSTREAM, "上游返回了空的流", 502, retryAfterHeaders(2))
    if (stream) {
      if (!modelFixup) return res
      return new Response(sseStreamWithModelFixup(res.body, { idleTimeoutMs }), {
        status,
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
      })
    }
    // 调用方要的是非流式：把 SSE 聚合成一个 chat.completion，别让 SDK 去解析事件流。
    let text = ""
    try {
      text = await res.text()
    } catch {
      text = ""
    }
    const folded = sseTextToCompletion(text)
    if (folded) return jsonResponse(rewriteModelInPayload(folded, modelFixup), status === 200 ? 200 : status)
    const payload = parseJson(text)
    if (payload?.error) {
      const kind = classifyRejection(status, text, payload)
      return rejectionResponse(kind.kind, status, kind.said, { retryAfter: retryAfterOf(res.headers) })
    }
    return errorResponse(CODES.UPSTREAM, "上游返回了无法解析的事件流", 502, retryAfterHeaders(2))
  }

  if (/^(image|audio|video)\//i.test(contentType) || /octet-stream/i.test(contentType)) return res

  let text = ""
  try {
    text = await res.text()
  } catch {
    text = ""
  }
  const payload = parseJson(text)

  if (status === 200 || status === 201) {
    if (payload?.error) {
      if (MODEL_UNAVAILABLE_RE.test(upstreamMessage(payload, text))) {
        return errorResponse(CODES.MODEL_NOT_FOUND, upstreamMessage(payload, text) || "模型不可用", 404)
      }
      const kind = classifyRejection(502, text, payload)
      return rejectionResponse(kind.kind, 502, kind.said)
    }
    if (payload && Array.isArray(payload.choices)) {
      if (stream) {
        const frames = contentToSse(payload)
        if (frames) {
          const body = `${frames.map((f) => `data: ${JSON.stringify(f)}`).join("\n\n")}\n\ndata: [DONE]\n\n`
          return new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } })
        }
      }
      return jsonResponse(rewriteModelInPayload(payload, modelFixup), 200)
    }
    if (!text) return errorResponse(CODES.UPSTREAM, "上游返回了空响应", 502, retryAfterHeaders(2))
    if (htmlLike(contentType)) return errorResponse(CODES.UPSTREAM, "上游返回了 HTML 页面而不是 JSON", 502, retryAfterHeaders(2))
    return passthrough(text, status, contentType)
  }

  if (status === 400) {
    if (MODEL_UNAVAILABLE_RE.test(upstreamMessage(payload, text))) {
      return errorResponse(CODES.MODEL_NOT_FOUND, upstreamMessage(payload, text) || "模型不可用", 404)
    }
    return passthrough(text, status, contentType)
  }

  if (status === 402) {
    const kind = classifyRejection(status, text, payload)
    return rejectionResponse("credit", status, kind.said, { retryAfter: retryAfterOf(res.headers, { fallback: 3600, cap: 3600 }) })
  }

  if (status === 429) {
    const kind = classifyRejection(status, text, payload)
    const cap = kind.kind === "credit" ? 3600 : 60
    const fallback = kind.kind === "credit" ? 3600 : kind.kind === "provider" ? 3 : 60
    return rejectionResponse(kind.kind, status, kind.said, { retryAfter: retryAfterOf(res.headers, { fallback, cap }) })
  }

  if (status === 401) return passthrough(text, status, contentType)

  if (status === 403) {
    // 上游把内部故障也写成 403 provider_error：那不是权限问题，别让宿主搁置模型/账号。
    const kind = classifyRejection(status, text, payload)
    if (kind.kind === "provider" || kind.kind === "credit") {
      return rejectionResponse(kind.kind, status, kind.said, { retryAfter: retryAfterOf(res.headers, { fallback: kind.kind === "credit" ? 3600 : 3, cap: kind.kind === "credit" ? 3600 : 60 }) })
    }
    return passthrough(text, status, contentType)
  }

  if (status >= 500) {
    const retryAfter = retryAfterOf(res.headers, { fallback: 3 })
    if (payload?.error) return passthrough(text, status, contentType, retryAfterHeaders(retryAfter))
    return errorResponse(CODES.UPSTREAM, `AgentOne 网关错误：HTTP ${status}`, 502, retryAfterHeaders(retryAfter))
  }

  return passthrough(text, status, contentType)
}

function rewriteModelInPayload(payload, enabled) {
  if (!enabled || typeof payload.model !== "string" || payload.model === MODEL_ID) return payload
  return { ...payload, model: MODEL_ID }
}

function jsonResponse(payload, status) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json; charset=utf-8" } })
}

function passthrough(text, status, contentType, extraHeaders = {}) {
  const type = contentType || (parseJson(text) ? "application/json; charset=utf-8" : "text/plain; charset=utf-8")
  return new Response(text, { status, headers: { "content-type": type, ...extraHeaders } })
}
