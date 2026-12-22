import { readFileSync, readdirSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join, relative } from "node:path"

const root = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(root, "..")
const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8")
const pkg = JSON.parse(read("package.json"))

const checks = []
const check = (name, fn) => {
  try {
    const detail = fn()
    checks.push({ name, ok: true, detail })
  } catch (error) {
    checks.push({ name, ok: false, detail: error.message })
  }
}
const assert = (condition, message) => {
  if (!condition) throw new Error(message)
}

check("入口只导出一个插件工厂", () => {
  const source = read("index.mjs")
  const named = [...source.matchAll(/^export (?:const|async function|function)\s+(\w+)/gm)].map((m) => m[1])
  assert(named.length === 1, `具名导出 ${named.length} 个：${named.join(",")}`)
  assert(/^export default AgentOneProviderPlugin$/m.test(source), "缺 default 导出")
  return named.join(",")
})

check("图标是合法的 SVG data URI", () => {
  const icon = pkg.magpie.icon
  assert(icon.startsWith("data:image/svg+xml;base64,"), "图标不是 SVG data URI")
  const svg = Buffer.from(icon.slice(26), "base64").toString("utf8")
  assert(svg.includes("<svg") && svg.includes("</svg>"), "base64 解不出 SVG")
  return `${svg.length} 字节`
})

check("provider 元数据与并发闸门", () => {
  assert(pkg.magpie.providers.agentone.id === "agentone", "provider id 不对")
  assert(pkg.magpie.maxConcurrency === 1, "maxConcurrency 必须是 1")
  return "agentone / maxConcurrency 1"
})

check("模型表只有一个 agent-one-auto", () => {
  const source = read("src/constants.mjs")
  assert(source.includes('MODEL_ID = "agent-one-auto"'), "模型 id 不对")
  return "agent-one-auto"
})

check("六种钩子齐全", () => {
  const source = read("index.mjs")
  for (const name of ["config", "authorize", "refresh", "loader", "usage", "models"]) {
    assert(source.includes(name), `缺 ${name}`)
  }
  return "config/methods/refresh/loader/usage/models"
})

check("模型能力五类布尔齐全", () => {
  const source = read("src/model.mjs")
  for (const key of ["text", "image", "audio", "video", "pdf"]) {
    assert(new RegExp(`${key}:\\s*(true|false)`).test(source), `缺 ${key}`)
  }
  return "text/image/audio/video/pdf"
})

check("凭据顶层且没有伪 refresh 字段", () => {
  const source = read("src/session.mjs")
  assert(source.includes("access: token"), "access 不在顶层")
  assert(!source.includes('refresh: ""'), "存在伪 refresh 字段")
  return "access 顶层，无 refresh:\"\""
})

check("三种登录方式齐全", () => {
  const source = read("index.mjs")
  for (const label of ["浏览器登录", "从本机导入", "session token"]) {
    assert(source.includes(label), `缺 ${label}`)
  }
  return "浏览器登录 / 从本机导入 / session token"
})

check("429 合成必带 Retry-After", () => {
  const source = read("src/relay.mjs")
  assert(source.includes("retryAfterHeaders("), "没有 Retry-After 生成")
  const errors = read("src/errors.mjs")
  assert(errors.includes("retry-after"), "errors.mjs 没有 retry-after")
  return "retryAfterHeaders"
})

check("SSE 空闲看门狗", () => {
  const source = read("src/sse.mjs")
  assert(source.includes("idleTimer"), "没有空闲计时器")
  assert(source.includes("reader.cancel"), "没有 early cancel")
  assert(source.includes("isPayloadLine(line)"), "心跳注释帧仍会重置看门狗")
  return "idleTimer + cancel + 只认 data 帧"
})

check("非流式遇 SSE 会折回 JSON", () => {
  const relay = read("src/relay.mjs")
  const sse = read("src/sse.mjs")
  assert(relay.includes("sseTextToCompletion"), "relay 未聚合非流式 SSE")
  assert(sse.includes("export function sseTextToCompletion"), "缺聚合函数")
  return "sseTextToCompletion"
})

check("429 文案命中宿主分类词", () => {
  const relay = read("src/relay.mjs")
  assert(/rate limit/.test(relay), "限流文案缺 rate limit")
  assert(/余额不足/.test(relay), "额度文案缺 余额不足")
  assert(relay.includes("retryAfterOf"), "未透传上游 Retry-After")
  return "rate limit / 余额不足 + retryAfterOf"
})

