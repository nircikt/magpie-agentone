import { CODES, errorResponse, errorText, retryAfterHeaders, retryAfterOf, upstreamMessage } from "./errors.mjs"
import { CONNECT_TIMEOUT_MS, MODEL_ID, SSE_IDLE_TIMEOUT_MS } from "./constants.mjs"
import { stripProviderPrefix } from "./model.mjs"
import { contentToSse, sseStreamWithModelFixup, sseTextToCompletion } from "./sse.mjs"
import { finiteTimeout } from "./http.mjs"

const CHAT_RE = /\/chat\/completions\/?$/
const MODEL_UNAVAILABLE_RE = /model unavailable|model not found|unknown model|unsupported model/i
const RATE_RE = /rate\s*limit|too many|limit exceeded|请求过多|频率|限流|per\s*(minute|hour|day)|rpm|tpm|retry after/i
/**
 * 强额度词：必须是「耗尽/不足」语义，不能只因为句子里出现 credit/balance 就判耗尽，
 * 否则「rate limit … check your balance」会被当成额度耗尽而放弃重试。
 */
const CREDIT_STRONG_RE = /余额不足|欠费|请充值|insufficient|exhausted|depleted|payment required|credits?\s*(limit|quota)|no\s+credits\s+(?:left|remaining|available)|out of credits|run out of/i
const CREDIT_WEAK_RE = /积分|quota|余额|balance|credits?\b/i
const PROVIDER_RE = /provider|internal|upstream|unavailable|didn't go through|try again/i

const HOP_HEADERS = ["content-length", "content-encoding", "transfer-encoding", "connection", "keep-alive"]
const CONNECT_TIMED_OUT = Symbol("agentone-connect-timeout")

export function readBodyText(body) {
  if (body == null) return ""
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
  return ""
}

/** 请求体可能是 ReadableStream / Blob：同步读不出来时不能当「没有 body」，否则流式请求会被当非流式。 */
export async function chatBodyText(body) {
  const sync = readBodyText(body)
  if (sync) return sync
  if (body && typeof body === "object" && (typeof body.getReader === "function" || typeof body.arrayBuffer === "function")) {
    try {
      return await new Response(body).text()
    } catch {
      return ""
    }
  }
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
  const put = (key, value) => {
    // 入站 header 的非法值（换行/控制字符）会让 new Headers 抛 TypeError，
    // 直接把整个请求炸掉：逐条设，坏的那条丢掉即可。
    try {
      out.set(key, value)
    } catch {}
  }
  for (const source of sources) {
    if (!source) continue
    let entries
    try {
      entries = [...new Headers(source).entries()]
    } catch {
      entries = typeof source?.[Symbol.iterator] === "function" ? [...source] : Object.entries(source ?? {})
    }
    for (const [key, value] of entries) {
      if (HOP_HEADERS.includes(String(key).toLowerCase())) continue
      put(key, value)
    }
  }
  return out
}

/**
 * 响应头到了不等于正文会来：非流式读体必须有截止时间，
 * 否则上游「200 后一个字节都不吐」会让请求永久挂住（首字节看门狗此时已停）。
 */
