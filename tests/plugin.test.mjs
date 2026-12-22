import assert from "node:assert/strict"
import test from "node:test"

import { MODEL_ID, PROVIDER } from "../src/constants.mjs"
import { modelEntry, modelsForConfig, stripProviderPrefix } from "../src/model.mjs"
import { normalizeSecret, looksLikeToken, tokenOf } from "../src/token.mjs"
import { successRecord, renewalRecord, verifySession, accountOf } from "../src/session.mjs"
import { usageFromCustomer, num } from "../src/usage.mjs"
import { prepareChatBody, normalizeResponse, classifyRejection } from "../src/relay.mjs"
import { AgentOneError, errorResponse } from "../src/errors.mjs"
import { decodeWindowsBlob, parseWindowsOutput, splitTarget, targetsOf } from "../src/local.mjs"
import AgentOneProviderPlugin from "../index.mjs"

const fakeFetch = (handler) => async (url, init = {}) => handler(new URL(String(url)), init)

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })
}

test("模型声明：五类布尔齐全、工具调用与 api.id 正确", () => {
  const entry = modelEntry()
  assert.equal(entry.id, MODEL_ID)
  assert.equal(entry.api.id, MODEL_ID)
  assert.equal(entry.tool_call, true)
  assert.equal(entry.toolcall, true)
  assert.equal(entry.capabilities.toolcall, true)
  assert.equal(entry.free, false)
  assert.equal(entry.attachment, true)
  for (const key of ["text", "image", "audio", "video", "pdf"]) {
    assert.equal(typeof entry.capabilities.input[key], "boolean", `input.${key}`)
    assert.equal(typeof entry.capabilities.output[key], "boolean", `output.${key}`)
  }
  assert.deepEqual(Object.keys(modelsForConfig()), [MODEL_ID])
  assert.equal(stripProviderPrefix(`${PROVIDER}/${MODEL_ID}`), MODEL_ID)
  assert.equal(stripProviderPrefix(`${PROVIDER}.${MODEL_ID}`), MODEL_ID)
})

test("凭据归一化：Bearer / JSON / cookie 形状", () => {
  const token = "A".repeat(32)
  assert.equal(normalizeSecret(`Bearer ${token}`), token)
  assert.equal(normalizeSecret(JSON.stringify(token)), token)
  assert.equal(normalizeSecret(JSON.stringify({ access_token: token })), token)
  assert.equal(normalizeSecret(`connect.sid=${token}; Path=/`), token)
  assert.equal(looksLikeToken("x".repeat(8)), false)
  assert.equal(tokenOf({ access: token }), token)
  assert.equal(tokenOf({ key: token }), token)
  assert.equal(tokenOf({}), "")
})

test("登录成功记录：无伪 refresh 字段", () => {
  const token = "A".repeat(32)
  const session = { expiresAt: "2030-01-01T00:00:00.000Z" }
  const user = { id: "u1", email: "a@b.c" }
  const record = successRecord(token, session, user)
  assert.equal(record.type, "success")
  assert.equal(record.access, token)
  assert.equal("refresh" in record, false)
  assert.equal(record.uid, "u1")
  assert.ok(record.expires > Date.now())
  const renewal = renewalRecord(token, session, user)
  assert.equal("type" in renewal, false)
  assert.equal("refresh" in renewal, false)
  assert.deepEqual(accountOf({ user, session }).accountId, "a@b.c")
})

test("get-session：401 和合法 JSON null 判失效；空体/坏 JSON 仍是上游异常", async () => {
  const token = "A".repeat(32)
  const result = await verifySession(token, { fetchImpl: fakeFetch(() => jsonResponse(null)) })
  assert.equal(result.ok, false)
  // 合法 JSON null 是明确的无会话答复，和 usage 的 401 一致。
  assert.equal(result.reason, "unauthorized")
  // 空体、坏 JSON 或 HTML 插页没有明确否定会话，不能把好账号打成「请重新登录」。
  for (const body of ["", '{"user":', "<html>gateway</html>"]) {
    const upstream = await verifySession(token, { fetchImpl: fakeFetch(() => new Response(body, { status: 200 })) })
    assert.equal(upstream.ok, false)
    assert.equal(upstream.reason, "upstream_error")
  }

  const unauthorized = await verifySession(token, { fetchImpl: fakeFetch(() => jsonResponse({ error: "no" }, 401)) })
  assert.equal(unauthorized.reason, "unauthorized")

  const valid = await verifySession(token, {
    fetchImpl: fakeFetch((url) =>
      url.pathname === "/api/auth/get-session"
        ? jsonResponse({ session: { expiresAt: "2030-01-01T00:00:00.000Z" }, user: { id: "u1" } })
        : jsonResponse({})
    ),
  })
  assert.equal(valid.ok, true)
})

