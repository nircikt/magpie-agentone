// 宿主续期契约红回归。这里只调用插件的真实工厂与假 fetch / 假本机读取；
// hostAttempt 是宿主 renewLocked 中 catch / got / 合并保存分支的忠实摘要，
// 不启动 magpie，不读取真实 plugin-auth.json，也不调用真实厂商。
import assert from "node:assert/strict"
import test from "node:test"

import AgentOneProviderPlugin from "../index.mjs"
import { request } from "../src/http.mjs"
import { importLocalToken, resetLocalCache } from "../src/local.mjs"

const OLD = "A".repeat(32)
const NEW = "B".repeat(32)
const ORIGIN = "https://www.agent-one.dev"
const RAW = "RAW_UPSTREAM_DETAIL_MUST_NOT_ESCAPE"
const past = Date.now() - 9 * 86400000
const future = Date.now() + 7 * 86400000

const json = (body, status = 200, headers = {}) =>
  new Response(body === undefined ? undefined : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })

function candidate(token) {
  resetLocalCache()
  return rawCandidate(token)
}

function rawCandidate(token) {
  return {
    code: 0,
    stdout: `agent-one-web-auth-token.dev.agent-one|${Buffer.from(token, "utf16le").toString("base64")}`,
    stderr: "",
  }
}

async function make({ token = NEW, fetchImpl, run, extra = {} } = {}) {
  resetLocalCache()
  return AgentOneProviderPlugin({}, {
    platform: "win32",
    env: {},
    home: "C:/nonexistent",
    run: run ?? (async () => candidate(token)),
    fetch: fetchImpl ?? (async () => json({
      user: { id: "u1", email: "u@example.com" },
      session: { expiresAt: new Date(future).toISOString() },
    })),
    ...extra,
  })
}

function stored(overrides = {}) {
  return {
    type: "oauth",
    access: OLD,
    refresh: "R".repeat(32),
    uid: "u1",
    accountId: "u@example.com",
    expires: past,
    ...overrides,
  }
}

// 对应宿主 host-5611f4e261ee.js L4289–4346：
// throw 才读取 signIn === "expired"；undefined 是非终局空错、不告警；
// 成功 got 去掉 type 后 {...was,...fields,type:"oauth"} 合并，保留 refresh。
async function hostAttempt(plugin, was) {
  let got
  try {
    got = await plugin.auth.refresh(structuredClone(was), "agentone")
  } catch (error) {
    const gone = error?.signIn === "expired"
    return {
      status: "error", gone, level: gone ? "error" : "warn",
      message: String(error?.message ?? error), code: error?.code, error, saved: was,
    }
  }
  if (!got || typeof got !== "object") {
    return { status: "empty", gone: false, level: "", message: "", saved: was }
  }
  const { type: _type, ...fields } = got
  return {
    status: "saved", gone: false, level: "info", message: "", fields,
    saved: { ...was, ...fields, type: "oauth" },
  }
}

function assertSafe(out, secrets = [OLD, NEW], error = null) {
  assert.doesNotMatch(out.message, /RAW_UPSTREAM_DETAIL|MUST_NOT_ESCAPE/)
  for (const secret of secrets) assert.equal(out.message.includes(secret), false, "错误文案不得带令牌")
  assert.equal(out.message.includes("u@example.com"), false, "错误文案不得带账号")
  if (error) {
    const err = error
    const seen = [err.message, err.name, String(err.code ?? ""), err.stack ?? "", JSON.stringify(err) ?? ""]
    for (let cause = err.cause; cause; cause = cause.cause) seen.push(String(cause))
    for (const field of seen) {
      assert.doesNotMatch(field, /RAW_UPSTREAM_DETAIL|MUST_NOT_ESCAPE/)
      for (const secret of secrets) assert.equal(field.includes(secret), false, "错误对象任何字段都不得带令牌")
      assert.equal(field.includes("u@example.com"), false, "错误对象任何字段都不得带账号")
    }
  }
}

