import { CODES, AgentOneError, errorText } from "./errors.mjs"
import { REQUEST_TIMEOUT_MS } from "./constants.mjs"

function jsonHeaders() {
  return { accept: "application/json" }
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
  const timer = setTimeout(() => controller.abort(new Error("timeout")), Math.max(1_000, timeout))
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
  } catch (error) {
    if (signal?.aborted) throw error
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
    return ""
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
