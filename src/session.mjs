import { ORIGIN, SESSION_PATH, REQUEST_TIMEOUT_MS } from "./constants.mjs"
import { request } from "./http.mjs"
import { CODES } from "./errors.mjs"
import { looksLikeToken } from "./token.mjs"

export async function verifySession(token, { fetchImpl = globalThis.fetch, origin = ORIGIN, signal, timeout = REQUEST_TIMEOUT_MS } = {}) {
  if (!looksLikeToken(token)) {
    return { ok: false, status: 0, reason: CODES.BAD_TOKEN, session: null, user: null }
  }
  const res = await request(`${origin}${SESSION_PATH}`, {
    token,
    fetchImpl,
    signal,
    timeout,
  })

  const user = res.json && typeof res.json === "object" ? (res.json.user ?? null) : null
  const session = res.json && typeof res.json === "object" ? (res.json.session ?? null) : null

  if (res.status === 200 && user && typeof user === "object") {
    return { ok: true, status: 200, reason: "", session, user }
  }
  if (res.status === 401) {
    return { ok: false, status: 401, reason: CODES.UNAUTHORIZED, session, user }
  }
  // 403 不是登录终局：AgentOne 会把风控/内部故障也写成 403，按契约保留登录态。
  if (res.status === 403) {
    return { ok: false, status: 403, reason: CODES.PROVIDER_ERROR, session, user }
  }
  if (res.status === 200 && res.jsonParsed === true && res.json === null) {
    // get-session 以合法 JSON null 明确答复"没有会话"（与 usage 的 401 一致）。
    // 空体、HTML 插页、半截 JSON、缺字段对象没有这句明确答复，仍是上游异常。
    return { ok: false, status: 200, reason: CODES.UNAUTHORIZED, session, user }
  }
  if (res.status === 200) return { ok: false, status: 200, reason: CODES.UPSTREAM, session, user }
  return { ok: false, status: res.status, reason: CODES.UPSTREAM, session, user }
}

export function accountOf(input) {
  // 显式传 null 时默认参数 {} 不生效、解构会抛：先归一成对象。
  const { user, session } = input && typeof input === "object" ? input : {}
  const email = typeof user?.email === "string" ? user.email.trim() : ""
  const name = typeof user?.name === "string" ? user.name.trim() : ""
  const uid = typeof user?.id === "string" ? user.id.trim() : ""
  const raw = session?.expiresAt
  // 时间戳可能是数字，也可能是「数字字符串」（JSON 序列化常见）：只认 number 会让
  // expires 整个丢掉，宿主就没有到期时间可按 refreshLead 提前续期。
  // 数字时间戳可能是「秒」：当成毫秒会算出 1970 年，凭据立刻被当成过期。
  const numeric0 = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+(?:\.\d+)?$/.test(raw.trim()) ? Number(raw.trim()) : NaN
  const numeric = Number.isFinite(numeric0) ? (numeric0 > 0 && numeric0 < 1e12 ? numeric0 * 1000 : numeric0) : NaN
  const expires = Number.isFinite(numeric) ? numeric : Date.parse(String(raw ?? ""))
  return {
    accountId: email || name || "",
    uid,
    ...(Number.isFinite(expires) && expires > 0 ? { expires } : {}),
  }
}

export function successRecord(token, session, user) {
  const who = accountOf({ user, session })
  return {
    type: "success",
    access: token,
    ...(who.accountId ? { accountId: who.accountId } : {}),
    ...(who.uid ? { uid: who.uid } : {}),
    ...(who.expires ? { expires: who.expires } : {}),
  }
}

export function renewalRecord(token, session, user) {
  const who = accountOf({ user, session })
  return {
    access: token,
    ...(who.accountId ? { accountId: who.accountId } : {}),
    ...(who.uid ? { uid: who.uid } : {}),
    ...(who.expires ? { expires: who.expires } : {}),
  }
}
