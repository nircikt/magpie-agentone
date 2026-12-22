import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { CODES, deviceTokenError, retryAfterHeaders, retryAfterOf, retryAfterSeconds } from "../src/errors.mjs"
import { classifyRejection, createRelay, normalizeResponse, prepareChatBody } from "../src/relay.mjs"
import { isPayloadLine, sseTextToCompletion, sseStreamWithModelFixup, contentToSse, frameHasAnswer, fixToolCallFinishLine, rewriteModelLine } from "../src/sse.mjs"
import { normalizeSecret, tokenOf } from "../src/token.mjs"
import { renewalRecord, verifySession, accountOf } from "../src/session.mjs"
import { waitForDeviceToken } from "../src/device.mjs"
import { defaultRun, resetLocalCache, importLocalToken, targetsOf } from "../src/local.mjs"
import { createUsageReader, num, usageFromCustomer } from "../src/usage.mjs"
import { finiteTimeout, request } from "../src/http.mjs"
import { AUTHORIZE_BUDGET_MS, DEVICE_CODE_TIMEOUT_MS, REFRESH_BUDGET_MS, REFRESH_VERIFY_TIMEOUT_MS } from "../src/constants.mjs"
import { AgentOneProviderPlugin } from "../index.mjs"

const json = (payload) => new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } })
const sse = (text) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })


const TOKEN = "A".repeat(32)
const bodyOf = (res) => res.json()

test("Retry-After 归一", () => {
  assert.equal(retryAfterSeconds("12"), 12)
  assert.equal(retryAfterSeconds("120"), 60)
  assert.equal(retryAfterSeconds("0"), 60)
  assert.equal(retryAfterSeconds("-3"), 60)
  assert.equal(retryAfterSeconds("abc"), 60)
  assert.equal(retryAfterSeconds(""), 60)
  assert.equal(retryAfterOf(new Headers({"retry-after":"7"})), 7)
})

test("429 credit 命中双词", async () => {
  const res = await normalizeResponse(new Response(JSON.stringify({error:{message:"credit balance exhausted"}}),{status:429,headers:{"content-type":"application/json","retry-after":"3600"}}))
  assert.equal(res.status,429)
  const b = await bodyOf(res)
  assert.equal(b.error.code, CODES.CREDITS_EXHAUSTED)
  assert.match(b.error.message,/余额不足/)
  assert.equal(res.headers.get("retry-after"),"3600")
})

test("429 rate 不含 credit", async () => {
  const res = await normalizeResponse(new Response(JSON.stringify({error:{message:"user_rate_limit_exceeded"}}),{status:429,headers:{"content-type":"application/json","retry-after":"9"}}))
  const b = await bodyOf(res)
  assert.equal(b.error.code, CODES.RATE_LIMITED)
  assert.match(b.error.message,/rate limit/i)
  assert.doesNotMatch(b.error.message,/credit|balance|余额/i)
  assert.equal(res.headers.get("retry-after"),"9")
})

test("credit limit 不误判限流", () => {
  assert.equal(classifyRejection(429,"credit limit exceeded",{error:{message:"credit limit exceeded"}}).kind,"credit")
})

test("403 provider_error 转 502", async () => {
  const res = await normalizeResponse(new Response(JSON.stringify({error:{code:"provider_error",message:"model didn't go through"}}),{status:403,headers:{"content-type":"application/json"}}))
  assert.equal(res.status,502)
  assert.equal((await bodyOf(res)).error.code,CODES.PROVIDER_ERROR)
})

test("403 不透传给宿主：无理由折 502，限流词折 429", async () => {
  const plain = await normalizeResponse(new Response(JSON.stringify({error:{message:"Forbidden"}}),{status:403,headers:{"content-type":"application/json"}}))
  // AgentOne 的 403 是风控/内部故障，不是权限终局：透传会让宿主搁置账号/模型。
  assert.equal(plain.status,502)
  assert.equal((await plain.json()).error.code,CODES.PROVIDER_ERROR)
  const empty = await normalizeResponse(new Response("",{status:403}))
  assert.equal(empty.status,502)
  const rate = await normalizeResponse(new Response(JSON.stringify({error:{message:"too many requests, slow down"}}),{status:403,headers:{"content-type":"application/json"}}))
  assert.equal(rate.status,429)
  assert.equal((await rate.json()).error.code,CODES.RATE_LIMITED)
})

test("非流式遇 SSE 折成 completion", async () => {
  const frames = [
    {id:"x",created:1,choices:[{index:0,delta:{role:"assistant",content:"你好"},finish_reason:null}]},
    {id:"x",created:1,choices:[{index:0,delta:{content:"好"},finish_reason:"stop"}]},
    {id:"x",created:1,choices:[],usage:{prompt_tokens:3,completion_tokens:2,total_tokens:5}}
  ]
  const sse = frames.map((f) => "data: " + JSON.stringify(f)).join("\n")
  const res = await normalizeResponse(new Response(sse,{status:200,headers:{"content-type":"text/event-stream"}}),{stream:false})
  assert.equal(res.headers.get("content-type"),"application/json; charset=utf-8")
  const b = await bodyOf(res)
  assert.equal(b.choices[0].message.content,"你好好")
  assert.equal(b.choices[0].finish_reason,"stop")
  assert.equal(b.usage.total_tokens,5)
})

test("SSE 折叠保留工具与 reasoning", () => {
  const frames = [
    {id:"x",created:1,choices:[{index:0,delta:{reasoning_content:"想一下"},finish_reason:null}]},
    {id:"x",created:1,choices:[{index:0,delta:{tool_calls:[{index:0,id:"call_1",function:{name:"get_",arguments:'{\"a\":'}}]},finish_reason:null}]},
    {id:"x",created:1,choices:[{index:0,delta:{tool_calls:[{index:0,function:{name:"weather",arguments:"1}"}}]},finish_reason:"tool_calls"}]}
  ]
  const folded = sseTextToCompletion(frames.map((f) => "data: " + JSON.stringify(f)).join("\n"))
  assert.equal(folded.choices[0].message.reasoning_content,"想一下")
  assert.equal(folded.choices[0].message.tool_calls[0].function.name,"get_weather")
  assert.equal(folded.choices[0].message.tool_calls[0].function.arguments,'{"a":1}')
  assert.equal(folded.choices[0].finish_reason,"tool_calls")
})

test("keepalive 不算正文", () => {
  assert.equal(isPayloadLine(": keepalive"),false)
  assert.equal(isPayloadLine(""),false)
  assert.equal(isPayloadLine('data: {}'),true)
})

test("看门狗只认 data 帧", async () => {
  let hb
  const upstream = new ReadableStream({
    start(c){let n=0;hb=setInterval(()=>{try{c.enqueue(new TextEncoder().encode(': keepalive\n\n'))}catch{clearInterval(hb)};n++;if(n>=40)clearInterval(hb)},2)},
    cancel(){clearInterval(hb)}
  })
  const stream = sseStreamWithModelFixup(upstream,{idleTimeoutMs:20})
  const reader = stream.getReader()
  let text = ""
  for(let i=0;i<500;i++){const {value,done}=await reader.read();if(done)break;text+=new TextDecoder().decode(value)}
  clearInterval(hb)
  assert.match(text,/stream_idle/)
  assert.match(text,/\[DONE\]/)
})