check("续期记录保留 uid", () => {
  const source = read("src/session.mjs")
  const block = source.slice(source.indexOf("export function renewalRecord"))
  assert(block.includes("who.uid"), "renewalRecord 丢了 uid，账号守卫会失效")
  return "renewalRecord.uid"
})

check("Windows 凭据未命中也缓存", () => {
  const source = read("src/local.mjs")
  assert(source.includes("storeWindowsMiss"), "缺负缓存，会反复 spawn")
  return "命中/未命中都缓存 30s"
})

check("usage 缓存有界", () => {
  const source = read("src/usage.mjs")
  assert(source.includes("maxEntries"), "缓存无上限，令牌轮换会堆积")
  return "maxEntries 淘汰"
})

check("额度接口 403 保持 kept", () => {
  const source = read("src/usage.mjs")
  const block = source.slice(source.indexOf("const job ="))
  assert(!/status === 401 \|\| res\.status === 403/.test(block), "403 仍被标 expired，会打死账号")
  assert(/status === 403[\s\S]{0,220}signIn: "kept"/.test(block), "403 分支缺 kept")
  return "401 expired / 403 kept"
})

check("Polar amount 按 cents 折算", () => {
  const source = read("src/usage.mjs")
  assert(source.includes("amount / 100"), "订阅金额没除 100，付费套餐会放大 100 倍")
  return "amount/100"
})

check("聊天请求有首字节超时", () => {
  const source = read("src/relay.mjs")
  assert(source.includes("connectTimeoutMs"), "缺连接/首字节超时，TCP 黑洞会永久挂住")
  assert(source.includes("combineSignals"), "取消信号没有合并透传")
  assert(source.includes("504"), "超时未映射 504")
  return "connectTimeoutMs + AbortSignal.any + 504"
})

check("GET/HEAD 不带 body", () => {
  const source = read("src/relay.mjs")
  assert(source.includes('{ body: undefined }'), "GET 仍会转发 init.body，fetch 直接抛")
  return "body: undefined"
})

check("非 200 的 SSE 也分类", () => {
  const source = read("src/relay.mjs")
  assert(source.includes("if ((isSse || sseShaped(text)) && !payload)"), "非 200 事件流未折出错误体")
  return "isSse && !payload → fold"
})

check("流中途错误不吞成 200", () => {
  const source = read("src/sse.mjs")
  assert(source.includes("if (error && !finish) return { error }"), "中途错误被折成 200 正文")
  return "error && !finish"
})

check("额度词不误吃限流文案", () => {
  const source = read("src/relay.mjs")
  const line = source.split("\n").find((l) => l.startsWith("const CREDIT_STRONG_RE"))
  assert(line && !/\|balance\b/.test(line) && !/credits\?\\b/.test(line), "强额度词含裸 balance/credit，限流会被误判耗尽")
  return "强词只认耗尽语义"
})

check("authorize 秒回（设备码短超时）", () => {
  const constants = read("src/constants.mjs")
  assert(/DEVICE_CODE_TIMEOUT_MS = [1-8]_?000/.test(constants), "设备码超时过长，登录框会卡住")
  assert(read("index.mjs").includes("timeout: Math.min(DEVICE_CODE_TIMEOUT_MS, AUTHORIZE_BUDGET_MS)"), "authorize 没用短超时")
  return "DEVICE_CODE_TIMEOUT_MS ≤ 8s，实际压到 3s"
})

check("超时数值有兜底", () => {
  assert(read("src/http.mjs").includes("finiteTimeout"), "NaN/空串超时会让请求 0ms 自杀")
  assert(read("src/errors.mjs").includes("Number.isFinite(parsed)"), "retry-after 可能写成 NaN")
  return "finiteTimeout + retry-after 兜底"
})

check("订阅优先取 active", () => {
  const source = read("src/usage.mjs")
  assert(source.includes('subs.find((item) => String(item.status ?? "active").toLowerCase() === "active")'), "第一个订阅对象会盖掉生效中的套餐")
  return "find active ?? subs[0]"
})