test("usage 读额度遇到合法 200 JSON null：与校验同口径标失效，空体/坏 JSON 保持非终局", async () => {
  const expired = await make({
    fetchImpl: async () => new Response("null\n", { status: 200, headers: { "content-type": "application/json" } }),
  })
  const gone = await expired.auth.usage(async () => ({ access: NEW }), "agentone", {})
  assert.equal(gone.signIn, "expired")
  assert.match(gone.error, /失效|重新登录/)

  const upstream = await make({ fetchImpl: async () => new Response("", { status: 200 }) })
  const kept = await upstream.auth.usage(async () => ({ access: NEW }), "agentone", {})
  assert.equal(kept.signIn, "kept")
  assert.match(kept.error, /HTTP 200/)
})

test("HTTP 解析标记区分合法 null、空体和坏 JSON，旧字段仍在", async () => {
  for (const [text, parsed] of [["null", true], ["null\n", true], ["", false], ["  ", false], ["<html>", false], ["{}", true]]) {
    const res = await request(`${ORIGIN}/x`, { fetchImpl: async () => new Response(text, { status: 200 }) })
    assert.equal(res.status, 200)
    assert.equal(res.text, text)
    assert.equal(res.jsonParsed, parsed, JSON.stringify(text))
  }
})

test("到期 + get-session 200 合法 JSON null：宿主明确标重登，不能静默空返回", async () => {
  const plugin = await make({
    token: OLD,
    fetchImpl: async () => new Response("null\n", { status: 200, headers: { "content-type": "application/json" } }),
  })
  const out = await hostAttempt(plugin, stored())
  assert.equal(out.status, "error")
  assert.equal(out.gone, true)
  assert.equal(out.level, "error")
  assert.match(out.message, /登录已失效.*重新登录/)
  assertSafe(out, [OLD], out.error)
})

test("手工粘贴登录同样把合法 null 当失效，其他 200 不得误报成登录已失效", async () => {
  const invalid = await make({
    fetchImpl: async () => new Response("null", { status: 200, headers: { "content-type": "application/json" } }),
  })
  const login = invalid._internal.completeLogin
  const gone = await login(OLD)
  assert.equal(gone.type, "failed")
  assert.match(gone.error, /已经失效.*重新登录/)
  assert.doesNotMatch(gone.error, /A{8}/)
  const incomplete = await make({ fetchImpl: async () => new Response("", { status: 200 }) })
  const later = await incomplete._internal.completeLogin(OLD)
  assert.equal(later.type, "failed")
  assert.match(later.error, /未失效/)
})

test("get-session 401：续期给出宿主的终局标记", async () => {
  const plugin = await make({ fetchImpl: async () => json({ error: RAW }, 401) })
  const out = await hostAttempt(plugin, stored())
  assert.equal(out.status, "error")
  assert.equal(out.gone, true)
  assert.equal(out.level, "error")
  assertSafe(out, [OLD, NEW], out.error)
})

for (const [name, response, expectedCalls] of [
  ["403 风控/内部故障", () => json({ error: RAW }, 403), 1],
  ["429 限流", () => json({ error: RAW }, 429), 1],
  ["500 上游故障", () => json({ error: RAW }, 500), 2],
  ["503 维护", () => new Response(`<html>${RAW}</html>`, { status: 503 }), 2],
  ["200 真正空体", () => new Response("", { status: 200 }), 1],
  ["200 坏 JSON", () => new Response(`{"user":${RAW}`, { status: 200 }), 1],
  ["200 HTML 插页", () => new Response(`<html>${RAW}</html>`, { status: 200 }), 1],
  ["200 不完整对象", () => json({ user: null }, 200), 1],
]) {
  test(`续期校验 ${name}：可见非终局错误，保留凭据，不能标重登`, async () => {
    let calls = 0
    const plugin = await make({ fetchImpl: async () => { calls++; return response() } })
    const was = stored()
    const out = await hostAttempt(plugin, was)
    assert.equal(out.status, "error", "静默 undefined 会让宿主继续显示已登录")
    assert.equal(out.gone, false)
    assert.equal(out.level, "warn")
    assert.ok(out.message.length > 8)
    assert.equal(out.saved, was)
    assert.equal(out.saved.refresh, was.refresh)
    assertSafe(out, [OLD, NEW], out.error)
    assert.equal(calls, expectedCalls, "保留 GET 对网络错误和 5xx 的原有一次重试")
  })
}