test("usage：used 必须上报且不能把缺额填 0", () => {
  const withMeter = usageFromCustomer({
    active_subscriptions: [{ status: "active", amount: 0, currency: "usd", recurring_interval: "month", current_period_end: "2030-01-01T00:00:00Z" }],
    active_meters: [{ consumed_units: 20, credited_units: 100, balance: 80 }],
  })
  assert.equal(withMeter.windows[0].used, 20)
  assert.equal(withMeter.windows[0].amount, 20)
  assert.equal(withMeter.windows[0].limit, 100)
  assert.equal("balance" in withMeter.windows[0], false)
  assert.equal(withMeter.plan, "Free")

  const noMeter = usageFromCustomer({ active_subscriptions: [], active_meters: [] })
  assert.deepEqual(noMeter.windows, [])

  const walletOnly = usageFromCustomer({ active_meters: [{ balance: 12.5 }] })
  assert.equal(walletOnly.windows[0].balance, 12.5)
  assert.equal("used" in walletOnly.windows[0], false)
})

test("usage：num 不接受 boolean / 数组 / 空白", () => {
  assert.equal(num(true), null)
  assert.equal(num([]), null)
  assert.equal(num(" "), null)
  assert.equal(num("12.5"), 12.5)
  assert.equal(num(null), null)
})

test("relay：请求侧模型改写 + stream_options 注入", () => {
  const direct = prepareChatBody(JSON.stringify({ model: MODEL_ID, messages: [] }))
  assert.equal(direct.ok, true)
  assert.equal(JSON.parse(direct.body).model, MODEL_ID)
  assert.equal(JSON.parse(direct.body).stream_options, undefined)

  const prefixed = prepareChatBody(JSON.stringify({ model: `${PROVIDER}/${MODEL_ID}`, stream: true, messages: [] }))
  assert.equal(JSON.parse(prefixed.body).model, MODEL_ID)
  assert.deepEqual(JSON.parse(prefixed.body).stream_options, { include_usage: true })

  const wrong = prepareChatBody(JSON.stringify({ model: "other", messages: [] }))
  assert.equal(wrong.ok, false)
})

test("relay：SSE 响应按 content-type 分路并做 model 归一", async () => {
  // 0.1.24：原 fixture 是 `id":"1",...`（缺 `data: {"`、尾巴多一个 `\]`），
  // 整行不是合法 JSON。旧的全行正则照样能替换，所以没人发现；改成按深度定位
  // 根对象 model 之后这种残行必须原样透传（见下面的断言），fixture 补成真帧。
  const frame = 'data: {"id":"1","model":"meta/muse-ember-1.1","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}'
  const body = `${frame}\n\n`
  const res = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await normalizeResponse(res, { stream: true })
  assert.equal(out.headers.get("content-type"), "text/event-stream; charset=utf-8")
  const text = await out.text()
  assert.match(text, new RegExp(`"model":"${MODEL_ID}"`))
  assert.equal(out.headers.has("content-length"), false)
  assert.equal(out.headers.has("content-encoding"), false)
})

test("relay：200 里藏 JSON 错误信封要归一为错误状态", async () => {
  const res = jsonResponse({ error: { message: "Model unavailable.", type: "invalid_request_error" } }, 200)
  const out = await normalizeResponse(res, { stream: true })
  assert.equal(out.status, 404)
  const body = await out.json()
  assert.equal(body.error.code, "model_not_found")
})

test("relay：429 provider_error → 502 + Retry-After", async () => {
  const res = jsonResponse({ error: { message: "That request didn't go through. Please try again.", type: "provider_error" } }, 429)
  const out = await normalizeResponse(res, {})
  assert.equal(out.status, 502)
  assert.equal(out.headers.get("retry-after"), "3")
  const body = await out.json()
  assert.equal(body.error.code, "provider_error")
})

test("relay：429 credits 文案 → 429 + 余额不足词", async () => {
  const res = jsonResponse({ error: { message: "Credits exhausted, please top up your balance", type: "billing_error" } }, 429)
  const out = await normalizeResponse(res, {})
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("retry-after"), "3600")
  const body = await out.json()
  assert.match(body.error.message, /余额不足/)
  assert.match(body.error.message, /充值/)
})

