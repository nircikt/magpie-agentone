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
  if (res.status === 401 || res.status === 403) {
    return { ok: false, status: res.status, reason: CODES.UNAUTHORIZED, session, user }
  }
  if (res.status === 200) {
    return { ok: false, status: 200, reason: CODES.UNAUTHORIZED, session, user }
  }
  return { ok: false, status: res.status, reason: CODES.UPSTREAM, session, user }
}

export function accountOf({ user, session } = {}) {
  const email = typeof user?.email === "string" ? user.email.trim() : ""
  const name = typeof user?.name === "string" ? user.name.trim() : ""
  const uid = typeof user?.id === "string" ? user.id.trim() : ""
  const raw = session?.expiresAt
  const expires = typeof raw === "number" ? raw : Date.parse(String(raw ?? ""))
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