test("续期校验网络异常：可见非终局、脱敏，不把网络错误当登录失效", async () => {
  let calls = 0
  const plugin = await make({
    fetchImpl: async () => { calls++; throw new Error(`${RAW} ${OLD}`) },
  })
  const out = await hostAttempt(plugin, stored())
  assert.equal(out.status, "error")
  assert.equal(out.gone, false)
  assert.equal(out.level, "warn")
  assert.equal(out.saved.access, OLD)
  assertSafe(out, [OLD, NEW], out.error)
  assert.equal(calls, 2, "GET 网络错误保留原有的一次重试")
})

test("续期校验超时：可见非终局，不误标重登", async () => {
  const plugin = await make({
    fetchImpl: () => new Promise(() => {}),
    extra: { refreshVerifyTimeoutMs: 100, refreshBudgetMs: 1500 },
  })
  const started = Date.now()
  const out = await hostAttempt(plugin, stored())
  // http.finiteTimeout 保底 1s；这里验证 10s 默认被注入值缩短且未碰总预算。
  assert.ok(Date.now() - started < 1400, "应按注入的校验超时收尾，不依赖真实厂商")
  assert.equal(out.status, "error")
  assert.equal(out.gone, false)
  assert.equal(out.level, "warn")
  assertSafe(out, [OLD, NEW], out.error)
})

test("无本机候选：明确告知无法续期，不能误标失效", async () => {
  const plugin = await make({ run: async () => ({ code: 1, stdout: "", stderr: RAW }) })
  const was = stored()
  const out = await hostAttempt(plugin, was)
  assert.equal(out.status, "error")
  assert.equal(out.gone, false)
  assert.equal(out.level, "warn")
  assert.equal(out.code, "local_token_not_found")
  assert.match(out.message, /本机|重新登录/)
  assert.equal(out.saved, was)
  assertSafe(out, [OLD, NEW], out.error)
})

test("候选 uid 不同：拒绝写回且不误标失效", async () => {
  const plugin = await make({
    fetchImpl: async () => json({
      user: { id: "u2", email: "u@example.com" },
      session: { expiresAt: new Date(future).toISOString() },
    }),
  })
  const was = stored()
  const out = await hostAttempt(plugin, was)
  assert.equal(out.status, "error")
  assert.equal(out.gone, false)
  assert.match(out.message, /其他账号|不一致/)
  assert.equal(out.saved, was)
  assertSafe(out, [OLD, NEW], out.error)
})

test("无 stored uid 时 accountId 不同：拒绝写回", async () => {
  const plugin = await make({
    fetchImpl: async () => json({
      user: { id: "u1", email: "other@example.com" },
      session: { expiresAt: new Date(future).toISOString() },
    }),
  })
  const was = stored({ uid: "" })
  const out = await hostAttempt(plugin, was)
  assert.equal(out.status, "error")
  assert.equal(out.gone, false)
  assert.equal(out.saved, was)
  assertSafe(out, [OLD, NEW], out.error)
})

