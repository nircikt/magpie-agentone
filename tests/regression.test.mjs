import assert from "node:assert/strict"
import test from "node:test"
import { CODES, retryAfterOf, retryAfterSeconds } from "../src/errors.mjs"
import { classifyRejection, createRelay, normalizeResponse } from "../src/relay.mjs"
import { isPayloadLine, sseTextToCompletion, sseStreamWithModelFixup } from "../src/sse.mjs"
import { normalizeSecret, tokenOf } from "../src/token.mjs"
import { renewalRecord } from "../src/session.mjs"
import { usageFromCustomer } from "../src/usage.mjs"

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

test("403 plain 透传", async () => {
  const res = await normalizeResponse(new Response(JSON.stringify({error:{message:"Forbidden"}}),{status:403,headers:{"content-type":"application/json"}}))
  assert.equal(res.status,403)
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
  const signal=new AbortController().signal
  await relay("https://www.agent-one.dev/api/openai-compat/v1/chat/completions",{method:"POST",headers:{"x-custom":"yes","content-length":"999"},body:JSON.stringify({model:"agent-one-auto",messages:[]}),signal})
  assert.equal(seen.headers.get("authorization"),"Bearer "+TOKEN)
  assert.equal(seen.headers.get("user-agent"),"probe/1")
  assert.equal(seen.headers.get("x-custom"),"yes")
  assert.equal(seen.headers.get("content-length"),null)
  assert.equal(seen.signal,signal)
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
