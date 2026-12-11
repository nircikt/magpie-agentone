const TOKEN_MIN = 16
const TOKEN_MAX = 512
const TOKEN_RE = /^[A-Za-z0-9._~+/=:-]+$/
const BEARER_RE = /^bearer\s+/i
const PREFERRED_COOKIE_RE = /(?:^|;)\s*(?:__Secure-)?(?:better-auth\.)?session[_.]?token\s*=\s*([^;]+)/i
const COOKIE_PAIR_RE = /([A-Za-z0-9_.\-$]+)\s*=\s*([^;]*)/g

function looksLikeTokenValue(value) {
  if (typeof value !== "string") return false
  if (value.length < TOKEN_MIN || value.length > TOKEN_MAX) return false
  return TOKEN_RE.test(value)
}

/** 浏览器里复制出来的 cookie 值常是 URL 编码的（`s%3A…`），不解码就会被形状检查拒掉。 */
function decodeCookieValue(value) {
  const text = String(value ?? "").trim()
  if (!text.includes("%")) return text
  try {
    const decoded = decodeURIComponent(text).trim()
    return decoded || text
  } catch {
    return text
  }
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

  let cookieToken = ""
  const preferred = PREFERRED_COOKIE_RE.exec(value)
  if (preferred) {
    const candidate = decodeCookieValue(preferred[1])
    if (looksLikeTokenValue(candidate)) cookieToken = candidate
  }
  if (!cookieToken) {
    for (const match of value.matchAll(COOKIE_PAIR_RE)) {
      const name = match[1].toLowerCase()
      // 只认会话/令牌类 cookie：其余字段再长也不是 token。
      if (!/(?:^|[._-])(?:session|access|auth|sid|sessionid|token)(?:[._-]?(?:token|id|sid))?$/.test(name) && !/token$/.test(name)) continue
      const candidate = decodeCookieValue(match[2])
      if (looksLikeTokenValue(candidate)) {
        cookieToken = candidate
        break
      }
    }
  }
  if (cookieToken) value = cookieToken
  else value = decodeCookieValue(value)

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
