// tests/audit-round10.test.mjs —— 0.1.24：model 字段只改根对象那一处
//
// BUG：`rewriteModelLine` 用 `/"model"\s*:\s*"[^"]*"/g` 全行替换，行里**每一处**
// `"model"` 都被改成 MODEL_ID：
//   - tool_calls 的 arguments（模型路由/模型比较工具的参数就是 `{"model":"..."}`）
//   - delta.content 里的代码或 JSON 片段（用户看得见，改了就是错答案）
//   - 回显的请求体
// 现在按「字符串/转义/括号深度」扫描，只定位根对象（深度 1）的 model 值区间。
import assert from "node:assert/strict"
import { test } from "node:test"

import { MODEL_ID } from "../src/constants.mjs"
import { modelFieldSpan, rewriteModelLine } from "../src/sse.mjs"

const dataOf = (line) => JSON.parse(line.slice(line.indexOf("data:") + 5).trim())

test("R10-1 根对象的 model 被改写，其余字段一字不动", () => {
  const line = 'data: {"id":"x","object":"chat.completion.chunk","model":"upstream-model","choices":[]}'
  const out = rewriteModelLine(line)
  assert.equal(out, `data: {"id":"x","object":"chat.completion.chunk","model":"${MODEL_ID}","choices":[]}`)
})

test("R10-2 tool_calls 参数里的 model 不许改（宿主会执行错的模型 id）", () => {
  const line = 'data: {"model":"up","choices":[{"delta":{"tool_calls":[{"id":"c1","function":{"name":"route","arguments":"{\\"model\\":\\"gpt-4o-mini\\"}"}}]}}]}'
  const out = rewriteModelLine(line)
  const frame = dataOf(out)
  assert.equal(frame.model, MODEL_ID)
  assert.equal(frame.choices[0].delta.tool_calls[0].function.arguments, '{"model":"gpt-4o-mini"}')
})

test("R10-3 正文（delta.content）里的 JSON 片段不许改", () => {
  const line = 'data: {"choices":[{"delta":{"content":"{\\"model\\": \\"inner\\"}"}}],"model":"up"}'
  const frame = dataOf(rewriteModelLine(line))
  assert.equal(frame.model, MODEL_ID)
  assert.equal(frame.choices[0].delta.content, '{"model": "inner"}')
})

test("R10-4 嵌套对象与相似键名（model_extra.model）不动", () => {
  const line = 'data: {"model":"up","model_extra":{"model":"nested"},"meta":{"model":"deep"}}'
  const frame = dataOf(rewriteModelLine(line))
  assert.equal(frame.model, MODEL_ID)
  assert.equal(frame.model_extra.model, "nested")
  assert.equal(frame.meta.model, "deep")
})

test("R10-5 没有 model 字段、非字符串 model、非字符串行都原样返回", () => {
  assert.equal(rewriteModelLine('data: {"choices":[]}'), 'data: {"choices":[]}')
  assert.equal(rewriteModelLine('data: {"model":5}'), 'data: {"model":5}')
  assert.equal(rewriteModelLine(""), "")
  assert.equal(rewriteModelLine(null), null)
  assert.equal(rewriteModelLine(undefined), undefined)
})

test("R10-6 值里的转义引号不会让扫描错位（不会被截断成半条 JSON）", () => {
  const line = 'data: {"model":"up","note":"say \\"hi\\"","choices":[]}'
  const frame = dataOf(rewriteModelLine(line))
  assert.equal(frame.model, MODEL_ID)
  assert.equal(frame.note, 'say "hi"')
})

test("R10-7 已经正确时不产生改动（幂等，避免每帧都重写）", () => {
  const line = `data: {"model":"${MODEL_ID}","choices":[]}`
  assert.equal(rewriteModelLine(line), line)
})

test("R10-8 缩进写法（\"model\" : \"x\"）同样能定位", () => {
  const line = 'data: {"model" : "up" , "choices":[]}'
  const frame = dataOf(rewriteModelLine(line))
  assert.equal(frame.model, MODEL_ID)
})

test("R10-9 modelFieldSpan 只在深度 1 命中；字符串内的同名键不算", () => {
  assert.equal(modelFieldSpan('{"a":{"model":"x"}}'), null)
  assert.equal(modelFieldSpan('{"s":"{\\"model\\":\\"x\\"}"}'), null)
  assert.deepEqual(modelFieldSpan('{"model":"x"}'), [9, 12])
})

test("R10-10 残行（缺开括号 / 尾巴多余）原样透传，不做半截改写", () => {
  const broken = 'id":"1","model":"meta/muse-ember-1.1","choices":[]}'
  assert.equal(rewriteModelLine(broken), broken)
  assert.equal(modelFieldSpan(broken), null)
})