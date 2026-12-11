import { readFileSync } from "node:fs"

import {
  BASE,
  CLIENT_NAME,
  DEVICE_CODE_TIMEOUT_MS,
  DEVICE_INTERVAL_S,
  ICON,
  MODEL_ID,
  PROVIDER,
  PROVIDER_NAME,
  REFRESH_LEAD_MS,
  REFRESH_VERIFY_TIMEOUT_MS,
  REFRESH_BUDGET_MS,
  SDK,
  USAGE_CACHE_FAIL_MS,
  USAGE_CACHE_MS,
  WEBSITE,
} from "./src/constants.mjs"
import { requestDeviceCode, waitForDeviceToken } from "./src/device.mjs"
import { AgentOneError, CODES, errorText } from "./src/errors.mjs"
import { importLocalToken } from "./src/local.mjs"
import { modelsForConfig } from "./src/model.mjs"
import { createRelay } from "./src/relay.mjs"
import { accountOf, renewalRecord, successRecord, verifySession } from "./src/session.mjs"
import { looksLikeToken, normalizeSecret, tokenOf } from "./src/token.mjs"
import { createUsageReader } from "./src/usage.mjs"

const VERSION = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version


const CLIENT_HEADERS = { "user-agent": `${CLIENT_NAME}/${VERSION}` }

function failed(error) {
  return { type: "failed", error: errorText(error) || "登录失败" }
}

function guard(fn) {
  return async (...args) => {
    try {
      return await fn(...args)
    } catch (error) {
      return failed(error)
    }
  }
}