check("流式请求体能被读出来", () => {
  const source = read("src/relay.mjs")
  assert(source.includes("export async function chatBodyText"), "缺 ReadableStream 请求体读取")
  assert(source.includes("const raw = await chatBodyText(body)"), "relay 仍用同步读取")
  return "chatBodyText 覆盖 stream/blob"
})

check("cookie 令牌先解码", () => {
  const source = read("src/token.mjs")
  assert(source.includes("decodeCookieValue"), "URL 编码 cookie 会被形状检查拒掉")
  return "decodeURIComponent"
})

check("num 只认十进制", () => {
  const source = read("src/usage.mjs")
  assert(source.includes("NUM_RE"), "num 会把 0x10 当 16 编造额度")
  return "NUM_RE 十进制白名单"
})

check("refresh 有总预算", () => {
  const constants = read("src/constants.mjs")
  const budget = Number(/REFRESH_BUDGET_MS = ([\d_]+)/.exec(constants)?.[1]?.replace(/_/g, ""))
  assert(budget > 0 && budget < 15_000, "refresh 预算必须短于宿主 15s 等待")
  const source = read("index.mjs")
  assert(source.includes("Promise.race([work, budget])"), "refresh 没有总预算 race")
  assert(source.includes("timeout: refreshVerifyTimeoutMs"), "续期校验仍用 20s 通用超时")
  assert(source.includes("Math.min(REFRESH_VERIFY_TIMEOUT_MS, options.refreshVerifyTimeoutMs)"), "测试注入不得放宽 10s 校验超时")
  assert(source.includes("Math.min(REFRESH_BUDGET_MS, options.refreshBudgetMs)"), "测试注入不得放宽总预算")
  return `${budget}ms 预算 + 10s 校验`
})

check("信号合并不丢超时", () => {
  const source = read("src/relay.mjs")
  assert(source.includes("const merged = new AbortController()"), "无 AbortSignal.any 时会丢掉首字节超时")
  return "手工 composite 兜底"
})

check("Windows 凭据用注入 env", () => {
  const source = read("src/local.mjs")
  assert(source.includes("fromWindowsCredential(exec, notes, env, inner)"), "Windows 分支忽略注入 env")
  assert(!source.includes("{ ...process.env, MAGPIE_AGENTONE_TARGETS"), "仍硬用 process.env")
  return "baseEnv ?? process.env"
})

check("错误帧带空 choices 也不丢", () => {
  const source = read("src/sse.mjs")
  assert(source.includes("if (frame.error) {"), "错误帧带 choices:[] 会被折成 200 空回复")
  assert(!source.includes("if (frame.error && !Array.isArray(frame.choices))"), "旧的漏判守卫仍在")
  return "先收 error 再看 choices"
})

check("工具调用续片并进上一槽位", () => {
  const source = read("src/sse.mjs")
  assert(source.includes("lastToolIndex"), "省略 index 的续片会新建残缺 tool_call")
  assert(!source.includes(": tools.size"), "仍用 tools.size 当缺省 index")
  return "lastToolIndex"
})

check("响应体读失败按网络错误", () => {
  const source = read("src/http.mjs")
  assert(source.includes("if (text === null)"), "读失败被当成 200 空体，会把账号误判失效")
  assert(/async function safeText[\s\S]*?return null/.test(source), "safeText 仍把失败吞成空串")
  return "safeText → null → network_error"
})

check("OAuth 错误码认对象形", () => {
  const source = read("src/errors.mjs")
  assert(/deviceTokenError[\s\S]*?typeof err === "object"/.test(source), "对象形 expired_token 会轮询到 TTL")
  return "error.code / error.error / code"
})

check("4xx 无码也计瞬时失败", () => {
  const source = read("src/device.mjs")
  assert(source.includes('res.status >= 400 && code !== "authorization_pending"'), "404/401 空体会空转到设备码过期")
  return "transient 计数覆盖 4xx"
})

check("relay 超时也走兜底", () => {
  const source = read("src/relay.mjs")
  assert(source.includes("finiteTimeout(connectTimeoutMs, CONNECT_TIMEOUT_MS)"), "NaN 超时会被 setTimeout 当 1ms")
  assert(source.includes("}, connectMs)"), "定时器仍用未兜底的原值")
  return "connectMs / idleMs"
})

