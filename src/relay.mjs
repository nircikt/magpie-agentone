import { CODES, errorResponse, errorText, retryAfterHeaders, upstreamMessage } from "./errors.mjs"
import { MODEL_ID, SSE_IDLE_TIMEOUT_MS } from "./constants.mjs"
import { stripProviderPrefix } from "./model.mjs"
import { contentToSse, sseStreamWithModelFixup } from "./sse.mjs"

const CHAT_RE = /\/chat\/completions\/?$/
const MODEL_UNAVAILABLE_RE = /model unavailable|model not found|unknown model|unsupported model/i
const RATE_RE = /rate\s*limit|too many|limit exceeded|请求过多|频率|限流|per\s*(minute|hour|day)|rpm|tpm|retry after/i
const CREDIT_RE = /credit|balance|余额|欠费|充值|积分|insufficient|exhausted|quota|payment required/i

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

function sanitizeHeaders(headers) {
  const out = new Headers()
  for (const [key, value] of new Headers(headers ?? undefined).entries()) {
    if (HOP_HEADERS.includes(key.toLowerCase())) continue
    out.set(key, value)
  }
  return out
}

function htmlLike(contentType) {
  const value = String(contentType ?? "").toLowerCase()
  return value.includes("text/html") || value.includes("application/xhtml")
}

function jsonLike(contentType) {
  const value = String(contentType ?? "").toLowerCase()
  return value.includes("json")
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
  if (RATE_RE.test(haystack)) return { kind: "rate", said }
  if (CREDIT_RE.test(haystack)) return { kind: "credit", said }
  if (/provider|internal|upstream|unavailable|didn't go through|try again/i.test(haystack)) return { kind: "provider", said }
  if (status === 402) return { kind: "credit", said }
  return { kind: "rate", said }
}

function rejectionResponse(kind, status, said) {
  if (kind === "provider") {
    return errorResponse(
      CODES.PROVIDER_ERROR,
      `AgentOne 上游临时故障：${said || `HTTP ${status}`}（已按网关故障处理，可直接重试或换账号）`,
      502,
      retryAfterHeaders(3)
    )
  }
  if (kind === "credit") {
    return errorResponse(
      CODES.CREDITS_EXHAUSTED,
      `AgentOne credits 已用尽（余额不足，请充值）：${said || `HTTP ${status}`}`,
      429,
      retryAfterHeaders(3600)
    )
  }
  return errorResponse(CODES.RATE_LIMITED, `AgentOne 限流：${said || `HTTP ${status}`}`, 429, retryAfterHeaders(5))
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

    const headers = sanitizeHeaders(init.headers ?? request?.headers)
    if (token) headers.set("authorization", `Bearer ${token}`)
    for (const [key, value] of Object.entries(clientHeaders ?? {})) headers.set(key, value)

    let res
    try {
      res = await fetchImpl(url, {
        ...init,
        method,
        headers,
        ...(method === "GET" || method === "HEAD" ? {} : { body }),
      })
    } catch (error) {
      if (init?.signal?.aborted) throw error
      return errorResponse(CODES.NETWORK, `连接 AgentOne 失败：${errorText(error)}`, 502, retryAfterHeaders(2))
    }

    return normalizeResponse(res, { stream, modelFixup, idleTimeoutMs })
  }

  return relay
}

export async function normalizeResponse(res, { stream = false, modelFixup = true, idleTimeoutMs = SSE_IDLE_TIMEOUT_MS } = {}) {
  const contentType = String(res.headers?.get?.("content-type") ?? "")

  if (contentType.toLowerCase().includes("text/event-stream")) {
    if (!res.body) return errorResponse(CODES.UPSTREAM, "上游返回了空的流", 502, retryAfterHeaders(2))
    if (!modelFixup) return res
    return new Response(sseStreamWithModelFixup(res.body, { idleTimeoutMs }), {
      status: res.status,
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
    })
  }

  if (/^(image|audio|video)\//i.test(contentType) || /octet-stream/i.test(contentType)) return res

  let text = ""
  try {
    text = await res.text()
  } catch {
    text = ""
  }
  const payload = parseJson(text)
  const status = res.status

  if (status === 200 || status === 201) {
    if (payload?.error) {
      if (MODEL_UNAVAILABLE_RE.test(upstreamMessage(payload, text))) {
        return errorResponse(CODES.MODEL_NOT_FOUND, upstreamMessage(payload, text) || "模型不可用", 404)
      }
      const kind = classifyRejection(502, text, payload)
      return rejectionResponse(kind, 502, upstreamMessage(payload, text))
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
    const classification = classifyRejection(status, text, payload)
    return rejectionResponse("credit", status, classification.said)
  }

  if (status === 429) {
    const classification = classifyRejection(status, text, payload)
    return rejectionResponse(classification.kind, status, classification.said)
  }

  if (status === 401 || status === 403) {
    return passthrough(text, status, contentType)
  }

  if (status >= 500) {
    if (payload?.error) return passthrough(text, status, contentType)
    return errorResponse(CODES.UPSTREAM, `AgentOne 网关错误：HTTP ${status}`, 502, retryAfterHeaders(3))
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

function passthrough(text, status, contentType) {
  const type = contentType || (parseJson(text) ? "application/json; charset=utf-8" : "text/plain; charset=utf-8")
  return new Response(text, { status, headers: { "content-type": type } })
}