async function readTextBounded(res, ms) {
  // 不能先 res.text() 再 cancel：text() 会锁住 body，超时后的 cancel 只会拿到 rejected promise，
  // 上游流一直挂着（实测 locked:true / cancelled:0）。用显式 reader，超时时才能真正 cancel。
  const reader = res.body?.getReader?.()
  const read = (async () => {
    const decoder = new TextDecoder()
    let text = ""
    try {
      if (!reader) {
        text = await res.text()
      } else {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          text += decoder.decode(value, { stream: true })
        }
        text += decoder.decode()
      }
      return { text, failed: false }
    } catch {
      return { text: "", failed: true }
    }
  })()
  if (!(ms > 0)) return read
  let timer
  try {
    return await Promise.race([
      read,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          try {
            Promise.resolve(reader?.cancel?.()).catch(() => {})
            // 取消后释放锁，body 不再 locked，宿主回收时不会当成「还在读」。
            try {
              reader?.releaseLock?.()
            } catch {}
          } catch {}
          resolve({ text: "", failed: true, stalled: true })
        }, ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function htmlLike(contentType) {
  const value = String(contentType ?? "").toLowerCase()
  return value.includes("text/html") || value.includes("application/xhtml")
}

function parseJson(text) {
  if (!text) return null
  try {
    const value = JSON.parse(text)
    // 顶层数组不是聊天载荷：prepareChatBody 把 [1,2,3] 展开成 {"0":1,...,"model":…}
    // 会篡改请求体发给上游。响应侧遇到顶层数组本来也走 passthrough，行为不变。
    return value && typeof value === "object" && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/**
 * 空 choices 不是回答；choices 非空但 message 里没有正文/工具/推理同样不是回答。
 * AgentOne 的推理字段是 `reasoning_details`（数组，加密块），不是 OpenAI 的
 * `reasoning_content`：只认后者会把「max_tokens 用完、只有推理没有正文」的合法
 * 响应判成空壳 502（实测 max_tokens=16 时 content:"" + reasoning_details:[1]）。
 */
export function messageHasAnswer(message) {
  if (!message || typeof message !== "object") return false
  if (typeof message.content === "string" && message.content.trim()) return true
  if (typeof message.reasoning_content === "string" && message.reasoning_content.trim()) return true
  if (Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0) return true
  if (Array.isArray(message.tool_calls) && message.tool_calls.some((c) => c && typeof c === "object" && (c.id || c.function?.name))) return true
  return false
}

export function classifyRejection(status, text, payload) {
  const said = upstreamMessage(payload, text)
  const type = String(payload?.error?.type ?? payload?.error?.code ?? "")
  const haystack = `${type} ${said}`
  if (CREDIT_STRONG_RE.test(haystack)) return { kind: "credit", said }
  if (RATE_RE.test(haystack)) return { kind: "rate", said }
  // 明确的上游/内部故障优先于弱额度词：否则「provider_error … no credits were charged」
  // 会被判成额度耗尽，宿主一小时不重试还让用户去充值。
  if (PROVIDER_RE.test(haystack)) return { kind: "provider", said }
  if (CREDIT_WEAK_RE.test(haystack)) return { kind: "credit", said }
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
  // 只有一个模型，id 的大小写变体（Agent-One-Auto）不该被当成别的模型拒绝。
  if (wanted && wanted.toLowerCase() !== MODEL_ID.toLowerCase()) {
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
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
} = {}) {
  // NaN/null 的超时会被 setTimeout 当成 1ms，请求刚发出就自杀：这里统一兜底。
  const connectMs = finiteTimeout(connectTimeoutMs, CONNECT_TIMEOUT_MS)
  const idleMs = idleTimeoutMs === 0 ? 0 : finiteTimeout(idleTimeoutMs, SSE_IDLE_TIMEOUT_MS)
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
      const raw = await chatBodyText(body)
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
    // 首字节看门狗：上游 TCP 黑洞时 fetch 会永久挂住，而 SSE 看门狗要等响应头才启动。
    const controller = new AbortController()
    let timedOut = false
    let timer
    // 宿主可能吞掉 AbortSignal（契约明写）：只 abort 不 race，聊天请求也会永久挂死。
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort(new Error("connect timeout"))
        resolve(CONNECT_TIMED_OUT)
      }, connectMs)
    })
    const combined = combineSignals(signal, controller.signal)

    let res
    try {
      const pending = fetchImpl(url, {
        ...init,
        method,
        headers,
        signal: combined,
        // GET/HEAD 带 body 会被 fetch 直接拒绝，init 里的残留必须显式清掉。
        ...(method === "GET" || method === "HEAD" ? { body: undefined } : { body }),
      })
      // 超时胜出后迟到的 fetch 失败不能变成 unhandledRejection。
      Promise.resolve(pending).catch(() => {})
      res = await Promise.race([pending, deadline])
      if (res === CONNECT_TIMED_OUT) {
        return errorResponse(
          CODES.TIMEOUT,
          `AgentOne ${Math.round(connectMs / 1000)} 秒没有回应（连接/首字节超时）`,
          504,
          retryAfterHeaders(3)
        )
      }
    } catch (error) {
      if (signal?.aborted) throw error
      if (timedOut) {
        return errorResponse(
          CODES.TIMEOUT,
          `AgentOne ${Math.round(connectMs / 1000)} 秒没有回应（连接/首字节超时）`,
          504,
          retryAfterHeaders(3)
        )
      }
      return errorResponse(CODES.NETWORK, `连接 AgentOne 失败：${errorText(error)}`, 502, retryAfterHeaders(2))
    } finally {
      // 只清首字节计时器：响应头已到，长流由 SSE 看门狗接管，取消仍沿 combined 传导。
      clearTimeout(timer)
    }

    return normalizeResponse(res, { stream, modelFixup, idleTimeoutMs: idleMs })
  }

  return relay
}