check("403 不判登录失效", () => {
  const source = read("src/session.mjs")
  assert(!source.includes("res.status === 401 || res.status === 403"), "403 仍被当成登录终局")
  assert(/res\.status === 403[\s\S]{0,120}CODES\.PROVIDER_ERROR/.test(source), "403 未按可重试处理")
  const index = read("index.mjs")
  assert(index.includes("token 未失效"), "粘贴登录遇 403 仍报 token 已失效")
  return "401 expired / 403 kept"
})

check("expiresAt 秒级时间戳归一", () => {
  const source = read("src/session.mjs")
  assert(source.includes("numeric0 < 1e12 ? numeric0 * 1000"), "epoch 秒被当毫秒会算出 1970 年")
  return "秒 → 毫秒"
})

check("子进程超时兜底", () => {
  const source = read("src/local.mjs")
  assert(source.includes("finiteTimeout(timeout, RUN_TIMEOUT_MS)"), "Math.max(1000, NaN) 仍是 NaN")
  assert(!source.includes("Math.max(1_000, timeout)"), "旧写法仍在")
  return "finiteTimeout"
})

check("响应体读中断报网络错误", () => {
  const source = read("src/relay.mjs")
  assert((source.match(/read\.failed/g) ?? []).length >= 2, "读失败仍被当成空响应")
  assert(source.includes("上游响应体读到一半连接中断"), "非流式读失败未分类")
  assert(source.includes("上游事件流读到一半连接中断"), "SSE 折叠读失败未分类")
  return "504 network_error ×2"
})

check("usage 缓存按写入序淘汰", () => {
  const source = read("src/usage.mjs")
  assert(/remember[\s\S]{0,260}cache\.delete\(token\)/.test(source), "Map.set 不挪位置，最热令牌会被赶走")
  return "delete + set"
})

check("内部故障不被弱额度词盖过", () => {
  const source = read("src/relay.mjs")
  const provider = source.indexOf("if (PROVIDER_RE.test(haystack))")
  const weak = source.indexOf("if (CREDIT_WEAK_RE.test(haystack))")
  assert(provider > 0 && weak > provider, "弱额度词仍抢在 provider 判定之前")
  assert(source.includes("no\\s+credits\\s+(?:left|remaining|available)"), "no credits were charged 仍被当耗尽")
  return "provider > weak credit"
})

check("非流式读体有截止时间", () => {
  const source = read("src/relay.mjs")
  assert(source.includes("async function readTextBounded"), "缺少有界读体")
  assert((source.match(/readTextBounded\(res, idleTimeoutMs\)/g) ?? []).length === 2, "两条读体路径都要有界")
  // 超时必须真正取消底层流：res.text() 会锁住 body，之后的 cancel 只会拿到 rejected promise。
  assert(source.includes("res.body?.getReader?.()"), "超时路径必须用显式 reader 才能取消上游流")
  assert(source.includes("reader?.cancel?.()"), "超时后未取消上游流")
  return "readTextBounded ×2 · reader.cancel"
})

check("modelFixup=false 也套看门狗", () => {
  const source = read("src/relay.mjs")
  assert(!source.includes("if (!modelFixup) return res"), "关掉改写就绕过看门狗")
  assert(source.includes("rewrite: modelFixup"), "未按 rewrite 开关传参")
  const sse = read("src/sse.mjs")
  assert(sse.includes("rewrite = true") && sse.includes("fixLine"), "sse 未支持 rewrite 开关")
  return "rewrite 开关"
})

check("工具调用不报 stop", () => {
  const source = read("src/sse.mjs")
  assert(source.includes('hasToolCalls ? "tool_calls" : "stop"'), "只有工具调用时仍报 stop")
  assert(source.includes('finishRaw === "stop" ? "tool_calls" : finishRaw'), "上游显式 stop+tool_calls 未纠正")
  return "tool_calls（含显式 stop 纠正）"
})

