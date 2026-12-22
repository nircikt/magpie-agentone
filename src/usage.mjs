import { CUSTOMER_STATE_PATH, ORIGIN, USAGE_CACHE_FAIL_MS, USAGE_CACHE_MS, USAGE_TIMEOUT_MS } from "./constants.mjs"
import { request } from "./http.mjs"
import { errorText } from "./errors.mjs"

const NUM_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i

export function num(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value !== "string") return null
  const text = value.trim()
  if (!text || !NUM_RE.test(text)) return null
  const parsed = Number(text)
  return Number.isFinite(parsed) ? parsed : null
}

function isoOr(value) {
  // 周期结束时间可能是 ISO 串，也可能是 epoch（数字或数字字符串）：
  // 只走 Date.parse 会把 epoch 判成非法，额度卡片的「下次重置」整个消失。
  const asNumber = typeof value === "number" ? value : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value.trim()) : NaN
  if (Number.isFinite(asNumber) && asNumber > 0) {
    const ms = asNumber < 1e12 ? asNumber * 1000 : asNumber
    const date = new Date(ms)
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
  }
  const text = String(value ?? "").trim()
  if (!text) return undefined
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

function round2(value) {
  return Math.round(value * 100) / 100
}

function fmt(value) {
  return Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 })
}

function clampPct(value) {
  if (!Number.isFinite(value)) return null
  return Math.min(100, Math.max(0, round2(value)))
}

const INTERVAL_LABEL = Object.freeze({ day: "day", week: "wk", month: "mo", year: "yr" })

export function usageFromCustomer(state) {
  const customer = state && typeof state === "object" && !Array.isArray(state) ? state : {}
  const subs = (Array.isArray(customer.active_subscriptions) ? customer.active_subscriptions : []).filter(
    (item) => item && typeof item === "object" && !Array.isArray(item)
  )
  // 数组里可能同时有「已取消的旧订阅」和「生效中的新订阅」：取第一个对象会让旧订阅盖掉现套餐。
  const sub = subs.find((item) => String(item.status ?? "active").toLowerCase() === "active") ?? subs[0] ?? null
  const active = !sub || String(sub.status ?? "active").toLowerCase() === "active"
  // 非 active 订阅的 meter 不再算“现额度”，否则过期套餐会盖住当前余额。
  const meters = (Array.isArray(customer.active_meters) ? customer.active_meters : []).filter(
    (item) => item && typeof item === "object" && active
  )

  const periodEnd = isoOr(sub?.current_period_end ?? meters[0]?.current_period_end)
  const amount = num(sub?.amount)
  const currency = String(sub?.currency ?? "").trim().toUpperCase()
  const intervalRaw = String(sub?.recurring_interval ?? "").trim().toLowerCase()
  const interval = INTERVAL_LABEL[intervalRaw] ?? (intervalRaw || "mo")
  // Polar 的 subscription.amount 是「最小货币单位」（cents）：10000 = $100，直接显示会放大 100 倍。
  const major = amount === null ? null : round2(amount / 100)
  const plan = major !== null && major > 0 ? `${currency || "USD"} ${fmt(major)}/${interval}` : "Free"

  let consumed = 0
  let credited = 0
  let balance = 0
  let hasLimit = false
  let hasBalance = false
  for (const meter of meters) {
    const c = num(meter.consumed_units)
    const l = num(meter.credited_units)
    const b = num(meter.balance)
    if (c !== null) consumed += c
    if (l !== null && l > 0) {
      credited += l
      hasLimit = true
    }
    if (b !== null) {
      balance += b
      hasBalance = true
    }
  }
  consumed = round2(consumed)
  credited = round2(credited)
  balance = round2(balance)

  const windows = []
  if (hasLimit) {
    const pct = clampPct((consumed / credited) * 100)
    windows.push({
      name: "Credits",
      ...(pct === null ? {} : { used: pct }),
      amount: consumed,
      limit: credited,
      unit: "credits",
      display: `${fmt(consumed)} / ${fmt(credited)} credits`,
      ...(periodEnd ? { resetsAt: periodEnd } : {}),
    })
  } else if (hasBalance) {
    windows.push({
      name: "Credits",
      balance,
      unit: "credits",
      display: `${fmt(balance)} credits`,
      aside: false,
    })
  }

  const name = typeof customer.name === "string" ? customer.name.trim() : ""
  const email = typeof customer.email === "string" ? customer.email.trim() : ""

  return {
    plan,
    ...(name || email ? { user: name || email } : {}),
    ...(periodEnd ? { until: periodEnd } : {}),
    ...(sub ? { renew: sub.cancel_at_period_end ? "off" : "auto" } : {}),
    ...(active ? {} : { error: "订阅已失效，请检查账号状态" }),
    windows,
  }
}