for (const [name, user, storedFields] of [
  ["已存 uid、候选校验结果缺 uid", { email: "u@example.com" }, {}],
  ["已存 uid、候选校验结果 uid 为空串", { id: " ", email: "u@example.com" }, {}],
  ["仅存 accountId、候选校验结果缺 accountId", { id: "u1" }, { uid: "", accountId: "u@example.com" }],
]) {
  test(`身份无法核对（${name}）：拒绝覆盖已有登录`, async () => {
    const plugin = await make({
      fetchImpl: async () => json({ user, session: { expiresAt: new Date(future).toISOString() } }),
    })
    const was = stored(storedFields)
    const out = await hostAttempt(plugin, was)
    assert.equal(out.status, "error")
    assert.equal(out.gone, false)
    assert.equal(out.saved, was)
    assert.match(out.message, /不一致/)
    assertSafe(out, [OLD, NEW], out.error)
  })
}

test("同串且有效期没变晚：可见非终局失败、不写回、不误标失效", async () => {
  const plugin = await make({
    token: OLD,
    fetchImpl: async () => json({
      user: { id: "u1", email: "u@example.com" },
      session: { expiresAt: new Date(Date.now() + 1800000).toISOString() },
    }),
  })
  const was = stored({ expires: Date.now() + 3600000 })
  const out = await hostAttempt(plugin, was)
  assert.equal(out.status, "error")
  assert.equal(out.gone, false)
  assert.equal(out.saved, was)
  assert.match(out.message, /有效期|更晚|续期/)
  assertSafe(out, [OLD, NEW], out.error)
})

test("新 token：仅返回覆盖字段，宿主合并保留 type/refresh，并更新 access 与 expires", async () => {
  const plugin = await make({ token: NEW })
  const was = stored({ expires: Date.now() + 1000 })
  const out = await hostAttempt(plugin, was)
  assert.equal(out.status, "saved")
  assert.equal("type" in out.fields, false)
  assert.equal("refresh" in out.fields, false)
  assert.equal("signIn" in out.fields, false)
  assert.equal(out.saved.type, "oauth")
  assert.equal(out.saved.refresh, was.refresh)
  assert.equal(out.saved.access, NEW)
  assert.equal(out.saved.uid, "u1")
  assert.ok(out.saved.expires > Date.now() + 6 * 86400000)
  assert.equal(was.access, OLD, "不得原地修改宿主传入对象")
})

test("同串滑动续期：只把 expires 改晚，绝不伪 refresh", async () => {
  const plugin = await make({ token: OLD })
  const was = stored({ expires: Date.now() + 1000 })
  const out = await hostAttempt(plugin, was)
  assert.equal(out.status, "saved")
  assert.equal(out.saved.access, OLD)
  assert.equal(out.saved.refresh, was.refresh)
  assert.ok(out.saved.expires > Date.now() + 6 * 86400000)
  assert.equal("refresh" in out.fields, false)
})

for (const [name, session] of [
  ["缺少有效期", {}],
  ["有效期不可解析", { expiresAt: RAW }],
  ["有效期已经过去", { expiresAt: new Date(past).toISOString() }],
]) {
  test(`新候选${name}：不把没有有效期的登录写回成成功，也不误标终局`, async () => {
    const plugin = await make({
      fetchImpl: async () => json({ user: { id: "u1", email: "u@example.com" }, session }),
    })
    const was = stored({ expires: Date.now() - 60000 })
    const out = await hostAttempt(plugin, was)
    assert.equal(out.status, "error")
    assert.equal(out.gone, false)
    assert.equal(out.code, "upstream_error")
    assert.equal(out.level, "warn")
    assert.equal(out.saved, was)
    assert.match(out.message, /有效期/)
    assertSafe(out, [OLD, NEW], out.error)
  })
}

test("总预算到点：抛可见 TIMEOUT，不返回 undefined 让宿主静默保留已过期展示", async () => {
  let release
  const plugin = await make({
    run: () => new Promise((_, reject) => { release = () => reject(new Error(RAW)) }),
    extra: { refreshBudgetMs: 30 },
  })
  const started = Date.now()
  const out = await hostAttempt(plugin, stored())
  assert.ok(Date.now() - started < 1000, "预算必须由插件自身执行，不拖到宿主 15s")
  assert.equal(out.status, "error")
  assert.equal(out.code, "timeout")
  assert.equal(out.gone, false)
  assert.equal(out.level, "warn")
  assert.match(out.message, /预算|超时/)
  assertSafe(out, [OLD, NEW], out.error)
  release()
  await new Promise((resolve) => setTimeout(resolve, 30))
})