test("无凭据 chat 本地 401", async () => {
  let called=false
  const relay=createRelay({fetchImpl:async()=>{called=true;throw new Error("no")}})
  const res=await relay("https://www.agent-one.dev/api/openai-compat/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({model:"agent-one-auto",messages:[]})})
  assert.equal(called,false)
  assert.equal(res.status,401)
  assert.equal((await bodyOf(res)).error.code,CODES.NOT_SIGNED_IN)
})

test("relay 合并头与 signal", async () => {
  let seen
  const relay=createRelay({token:TOKEN,clientHeaders:{"user-agent":"probe/1"},fetchImpl:async(url,init)=>{seen=init;return new Response("{}",{status:200,headers:{"content-type":"application/json"}})}})
  const ctl=new AbortController()
  await relay("https://www.agent-one.dev/api/openai-compat/v1/chat/completions",{method:"POST",headers:{"x-custom":"yes","content-length":"999"},body:JSON.stringify({model:"agent-one-auto",messages:[]}),signal:ctl.signal})
  assert.equal(seen.headers.get("authorization"),"Bearer "+TOKEN)
  assert.equal(seen.headers.get("user-agent"),"probe/1")
  assert.equal(seen.headers.get("x-custom"),"yes")
  assert.equal(seen.headers.get("content-length"),null)
  assert.equal(seen.signal.aborted,false)
  ctl.abort()
  assert.equal(seen.signal.aborted,true)
})

test("cookie 只取 session_token", () => {
  const token="B".repeat(32)
  const cookie="foo_bar="+"C".repeat(32)+"; __Secure-better-auth.session_token="+token+"; other=1"
  assert.equal(normalizeSecret(cookie),token)
  assert.equal(tokenOf({access:cookie}),token)
})

test("renewalRecord 保留 uid", () => {
  const who=renewalRecord(TOKEN,{expiresAt:"2026-12-18T00:00:00Z"},{id:"u1",email:"a@b.c"})
  assert.equal(who.uid,"u1")
  assert.equal(who.accountId,"a@b.c")
})

test("非 active 订阅不报旧额度", () => {
  const state={active_subscriptions:[{status:"canceled",amount:10,currency:"usd",current_period_end:"2026-01-01T00:00:00Z"}],active_meters:[{consumed_units:90,credited_units:100,balance:10}]}
  const usage=usageFromCustomer(state)
  assert.ok(usage.error)
  assert.deepEqual(usage.windows,[])
})

const frame = (value) => "data: " + JSON.stringify(value) + "\n\n"
const CHAT = "https://www.agent-one.dev/api/openai-compat/v1/chat/completions"
const chatBody = JSON.stringify({model:"agent-one-auto",messages:[],stream:true})

test("额度接口 403 保持 kept（不打死账号）", async () => {
  const reader=createUsageReader({fetchImpl:async()=>new Response("{}",{status:403,headers:{"content-type":"application/json"}}),now:()=>0})
  const usage=await reader(TOKEN)
  assert.equal(usage.signIn,"kept")
  const dead=createUsageReader({fetchImpl:async()=>new Response("{}",{status:401,headers:{"content-type":"application/json"}}),now:()=>0})
  assert.equal((await dead(TOKEN)).signIn,"expired")
})

test("Polar amount 是 cents：1900 显示 19", () => {
  const usage=usageFromCustomer({active_subscriptions:[{status:"active",amount:1900,currency:"usd",recurring_interval:"month"}],active_meters:[]})
  assert.equal(usage.plan,"USD 19/mo")
  const yearly=usageFromCustomer({active_subscriptions:[{status:"active",amount:10000,currency:"usd",recurring_interval:"year"}]})
  assert.equal(yearly.plan,"USD 100/yr")
})

test("首字节超时 → 504（不是永久挂住）", async () => {
  const relay=createRelay({token:TOKEN,connectTimeoutMs:30,fetchImpl:(url,init)=>new Promise((_,reject)=>{init.signal.addEventListener("abort",()=>reject(new Error("aborted")))})})
  const res=await relay(CHAT,{method:"POST",body:chatBody})
  assert.equal(res.status,504)
  assert.equal((await bodyOf(res)).error.code,CODES.TIMEOUT)
  assert.ok(res.headers.get("retry-after"))
})

test("首字节计时器不会掐断已开始的长流", async () => {
  const body=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(frame({id:"x",choices:[{index:0,delta:{content:"hi"}}]})));setTimeout(()=>{c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));c.close()},80)}})
  const relay=createRelay({token:TOKEN,connectTimeoutMs:20,fetchImpl:async()=>new Response(body,{status:200,headers:{"content-type":"text/event-stream"}})})
  const res=await relay(CHAT,{method:"POST",body:chatBody})
  assert.equal(res.status,200)
  const text=await res.text()
  assert.match(text,/hi/)
  assert.match(text,/\[DONE\]/)
  assert.doesNotMatch(text,/stream_idle/)
})

test("GET 不会把 init.body 转发出去", async () => {
  let seen
  const relay=createRelay({token:TOKEN,fetchImpl:async(url,init)=>{seen=init;return new Response("{}",{status:200,headers:{"content-type":"application/json"}})}})
  await relay("https://www.agent-one.dev/api/openai-compat/v1/models",{method:"GET",body:"oops"})
  assert.equal(seen.body,undefined)
})

test("非 200 的 SSE 错误也按额度分类", async () => {
  const text=frame({error:{message:"credits exhausted",type:"insufficient_credit"}})
  const res=await normalizeResponse(new Response(text,{status:429,headers:{"content-type":"text/event-stream"}}),{stream:true})
  assert.equal(res.status,429)
  const b=await bodyOf(res)
  assert.equal(b.error.code,CODES.CREDITS_EXHAUSTED)
  assert.match(b.error.message,/余额不足/)
})

test("流中途错误不折成 200 正文", () => {
  const text=frame({id:"x",choices:[{index:0,delta:{content:"半句"}}]})+frame({error:{message:"upstream exploded"}})
  const folded=sseTextToCompletion(text)
  assert.ok(folded.error)
  assert.equal(folded.choices,undefined)
})

test("正常收尾后才允许保留正文", () => {
  const text=frame({id:"x",choices:[{index:0,delta:{content:"完整"},finish_reason:"stop"}]})
  const folded=sseTextToCompletion(text)
  assert.equal(folded.choices[0].message.content,"完整")
})

test("限流文案里出现 balance 不被当额度耗尽", () => {
  assert.equal(classifyRejection(429,"rate limit exceeded, check your balance",{error:{message:"rate limit exceeded, check your balance"}}).kind,"rate")
  assert.equal(classifyRejection(429,"insufficient balance",{error:{message:"insufficient balance"}}).kind,"credit")
})

test("retryAfterHeaders 拒绝 NaN", () => {
  assert.equal(retryAfterHeaders(NaN)["retry-after"],"3")
  assert.equal(retryAfterHeaders(0)["retry-after"],"3")
  assert.equal(retryAfterHeaders(7)["retry-after"],"7")
})

test("http 超时空串/NaN 不会变成 0ms", () => {
  assert.equal(finiteTimeout("",8000),8000)
  assert.equal(finiteTimeout(NaN,8000),8000)
  assert.equal(finiteTimeout(0,8000),8000)
  assert.equal(finiteTimeout(12000,8000),12000)
})

test("authorize 的设备码请求压在秒回预算内", () => {
  assert.ok(DEVICE_CODE_TIMEOUT_MS<=8000)
  assert.ok(AUTHORIZE_BUDGET_MS<=3000)
  const source=readFileSync(new URL("../index.mjs",import.meta.url),"utf8")
  assert.match(source,/requestDeviceCode\(\{ fetchImpl, timeout: Math\.min\(DEVICE_CODE_TIMEOUT_MS, AUTHORIZE_BUDGET_MS\) \}\)/)
})

test("config 给老条目补模型", async () => {
  const plugin=await AgentOneProviderPlugin({},{fetch:async()=>new Response("{}")})
  const cfg={provider:{agentone:{name:"AgentOne",models:{}}}}
  await plugin.config(cfg)
  assert.deepEqual(Object.keys(cfg.provider.agentone.models),["agent-one-auto"])
})

test("取消的旧订阅不盖掉生效中的新订阅", () => {
  const usage=usageFromCustomer({
    active_subscriptions:[
      {status:"canceled",amount:0,currency:"usd",current_period_end:"2026-01-01T00:00:00Z"},
      {status:"active",amount:1900,currency:"usd",recurring_interval:"month",current_period_end:"2027-01-01T00:00:00Z"},
    ],
    active_meters:[{consumed_units:12,credited_units:500,balance:488}],
  })
  assert.equal(usage.plan,"USD 19/mo")
  assert.ok(!usage.error)
  assert.equal(usage.windows.length,1)
  assert.equal(usage.windows[0].limit,500)
})

test("ReadableStream 请求体仍按流式透传", async () => {
  const sse=frame({id:"x",choices:[{index:0,delta:{content:"hi"}}]})+"data: [DONE]\n\n"
  const relay=createRelay({token:TOKEN,fetchImpl:async()=>new Response(sse,{status:200,headers:{"content-type":"text/event-stream"}})})
  const body=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(chatBody));c.close()}})
  const res=await relay(CHAT,{method:"POST",body})
  assert.equal(res.status,200)
  assert.match(res.headers.get("content-type"),/text\/event-stream/)
  assert.match(await res.text(),/\[DONE\]/)
})

test("URL 编码的 cookie 令牌可用", () => {
  const raw="A".repeat(32)
  const encoded="s%3A"+raw+".sig"
  assert.equal(normalizeSecret("__Secure-better-auth.session_token="+encoded),"s:"+raw+".sig")
  assert.equal(normalizeSecret(encoded),"s:"+raw+".sig")
  assert.equal(tokenOf({access:"__Secure-better-auth.session_token="+encoded}),"s:"+raw+".sig")
})

test("num 只认十进制数字串", () => {
  assert.equal(num("0x10"),null)
  assert.equal(num("0b101"),null)
  assert.equal(num("0o17"),null)
  assert.equal(num("12.5"),12.5)
  assert.equal(num("1e3"),1000)
  assert.equal(num("  "),null)
  assert.equal(num(true),null)
})