check("入站 header 非法值不炸请求", () => {
  const source = read("src/relay.mjs")
  assert(/mergeHeaders[\s\S]{0,700}try\s*\{\s*out\.set/.test(source), "out.set 未做逐条兜底")
  return "逐条 try/catch"
})

check("usage 缓存与 inflight 去重", () => {
  const source = read("src/usage.mjs")
  assert(source.includes("USAGE_CACHE_MS") && source.includes("USAGE_CACHE_FAIL_MS"), "缺 TTL 分档")
  assert(source.includes("inflight"), "缺 inflight")
  return "60s/5s + inflight"
})

check("Windows 凭据只 spawn 一次 PowerShell", () => {
  const source = read("src/local.mjs")
  assert(source.includes("MAGPIE_AGENTONE_TARGETS"), "没有批量 target")
  assert(!source.includes("MAGPIE_AGENTONE_TARGET:"), "仍然单 target spawn")
  return "一次 spawn 批量读取"
})

check("仓库里没有真 token", () => {
  const files = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === ".git" || name === "node_modules") continue
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (/\.(mjs|js|json|md|yml)$/.test(name)) files.push(path)
    }
  }
  walk(repoRoot)
  for (const file of files) {
    const text = readFileSync(file, "utf8")
    assert(!/[A-Za-z0-9]{32}/.test(text.replace(/[A-Za-z0-9+/=]{40,}/g, '').replace(/TESTONLY[A-Za-z0-9]*/g, "")), `可能含 token：${relative(repoRoot, file)}`)
  }
  return `${files.length} 个文件`
})

check("package.json files 覆盖全部实现", () => {
  for (const name of ["index.mjs", "src", "README.md", "CHANGELOG.md", "registry-entry.json", "LICENSE"]) {
    assert(pkg.files.includes(name), `files 缺 ${name}`)
  }
  return pkg.files.join(", ")
})

check("控制面请求用 race 兜住吞信号的 fetch", () => {
  const source = read("src/http.mjs")
  assert(source.includes("const TIMED_OUT = Symbol"), "缺超时哨兵")
  assert((source.match(/await Promise\.race\(\[(?:pending|reading), deadline\]\)/g) ?? []).length === 2, "连接与读体都要 race")
  assert(source.includes("Promise.resolve(pending).catch(() => {})"), "迟到的 fetch 失败没接住")
  // 读体超时必须用显式 reader 才能真取消：res.text() 锁住 body 后 cancel 只会拿到 rejected promise。
  assert(source.includes("res.body?.getReader?.()"), "读体超时缺显式 reader")
  assert(source.includes("Promise.resolve(bodyReader?.cancel?.()).catch(() => {})"), "cancel 的拒绝没接住")
  assert(source.includes("bodyReader?.releaseLock?.()"), "取消后未解锁 body")
  return "连接 + 读体双 race · reader.cancel"
})

check("authorize 秒回：本机导入不在 authorize 里跑子进程", () => {
  const source = read("index.mjs")
  const local = source.slice(source.indexOf('label: "从本机导入"'), source.indexOf('label: "session token"'))
  const authorize = local.slice(local.indexOf("async authorize()"), local.indexOf("callback: guard"))
  assert(!authorize.includes("importLocalToken"), "本机导入仍在 authorize 里等子进程")
  assert(local.includes("importLocalToken({ ...localDeps, signal })"), "callback 未接住取消信号")
  return "子进程等待在 callback"
})

check("设备码请求压在秒回预算内", () => {
  const source = read("index.mjs")
  const constants = read("src/constants.mjs")
  assert(/AUTHORIZE_BUDGET_MS = 3_000/.test(constants), "authorize 预算不是 3s")
  assert(source.includes("Math.min(DEVICE_CODE_TIMEOUT_MS, AUTHORIZE_BUDGET_MS)"), "设备码请求没压预算")
  return "≤3s + 可读超时"
})

check("401 或合法 JSON null 判失效；200 空体/坏 JSON 不算", () => {
  const source = read("src/session.mjs")
  assert(source.includes("if (res.status === 200 && res.jsonParsed === true && res.json === null)"), "明确的无会话答复被当成上游故障")
  assert(source.includes("return { ok: false, status: 200, reason: CODES.UNAUTHORIZED"), "合法 null 没判失效")
  assert(source.includes("if (res.status === 200) return { ok: false, status: 200, reason: CODES.UPSTREAM"), "200 空体/坏 JSON 没保留为上游异常")
  assert(read("index.mjs").includes("校验响应不完整（HTTP 200"), "登录失败文案没区分插页")
  return "显式 null / 401 → unauthorized；空体、坏 JSON → upstream"
})