test("预算先拒绝、工作晚拒绝：无未处理拒绝，锁等工作收尾后释放并可重试", async () => {
  let finish
  let calls = 0
  let rejected = false
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
  const plugin = await make({
    run: () => {
      calls++
      if (calls === 1) return new Promise((_resolve, reject) => {
        finish = () => { rejected = true; reject(new Error(`${RAW} ${OLD} ${NEW} u@example.com`)) }
      })
      return Promise.resolve(candidate(NEW))
    },
    extra: { refreshBudgetMs: 30 },
  })
  const was = stored()
  const first = await hostAttempt(plugin, was)
  assert.equal(first.status, "error")
  assert.equal(first.code, "timeout")
  assert.equal(first.saved, was)
  assert.equal(calls, 1)
  // 超时后锁仍被未收尾的 work 持有，避免再 spawn 一个并发子进程。
  const during = await plugin.auth.refresh(stored())
    .then(() => "resolved", (error) => error?.code)
  assert.equal(during, "timeout", "在飞任务复用时不再 spawn，仍按同一预算失败")
  assert.equal(calls, 1)
  finish()
  await new Promise((resolve) => setTimeout(resolve, 75))
  assert.equal(rejected, true, "晚到的底层拒绝确实发生")
  assert.deepEqual(unhandled, [], "晚到拒绝已被 work 收尾，不产生 unhandledRejection")
  assert.equal(first.saved, was)
  // 第二次调用走已释放的锁。
  const second = hostAttempt(plugin, stored())
  const result = await second
  assert.equal(result.status, "saved", "晚到的旧工作已结束，后续续期应能重新运行并成功")
  assert.equal(result.saved.access, NEW)
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
})

test("普通网络失败脱敏且保留原登录，后续重试可成功保存新候选", async () => {
  let fetchCalls = 0
  const plugin = await make({
    token: NEW,
    fetchImpl: async () => {
      fetchCalls++
      if (fetchCalls <= 2) throw new Error(`${RAW} ${OLD} ${NEW} u@example.com`)
      return json({
        user: { id: "u1", email: "u@example.com" },
        session: { expiresAt: new Date(future).toISOString() },
      })
    },
  })
  const was = stored()
  const first = await hostAttempt(plugin, was)
  assert.equal(first.status, "error")
  assert.equal(first.code, "network_error")
  assert.equal(first.gone, false)
  assert.equal(first.level, "warn")
  assert.equal(first.saved, was)
  assertSafe(first, [OLD, NEW], first.error)
  assert.equal(fetchCalls, 2)
  const second = await hostAttempt(plugin, was)
  assert.equal(second.status, "saved")
  assert.equal(second.saved.access, NEW)
  assert.equal(second.saved.refresh, was.refresh)
  assert.ok(second.saved.expires > future - 1000)
  assert.equal(fetchCalls, 3)
})