export const AgentOneProviderPlugin = async (_context = {}, options = {}) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch
  const now = typeof options?.now === "function" ? options.now : () => Date.now()

  const localDeps = {
    platform: options?.platform ?? process.platform,
    env: options?.env ?? process.env,
    home: options?.home,
    ...(typeof options?.run === "function" ? { run: options.run } : {}),
    ...(typeof options?.timeout === "number" ? { timeout: options.timeout } : {}),
    now,
  }
  const sleepOpt = typeof options?.sleep === "function" ? { sleep: options.sleep } : {}

  const completeLogin = guard(async (rawToken) => {
    const token = normalizeSecret(rawToken)
    if (!looksLikeToken(token)) {
      throw new AgentOneError(CODES.BAD_TOKEN, "token 形状不对（请把 AgentOne session token 整串贴进来）")
    }
    const session = await verifySession(token, { fetchImpl })
    if (!session.ok) {
      if (session.reason === CODES.UNAUTHORIZED) {
        throw new AgentOneError(CODES.UNAUTHORIZED, "这个 token 已经失效：请在 AgentOne 里重新登录一次")
      }
      if (session.status === 403) {
        throw new AgentOneError(CODES.PROVIDER_ERROR, "AgentOne 暂时拒绝校验（HTTP 403），token 未失效：请稍后重试")
      }
      throw new AgentOneError(CODES.UPSTREAM, `校验 token 失败：HTTP ${session.status}`)
    }
    return successRecord(token, session.session, session.user)
  })

  const readUsage = createUsageReader({ fetchImpl, now, ttlSuccess: USAGE_CACHE_MS, ttlFailure: USAGE_CACHE_FAIL_MS })

  const refreshLocks = new Map()

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: modelsForConfig(),
        searches: false,
      }
      const entry = cfg.provider[PROVIDER]
      entry.website ??= WEBSITE
      entry.icon ??= ICON
      entry.maxConcurrency ??= 1
      // 老版本留下的空条目也要补模型，否则卡片显示 0 models。
      if (!entry.models || Object.keys(entry.models).length === 0) entry.models = modelsForConfig()
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      refreshLead: REFRESH_LEAD_MS,

      methods: [
        {
          type: "oauth",
          label: "浏览器登录",
          async authorize() {
            const flow = await requestDeviceCode({ fetchImpl, timeout: DEVICE_CODE_TIMEOUT_MS })
            return {
              url: flow.verificationUriComplete || flow.verificationUri,
              method: "auto",
              opened: false,
              instructions: `已打开 agent-one.dev 授权页：登录后确认代码 ${flow.userCode}。确认完自动登录，不需要回来粘贴任何东西。`,
              callback: guard(async (_value, { signal } = {}) => {
                const token = await waitForDeviceToken({
                  ...flow,
                  fetchImpl,
                  signal,
                  timeout: 20_000,
                  ...sleepOpt,
                })
                return completeLogin(token)
              }),
            }
          },
        },
        {
          type: "oauth",
          label: "从本机导入",
          async authorize() {
            const found = await importLocalToken(localDeps)
            return {
              url: "",
              method: "auto",
              opened: true,
              instructions: found.token
                ? `已在本机找到 AgentOne 登录态（${found.source}），正在校验…`
                : "没有找到本机登录态：请先在这台机器的 AgentOne 客户端里登录一次，或改用「浏览器登录」。",
              callback: guard(async () => {
                if (!found.token) {
                  const detail = (found.notes ?? []).filter(Boolean).slice(-2).join("；")
                  throw new AgentOneError(
                    CODES.LOCAL_NOT_FOUND,
                    `本机没有找到 AgentOne 登录态${detail ? `（${detail}）` : ""}`
                  )
                }
                return completeLogin(found.token)
              }),
            }
          },
        },
        {
          type: "api",
          label: "session token",
          placeholder: "32 位 session token（agent-one.dev → 开发者工具 → 存储 → 凭据）",
        },
      ],

      async refresh(auth) {
        const current = tokenOf(auth)
        if (!current) return undefined
        const key = `${auth?.uid || auth?.accountId || "default"}:${current.slice(0, 6)}`
        if (refreshLocks.has(key)) return refreshLocks.get(key)

        const job = (async () => {
          let budgetTimer
          try {
            const work = (async () => {
              const found = await importLocalToken(localDeps)
              if (!found.token || found.token === current) return undefined
              const session = await verifySession(found.token, { fetchImpl, timeout: REFRESH_VERIFY_TIMEOUT_MS })
              if (!session.ok) return undefined
              const who = renewalRecord(found.token, session.session, session.user)
              const storedUid = typeof auth?.uid === "string" ? auth.uid.trim() : ""
              const storedAccount = typeof auth?.accountId === "string" ? auth.accountId.trim() : ""
              if (storedUid && who.uid && storedUid !== who.uid) return undefined
              if (!storedUid && storedAccount && who.accountId && storedAccount !== who.accountId) return undefined
              return who
            })()
            // 宿主只等 15s：本机读取 + 网络校验必须有总预算，超时保持原凭据。
            const budget = new Promise((resolve) => {
              budgetTimer = setTimeout(() => resolve(undefined), REFRESH_BUDGET_MS)
            })
            return await Promise.race([work, budget])
          } catch {
            return undefined
          } finally {
            clearTimeout(budgetTimer)
            refreshLocks.delete(key)
          }
        })()

        refreshLocks.set(key, job)
        return job
      },

      async loader(getAuth) {
        const auth = await getAuth()
        const token = tokenOf(auth)
        return {
          baseURL: BASE,
          apiKey: token || "",
          headers: CLIENT_HEADERS,
          fetch: createRelay({ fetchImpl, token, clientHeaders: CLIENT_HEADERS }),
        }
      },

      async usage(getAuth) {
        let auth
        try {
          auth = await getAuth()
        } catch {
          return { windows: [], error: "读取登录态失败", signIn: "kept" }
        }
        const token = tokenOf(auth)
        if (!token) return { windows: [], error: "没有登录态", signIn: "kept" }
        return readUsage(token)
      },
    },

    provider: {
      id: PROVIDER,
      maxConcurrency: 1,
      async models() {
        return modelsForConfig()
      },
    },

    _internal: {
      VERSION,
      MODEL_ID,
      DEVICE_INTERVAL_S,
      completeLogin,
      accountOf,
      tokenOf,
      modelsForConfig,
      importLocalToken,
      verifySession,
      readUsage,
    },
  }
}

export default AgentOneProviderPlugin