test("refresh 有总预算，不会拖过宿主 15s 窗口", async () => {
  assert.ok(REFRESH_BUDGET_MS<15000)
  assert.ok(REFRESH_VERIFY_TIMEOUT_MS<REFRESH_BUDGET_MS)
  const plugin=await AgentOneProviderPlugin({},{fetch:async()=>new Promise(()=>{})})
  const slow=plugin._internal
  assert.ok(slow)
  const source=readFileSync(new URL("../index.mjs",import.meta.url),"utf8")
  assert.match(source,/Promise\.race\(\[work, budget\]\)/)
  assert.match(source,/timeout: refreshVerifyTimeoutMs/)
})

test("combineSignals 无 AbortSignal.any 时仍传导超时", async () => {
  const any=AbortSignal.any
  try {
    AbortSignal.any=undefined
    let seen
    const relay=createRelay({token:TOKEN,connectTimeoutMs:25,fetchImpl:(u,init)=>{seen=init;return new Promise((_,rej)=>init.signal.addEventListener("abort",()=>rej(new Error("aborted"))))}})
    const caller=new AbortController()
    const res=await relay(CHAT,{method:"POST",body:chatBody,signal:caller.signal})
    assert.equal(res.status,504)
    assert.ok(seen.signal.aborted)
  } finally {
    AbortSignal.any=any
  }
})

test("带 choices:[] 的错误帧不许折成 200 空回复", () => {
  const text=frame({id:"x",choices:[],error:{message:"余额不足，请充值",code:"credits_exhausted"}})+"data: [DONE]\n\n"
  assert.deepEqual(sseTextToCompletion(text),{error:{message:"余额不足，请充值",code:"credits_exhausted"}})
})

test("省略 index 的工具调用续片并进同一个槽位", () => {
  const text=
    frame({choices:[{index:0,delta:{tool_calls:[{id:"call_1",type:"function",function:{name:"get_weather",arguments:'{"ci'}}]}}]})+
    frame({choices:[{index:0,delta:{tool_calls:[{function:{arguments:'ty":"SZ"}'}}]}}]})+
    frame({choices:[{index:0,delta:{},finish_reason:"tool_calls"}]})
  const out=sseTextToCompletion(text)
  assert.equal(out.choices[0].message.tool_calls.length,1)
  assert.equal(out.choices[0].message.tool_calls[0].function.arguments,'{"city":"SZ"}')
  assert.equal(out.choices[0].finish_reason,"tool_calls")
})

test("响应体读失败按网络错误，不判登录失效", async () => {
  const fetchImpl=async()=>{
    const body=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('{"user":{"id"'));c.error(new Error("socket hang up"))}})
    return new Response(body,{status:200,headers:{"content-type":"application/json"}})
  }
  await assert.rejects(()=>verifySession(TOKEN,{fetchImpl}),(error)=>error.code==="network_error")
})

test("对象形 OAuth 错误码也认", () => {
  assert.equal(deviceTokenError({error:"expired_token"}),"expired_token")
  assert.equal(deviceTokenError({error:{code:"expired_token"}}),"expired_token")
  assert.equal(deviceTokenError({error:{error:"access_denied"}}),"access_denied")
  assert.equal(deviceTokenError({code:"slow_down"}),"slow_down")
  assert.equal(deviceTokenError({}), "")
})

async function pollCount(response,{maxTransient=6}={}) {
  let calls=0
  let virtual=0
  try {
    await waitForDeviceToken({deviceCode:"dev",interval:5,expiresIn:1800,maxTransient,
      fetchImpl:async()=>{calls+=1;return response()},
      sleep:async(ms)=>{virtual+=ms},now:()=>virtual})
    return {calls,virtual,code:"returned"}
  } catch(error) {
    return {calls,virtual,code:error.code}
  }
}

test("对象形 expired_token 立刻失败，不轮询到 TTL", async () => {
  const out=await pollCount(()=>new Response(JSON.stringify({error:{code:"expired_token"}}),{status:400,headers:{"content-type":"application/json"}}))
  assert.equal(out.code,"device_code_expired")
  assert.equal(out.calls,1)
})

test("无可识别错误码的 4xx 计数后放弃，不空转 30 分钟", async () => {
  const out=await pollCount(()=>new Response("",{status:404}))
  assert.equal(out.code,"upstream_error")
  assert.equal(out.calls,7)
  assert.ok(out.virtual<60_000)
})

test("relay 的超时数值兜底（NaN 不再变 1ms）", async () => {
  const relay=createRelay({token:TOKEN,connectTimeoutMs:NaN,fetchImpl:async()=>new Response("{}",{status:200,headers:{"content-type":"application/json"}})})
  const res=await relay(CHAT,{method:"POST",body:chatBody})
  assert.equal(res.status,200)
})

const brokenBody=()=>new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('{"choices":[{"message":{"content":"半'));c.error(new Error("socket hang up"))}})

test("/get-session 回 403 不判登录失效", async () => {
  const fetchImpl=async()=>new Response(JSON.stringify({error:{message:"provider_error: internal"}}),{status:403,headers:{"content-type":"application/json"}})
  const out=await verifySession(TOKEN,{fetchImpl})
  assert.equal(out.ok,false)
  assert.equal(out.reason,CODES.PROVIDER_ERROR)
  const plugin=await AgentOneProviderPlugin({},{fetch:fetchImpl})
  const res=await plugin._internal.completeLogin(TOKEN)
  assert.equal(res.type,"failed")
  assert.ok(!res.error.includes("已经失效"),res.error)
  assert.ok(res.error.includes("403"))
})

test("401 仍然判登录失效", async () => {
  const fetchImpl=async()=>new Response("{}",{status:401,headers:{"content-type":"application/json"}})
  const out=await verifySession(TOKEN,{fetchImpl})
  assert.equal(out.reason,CODES.UNAUTHORIZED)
})

test("expiresAt 是 epoch 秒时不当毫秒", () => {
  const who=accountOf({user:{id:"u1",email:"a@b.c"},session:{expiresAt:1796997170}})
  assert.equal(who.expires,1796997170000)
  assert.ok(new Date(who.expires).getUTCFullYear()>=2026)
  const ms=accountOf({user:{id:"u1"},session:{expiresAt:1796997170000}})
  assert.equal(ms.expires,1796997170000)
  const iso=accountOf({user:{id:"u1"},session:{expiresAt:"2026-12-11T13:52:50.000Z"}})
  assert.equal(iso.expires,Date.parse("2026-12-11T13:52:50.000Z"))
})

test("子进程超时兜底（NaN 不再 1ms 杀进程）", async () => {
  const res=await defaultRun(process.execPath,["-e","console.log('ok')"],{timeout:NaN})
  assert.equal(res.code,0)
  assert.equal(res.stdout.trim(),"ok")
})

test("非流式响应体读中断报 504 网络错误", async () => {
  const res=new Response(brokenBody(),{status:200,headers:{"content-type":"application/json"}})
  const out=await normalizeResponse(res,{stream:false})
  assert.equal(out.status,504)
  assert.equal((await out.json()).error.code,CODES.NETWORK)
})

test("SSE 折非流式时读中断也报 504", async () => {
  const res=new Response(brokenBody(),{status:200,headers:{"content-type":"text/event-stream"}})
  const out=await normalizeResponse(res,{stream:false})
  assert.equal(out.status,504)
  assert.equal((await out.json()).error.code,CODES.NETWORK)
})

test("usage 缓存按写入时间淘汰，不赶走最热令牌", async () => {
  let virtual=0
  const calls=[]
  const fetchImpl=async(url,init)=>{
    calls.push(String(init.headers.authorization).slice(7,9))
    return new Response(JSON.stringify({active_subscriptions:[],active_meters:[{consumed_units:1,credited_units:100}]}),{status:200,headers:{"content-type":"application/json"}})
  }
  const read=createUsageReader({fetchImpl,now:()=>virtual,ttlSuccess:1000,maxEntries:2})
  const A="A".repeat(32),B="B".repeat(32),C="C".repeat(32)
  await read(A); await read(B)
  virtual=1500
  await read(A)
  await read(C)
  const before=calls.length
  await read(A)
  assert.equal(calls.length,before,"最热的令牌被误淘汰")
  assert.deepEqual(calls,["AA","BB","AA","CC"])
})

const sleep=(ms)=>new Promise((r)=>setTimeout(r,ms))
const neverBody=()=>new ReadableStream({start(){}})
const nonStreamBody=JSON.stringify({model:"agent-one-auto",messages:[]})

test("内部故障文案提到 credits 不判额度耗尽", async () => {
  const text=JSON.stringify({error:{message:"provider_error: request didn't go through, no credits were charged",code:"provider_error",type:"provider_error"}})
  assert.equal(classifyRejection(403,text,JSON.parse(text)).kind,"provider")
  const relay=createRelay({token:TOKEN,fetchImpl:async()=>new Response(text,{status:403,headers:{"content-type":"application/json"}})})
  const res=await relay(CHAT,{method:"POST",body:chatBody})
  assert.equal(res.status,502)
  assert.equal((await res.json()).error.code,CODES.PROVIDER_ERROR)
  assert.equal(res.headers.get("retry-after"),"3")
})

