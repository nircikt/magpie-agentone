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

const TIMED_OUT = Symbol("agentone-request-timeout")

async function once(url, { method, body, token, headers, timeout, fetchImpl, signal }) {
  const controller = new AbortController()
  // 空串/NaN/0 都不能变成 setTimeout(NaN)=0 —— 那会让请求刚发出就被自己掐断。
  const ms = finiteTimeout(timeout, REQUEST_TIMEOUT_MS)
  let timedOut = false
  let timer
  // 宿主的 fetch 会吞掉 AbortSignal（契约明写）：只 abort 不 race，请求就会永久挂死。
  // 用「resolve 一个哨兵」而不是 reject：竞态胜出后这个 promise 不会变成 unhandledRejection。
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error("timeout"))
      resolve(TIMED_OUT)
    }, ms)
  })
  const onAbort = () => controller.abort(signal?.reason ?? new Error("aborted"))
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener?.("abort", onAbort, { once: true })
  }

  let res
  let text = ""
  try {
    const pending = fetchImpl(url, {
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
    // 超时胜出后，迟到的 fetch 失败不能变成 unhandledRejection 把宿主带走。
    Promise.resolve(pending).catch(() => {})
    res = await Promise.race([pending, deadline])
    if (res === TIMED_OUT) {
      throw new AgentOneError(CODES.TIMEOUT, `请求 ${shortUrl(url)} 超时（${Math.round(ms / 1000)}s）`)
    }
    const reading = safeText(res)
    text = await Promise.race([reading, deadline])
    if (text === TIMED_OUT) {
      // body 已被 text() 锁住时 cancel() 返回的是「拒绝的 promise」，不是同步抛：
      // 不接住就会变成 unhandledRejection 把宿主带走。
      try {
        Promise.resolve(res.body?.cancel?.()).catch(() => {})
      } catch {}
      throw new AgentOneError(CODES.TIMEOUT, `请求 ${shortUrl(url)} 的响应体超时（${Math.round(ms / 1000)}s）`)
    }
    if (text === null) {
      // 响应体读失败（连接中断）不能当成「200 + 空体」：那会让校验把账号误判成登录失效。
      throw new AgentOneError(CODES.NETWORK, `请求 ${shortUrl(url)} 的响应体读取失败`)
    }
  } catch (error) {
    if (signal?.aborted) throw error
    if (error?.code === CODES.TIMEOUT) throw error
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