function combineSignals(caller, inner) {
  if (!caller) return inner
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
    return AbortSignal.any([caller, inner])
  }
  // 没有 AbortSignal.any 时也要让首字节超时生效，不能直接丢掉 inner。
  const merged = new AbortController()
  const forward = (source) => {
    if (source.aborted) {
      merged.abort(source.reason)
      return
    }
    source.addEventListener?.("abort", () => merged.abort(source.reason), { once: true })
  }
  forward(caller)
  forward(inner)
  return merged.signal
}

/** 正文是否长成 SSE（data: 行开头）：上游配错 content-type 时也要按事件流处理，不能 passthrough 假成功。 */
function sseShaped(text) {
  return /^\s*data:/m.test(String(text ?? ""))
}

/** 把已读出的 SSE 正文折成非流式响应（与头部声明 event-stream 的路径同口径）。 */
function foldSseText(text, modelFixup) {
  const folded = sseTextToCompletion(text)
  if (folded && !folded.error) {
    if (!messageHasAnswer(folded.choices?.[0]?.message)) {
      return errorResponse(CODES.UPSTREAM, "上游事件流没有给出任何回答（正文/工具调用/推理都为空）", 502, retryAfterHeaders(2))
    }
    return jsonResponse(rewriteModelInPayload(folded, modelFixup), 200)
  }
  const payload = folded?.error ? folded : parseJson(text)
  if (payload?.error) {
    const said = upstreamMessage(payload, text)
    if (MODEL_UNAVAILABLE_RE.test(said)) {
      return errorResponse(CODES.MODEL_NOT_FOUND, said || "模型不可用", 404)
    }
    const kind = classifyRejection(502, said, payload)
    return rejectionResponse(kind.kind, 502, kind.said)
  }
  return errorResponse(CODES.UPSTREAM, "上游返回了无法解析的事件流", 502, retryAfterHeaders(2))
}

/** 把已缓冲的 SSE 正文重新套上看门狗/纠错流（content-type 配错但调用方要流式时用）。 */
function sseResponseFromText(text, status, { modelFixup, idleTimeoutMs }) {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
  return new Response(sseStreamWithModelFixup(body, { idleTimeoutMs, rewrite: modelFixup }), {
    status,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  })
}

