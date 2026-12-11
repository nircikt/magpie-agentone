import { CODES, AgentOneError, errorText } from "./errors.mjs"
import { REQUEST_TIMEOUT_MS } from "./constants.mjs"

function jsonHeaders() {
  return { accept: "application/json" }
}

export function finiteTimeout(value, fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return Math.max(1_000, fallback)
  return Math.max(1_000, parsed)
}

export async function request(url, options = {}) {
  const {
    method = "GET",
    body,
    token,
    headers = {},
    timeout = REQUEST_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    signal,
    retryNetwork = method === "GET",
  } = options

  if (typeof fetchImpl !== "function") throw new AgentOneError(CODES.NETWORK, "没有可用的 fetch 实现")

  let attempt = 0
  for (;;) {
    attempt += 1
    try {
      const res = await once(url, { method, body, token, headers, timeout, fetchImpl, signal })
      if (res.status >= 500 && retryNetwork && attempt === 1) {
        await new Promise((r) => setTimeout(r, 200))
        continue
      }
      return res
    } catch (error) {
      if (error?.code === CODES.NETWORK && retryNetwork && attempt === 1) {
        await new Promise((r) => setTimeout(r, 200))
        continue
      }
      throw error
    }
  }
}

async function once(url, { method, body, token, headers, timeout, fetchImpl, signal }) {
  const controller = new AbortController()
  // 空串/NaN/0 都不能变成 setTimeout(NaN)=0 —— 那会让请求刚发出就被自己掐断。
  const ms = finiteTimeout(timeout, REQUEST_TIMEOUT_MS)
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error("timeout"))
  }, ms)
  const onAbort = () => controller.abort(signal?.reason ?? new Error("aborted"))
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener?.("abort", onAbort, { once: true })
  }

  let res
  let text = ""
  try {
    res = await fetchImpl(url, {
      method,
      headers: {
        ...jsonHeaders(),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      signal: controller.signal,
    })
    text = await safeText(res)
    if (text === null) {
      // 响应体读失败（连接中断）不能当成「200 + 空体」：那会让校验把账号误判成登录失效。
      throw new AgentOneError(CODES.NETWORK, `请求 ${shortUrl(url)} 的响应体读取失败`)
    }
  } catch (error) {
    if (signal?.aborted) throw error
    if (timedOut) {
      throw new AgentOneError(CODES.TIMEOUT, `请求 ${shortUrl(url)} 超时（${Math.round(ms / 1000)}s）`, { cause: error })
    }
    throw new AgentOneError(CODES.NETWORK, `请求 ${shortUrl(url)} 失败：${errorText(error)}`, { cause: error })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.("abort", onAbort)
  }

  let json = null
  if (text) {
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
  }
  return { status: res.status, ok: res.ok, headers: res.headers, json, text }
}

async function safeText(res) {
  try {
    return await res.text()
  } catch {
    return null
  }
}

function shortUrl(url) {
  try {
    const u = new URL(String(url))
    return `${u.origin}${u.pathname}`
  } catch {
    return String(url).split("?")[0]
  }
}