test("真额度耗尽文案仍判 credit", () => {
  for(const said of ["no credits left","insufficient balance","credits exhausted","余额不足，请充值","out of credits"]){
    assert.equal(classifyRejection(429,JSON.stringify({error:{message:said}}),{error:{message:said}}).kind,"credit",said)
  }
})

test("非流式正文不来有截止时间，不永久挂住", async () => {
  const relay=createRelay({token:TOKEN,idleTimeoutMs:1000,fetchImpl:async()=>new Response(neverBody(),{status:200,headers:{"content-type":"application/json"}})})
  const out=await Promise.race([
    relay(CHAT,{method:"POST",body:nonStreamBody}).then(async(r)=>({status:r.status,code:(await r.json()).error.code})),
    sleep(2500).then(()=>"HUNG"),
  ])
  assert.notEqual(out,"HUNG")
  assert.equal(out.status,504)
  assert.equal(out.code,CODES.TIMEOUT)
})

test("SSE 折非流式时正文不来也有截止时间", async () => {
  const relay=createRelay({token:TOKEN,idleTimeoutMs:1000,fetchImpl:async()=>new Response(neverBody(),{status:200,headers:{"content-type":"text/event-stream"}})})
  const out=await Promise.race([
    relay(CHAT,{method:"POST",body:nonStreamBody}).then(async(r)=>r.status),
    sleep(2500).then(()=>"HUNG"),
  ])
  assert.equal(out,504)
})

test("modelFixup=false 的流也套空闲看门狗", async () => {
  const stalled=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(": keepalive\n\n"))}})
  const relay=createRelay({token:TOKEN,modelFixup:false,idleTimeoutMs:1000,fetchImpl:async()=>new Response(stalled,{status:200,headers:{"content-type":"text/event-stream"}})})
  const res=await relay(CHAT,{method:"POST",body:JSON.stringify({model:"agent-one-auto",messages:[],stream:true})})
  const text=await Promise.race([res.text(),sleep(2500).then(()=>"HUNG")])
  assert.notEqual(text,"HUNG")
  assert.ok(text.includes("stream_idle"),text.slice(0,120))
  assert.ok(text.includes(": keepalive"),"原始帧应保留")
})

test("只有 tool_calls 时 finish_reason 是 tool_calls", () => {
  const payload={id:"x",choices:[{index:0,message:{role:"assistant",content:null,tool_calls:[{id:"c1",type:"function",function:{name:"f",arguments:"{}"}}]},finish_reason:null}]}
  const frames=contentToSse(payload)
  assert.equal(frames[0].choices[0].finish_reason,"tool_calls")
})

test("入站非法 header 值不炸整个请求", async () => {
  const relay=createRelay({token:TOKEN,fetchImpl:async()=>new Response("{}",{status:200,headers:{"content-type":"application/json"}})})
  const res=await relay(CHAT,{method:"POST",body:chatBody,headers:{"x-trace":"bad\nvalue"}})
  assert.equal(res.status,200)
})

// ── 第七轮：控制面请求的挂死 / authorize 秒回 / 续期语义 ──────────────────

test("宿主 fetch 吞 AbortSignal 时控制面请求也有截止时间", async () => {
  // 契约明写宿主吞信号：只 abort 不 race 就会永久挂死（登录框、额度刷新全卡住）。
  const out=await Promise.race([
    request("https://www.agent-one.dev/api/auth/get-session",{fetchImpl:()=>new Promise(()=>{}),timeout:1000}).then(()=>"resolved",(e)=>e.code),
    sleep(2500).then(()=>"HUNG"),
  ])
  assert.notEqual(out,"HUNG")
  assert.equal(out,CODES.TIMEOUT)
})

test("控制面响应头到了但正文不来也超时", async () => {
  const out=await Promise.race([
    request("https://www.agent-one.dev/api/auth/get-session",{fetchImpl:async()=>new Response(neverBody(),{status:200}),timeout:1000}).then(()=>"resolved",(e)=>e.code),
    sleep(2500).then(()=>"HUNG"),
  ])
  assert.equal(out,CODES.TIMEOUT)
})

test("控制面超时不会留下 unhandledRejection", async () => {
  const seen=[]
  const onUnhandled=(reason)=>seen.push(String(reason?.message??reason))
  process.on("unhandledRejection",onUnhandled)
  try{
    await request("https://www.agent-one.dev/api/auth/get-session",{
      fetchImpl:()=>new Promise((_,reject)=>setTimeout(()=>reject(new Error("late-abort")),1200)),timeout:1000,
    }).catch(()=>{})
    await sleep(600)
    await new Promise((r)=>setImmediate(r))
  } finally { process.off("unhandledRejection",onUnhandled) }
  assert.deepEqual(seen,[])
})

test("从本机导入的 authorize 秒回，子进程等待放 callback", async () => {
  resetLocalCache()
  const plugin=await AgentOneProviderPlugin({},{
    platform:"win32",env:{},home:"C:/nonexistent",
    run:async()=>{await sleep(600);return {code:0,stdout:"",stderr:""}},
    fetch:async()=>new Response("{}",{status:200}),
  })
  const method=plugin.auth.methods.find((m)=>m.label==="从本机导入")
  const t=Date.now()
  const flow=await method.authorize()
  assert.ok(Date.now()-t<200,"authorize 不该等子进程")
  assert.equal(flow.opened,true)
  const out=await flow.callback("",{})
  assert.equal(out.type,"failed")
})

test("本机导入的取消信号一路传到子进程", async () => {
  const controller=new AbortController()
  const seen=[]
  resetLocalCache()
  const plugin=await AgentOneProviderPlugin({},{
    platform:"win32",env:{},home:"C:/nonexistent",
    run:async(file,args,opts={})=>{seen.push(opts.signal);controller.abort(new Error("stop"));return {code:-3,stdout:"",stderr:""}},
    fetch:async()=>new Response("{}",{status:200}),
  })
  const method=plugin.auth.methods.find((m)=>m.label==="从本机导入")
  const flow=await method.authorize()
  await flow.callback("",{signal:controller.signal})
  assert.ok(seen.length>=1)
  // 传下去的是内部联动信号（本机导入自己的预算也挂在它上面）：调用方取消必须传导过去。
  assert.ok(seen[0] && typeof seen[0].aborted==="boolean")
  assert.equal(seen[0].aborted,true)
})

test("defaultRun 收到取消就杀子进程", async () => {
  const controller=new AbortController()
  const node=process.execPath
  const job=defaultRun(node,["-e","setTimeout(()=>{},20000)"],{signal:controller.signal,timeout:20000})
  setTimeout(()=>controller.abort(new Error("stop")),150)
  const t=Date.now()
  const out=await Promise.race([job,sleep(4000).then(()=>"HUNG")])
  assert.notEqual(out,"HUNG")
  assert.equal(out.code,-3)
  assert.ok(Date.now()-t<3000,"取消后应立刻收尾")
})

test("同串 token 但服务端滑动续期：回写更晚的 expires", async () => {
  const far=Date.now()+7*86400000
  resetLocalCache()
  const plugin=await AgentOneProviderPlugin({},{
    platform:"win32",env:{},home:"C:/nonexistent",
    run:async()=>({code:0,stdout:`agent-one-web-auth-token.dev.agent-one|${Buffer.from(TOKEN,"utf16le").toString("base64")}`,stderr:""}),
    fetch:async()=>new Response(JSON.stringify({user:{id:"u1",email:"u@example.com"},session:{expiresAt:new Date(far).toISOString()}}),{status:200,headers:{"content-type":"application/json"}}),
  })
  const out=await plugin.auth.refresh({access:TOKEN,uid:"u1",expires:Date.now()+3600000})
  assert.ok(out,"同串也要续，否则有效账号会被判过期")
  assert.equal(out.access,TOKEN)
  assert.ok(out.expires>Date.now()+6*86400000)
})

test("同串且有效期没变晚：明确非终局失败、不写回、不误标重登", async () => {
  const soon=Date.now()+1800000
  resetLocalCache()
  const plugin=await AgentOneProviderPlugin({},{
    platform:"win32",env:{},home:"C:/nonexistent",
    run:async()=>({code:0,stdout:`agent-one-web-auth-token.dev.agent-one|${Buffer.from(TOKEN,"utf16le").toString("base64")}`,stderr:""}),
    fetch:async()=>new Response(JSON.stringify({user:{id:"u1"},session:{expiresAt:new Date(soon).toISOString()}}),{status:200,headers:{"content-type":"application/json"}}),
  })
  await assert.rejects(plugin.auth.refresh({access:TOKEN,uid:"u1",expires:Date.now()+3600000}),error=>{
    assert.equal(error.code,"upstream_error")
    assert.equal(error.signIn,undefined)
    assert.match(error.message,/有效期/)
    return true
  })
})

