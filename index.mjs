import { readFileSync } from "node:fs"

import {
  BASE,
  CLIENT_NAME,
  AUTHORIZE_BUDGET_MS,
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
      if (session.status === 200) {
        throw new AgentOneError(CODES.UPSTREAM, "校验响应不完整（HTTP 200 但没有用户信息，可能是网关插页）：token 未失效，请稍后重试")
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
            // authorize 必须秒回：这里唯一允许的网络等待被压到 AUTHORIZE_BUDGET_MS，
            // 上游黑洞时立刻给可读错误，而不是让登录框挂满 DEVICE_CODE_TIMEOUT_MS。
            let flow
            try {
              flow = await requestDeviceCode({ fetchImpl, timeout: Math.min(DEVICE_CODE_TIMEOUT_MS, AUTHORIZE_BUDGET_MS) })
            } catch (error) {
              if (error?.code === CODES.TIMEOUT) {
                throw new AgentOneError(
                  CODES.TIMEOUT,
                  `申请设备码超时（${Math.round(AUTHORIZE_BUDGET_MS / 1000)} 秒）：AgentOne 暂时没有回应，请稍后重试，或改用「session token」登录`
                )
              }
              throw error
            }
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
            // 本机导入要跑 PowerShell / security / secret-tool，属于「网络/子进程等待」，
            // 按契约必须放 callback：authorize 立刻返回，别让登录框等子进程。
            return {
              url: "",
              method: "auto",
              opened: true,
              instructions: "正在这台机器上查找 AgentOne 登录态（凭据管理器 / 钥匙串 / Secret Service）…找到后自动校验并登录。",
              callback: guard(async (_value, { signal } = {}) => {
                const found = await importLocalToken({ ...localDeps, signal })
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
          const controller = new AbortController()
          let budgetTimer
          const work = (async () => {
            const found = await importLocalToken({ ...localDeps, signal: controller.signal })
            if (!found.token) return undefined
            const session = await verifySession(found.token, { fetchImpl, timeout: REFRESH_VERIFY_TIMEOUT_MS, signal: controller.signal })
            if (!session.ok) return undefined
            const who = renewalRecord(found.token, session.session, session.user)
            const storedUid = typeof auth?.uid === "string" ? auth.uid.trim() : ""
            const storedAccount = typeof auth?.accountId === "string" ? auth.accountId.trim() : ""
            if (storedUid && who.uid && storedUid !== who.uid) return undefined
            if (!storedUid && storedAccount && who.accountId && storedAccount !== who.accountId) return undefined
            // 同串也要续：better-auth 会滑动延长服务端有效期，沿用旧 expires 会让
            // 仍然有效的账号在 refreshLead 窗口里被反复续期、最后被判过期。
            if (found.token === current) {
              if (!who.expires) return undefined
              const storedExpires = Number(auth?.expires)
              if (Number.isFinite(storedExpires) && who.expires <= storedExpires) return undefined
            }
            return who
          })().catch(() => undefined)
          // 宿主只等 15s：本机读取 + 网络校验必须有总预算，超时保持原凭据。
          const budget = new Promise((resolve) => {
            budgetTimer = setTimeout(() => {
              // 预算到点就掐掉在跑的本机读取/校验，别留孤儿子进程。
              controller.abort(new Error("refresh budget"))
              resolve(undefined)
            }, REFRESH_BUDGET_MS)
          })
          try {
            return await Promise.race([work, budget])
          } finally {
            clearTimeout(budgetTimer)
            // 锁要等工作真正收尾再放：否则预算一返回，下一次 refresh 会并发再 spawn 一个子进程。
            void work.finally(() => refreshLocks.delete(key))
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

      async usage(getAuth, _provider, opts = {}) {
        // 契约第三参 {signal,printOnly,asked}：signal 是宿主的取消，必须一路传到额度请求。
        const signal = opts?.signal
        if (signal?.aborted) return { windows: [], signIn: "kept" }
        let auth
        try {
          auth = await getAuth()
        } catch {
          return { windows: [], error: "读取登录态失败", signIn: "kept" }
        }
        const token = tokenOf(auth)
        if (!token) return { windows: [], error: "没有登录态", signIn: "kept" }
        // asked / printOnly 表示用户主动点的刷新：那种不吃缓存（与 musicbuddy 同口径）。
        const force = opts?.asked === true || opts?.printOnly === true
        return readUsage(token, { signal, force })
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