export async function readCustomerState(token, { fetchImpl = globalThis.fetch, origin = ORIGIN, signal, timeout = USAGE_TIMEOUT_MS } = {}) {
  return request(`${origin}${CUSTOMER_STATE_PATH}`, { token, fetchImpl, signal, timeout })
}

export function createUsageReader({
  fetchImpl = globalThis.fetch,
  origin = ORIGIN,
  now = () => Date.now(),
  ttlSuccess = USAGE_CACHE_MS,
  ttlFailure = USAGE_CACHE_FAIL_MS,
  signal,
  timeout,
  maxEntries = 8,
} = {}) {
  const cache = new Map()
  const inflight = new Map()

  const remember = (token, result, ok) => {
    // Map.set 不会挪动已有键的位置：先删再写，插入序才等于写入序，淘汰才不会赶走最热的令牌。
    cache.delete(token)
    cache.set(token, { at: now(), ttl: ok ? ttlSuccess : ttlFailure, result })
    // 令牌轮换后旧条目不能无限堆积：按写入时间淘汰最老的。
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }
  const fresh = (token) => {
    const hit = cache.get(token)
    if (!hit) return null
    return now() - hit.at < hit.ttl ? hit.result : null
  }

  return async function readUsage(token, { signal: callSignal, force = false } = {}) {
    if (!token) return { windows: [], error: "没有登录态", signIn: "kept" }
    // 宿主第三参带的取消信号必须生效：已经放弃的额度读取不该再打上游。
    const active = callSignal ?? signal
    if (active?.aborted) return { windows: [], signIn: "kept" }
    // asked/printOnly（用户主动点刷新）不吃缓存：否则 60s 内点刷新拿到的还是旧余额。
    if (!force) {
      const hit = fresh(token)
      if (hit) return hit
    }
    // 在途请求仍然合流：并发刷新不该双打上游。
    if (inflight.has(token)) return inflight.get(token)

    const job = (async () => {
      let result
      try {
        const res = await readCustomerState(token, { fetchImpl, origin, signal: active, timeout })
        // 只有 401 才是登录终局；403（额度接口权限/风控）按契约保持 kept，别打死账号。
        if (res.status === 401) {
          result = { windows: [], error: "AgentOne 登录已失效，请重新登录", signIn: "expired" }
          remember(token, result, false)
          return result
        }
        if (res.status === 403) {
          result = { windows: [], error: "额度接口暂时拒绝访问（HTTP 403），登录态保留", signIn: "kept" }
          remember(token, result, false)
          return result
        }
        // 与 get-session 校验同口径：合法 HTTP 200 JSON null 是明确的无会话答复。
        if (res.status === 200 && res.jsonParsed === true && res.json === null) {
          result = { windows: [], error: "AgentOne 登录已失效，请重新登录", signIn: "expired" }
          remember(token, result, false)
          return result
        }
        if (!res.ok || !res.json) {
          result = { windows: [], error: `读取额度失败：HTTP ${res.status}`, signIn: "kept" }
          remember(token, result, false)
          return result
        }
        result = usageFromCustomer(res.json)
        remember(token, result, true)
        return result
      } catch (error) {
        // 被取消不是「读取失败」：写进失败缓存会让接下来 ttlFailure 内的正常读取拿到假错误。
        if (active?.aborted) return { windows: [], signIn: "kept" }
        result = { windows: [], error: `读取额度失败：${errorText(error)}`, signIn: "kept" }
        remember(token, result, false)
        return result
      } finally {
        inflight.delete(token)
      }
    })()

    inflight.set(token, job)
    return job
  }
}