test("refresh 预算到点掐掉在跑的读取，锁等工作收尾才放", async () => {
  const src=readFileSync(new URL("../index.mjs",import.meta.url),"utf8")
  assert.match(src,/controller\.abort\(new Error\("refresh budget"\)\)/)
  assert.match(src,/void work\.finally\(\(\) => refreshLocks\.delete\(key\)\)/)
  assert.match(src,/signal: controller\.signal/)
})

// ── 第八轮：数据面挂死 / 403 终局 / 空 choices / 流式 tool_calls index ──────

test("聊天 relay 在吞信号的 fetch 下也有首字节截止时间", async () => {
  const relay=createRelay({token:TOKEN,connectTimeoutMs:1000,fetchImpl:()=>new Promise(()=>{})})
  const out=await Promise.race([
    relay(CHAT,{method:"POST",body:chatBody}).then((r)=>r.status),
    sleep(2500).then(()=>"HUNG"),
  ])
  assert.notEqual(out,"HUNG")
  assert.equal(out,504)
})

test("聊天首字节超时不留 unhandledRejection", async () => {
  const seen=[]
  const onUnhandled=(reason)=>seen.push(String(reason?.message??reason))
  process.on("unhandledRejection",onUnhandled)
  try{
    const relay=createRelay({token:TOKEN,connectTimeoutMs:1000,fetchImpl:()=>new Promise((_,reject)=>setTimeout(()=>reject(new Error("late-abort")),1200))})
    await relay(CHAT,{method:"POST",body:chatBody})
    await sleep(600)
    await new Promise((r)=>setImmediate(r))
  } finally { process.off("unhandledRejection",onUnhandled) }
  assert.deepEqual(seen,[])
})

test("200 空 choices 不当回答上报", async () => {
  for (const stream of [false,true]) {
    const res=await normalizeResponse(new Response(JSON.stringify({id:"x",choices:[]}),{status:200,headers:{"content-type":"application/json"}}),{stream})
    assert.equal(res.status,502)
    assert.equal((await res.json()).error.code,CODES.UPSTREAM)
  }
})

test("伪流式 tool_calls 必须带 index", () => {
  const payload={id:"x",choices:[{index:0,message:{role:"assistant",content:null,tool_calls:[
    {id:"c1",type:"function",function:{name:"get_weather",arguments:"{}"}},
    {id:"c2",type:"function",function:{name:"get_time",arguments:"{}"}},
  ]},finish_reason:"tool_calls"}]}
  const calls=contentToSse(payload).flatMap((f)=>f.choices?.[0]?.delta?.tool_calls??[])
  assert.deepEqual(calls.map((c)=>c.index),[0,1])
  assert.deepEqual(calls.map((c)=>c.function.name),["get_weather","get_time"])
})

test("伪流式保留上游自带的 index", () => {
  const payload={id:"x",choices:[{index:0,message:{tool_calls:[{index:7,id:"c",type:"function",function:{name:"f",arguments:"{}"}}]},finish_reason:null}]}
  const calls=contentToSse(payload).flatMap((f)=>f.choices?.[0]?.delta?.tool_calls??[])
  assert.equal(calls[0].index,7)
})

// ── 第九轮：本机导入总预算 / 取消不污染缓存 / 字符串时间戳 ──────────────

test("本机导入有总预算，不会把 24 次 spawn 跑满", async () => {
  resetLocalCache()
  let spawns=0
  const run=async()=>{spawns+=1;await new Promise((r)=>setTimeout(r,120));return {code:1,stdout:"",stderr:"locked"}}
  const t=Date.now()
  const out=await importLocalToken({platform:"linux",run,env:{},home:"C:/nonexistent",budgetMs:1000})
  const ms=Date.now()-t
  assert.ok(ms<4000, "总耗时 "+ms)
  assert.ok(spawns<24, "spawn 次数 "+spawns)
  assert.ok(out.notes.some((n)=>n.includes("超出预算")), JSON.stringify(out.notes))
})

test("本机导入预算到点会取消在跑的子进程", async () => {
  resetLocalCache()
  const seen=[]
  const run=async(file,args,opts={})=>{seen.push(opts.signal);await new Promise((r)=>setTimeout(r,400));return {code:1,stdout:"",stderr:""}}
  await importLocalToken({platform:"linux",run,env:{},home:"C:/nonexistent",budgetMs:1000})
  assert.ok(seen.length>=1)
  assert.equal(seen[seen.length-1].aborted,true)
})

test("被取消的本机导入不污染 miss 缓存", async () => {
  resetLocalCache()
  const controller=new AbortController()
  const row="agent-one-web-auth-token.dev.agent-one|"+Buffer.from(TOKEN,"utf16le").toString("base64")
  const cancelled=await importLocalToken({platform:"win32",env:{},home:"C:/x",signal:controller.signal,
    run:async()=>{controller.abort();return {code:-3,stdout:"",stderr:"aborted",aborted:true}}})
  assert.equal(cancelled.token,"")
  // 紧接着的正常导入必须能找到凭据，而不是读到被取消写下的假 miss。
  const next=await importLocalToken({platform:"win32",env:{},home:"C:/x",run:async()=>({code:0,stdout:row,stderr:""})})
  assert.equal(next.token,TOKEN)
})

test("expiresAt 是字符串时间戳也要认（毫秒/秒）", () => {
  const ms=accountOf({user:{id:"u"},session:{expiresAt:"1765684264212"}})
  assert.equal(ms.expires,1765684264212)
  const s=accountOf({user:{id:"u"},session:{expiresAt:"1765684264"}})
  assert.equal(s.expires,1765684264000)
  const iso=accountOf({user:{id:"u"},session:{expiresAt:"2026-12-14T03:51:04.212Z"}})
  assert.equal(iso.expires,Date.parse("2026-12-14T03:51:04.212Z"))
  const bad=accountOf({user:{id:"u"},session:{expiresAt:"not-a-date"}})
  assert.equal(bad.expires,undefined)
})

// ── 第十轮：模型名大小写 / 额度周期 epoch ──────────────────────────────