test("relay：上游 200 JSON 成功体保留 usage，并把 model 归一", async () => {
  const res = jsonResponse({ id: "1", model: "meta/muse-ember-1.1", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { total_tokens: 10 } })
  const out = await normalizeResponse(res, {})
  assert.equal(out.status, 200)
  const body = await out.json()
  assert.equal(body.model, MODEL_ID)
  assert.equal(body.usage.total_tokens, 10)
})

test("relay：stream=true 但上游回 JSON 成功体时合成 SSE", async () => {
  const res = jsonResponse({ id: "1", model: "meta/muse-ember-1.1", created: 1, choices: [{ index: 0, message: { role: "assistant", content: "hello", reasoning_content: "think" }, finish_reason: "stop" }], usage: { total_tokens: 5 } })
  const out = await normalizeResponse(res, { stream: true })
  assert.equal(out.status, 200)
  assert.match(out.headers.get("content-type"), /text\/event-stream/)
  const text = await out.text()
  assert.match(text, /"content":"hello"/)
  assert.match(text, /"reasoning_content":"think"/)
  assert.match(text, /"usage":\{"total_tokens":5\}/)
  assert.match(text, /\[DONE\]/)
})

test("relay：分类函数覆盖 rate / credit / provider", () => {
  assert.equal(classifyRejection(429, "rate limit exceeded", null).kind, "rate")
  assert.equal(classifyRejection(429, "insufficient credits", null).kind, "credit")
  assert.equal(classifyRejection(429, "provider error", null).kind, "provider")
})

test("relay：errorResponse 带合法 JSON 和 status", async () => {
  const res = errorResponse("x", "y", 503, { "retry-after": "1" })
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("retry-after"), "1")
  assert.equal((await res.json()).error.message, "y")
})

test("Windows 凭据解码与目标解析", () => {
  const token = "A".repeat(32)
  const blob = Buffer.from(JSON.stringify(token), "utf16le").toString("base64")
  assert.equal(decodeWindowsBlob(blob), JSON.stringify(token))
  const rows = parseWindowsOutput(`${targetsOf()[0]}|${blob}`)
  assert.equal(rows[0].token.includes(token), true)
  assert.deepEqual(splitTarget(targetsOf()[0]), [targetsOf()[0].split(".")[0], "dev.agent-one"])
})

test("插件装配：六个钩子齐全 / config 未登录给静态模型 / 只导出一个工厂", async () => {
  const plugin = await AgentOneProviderPlugin()
  assert.equal(plugin.provider.id, PROVIDER)
  assert.equal(plugin.auth.provider, PROVIDER)
  assert.equal(typeof plugin.config, "function")
  assert.equal(typeof plugin.auth.methods[0].authorize, "function")
  assert.equal(typeof plugin.auth.refresh, "function")
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.usage, "function")
  assert.equal(typeof plugin.provider.models, "function")

  const cfg = {}
  await plugin.config(cfg)
  assert.deepEqual(Object.keys(cfg.provider[PROVIDER].models), [MODEL_ID])
  assert.equal(cfg.provider[PROVIDER].website, "https://www.agent-one.dev/")

  const noAuth = await plugin.auth.usage(async () => ({}))
  assert.equal(noAuth.signIn, "kept")
  assert.notEqual(noAuth.signIn, "expired")
  assert.deepEqual(noAuth.windows, [])
})

test("插件 refresh：无候选不再静默返回 undefined，而是脱敏的可见失败", async () => {
  const tokenA = "A".repeat(32)
  const tokenB = "B".repeat(32)
  const plugin = await AgentOneProviderPlugin({
    platform: "linux",
    run: async () => ({ code: 1, stdout: "", stderr: "" }),
  })
  const noHit = plugin.auth.refresh({ access: tokenA, uid: "u1" })
  await assert.rejects(noHit, (error) => {
    assert.equal(error.code, "local_token_not_found")
    assert.equal(error.signIn, undefined)
    assert.doesNotMatch(error.message, /A{8}|undefined/)
    return true
  })
})

test("插件错误对象格式稳定", () => {
  const err = new AgentOneError("x", "y")
  assert.equal(err.name, "AgentOneError")
  assert.equal(err.code, "x")
})