check("续期：同串滑动延长要回写，预算到点掐孤儿", () => {
  const source = read("index.mjs")
  assert(source.includes("if (found.token === current) {"), "同串直接放弃续期")
  assert(source.includes("who.expires <= storedExpires"), "没比较有效期就回写")
  assert(source.includes('controller.abort(new Error("refresh budget"))'), "预算到点没掐在跑的读取")
  assert(source.includes("void work.finally(() => refreshLocks.delete(key))"), "锁没等工作收尾")
  const local = read("src/local.mjs")
  assert(local.includes("signal?.addEventListener?.(\"abort\", onAbort, { once: true })"), "子进程不随取消收尾")
  assert(local.includes("const exec = (file, args, opts = {}) => baseRun(file, args, { ...opts, signal: inner })"), "取消信号没传给 run")
  return "同串续期 + 取消传导"
})

check("聊天首字节也用 race（宿主吞 AbortSignal）", () => {
  const source = read("src/relay.mjs")
  assert(source.includes('const CONNECT_TIMED_OUT = Symbol'), "缺连接超时哨兵")
  assert(source.includes("await Promise.race([pending, deadline])"), "聊天 fetch 没 race")
  assert(source.includes("Promise.resolve(pending).catch(() => {})"), "迟到的 fetch 失败没接住")
  return "relay fetch 也 race"
})

check("403 不透传给宿主（风控/内部故障不是权限终局）", () => {
  const source = read("src/relay.mjs")
  const branch = source.slice(source.indexOf("if (status === 403) {"), source.indexOf("if (status >= 500)"))
  assert(!branch.includes("passthrough(text, status, contentType)"), "403 仍有透传出口")
  assert(branch.includes('rejectionResponse("rate"'), "限流 403 没折 429")
  assert(branch.includes('rejectionResponse("provider"'), "无理由 403 没折 502")
  return "403 → 429/502"
})

check("200 空 choices 不当回答", () => {
  const source = read("src/relay.mjs")
  assert(source.includes("if (payload.choices.length === 0) {"), "空 choices 仍报 200")
  assert(source.includes("上游返回了空 choices"), "缺空 choices 文案")
  return "空 choices → 502"
})

check("伪流式 tool_calls 带 index", () => {
  const source = read("src/sse.mjs")
  assert(source.includes("delta.tool_calls = usableCalls.map"), "tool_calls 搬运前过滤残缺槽位")
  assert(source.includes("Number.isInteger(call?.index) ? call.index : i"), "index 没兜底/没保留上游值")
  return "index 补齐且保留上游值"
})

check("本机导入有总预算且取消传导到每次 spawn", () => {
  const constants = read("src/constants.mjs")
  assert(/LOCAL_IMPORT_BUDGET_MS = 10_000/.test(constants), "缺本机导入总预算")
  const source = read("src/local.mjs")
  assert(source.includes('controller.abort(new Error("local import budget"))'), "预算到点没取消")
  assert(source.includes("baseRun(file, args, { ...opts, signal: inner })"), "spawn 没拿到联动信号")
  const guards = (source.match(/if \(signal\?\.aborted\) return null/g) ?? []).length
  assert(guards >= 4, `平台循环的取消守卫只有 ${guards} 处`)
  return "10s 预算 + 4 处循环守卫"
})

check("被取消的本机导入不写 miss 缓存", () => {
  const source = read("src/local.mjs")
  assert(source.includes("if (windowsCache && !inner.aborted) storeWindowsMiss"), "取消仍会污染 miss 缓存")
  return "取消不写 miss"
})

check("expiresAt 的数字字符串也要认", () => {
  const source = read("src/session.mjs")
  assert(source.includes(String.raw`/^\d+(?:\.\d+)?$/`), "只认 number 类型的时间戳")
  assert(source.includes("numeric0 < 1e12 ? numeric0 * 1000"), "秒/毫秒没区分")
  return "字符串毫秒/秒 + ISO"
})

check("模型名大小写变体归一", () => {
  const model = read("src/model.mjs")
  assert(model.includes("const lower = raw.toLowerCase()"), "provider 前缀仍大小写敏感")
  assert(model.includes("lower.startsWith(prefix)"), "前缀比较没用小写")
  const relay = read("src/relay.mjs")
  assert(relay.includes("wanted.toLowerCase() !== MODEL_ID.toLowerCase()"), "模型 id 仍大小写敏感")
  return "前缀 + id 都按小写比"
})

