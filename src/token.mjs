const TOKEN_MIN = 16
const TOKEN_MAX = 512
const TOKEN_RE = /^[A-Za-z0-9._~+/=:-]+$/
const BEARER_RE = /^bearer\s+/i
const COOKIE_RE = /^[A-Za-z0-9_.\-$]+=([^;]+)/

function looksLikeTokenValue(value) {
  if (typeof value !== "string") return false
  if (value.length < TOKEN_MIN || value.length > TOKEN_MAX) return false
  return TOKEN_RE.test(value)
}

export function looksLikeToken(value) {
  return looksLikeTokenValue(typeof value === "string" ? value.trim() : "")
}

function fromObject(value) {
  for (const key of ["access", "access_token", "accessToken", "token", "key", "value", "apiKey"]) {
    const inner = value[key]
    if (typeof inner === "string" && inner.trim()) return normalizeSecret(inner)
  }
  return ""
}

export function normalizeSecret(raw) {
  if (raw == null) return ""
  if (typeof raw === "object") return fromObject(raw)
  if (typeof raw !== "string") return ""

  let value = raw.trim()
  if (!value) return ""
  value = value.replace(BEARER_RE, "").trim()
  if (!value) return ""

  if (value.startsWith("{") || value.startsWith("[") || value.startsWith('"')) {
    try {
      const parsed = JSON.parse(value)
      if (parsed && typeof parsed === "object") return normalizeSecret(parsed)
    } catch {}
  }

  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      const parsed = JSON.parse(value)
      if (typeof parsed === "string") value = parsed.trim()
    } catch {
      value = value.slice(1, -1).trim()
    }
  }

  if (!looksLikeTokenValue(value)) {
    const cookie = COOKIE_RE.exec(value)
    if (cookie && looksLikeTokenValue(cookie[1].trim())) value = cookie[1].trim()
  }

  return value
}

export function tokenOf(auth) {
  if (!auth || typeof auth !== "object") return ""
  for (const key of ["access", "key", "token", "apiKey", "access_token"]) {
    const token = normalizeSecret(auth[key])
    if (looksLikeToken(token)) return token
  }
  return ""
}

export function maskToken(token) {
  const value = String(token ?? "")
  if (!value) return ""
  return `${value.slice(0, 2)}…(${value.length})`
}