test("provider 前缀与模型 id 的大小写变体不该被判成模型不存在", async () => {
  for (const model of ["agentone/agent-one-auto","AgentOne/agent-one-auto","AGENTONE/agent-one-auto","AgentOne.Agent-One-Auto"]) {
    const relay=createRelay({fetchImpl:async()=>new Response(JSON.stringify({id:"x",choices:[{index:0,message:{role:"assistant",content:"ok"},finish_reason:"stop"}]}),{status:200,headers:{"content-type":"application/json"}}),token:"t".repeat(32)})
    const res=await relay("https://www.agent-one.dev/api/openai-compat/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({model,messages:[{role:"user",content:"hi"}]})})
    assert.equal(res.status,200,model)
  }
})

test("真正不同的模型仍然拒绝", async () => {
  const relay=createRelay({fetchImpl:async()=>new Response("{}",{status:200}),token:"t".repeat(32)})
  const res=await relay("https://www.agent-one.dev/api/openai-compat/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({model:"agentone/gpt-4o",messages:[{role:"user",content:"hi"}]})})
  assert.equal(res.status,404)
  assert.equal((await res.json()).error.code,CODES.MODEL_NOT_FOUND)
})

test("额度周期结束时间是 epoch 也要给出重置时间", () => {
  const meters=[{credited_units:100,consumed_units:8.5}]
  for (const end of [1797220264212,"1797220264212"]) {
    const out=usageFromCustomer({active_subscriptions:[{status:"active",amount:0,current_period_end:end}],active_meters:meters})
    assert.equal(out.until,"2026-12-14T03:51:04.212Z")
    assert.equal(out.windows[0].resetsAt,"2026-12-14T03:51:04.212Z")
  }
  const sec=usageFromCustomer({active_subscriptions:[{status:"active",amount:0,current_period_end:1797220264}],active_meters:meters})
  assert.equal(sec.until,"2026-12-14T03:51:04.000Z")
  const iso=usageFromCustomer({active_subscriptions:[{status:"active",amount:0,current_period_end:"2026-12-14T03:51:04.212Z"}],active_meters:meters})
  assert.equal(iso.until,"2026-12-14T03:51:04.212Z")
  const none=usageFromCustomer({active_subscriptions:[{status:"active",amount:0}],active_meters:meters})
  assert.equal(none.until,undefined)
  assert.equal(none.windows[0].resetsAt,undefined)
})

// ── 第十一轮：usage 第三参 signal ──────────────────────────────────────

test("宿主已取消时 usage 不再打上游", async () => {
  let calls=0
  const plugin=await AgentOneProviderPlugin({},{fetch:async()=>{calls+=1;return new Response("{}",{status:200})}})
  const controller=new AbortController()
  controller.abort(new Error("host gave up"))
  const out=await plugin.auth.usage(async()=>({access:"t".repeat(32)}),{}, {signal:controller.signal})
  assert.equal(calls,0)
  assert.deepEqual(out.windows,[])
  assert.equal(out.signIn,"kept")
})

test("usage 把取消信号传到额度请求", async () => {
  const seen=[]
  const plugin=await AgentOneProviderPlugin({},{fetch:async(url,init)=>{seen.push(init?.signal);return new Response(JSON.stringify({active_meters:[{credited_units:100,consumed_units:1}]}),{status:200,headers:{"content-type":"application/json"}})}})
  const controller=new AbortController()
  const out=await plugin.auth.usage(async()=>({access:"u".repeat(32)}),{}, {signal:controller.signal})
  assert.equal(seen.length,1)
  assert.ok(seen[0] && typeof seen[0].aborted==="boolean")
  assert.equal(out.windows.length,1)
})

test("被取消的额度读取不写失败缓存", async () => {
  const controller=new AbortController()
  let calls=0
  const readUsage=createUsageReader({signal:controller.signal,fetchImpl:async()=>{
    calls+=1
    if (calls===1) { controller.abort(new Error("host gave up")); throw new Error("aborted") }
    return new Response(JSON.stringify({active_meters:[{credited_units:100,consumed_units:8.5}]}),{status:200,headers:{"content-type":"application/json"}})
  }})
  const first=await readUsage("v".repeat(32),{signal:controller.signal})
  assert.equal(first.error,undefined)
  const second=await readUsage("v".repeat(32),{signal:new AbortController().signal})
  assert.equal(calls,2)
  assert.equal(second.error,undefined)
  assert.equal(second.windows.length,1)
})

// ── 第十二轮：空壳 message 不是回答 ────────────────────────────────────

test("choices 非空但 message 是空壳时折 502（非流式）", async () => {
  for (const message of [{role:"assistant",content:""},{role:"assistant",content:null},{role:"assistant"}]) {
    const payload={id:"x",choices:[{index:0,message,finish_reason:"stop"}]}
    const res=await normalizeResponse(json(payload),{stream:false})
    assert.equal(res.status,502,JSON.stringify(message))
    assert.equal((await res.json()).error.code,CODES.UPSTREAM)
  }
})

test("choices 非空但 message 是空壳时折 502（流式）", async () => {
  const payload={id:"x",choices:[{index:0,message:{role:"assistant",content:""},finish_reason:"stop"}]}
  const res=await normalizeResponse(json(payload),{stream:true})
  assert.equal(res.status,502)
})

test("只有推理或只有工具调用仍然算回答", async () => {
  const reasoning={id:"x",choices:[{index:0,message:{role:"assistant",reasoning_content:"想一下"},finish_reason:"stop"}]}
  const res=await normalizeResponse(json(reasoning),{stream:false})
  assert.equal(res.status,200)
  assert.equal((await res.json()).choices[0].message.reasoning_content,"想一下")
  const tool={id:"x",choices:[{index:0,message:{role:"assistant",tool_calls:[{id:"c1",type:"function",function:{name:"f",arguments:"{}"}}]},finish_reason:"tool_calls"}]}
  const res2=await normalizeResponse(json(tool),{stream:true})
  assert.equal(res2.status,200)
})

test("SSE 折回空正文也折 502", async () => {
  const body='data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  const res=await normalizeResponse(new Response(body,{status:200,headers:{"content-type":"text/event-stream"}}),{stream:false})
  assert.equal(res.status,502)
  const ok='data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  const res2=await normalizeResponse(new Response(ok,{status:200,headers:{"content-type":"text/event-stream"}}),{stream:false})
  assert.equal(res2.status,200)
})

test("out-of-range quota timestamps preserve valid quota", async () => {
  for (const end of [1e20, "99999999999999999999", Number.MAX_VALUE]) {
    const state = { active_subscriptions: [{ status: "active", current_period_end: end }], active_meters: [{ consumed_units: 5, credited_units: 100 }] }
    const value = usageFromCustomer(state)
    assert.equal(value.windows[0].used, 5)
    assert.equal(value.until, undefined)
    assert.equal(value.windows[0].resetsAt, undefined)
    const reader = createUsageReader({ fetchImpl: async () => json(state) })
    const result = await reader("token")
    assert.equal(result.error, undefined)
    assert.equal(result.windows[0].used, 5)
  }
})

// ── 第十五轮：模型错误口径 / 超时取消 / [DONE] 截断 / modelFixup ──────────

test("模型错误在 JSON 与 SSE 两条路径折同一个 404", async () => {
  const err = { error: { message: "model not found: gpt-4o", type: "invalid_request_error" } }
  const j = await normalizeResponse(json(err), { stream: false })
  const s = await normalizeResponse(sse('data: {"error":{"message":"model not found: gpt-4o"}}\n\ndata: [DONE]\n\n'), { stream: false })
  assert.equal(j.status, 404)
  assert.equal(s.status, 404)
  assert.equal((await j.json()).error.code, "model_not_found")
  assert.equal((await s.json()).error.code, "model_not_found")
})

test("读体超时后真正取消上游流并解锁 body", async () => {
  let cancelled = 0
  const stream = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n')) },
    cancel() { cancelled++ },
  })
  const res = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await normalizeResponse(res, { stream: false, idleTimeoutMs: 200 })
  assert.equal(out.status, 504)
  assert.equal(cancelled, 1)
  assert.equal(res.body.locked, false)
})

test("[DONE] 之后的畸形注入帧不再累积正文", () => {
  const folded = sseTextToCompletion('data: {"choices":[{"index":0,"delta":{"content":"前面"},"finish_reason":null}]}\n\ndata: [DONE]\n\ndata: {"choices":[{"index":0,"delta":{"content":"后面注入"},"finish_reason":"stop"}]}\n\n')
  assert.equal(folded.choices[0].message.content, "前面")
})

test("modelFixup=false 时合成 SSE 保留上游 model，true 时改写为 agent-one-auto", async () => {
  const payload = { id: "x", model: "upstream-other-model", choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }] }
  const modelOf = (text) => (text.match(/"model":"([^"]+)"/) ?? [])[1]
  const keep = await (await normalizeResponse(json(payload), { stream: true, modelFixup: false })).text()
  const fix = await (await normalizeResponse(json(payload), { stream: true, modelFixup: true })).text()
  assert.equal(modelOf(keep), "upstream-other-model")
  assert.equal(modelOf(fix), "agent-one-auto")
})

// ── 第十三轮：上游 "stop"+tool_calls 必须纠正为 "tool_calls" ────────────

test("contentToSse：上游显式 stop 但带 tool_calls 时纠正为 tool_calls", () => {
  const payload={id:"x",choices:[{index:0,message:{role:"assistant",tool_calls:[{id:"c1",type:"function",function:{name:"get_weather",arguments:"{}"}}]},finish_reason:"stop"}]}
  const frames=contentToSse(payload)
  const last=frames[frames.length-1]
  assert.equal(last.choices[0].finish_reason,"tool_calls")
  assert.ok(last.choices[0].delta.tool_calls)
})

test("contentToSse：纯文本 stop 不被误改；上游 length 等其他值原样保留", () => {
  const text={id:"x",choices:[{index:0,message:{role:"assistant",content:"hi"},finish_reason:"stop"}]}
  assert.equal(contentToSse(text)[0].choices[0].finish_reason,"stop")
  const length={id:"x",choices:[{index:0,message:{role:"assistant",content:"部分"},finish_reason:"length"}]}
  assert.equal(contentToSse(length)[0].choices[0].finish_reason,"length")
})

test("sseTextToCompletion：stop+tool_calls 折回也纠正为 tool_calls", () => {
  const sse='data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"f","arguments":"{}"}}]},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  const out=sseTextToCompletion(sse)
  assert.equal(out.choices[0].finish_reason,"tool_calls")
  assert.equal(out.choices[0].message.tool_calls.length,1)
  const textOnly='data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  assert.equal(sseTextToCompletion(textOnly).choices[0].finish_reason,"stop")
})

// ── 第十六轮：控制面读体超时取消 / 流式空回答补错误帧 ────────────────────

test("控制面响应体超时会真正取消上游流并解锁", async () => {
  let cancelled = 0
  const stream = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('{"user":')) },
    cancel() { cancelled++ },
  })
  const res = new Response(stream, { status: 200, headers: { "content-type": "application/json" } })
  await assert.rejects(
    () => request("https://x.test/api", { fetchImpl: async () => res, timeout: 120, retryNetwork: false }),
    (e) => e.code === CODES.TIMEOUT
  )
  assert.equal(cancelled, 1)
  assert.equal(res.body.locked, false)
})

test("控制面 5xx 重试与读失败口径不回归", async () => {
  let calls = 0
  const out = await request("https://x.test/api", {
    fetchImpl: async () => (++calls === 1
      ? new Response("boom", { status: 503 })
      : new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } })),
    retryNetwork: true,
  })
  assert.equal(out.status, 200)
  assert.equal(calls, 2)
  const broken = new Response(new ReadableStream({ start(c) { c.error(new Error("boom")) } }), { status: 200 })
  await assert.rejects(
    () => request("https://x.test/api", { fetchImpl: async () => broken, retryNetwork: false }),
    (e) => e.code === CODES.NETWORK
  )
})