check("额度周期 epoch 也要出重置时间", () => {
  const source = read("src/usage.mjs")
  assert(source.includes("asNumber < 1e12 ? asNumber * 1000 : asNumber"), "epoch 秒/毫秒没区分")
  assert(/isoOr[\s\S]{0,400}Number\.isFinite\(asNumber\)/.test(source), "isoOr 没认数字时间戳")
  return "数字/数字串/ISO 三形态"
})

check("usage 第三参 signal 生效且取消不污染缓存", () => {
  const entry = read("index.mjs")
  assert(entry.includes("async usage(getAuth, _provider, opts = {})"), "usage 没收第三参")
  assert(entry.includes("return readUsage(token, { signal, force })"), "取消信号没传给 readUsage")
  const source = read("src/usage.mjs")
  assert(source.includes("const active = callSignal ?? signal"), "readUsage 不接受逐次信号")
  assert(source.includes("if (active?.aborted) return { windows: [], signIn: \"kept\" }"), "取消仍写失败缓存")
  return "第三参 + 取消不缓存"
})

check("空壳 message 折 502", () => {
  const relay = read("src/relay.mjs")
  const sseSrc = read("src/sse.mjs")
  assert(relay.includes("function messageHasAnswer(message)"), "缺少空壳判断")
  assert(relay.includes("typeof message.reasoning_content === \"string\""), "只认正文，推理不算回答")
  assert(relay.includes("Array.isArray(message.tool_calls)"), "只认正文，工具调用不算回答")
  // AgentOne 的推理字段是 reasoning_details（数组）：漏掉它会把「max_tokens 用完、只有推理」判成空壳。
  assert(relay.includes("Array.isArray(message.reasoning_details)"), "漏了 AgentOne 的 reasoning_details")
  assert(sseSrc.includes("Array.isArray(delta.reasoning_details)"), "流式回答判据漏了 reasoning_details")
  assert(sseSrc.includes("message.reasoning_details = reasoningDetails"), "SSE 折回丢了 reasoning_details")
  assert(relay.includes("上游返回了空回答（choices 非空但 message 没有正文/工具调用/推理）"), "非流式路径没拦空壳")
  assert(relay.includes("上游事件流没有给出任何回答"), "SSE 折回路径没拦空壳")
  return "正文/推理/工具三形态都算回答（含 reasoning_details）"
})

check("流式收尾统一补 [DONE] 并拦空流", () => {
  const sse = read("src/sse.mjs")
  assert(sse.includes("if (!sawAnswer && !sawError)"), "流式空回答没拦")
  assert(sse.includes("sawDone = true"), "没有吞掉上游 [DONE]")
  assert(sse.includes("data: [DONE]\\n\\n"), "收尾没统一补 [DONE]")
  return "错误帧必在 [DONE] 之前"
})

check("stop+tool_calls 纠正为 tool_calls", () => {
  const sse = read("src/sse.mjs")
  assert(sse.includes('hasToolCalls && finishRaw === "stop" ? "tool_calls"'), "contentToSse 没纠正显式 stop")
  assert(sse.includes('if (usableTools.length && finishOut === "stop") finishOut = "tool_calls"'), "sseTextToCompletion 没纠正显式 stop")
  assert(sse.includes("fixToolCallFinishLine(line)"), "流式透传路径没纠正显式 stop")
  assert(sse.includes('choice.finish_reason = "tool_calls"'), "透传纠正没逐 choice 改写 finish")
  assert(sse.includes("if (!changed) return line"), "纯文本帧被误改")
  return "合成/折叠/透传三条路径都纠正"
})

check("SSE 配错头按正文形状兜底 / 畸形入参不抛", () => {
  const relay = read("src/relay.mjs")
  const sse = read("src/sse.mjs")
  const errors = read("src/errors.mjs")
  const http = read("src/http.mjs")
  const session = read("src/session.mjs")
  const local = read("src/local.mjs")
  assert(relay.includes("function sseShaped("), "没有 SSE 正文形状兜底")
  assert(relay.includes("sseResponseFromText"), "配错头的流式没套看门狗")
  assert(sse.includes('typeof line !== "string"'), "rewriteModelLine 没防非字符串")
  assert(errors.includes('typeof seconds === "number" || typeof seconds === "string"'), "retryAfterHeaders 没防 Symbol")
  assert(errors.includes("options ?? {}"), "retryAfterSeconds 没防 null opts")
  assert(http.includes('typeof value === "number" || typeof value === "string"'), "finiteTimeout 没防 Symbol")
  assert(session.includes('input && typeof input === "object" ? input : {}'), "accountOf 没防 null")
  assert(local.includes("Array.isArray(services)"), "targetsOf 没防非数组")
  return "SSE 形状兜底 + 六处畸形入参防护"
})

