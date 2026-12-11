import {
  CLIENT_ID,
  DEVICE_CODE_PATH,
  DEVICE_INTERVAL_S,
  DEVICE_TOKEN_PATH,
  DEVICE_TTL_MS,
  GRANT_TYPE,
  ORIGIN,
  REQUEST_TIMEOUT_MS,
  VERIFICATION_URI,
} from "./constants.mjs"
import { request } from "./http.mjs"
import { AgentOneError, CODES, deviceTokenError, upstreamMessage } from "./errors.mjs"

export async function requestDeviceCode({
  fetchImpl = globalThis.fetch,
  origin = ORIGIN,
  clientId = CLIENT_ID,
  timeout = REQUEST_TIMEOUT_MS,
  signal,
} = {}) {
  const res = await request(`${origin}${DEVICE_CODE_PATH}`, { method: "POST", body: { client_id: clientId }, fetchImpl, timeout, signal })
  const payload = res.json ?? {}
  const detail = upstreamMessage(payload, res.text)
  if (res.status >= 400 || !payload.device_code) {
    throw new AgentOneError(CODES.UPSTREAM, `申请设备码失败：HTTP ${res.status}${detail ? ` · ${detail}` : ""}`)
  }
  const interval = Number(payload.interval)
  const expiresIn = Number(payload.expires_in)
  return {
    deviceCode: String(payload.device_code),
    userCode: String(payload.user_code ?? ""),
    verificationUri: String(payload.verification_uri || VERIFICATION_URI),
    verificationUriComplete: String(payload.verification_uri_complete ?? ""),
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : Math.floor(DEVICE_TTL_MS / 1000),
    interval: Number.isFinite(interval) && interval > 0 ? interval : DEVICE_INTERVAL_S,
  }
}

export async function waitForDeviceToken({
  deviceCode,
  interval = DEVICE_INTERVAL_S,
  expiresIn = Math.floor(DEVICE_TTL_MS / 1000),
  fetchImpl = globalThis.fetch,
  origin = ORIGIN,
  clientId = CLIENT_ID,
  signal,
  sleep = defaultSleep,
  now = () => Date.now(),
  timeout = REQUEST_TIMEOUT_MS,
  maxTransient = 6,
} = {}) {
  if (!deviceCode) throw new AgentOneError(CODES.UPSTREAM, "缺少 device_code")
  const deadline = now() + expiresIn * 1000
  let wait = Math.max(1, interval) * 1000
  let transient = 0

  for (;;) {
    if (signal?.aborted) throw new AgentOneError(CODES.DEVICE_DENIED, "已取消登录")

    let res = null
    try {
      res = await request(`${origin}${DEVICE_TOKEN_PATH}`, {
        method: "POST",
        body: { grant_type: GRANT_TYPE, device_code: deviceCode, client_id: clientId },
        fetchImpl,
        timeout,
        signal,
      })
    } catch (error) {
      if (signal?.aborted) throw new AgentOneError(CODES.DEVICE_DENIED, "已取消登录")
      transient += 1
      if (transient > maxTransient) throw error
    }

    if (res) {
      const payload = res.json ?? {}
      if (res.status === 200 && typeof payload.access_token === "string" && payload.access_token.trim()) {
        return payload.access_token.trim()
      }
      const code = deviceTokenError(payload)
      if (code === "authorization_pending" || (res.status === 200 && !code)) transient = 0
      if (code === "slow_down") {
        wait += 5_000
      } else if (code === "access_denied") {
        throw new AgentOneError(CODES.DEVICE_DENIED, "你在网页上拒绝了这个登录请求")
      } else if (code === "expired_token") {
        throw new AgentOneError(CODES.DEVICE_EXPIRED, "设备码已过期：请重新发起登录")
      } else if (code && code !== "authorization_pending") {
        const detail = upstreamMessage(payload, res.text)
        if (detail && res.status < 500) throw new AgentOneError(CODES.UPSTREAM, `换 token 失败：${detail}`)
      } else if (res.status === 200) {
        throw new AgentOneError(CODES.UPSTREAM, "上游没有返回 access_token")
      }
      if (res.status >= 500) {
        transient += 1
        if (transient > maxTransient) {
          throw new AgentOneError(CODES.UPSTREAM, `换 token 连续失败：HTTP ${res.status}`)
        }
      } else if (res.status >= 400 && code !== "authorization_pending" && code !== "slow_down") {
        // 404/401 之类没有可识别 OAuth 码的失败也要计数，否则空转轮询到设备码 TTL（实测 361 次 / 30 分钟）。
        transient += 1
        if (transient > maxTransient) {
          const detail = upstreamMessage(payload, res.text)
          throw new AgentOneError(CODES.UPSTREAM, `换 token 连续失败：HTTP ${res.status}${detail ? ` · ${detail}` : ""}`)
        }
      }
    }

    if (now() + wait > deadline) throw new AgentOneError(CODES.DEVICE_EXPIRED, "设备码已过期：请重新发起登录")
    await sleep(wait, signal)
    if (now() > deadline) throw new AgentOneError(CODES.DEVICE_EXPIRED, "设备码已过期：请重新发起登录")
  }
}

export function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AgentOneError(CODES.DEVICE_DENIED, "已取消登录"))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new AgentOneError(CODES.DEVICE_DENIED, "已取消登录"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}