test("流式空回答不再静默成功：错误帧排在 [DONE] 之前", async () => {
  const out = await normalizeResponse(sse("data: [DONE]\n\n"), { stream: true, idleTimeoutMs: 2000 })
  assert.equal(out.status, 200)
  const text = await out.text()
  const errAt = text.indexOf('"code":"upstream_error"')
  const doneAt = text.indexOf("[DONE]")
  assert.ok(errAt >= 0, `缺错误帧：${text}`)
  assert.ok(doneAt > errAt, `错误帧必须排在 [DONE] 之前：${text}`)
})

test("只有心跳没有正文的流也补错误帧", async () => {
  const out = await normalizeResponse(sse(": ping\n\ndata: [DONE]\n\n"), { stream: true, idleTimeoutMs: 2000 })
  const text = await out.text()
  assert.match(text, /upstream_error/)
  assert.match(text, /\[DONE\]/)
})

test("正常回答流只补一个 [DONE]，且杀掉结束标记后的注入帧", async () => {
  const out = await normalizeResponse(
    sse('data: {"id":"x","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\ndata: {"choices":[{"index":0,"delta":{"content":"INJECT"},"finish_reason":"stop"}]}\n\n'),
    { stream: true, idleTimeoutMs: 2000 }
  )
  const text = await out.text()
  assert.match(text, /"content":"ok"/)
  assert.doesNotMatch(text, /INJECT/)
  assert.doesNotMatch(text, /upstream_error/)
  assert.equal((text.match(/\[DONE\]/g) ?? []).length, 1)
})

test("流内错误帧原样透传且不再重复补错误", async () => {
  const out = await normalizeResponse(
    sse('data: {"error":{"message":"model not found: gpt-4o"}}\n\ndata: [DONE]\n\n'),
    { stream: true, idleTimeoutMs: 2000 }
  )
  const text = await out.text()
  assert.match(text, /model not found/)
  assert.equal((text.match(/upstream_error/g) ?? []).length, 0)
  assert.equal((text.match(/\[DONE\]/g) ?? []).length, 1)
})

// ── 第十六轮补：AgentOne 的推理字段是 reasoning_details，不是 reasoning_content ──

const REASONING_ONLY_JSON = {
  id: "x",
  model: "agent-one-auto",
  choices: [{ index: 0, message: { role: "assistant", content: "", reasoning_details: [{ type: "reasoning.encrypted", data: "AAA" }] }, finish_reason: "length" }],
}
const REASONING_ONLY_SSE =
  'data: {"choices":[{"index":0,"delta":{"reasoning_details":[{"type":"reasoning.encrypted","data":"AAA"}]},"finish_reason":null}]}\n\n' +
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n'

test("只有 reasoning_details 的响应不算空壳（max_tokens 用完的合法截断）", async () => {
  const res = await normalizeResponse(json(REASONING_ONLY_JSON), { stream: false })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.choices[0].finish_reason, "length")
})

test("SSE 折非流式时 reasoning_details 被保留而不是判空", async () => {
  const res = await normalizeResponse(sse(REASONING_ONLY_SSE), { stream: false })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.choices[0].message.reasoning_details.length, 1)
  assert.equal(body.choices[0].finish_reason, "length")
})

test("流式只有 reasoning_details 时不补错误帧", async () => {
  const out = await normalizeResponse(sse(REASONING_ONLY_SSE), { stream: true, idleTimeoutMs: 2000 })
  const text = await out.text()
  assert.doesNotMatch(text, /upstream_error/)
  assert.match(text, /reasoning_details/)
})

test("合成 SSE 保留 reasoning_details（伪流式路径不丢推理块）", () => {
  const frames = contentToSse(REASONING_ONLY_JSON)
  assert.ok(frames.some((f) => Array.isArray(f.choices[0]?.delta?.reasoning_details)))
})

// ── 第十七轮：流式透传工具调用纠正 / PowerShell 非零退出回退 ──────────────

test("流式透传的 stop+tool_calls 也纠正为 tool_calls", async () => {
  const frame = {
    id: "x",
    model: "agent-one-auto",
    choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }, finish_reason: "stop" }],
  }
  const text = `data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`
  const out = await normalizeResponse(sse(text), { stream: true, idleTimeoutMs: 2000 })
  const body = (await out.text()).split("\n\n")[0]
  const first = JSON.parse(body.slice(5))
  assert.equal(first.choices[0].finish_reason, "tool_calls")
  assert.equal(first.choices[0].delta.tool_calls.length, 1)
  // 与另外两条路径口径一致
  assert.equal(sseTextToCompletion(text).choices[0].finish_reason, "tool_calls")
})

test("流式透传不改纯文本 stop，也不重复纠正已经是 tool_calls 的帧", async () => {
  const textOnly = 'data: {"id":"x","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  const t = await (await normalizeResponse(sse(textOnly), { stream: true, idleTimeoutMs: 2000 })).text()
  assert.equal(JSON.parse(t.split("\n\n")[0].slice(5)).choices[0].finish_reason, "stop")
  const tools = 'data: {"id":"x","choices":[{"index":0,"delta":{"tool_calls":[{"index":0}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
  const u = await (await normalizeResponse(sse(tools), { stream: true, idleTimeoutMs: 2000 })).text()
  assert.equal(JSON.parse(u.split("\n\n")[0].slice(5)).choices[0].finish_reason, "tool_calls")
})

test("powershell 存在但退出码非 0 时回退 pwsh", async () => {
  const calls = []
  const blob = Buffer.from("A".repeat(32), "utf16le").toString("base64")
  const run = async (file) => {
    calls.push(file)
    if (file === "powershell") return { code: 1, stdout: "", stderr: "Add-Type : cannot compile" }
    if (file === "pwsh") return { code: 0, stdout: `AGENT_ONE_API_KEY.dev.agent-one|${blob}`, stderr: "" }
    return { code: -1, stdout: "", stderr: "", missing: true }
  }
  resetLocalCache()
  const out = await importLocalToken({ platform: "win32", run, env: {}, home: "C:/none", windowsCache: false })
  assert.deepEqual(calls, ["powershell", "pwsh"])
  assert.equal(out.token, "A".repeat(32))
})

test("powershell 跑成功时只 spawn 一次，不浪费 pwsh", async () => {
  const calls = []
  const blob = Buffer.from("A".repeat(32), "utf16le").toString("base64")
  const run = async (file) => {
    calls.push(file)
    if (file === "powershell") return { code: 0, stdout: `AGENT_ONE_API_KEY.dev.agent-one|${blob}`, stderr: "" }
    return { code: -1, stdout: "", stderr: "", missing: true }
  }
  resetLocalCache()
  const out = await importLocalToken({ platform: "win32", run, env: {}, home: "C:/none", windowsCache: false })
  assert.deepEqual(calls, ["powershell"])
  assert.equal(out.token, "A".repeat(32))
})

// ── 第十八轮：SSE 多行 data 事件 / 末尾无换行 [DONE] ──────────────────────

const MULTILINE_SSE =
  'data: {"id":"x","choices":[{"index":0,"delta":\n' +
  'data: {"content":"ok"},"finish_reason":"stop"}]}\n\n' +
  'data: [DONE]\n\n'

test("多行 data: 事件折非流式不再 502", async () => {
  const res = await normalizeResponse(sse(MULTILINE_SSE), { stream: false })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.choices[0].message.content, "ok")
})

test("多行 data: 事件流式不再误补 upstream_error", async () => {
  const text = await (await normalizeResponse(sse(MULTILINE_SSE), { stream: true, idleTimeoutMs: 2000 })).text()
  assert.doesNotMatch(text, /upstream_error/)
  assert.equal((text.match(/\[DONE\]/g) ?? []).length, 1)
})

test("末尾 [DONE] 没有换行时只补一个、不拼出畸形帧", async () => {
  const raw = 'data: {"id":"x","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]'
  const rs = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(raw)); c.close() },
  })
  const text = await (await normalizeResponse(new Response(rs, { status: 200, headers: { "content-type": "text/event-stream" } }), { stream: true, idleTimeoutMs: 2000 })).text()
  assert.equal((text.match(/\[DONE\]/g) ?? []).length, 1)
  assert.doesNotMatch(text, /\[DONE\]data:/)
})

test("多行 data: 错误事件仍能折成真实错误码", async () => {
  const text =
    'data: {"error":{"message":"model not found: gpt-4o",\n' +
    'data: "type":"invalid_request_error"}}\n\n' +
    'data: [DONE]\n\n'
  const res = await normalizeResponse(sse(text), { stream: false })
  assert.equal(res.status, 404)
  const body = await res.json()
  assert.equal(body.error.code, "model_not_found")
})

// ── 第十九轮：畸形 choices 假 200 / 残缺 tool_call 槽位冒充回答 ──────────