export async function normalizeResponse(res, { stream = false, modelFixup = true, idleTimeoutMs = SSE_IDLE_TIMEOUT_MS } = {}) {
  const contentType = String(res.headers?.get?.("content-type") ?? "")
  const status = res.status

  const isSse = contentType.toLowerCase().includes("text/event-stream")

  if (isSse && (status === 200 || status === 201)) {
    if (!res.body) return errorResponse(CODES.UPSTREAM, "上游返回了空的流", 502, retryAfterHeaders(2))
    if (stream) {
      // modelFixup=false 也要套看门狗：否则「200 + 只有 keepalive」会永久挂住。
      return new Response(sseStreamWithModelFixup(res.body, { idleTimeoutMs, rewrite: modelFixup }), {
        status,
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
      })
    }
    // 调用方要的是非流式：把 SSE 聚合成一个 chat.completion，别让 SDK 去解析事件流。
    const read = await readTextBounded(res, idleTimeoutMs)
    if (read.stalled) {
      return errorResponse(CODES.TIMEOUT, `上游 ${Math.round(idleTimeoutMs / 1000)} 秒没有吐完事件流正文`, 504, retryAfterHeaders(3))
    }
    if (read.failed) return errorResponse(CODES.NETWORK, "上游事件流读到一半连接中断", 504, retryAfterHeaders(2))
    return foldSseText(read.text, modelFixup)
  }

  if (/^(image|audio|video)\//i.test(contentType) || /octet-stream/i.test(contentType)) return res

  const read = await readTextBounded(res, idleTimeoutMs)
  if (read.stalled) {
    return errorResponse(CODES.TIMEOUT, `上游 ${Math.round(idleTimeoutMs / 1000)} 秒没有吐完响应正文`, 504, retryAfterHeaders(3))
  }
  // 读失败不是「上游给了空响应」：那是连接中断，按可重试的网络错误上报。
  if (read.failed) return errorResponse(CODES.NETWORK, "上游响应体读到一半连接中断", 504, retryAfterHeaders(2))
  const text = read.text
  // 上游把 SSE 正文配成 application/json / text/plain 时，头部判不出事件流：
  // 按正文形状兜底，否则「只有 [DONE]」「纯残缺槽」会 passthrough 成 200 假成功。
  if ((status === 200 || status === 201) && !isSse && sseShaped(text)) {
    if (stream) return sseResponseFromText(text, status, { modelFixup, idleTimeoutMs })
    return foldSseText(text, modelFixup)
  }
  let payload = parseJson(text)
  // 非 200 的事件流：错误也装在 SSE 帧里，不折出来就会按上游原文分类（额度耗尽被当限流无限重试）。
  if ((isSse || sseShaped(text)) && !payload) {
    const folded = sseTextToCompletion(text)
    if (folded?.error) payload = folded
  }

  if (status === 200 || status === 201) {
    if (payload?.error) {
      if (MODEL_UNAVAILABLE_RE.test(upstreamMessage(payload, text))) {
        return errorResponse(CODES.MODEL_NOT_FOUND, upstreamMessage(payload, text) || "模型不可用", 404)
      }
      const kind = classifyRejection(502, text, payload)
      return rejectionResponse(kind.kind, 502, kind.said)
    }
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      // 畸形 choices（不是数组）或自称 chat.completion 却没有 choices：都不是回答，
      // 不能 passthrough 成 200 让宿主显示「无回答」还当成功。非聊天 JSON（如 /models
      // 的 {object:"list"}）不受影响。
      const claimsChat = payload.object === "chat.completion"
      if (("choices" in payload && !Array.isArray(payload.choices)) || (claimsChat && !Array.isArray(payload.choices))) {
        return errorResponse(CODES.UPSTREAM, "上游返回了畸形响应（choices 不是数组或 chat.completion 缺少 choices），没有任何回答", 502, retryAfterHeaders(2))
      }
    }
    if (payload && Array.isArray(payload.choices)) {
      // 空 choices 不是回答：200 会让宿主显示「无回答」，流式调用还会收到非 SSE 的 JSON 正文。
      if (payload.choices.length === 0) {
        return errorResponse(CODES.UPSTREAM, "上游返回了空 choices（没有任何回答）", 502, retryAfterHeaders(2))
      }
      // 空 choices 之外还有第二形态：choices 非空但 message 是空壳（无正文/无工具/无推理）。
      // 照原样 200 会让宿主显示「无回答」还当成功，流式调用更是收到一堆空帧。
      if (!messageHasAnswer(payload.choices[0]?.message)) {
        return errorResponse(CODES.UPSTREAM, "上游返回了空回答（choices 非空但 message 没有正文/工具调用/推理）", 502, retryAfterHeaders(2))
      }
      if (stream) {
        // modelFixup=false 时也要让合成的 SSE 帧保留上游 model，不能写死 MODEL_ID。
        const frames = contentToSse(payload, { model: modelFixup ? MODEL_ID : String(payload.model ?? MODEL_ID) })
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
    // 空体/无法识别的 403 直接透传，宿主会当成权限终局搁置账号：明确限流词折 429，其余折 502 可重试。
    const said = upstreamMessage(payload, text)
    const haystack = `${String(payload?.error?.type ?? payload?.error?.code ?? "")} ${said}`
    if (RATE_RE.test(haystack)) {
      return rejectionResponse("rate", status, said, { retryAfter: retryAfterOf(res.headers, { fallback: 60, cap: 60 }) })
    }
    return rejectionResponse("provider", status, said || "HTTP 403（上游未说明原因）", { retryAfter: retryAfterOf(res.headers, { fallback: 3, cap: 60 }) })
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