test("预算返回后晚成功没有写回入口，不覆盖之后的新登录", async () => {
  let finish
  let calls = 0
  const plugin = await make({
    run: () => {
      calls++
      if (calls === 1) return new Promise((resolve) => { finish = resolve })
      return Promise.resolve(candidate(NEW))
    },
    // 新登录的有效期是 future；之后服务端把同一候选的有效期滑到更晚。
    fetchImpl: async () => json({
      user: { id: "u1", email: "u@example.com" },
      session: { expiresAt: new Date(future + 86400000).toISOString() },
    }),
    extra: { refreshBudgetMs: 30 },
  })
  const oldWas = stored()
  const first = await hostAttempt(plugin, oldWas)
  assert.equal(first.code, "timeout")
  assert.equal(first.saved, oldWas)
  // 用户在超时后重新登录；旧工作随后才带着可校验成功的旧候选返回。
  let current = stored({ access: NEW, expires: future })
  finish(candidate(OLD))
  await new Promise((resolve) => setTimeout(resolve, 75))
  assert.equal(first.saved, oldWas)
  assert.equal(current.access, NEW)
  assert.equal(current.expires, future)
  // 新的登录仍可走独立的续期并正常滑动其有效期。
  const next = await hostAttempt(plugin, current)
  assert.equal(next.status, "saved", `${next.code}: ${next.message}`)
  assert.equal(next.saved.access, NEW)
  assert.equal(next.saved.refresh, current.refresh)
  assert.ok(next.saved.expires > current.expires)
  assert.equal(calls, 2)
})

test("单飞键按完整 token 摘要隔离：同 token 复用在飞任务，仅前 6 字符相同也不互阻", async () => {
  const pending = []
  let calls = 0
  const plugin = await make({
    run: () => {
      calls++
      if (calls <= 2) return new Promise((resolve) => { pending.push(resolve) })
      return Promise.resolve(candidate(NEW))
    },
    extra: { refreshBudgetMs: 30 },
  })
  const was = stored()
  const [first, shared] = await Promise.all([hostAttempt(plugin, was), hostAttempt(plugin, was)])
  assert.equal(first.code, "timeout")
  assert.equal(shared.code, "timeout")
  assert.equal(calls, 1, "同记录同 token 只跑一次本机读取")
  const other = stored({ access: `${OLD.slice(0, 6)}Z`.padEnd(32, "Z") })
  const parallel = await hostAttempt(plugin, other)
  assert.equal(parallel.code, "timeout")
  assert.equal(calls, 2, "仅前缀碰撞的不同 token 不得复用同一次续期")
  for (const resolve of pending) resolve(candidate(NEW))
  await new Promise((resolve) => setTimeout(resolve, 75))
  const retry = await hostAttempt(plugin, was)
  assert.equal(retry.status, "saved")
  assert.equal(calls, 3)
})

test("本机导入取消立即收尾，不写假 miss 缓存；续期读新候选且不污染手工登录缓存", async () => {
  resetLocalCache()
  const controller = new AbortController()
  let calls = 0
  const started = Date.now()
  const out = await importLocalToken({
    platform: "win32", env: {}, home: "C:/nonexistent", windowsCache: true,
    signal: controller.signal, budgetMs: 30,
    run: (_file, _args, opts) => {
      calls++
      return new Promise((resolve) => {
        opts.signal?.addEventListener?.("abort", () => resolve({ code: -3, stdout: "", stderr: "aborted", aborted: true }), { once: true })
        setTimeout(() => controller.abort(new Error("cancel")), 5)
      })
    },
  })
  assert.equal(calls, 1)
  assert.ok(Date.now() - started < 1000)
  assert.equal(out.token, "")
  const afterCancel = await importLocalToken({
    platform: "win32", env: {}, home: "C:/nonexistent", windowsCache: true,
    run: async () => candidate(NEW),
  })
  assert.equal(afterCancel.token, NEW, "取消不能缓存成「本机没有登录」")

  resetLocalCache()
  const base = { platform: "win32", env: {}, home: "C:/nonexistent", windowsCache: true }
  const cached = await importLocalToken({ ...base, run: async () => candidate(OLD) })
  assert.equal(cached.token, OLD)
  const freshRead = await importLocalToken({ ...base, windowsCache: false, run: async () => rawCandidate(NEW) })
  assert.equal(freshRead.token, NEW, "续期必须绕过 30 秒短缓存读当前候选")
  const stillCached = await importLocalToken({ ...base, run: async () => rawCandidate(NEW) })
  assert.equal(stillCached.token, OLD, "续期的新鲜读取不得改写手工登录缓存")
})