check("伪流式残缺槽位过滤 / 顶层数组请求体不篡改", () => {
  const sse = read("src/sse.mjs")
  const relay = read("src/relay.mjs")
  assert(sse.includes("usableCalls"), "contentToSse 没有残缺槽位过滤")
  assert(sse.includes("(c.id || c.function?.name)"), "槽位过滤判据不是 id||function.name")
  assert(relay.includes("!Array.isArray(value)"), "parseJson 没排除顶层数组")
  return "contentToSse 与折叠路径同口径过滤、数组请求体原样透传"
})

check("主动刷新不吃缓存 / 超大 timeout 不溢出", () => {
  const usage = read("src/usage.mjs")
  const index = read("index.mjs")
  const http = read("src/http.mjs")
  assert(usage.includes("force = false"), "readUsage 没有 force 入口")
  assert(usage.includes("if (!force) {"), "force 仍吃缓存")
  assert(index.includes("opts?.asked === true || opts?.printOnly === true"), "usage 钩子没把 asked/printOnly 当主动刷新")
  assert(index.includes("readUsage(token, { signal, force })"), "force 没传进 readUsage")
  assert(http.includes("2_147_483_647"), "finiteTimeout 没有 setTimeout 32 位上限")
  return "asked/printOnly 绕缓存、timeout 上下限都兜住"
})

check("畸形 choices / 残缺 tool_call 不冒充回答", () => {
  const relay = read("src/relay.mjs")
  const sse = read("src/sse.mjs")
  assert(relay.includes('("choices" in payload && !Array.isArray(payload.choices))'), "200 JSON 畸形 choices 仍会 passthrough 成假成功")
  assert(relay.includes('payload.object === "chat.completion"'), "chat.completion 缺 choices 没检查")
  assert(sse.includes(".filter((v) => v.id || v.function.name)"), "残缺 tool_call 槽位没被过滤")
  assert(relay.includes("some((c) => c && typeof c === \"object\" && (c.id || c.function?.name))"), "messageHasAnswer 仍把空槽位当回答")
  assert(sse.includes('delta.tool_calls.some((c) => c && typeof c === "object" && (c.id || c.function?.name))'), "frameHasAnswer 仍把空槽位当回答")
  return "畸形 choices 折 502、残缺槽位不算回答、合法工具调用不受影响"
})

check("SSE 多行 data 事件按规范拼接", () => {
  const sseSrc = read("src/sse.mjs")
  assert((sseSrc.match(/dataParts\.join\("\\n"\)/g) ?? []).length >= 2, "流式与非流式没有都做多行拼接")
  assert(sseSrc.includes("if (!sawDone && !/^data:\\s*\\[DONE\\]\\s*$/i.test(pending.trim()))"), "末尾裸 [DONE] 会被重复转发")
  return "两条路径都拼事件、收尾只发一个 [DONE]"
})

check("Windows 凭据 PowerShell 失败要回退下一个 shell", () => {
  const local = read("src/local.mjs")
  assert(local.includes('const attempt = await exec(candidate, args, { env })'), "没有逐个候选 spawn")
  assert(local.includes("if (attempt?.code === 0 && !attempt?.missing)"), "非 0 退出仍被当成成功而提前 break")
  assert(local.includes("notes.push(`${candidate} 退出码 ${attempt?.code}"), "失败原因没记录")
  return "powershell 非 0 退出 → pwsh 兜底"
})

let passed = 0
for (const item of checks) {
  console.log(`${item.ok ? "✔" : "✖"} ${item.name} —— ${item.detail}`)
  if (item.ok) passed += 1
}
console.log(`\n${passed} passed, ${checks.length - passed} failed`)
if (passed !== checks.length) process.exitCode = 1
