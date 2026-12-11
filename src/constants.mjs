export const PROVIDER = "agentone"
export const PROVIDER_NAME = "AgentOne"

export const ORIGIN = "https://www.agent-one.dev"
export const WEBSITE = `${ORIGIN}/`
export const BASE = `${ORIGIN}/api/openai-compat/v1`
export const SDK = "@ai-sdk/openai-compatible"

export const DEVICE_CODE_PATH = "/api/auth/device/code"
export const DEVICE_TOKEN_PATH = "/api/auth/device/token"
export const SESSION_PATH = "/api/auth/get-session"
export const CUSTOMER_STATE_PATH = "/api/auth/customer/state"

export const CLIENT_ID = "agent-one-desktop"
export const GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code"
export const VERIFICATION_URI = `${ORIGIN}/device`

export const MODEL_ID = "agent-one-auto"
export const MODEL_LABEL = "AgentOne Auto"
export const CONTEXT_WINDOW = 100_000
export const MAX_OUTPUT_TOKENS = 32_000

export const REQUEST_TIMEOUT_MS = 20_000
export const USAGE_TIMEOUT_MS = 8_000
/** authorize() 必须秒回：申请设备码单独给短超时，别让登录框卡在上游故障上。 */
export const DEVICE_CODE_TIMEOUT_MS = 8_000
/** authorize() 里唯一允许的网络等待上限：超了立刻给可读错误，不让登录步骤挂住。 */
export const AUTHORIZE_BUDGET_MS = 3_000
/** 聊天请求的「连接 + 首字节」上限：SSE 看门狗只在响应头到达后才起作用。 */
export const CONNECT_TIMEOUT_MS = 45_000
export const DEVICE_TTL_MS = 1_800_000
export const DEVICE_INTERVAL_S = 5

export const REFRESH_LEAD_MS = 6 * 60 * 60 * 1000
/** 宿主等待 refresh 的上限是 15s：续期里的校验必须明显短于它。 */
export const REFRESH_VERIFY_TIMEOUT_MS = 10_000
/** 整个 refresh（本机读取 + 校验）的硬预算，超了就保持原凭据。 */
export const REFRESH_BUDGET_MS = 12_000
/** 本机导入整段搜索的硬预算：linux 最多 24 次 spawn，每次都可能卡满子进程超时。 */
export const LOCAL_IMPORT_BUDGET_MS = 10_000
export const USAGE_CACHE_MS = 60_000
export const USAGE_CACHE_FAIL_MS = 5_000
export const SSE_IDLE_TIMEOUT_MS = 30_000

export const CLIENT_NAME = "magpie-agentone"







export const ICON = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHJlY3Qgd2lkdGg9IjI0IiBoZWlnaHQ9IjI0IiByeD0iNSIgZmlsbD0iIzExMTgyNyIvPjxwYXRoIGQ9Ik01LjUgMTcuNVY2LjVoMy40bDMuMSA2LjIgMy4xLTYuMmgzLjR2MTFoLTN2LTYuM2wtMi41IDQuOWgtMi4xbC0yLjUtNC45djYuM3oiIGZpbGw9IiNmZmYiLz48L3N2Zz4="