test("200 JSON 畸形 choices 不再 passthrough 成假成功", async () => {
  for (const text of ['{"choices":5}', '{"choices":"x"}', '{"object":"chat.completion"}']) {
    const res = await normalizeResponse(new Response(text, { status: 200, headers: { "content-type": "application/json" } }), { stream: false })
    assert.equal(res.status, 502, text)
    const body = await res.json()
    assert.equal(body.error.code, "upstream_error")
  }
})

test("非聊天 JSON（/models 列表）不受畸形 choices 检查影响", async () => {
  const res = await normalizeResponse(json('{"object":"list","data":[{"id":"agent-one-auto"}]}'), { stream: false })
  assert.equal(res.status, 200)
})

test("id/函数名全空的 tool_call 槽位不算回答，折 502", async () => {
  const text =
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[null,{"function":5}]},"finish_reason":"stop"}]}\n\n' +
    'data: [DONE]\n\n'
  const res = await normalizeResponse(sse(text), { stream: false })
  assert.equal(res.status, 502)
})

test("合法 tool_call（有 id+name）折叠仍 200 且 finish=tool_calls", async () => {
  const text =
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{}"}}]},"finish_reason":"stop"}]}\n\n' +
    'data: [DONE]\n\n'
  const res = await normalizeResponse(sse(text), { stream: false })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.choices[0].message.tool_calls[0].function.name, "get_weather")
  assert.equal(body.choices[0].finish_reason, "tool_calls")
})

// ── 第二十轮：主动刷新不吃缓存 / 超大 timeout 溢出 ──────────────────────

test("force（asked/printOnly）绕过额度缓存，普通读取仍吃缓存", async () => {
  let calls = 0
  let balance = 10
  const fetchImpl = async () => {
    calls++
    return json({ name: "n", active_subscriptions: [], active_meters: [{ consumed_units: 100 - balance, credited_units: 100, balance }] })
  }
  const read = createUsageReader({ fetchImpl, now: () => 1_000_000 })
  const token = "T".repeat(32)
  const r1 = await read(token)
  balance = 5
  const cached = await read(token)
  assert.equal(cached.windows[0].display, r1.windows[0].display)
  assert.equal(calls, 1)
  const forced = await read(token, { force: true })
  assert.equal(forced.windows[0].display, "95 / 100 credits")
  assert.equal(calls, 2)
})

test("usage 钩子把 asked/printOnly 传成 force", async () => {
  let calls = 0
  const plugin = await AgentOneProviderPlugin({}, {
    fetch: async (url) => {
      if (String(url).includes("customer/state")) {
        calls++
        return json({ name: "n", active_subscriptions: [], active_meters: [{ consumed_units: calls, credited_units: 100, balance: 100 - calls }] })
      }
      return json({})
    },
    now: () => 1_000_000,
  })
  const getAuth = async () => ({ access: "T".repeat(32) })
  await plugin.auth.usage(getAuth, "agentone", {})
  await plugin.auth.usage(getAuth, "agentone", { asked: true })
  await plugin.auth.usage(getAuth, "agentone", { printOnly: true })
  assert.equal(calls, 3)
})

test("超大 timeout 不再溢出成 1ms 自杀", async () => {
  assert.equal(finiteTimeout(1e10, 20_000), 2_147_483_647)
  assert.equal(finiteTimeout(NaN, 1e10), 2_147_483_647)
  assert.equal(finiteTimeout(500, 20_000), 1_000)
  const res = await request("https://example.invalid/x", {
    timeout: 1e10,
    fetchImpl: async () => new Promise((r) => setTimeout(() => r(new Response("{}", { status: 200 })), 50)),
  })
  assert.equal(res.status, 200)
})

// ── 第二十一轮：伪流式残缺槽位过滤 / 顶层数组请求体不被篡改 ─────────────

test("contentToSse 过滤残缺 tool_call 槽位（与折叠路径同口径）", () => {
  const payload = { id: "x", choices: [{ message: { role: "assistant", content: null, tool_calls: [
    { id: "c1", type: "function", function: { name: "f1", arguments: "{}" } },
    null,
    { function: 5 },
    { id: "", type: "function", function: { name: "", arguments: "" } },
  ] }, finish_reason: "tool_calls" }] }
  const calls = contentToSse(payload)[0].choices[0].delta.tool_calls
  assert.deepEqual(calls, [{ id: "c1", type: "function", function: { name: "f1", arguments: "{}" }, index: 0 }])
})

test("prepareChatBody 顶层数组请求体原样透传，不被展开成对象", () => {
  const prepared = prepareChatBody("[1,2,3]")
  assert.equal(prepared.ok, true)
  assert.equal(prepared.body, "[1,2,3]")
  assert.equal(prepared.stream, false)
})

test("parseJson 顶层数组返回 null（响应侧走 passthrough 行为不变）", async () => {
  const res = await normalizeResponse(
    new Response(JSON.stringify([{ id: "m1" }]), { status: 200, headers: { "content-type": "application/json" } }),
    { stream: false }
  )
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), [{ id: "m1" }])
})

// ── 第二十二轮：穷尽自检（残缺槽假成功 / finish 逐 choice / 空串 finish / SSE 配错头 / 健壮性）──

test("frameHasAnswer 不把残缺 tool 槽当回答", () => {
  assert.equal(frameHasAnswer({ choices: [{ delta: { tool_calls: [null, {}, { function: 5 }] } }] }), false)
  assert.equal(frameHasAnswer({ choices: [{ delta: { tool_calls: [{ id: "c1", function: { name: "f" } }] } }] }), true)
})

test("纯残缺槽流式补错误帧，不假成功", async () => {
  const text = 'data: {"choices":[{"delta":{"tool_calls":[null,{},{"function":5}]}}]}\n\ndata: [DONE]\n\n'
  const wrapped = sseStreamWithModelFixup(new Response(text).body, { idleTimeoutMs: 2000 })
  const out = await new Response(wrapped).text()
  assert.ok(out.includes('"error"'), out)
  assert.ok(out.trimEnd().endsWith("data: [DONE]"), out)
})

test("fixToolCallFinishLine 逐 choice 纠正：工具 choice 改、纯文本 choice 不改、残缺槽不触发", () => {
  const multi = 'data: {"choices":[{"delta":{"tool_calls":[{"id":"c1","function":{"name":"f"}}]},"finish_reason":"stop"},{"delta":{"content":"x"},"finish_reason":"stop"}]}'
  const fixed = JSON.parse(fixToolCallFinishLine(multi).slice(5).trim())
  assert.equal(fixed.choices[0].finish_reason, "tool_calls")
  assert.equal(fixed.choices[1].finish_reason, "stop")
  const garbage = 'data: {"choices":[{"delta":{"tool_calls":[null]},"finish_reason":"stop"}]}'
  assert.equal(fixToolCallFinishLine(garbage), garbage)
})

test("contentToSse 空串 finish_reason 落到默认值", () => {
  const frames = contentToSse({ id: "x", choices: [{ message: { content: "hi" }, finish_reason: "" }] })
  assert.equal(frames[0].choices[0].finish_reason, "stop")
})

test("SSE 正文配错 content-type 也按事件流处理（不 passthrough 假成功）", async () => {
  const doneOnly = "data: [DONE]\n\n"
  for (const type of ["application/json", "text/plain"]) {
    const nonStream = await normalizeResponse(new Response(doneOnly, { status: 200, headers: { "content-type": type } }), { stream: false, idleTimeoutMs: 300 })
    assert.equal(nonStream.status, 502, type)
    const streamRes = await normalizeResponse(new Response(doneOnly, { status: 200, headers: { "content-type": type } }), { stream: true, idleTimeoutMs: 300 })
    const out = await streamRes.text()
    assert.ok(out.includes('"error"'), `${type}: ${out}`)
  }
  // 配错头的正常 SSE 回答仍能折出/透传
  const answer = 'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  const ok = await normalizeResponse(new Response(answer, { status: 200, headers: { "content-type": "application/json" } }), { stream: false, idleTimeoutMs: 300 })
  assert.equal(ok.status, 200)
  assert.equal((await ok.json()).choices[0].message.content, "hi")
})

test("健壮性：null/Symbol/非数组入参不抛异常", () => {
  assert.doesNotThrow(() => rewriteModelLine(null))
  assert.doesNotThrow(() => rewriteModelLine(Symbol("s")))
  assert.doesNotThrow(() => accountOf(null))
  assert.deepEqual(accountOf(null), { accountId: "", uid: "" })
  assert.doesNotThrow(() => retryAfterHeaders(Symbol("s")))
  assert.doesNotThrow(() => finiteTimeout(Symbol("s"), 20000))
  assert.equal(finiteTimeout(NaN, NaN), 1000)
  assert.doesNotThrow(() => targetsOf(null))
  assert.ok(targetsOf(null).length > 0)
  assert.doesNotThrow(() => retryAfterSeconds("5", null))
})
