import { MODEL_ID, SSE_IDLE_TIMEOUT_MS } from "./constants.mjs"

// 0.1.24: 原先 `/"model"\s*:\s*"[^"]*"/g` 会把**行内每一处** model 都改掉。
// 行里合法出现 `"model"` 的地方不止顶层字段：
//   - tool_calls 的 arguments（模型路由工具、模型比较工具的参数就长这样）
//   - delta.content 里的代码/JSON 片段（用户可见，改了就成错答案）
//   - echo 回去的请求体
// 实测后果是工具调用参数被悄悄改写（宿主执行错的模型 id）、代码块里出现假 model。
// 现在只改「根对象这一层」的 model 值：按字符串/转义/括号深度扫描定位字段值区间，
// 其余位置原样保留（仍然不整帧重序列化，浮点与键序都不动）。
const MODEL_KEY = '"model"'

/** 找根对象（深度 1）里 model 的值区间 [start, end)；找不到返回 null。 */
export function modelFieldSpan(line) {
  const text = String(line ?? "")
  if (!text.includes(MODEL_KEY)) return null
  let depth = 0
  let inString = false
  let escaped = false
  let rootStart = -1
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      // 深度 1 且紧跟在键位置上的 "model"
      if (depth === 1 && rootStart < 0 && text.startsWith(MODEL_KEY, i)) {
        let j = i + MODEL_KEY.length
        while (j < text.length && /\s/.test(text[j])) j += 1
        if (text[j] === ":") {
          j += 1
          while (j < text.length && /\s/.test(text[j])) j += 1
          if (text[j] === '"') {
            const valueStart = j
            j += 1
            let esc = false
            while (j < text.length) {
              const c = text[j]
              if (esc) { esc = false; j += 1; continue }
              if (c === "\\") { esc = true; j += 1; continue }
              if (c === '"') { return [valueStart, j + 1]; }
              j += 1
            }
            return null
          }
        }
      }
      inString = true
      continue
    }
    if (ch === "{" || ch === "[") depth += 1
    else if (ch === "}" || ch === "]") depth -= 1
  }
  return null
}

export function rewriteModelLine(line) {
  if (typeof line !== "string" || !line.includes(MODEL_KEY)) return line
  const span = modelFieldSpan(line)
  if (!span) return line
  const [start, end] = span
  const quoted = `"${MODEL_ID}"`
  if (line.slice(start, end) === quoted) return line
  return `${line.slice(0, start)}${quoted}${line.slice(end)}`
}

/** 注释帧（`: keepalive`）与空行不算正文，不能用来重置看门狗。 */
export function isPayloadLine(line) {
  const text = String(line ?? "").trim()
  if (!text || text.startsWith(":")) return false
  return text.startsWith("data:")
}

/** 一帧是否携带「回答」：正文、推理、工具调用任一非空才算。usage/空 choices 不算。 */
export function frameHasAnswer(frame) {
  const choice = Array.isArray(frame?.choices) ? frame.choices[0] : null
  if (!choice || typeof choice !== "object") return false
  const delta = choice.delta ?? choice.message ?? null
  if (!delta || typeof delta !== "object") return false
  if (typeof delta.content === "string" && delta.content.trim()) return true
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content.trim()) return true
  // AgentOne 实际用的是 reasoning_details（数组），不是 OpenAI 的 reasoning_content。
  if (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0) return true
  // 残缺槽位（null / {} / {function:5} / id 和 name 全空）不算回答：与折叠路径
  // usableTools、合成路径 usableCalls 同口径，否则纯垃圾槽的流会被当成功（无错误帧）。
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.some((c) => c && typeof c === "object" && (c.id || c.function?.name))) return true
  return false
}

/**
 * 流式透传时也要纠正 `finish_reason:"stop"` + tool_calls：
 * 第十三轮已在合成/折叠两条路径修过，透传漏了，实测同一帧透传仍是 stop、
 * 折叠却是 tool_calls —— 宿主会把带工具调用的回复当成纯文本，丢掉整个 tool_calls。
 * 只做定点字符串替换，保留上游帧其余字段原样，不整帧重序列化。
 */
export function fixToolCallFinishLine(line) {
  const text = String(line ?? "").trim()
  if (!text.startsWith("data:")) return line
  const body = text.slice(5).trim()
  if (!body || body === "[DONE]") return line
  let frame
  try {
    frame = JSON.parse(body)
  } catch {
    return line
  }
  if (!frame || typeof frame !== "object" || !Array.isArray(frame.choices)) return line
  // 逐 choice 纠正：只有「带可用 tool_call 且 finish=stop」的 choice 才改。
  // 之前整行 replace 第一个 "stop"：多 choice 时会错修纯文本 choice、漏修工具 choice；
  // 残缺槽（[null]/[{}]）也不该触发。可用判据与折叠/合成路径同口径。
  let changed = false
  for (const choice of frame.choices) {
    const calls = choice?.delta?.tool_calls ?? choice?.message?.tool_calls
    const usable = Array.isArray(calls) && calls.some((c) => c && typeof c === "object" && (c.id || c.function?.name))
    if (usable && choice.finish_reason === "stop") {
      choice.finish_reason = "tool_calls"
      changed = true
    }
  }
  if (!changed) return line
  // 保留 data: 前缀与原帧全部字段，只重序列化被纠正的帧。
  const prefix = text.slice(0, text.indexOf("data:") + 5)
  return `${prefix} ${JSON.stringify(frame)}`
}

export function sseStreamWithModelFixup(upstream, { model = MODEL_ID, idleTimeoutMs = SSE_IDLE_TIMEOUT_MS, onIdle, rewrite = true } = {}) {
  if (!upstream || typeof upstream.getReader !== "function") return upstream
  const fixLine = (line) => (rewrite ? rewriteModelLine(line) : line)

  const reader = upstream.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let pending = ""
  let idleTimer = null
  let closed = false
  // 流式也必须守住「没有回答不算成功」：上游 200 只回一个 [DONE] 时，
  // 静默 200 空流会让宿主显示「无回答」还当成功、也不重试。收尾时补一个错误帧。
  let sawAnswer = false
  let sawError = false
  let sawDone = false
  // SSE 允许一个事件拆成多条 data: 行、由空行分界后 join("\n") 再解析。
  // 只有心跳/单行快路径不够：多行事件会被拆成两半各自解析失败，流式误补错误帧、
  // 非流式折回 502（实测 multilineData 两路径都错）。
  let dataParts = []

  const noteFrameObject = (frame) => {
    if (!frame || typeof frame !== "object") return
    if (frame.error) sawError = true
    else if (frameHasAnswer(frame)) sawAnswer = true
  }
  const flushDataParts = () => {
    if (!dataParts.length) return
    const joined = dataParts.join("\n")
    dataParts = []
    try {
      noteFrameObject(JSON.parse(joined))
    } catch {}
  }

  const closeReader = () => {
    try {
      reader.cancel().catch(() => {})
    } catch {}
  }

  const noteFrame = (line) => {
    const text = String(line ?? "").trim()
    // 空行是一个 SSE 事件的边界：把攒下的多行 data 拼起来结算。
    if (!text || !text.startsWith("data:")) {
      flushDataParts()
      return
    }
    const body = text.slice(5).trim()
    if (!body || body === "[DONE]") {
      flushDataParts()
      return
    }
    dataParts.push(body)
    // AgentOne 实际发的是单行完整 JSON：单行能解析就立刻结算，保留原快路径。
    if (dataParts.length === 1) {
      try {
        const frame = JSON.parse(body)
        if (frame && typeof frame === "object") {
          noteFrameObject(frame)
          dataParts = []
        }
      } catch {}
    }
  }

  const armIdle = (controller) => {
    if (!(idleTimeoutMs > 0)) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (closed) return
      closed = true
      closeReader()
      try {
        const message = onIdle?.() ?? `上游 ${Math.round(idleTimeoutMs / 1000)} 秒没有吐出任何正文（只有心跳），已中断`
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message, type: "upstream_error", code: "stream_idle" } })}\n\n`))
        controller.enqueue(encoder.encode("data: [DONE]\n\n"))
        controller.close()
      } catch {}
    }, idleTimeoutMs)
  }

  return new ReadableStream({
    start(controller) {
      armIdle(controller)

      const pump = async () => {
        for (;;) {
          let chunk
          try {
            chunk = await reader.read()
          } catch (error) {
            if (closed) return
            closed = true
            if (idleTimer) clearTimeout(idleTimer)
            controller.error(error)
            return
          }
          if (closed) return
          if (chunk.done) {
            closed = true
            if (idleTimer) clearTimeout(idleTimer)
            // 冲刷解码器里残留的多字节尾巴，否则最后一个字符可能被吞掉。
            pending += decoder.decode()
            if (pending) {
              noteFrame(pending)
              flushDataParts()
              // 末尾 data: [DONE] 没带换行时不能再原样转发：收尾统一补一个，
              // 否则会出现 "data: [DONE]data: [DONE]\n\n" 这种畸形帧（实测）。
              if (!sawDone && !/^data:\s*\[DONE\]\s*$/i.test(pending.trim())) {
                controller.enqueue(encoder.encode(fixLine(pending)))
              }
              pending = ""
            }
            // 一条回答帧都没有（只有 [DONE]/心跳/usage）：补错误帧，别让宿主把空流当成功。
            if (!sawAnswer && !sawError) {
              try {
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({ error: { message: "上游事件流没有给出任何回答（正文/工具调用/推理都为空）", type: "upstream_error", code: "upstream_error" } })}\n\n`
                  )
                )
              } catch {}
            }
            // 上游的 [DONE] 已被吞掉：统一由这里补发，保证它永远排在错误帧之后。
            try {
              controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            } catch {}
            try {
              controller.close()
            } catch {}
            return
          }
          const text = decoder.decode(chunk.value, { stream: true })
          pending += text

          let idx
          while ((idx = pending.indexOf("\n")) >= 0) {
            const line = pending.slice(0, idx)
            pending = pending.slice(idx + 1)
            // [DONE] 由我们自己在收尾时发：必须排在「无回答」错误帧之后，
            // 否则客户端读到 [DONE] 就停了，永远看不到那条错误。
            if (/^data:\s*\[DONE\]\s*$/i.test(line.trim())) {
              sawDone = true
              continue
            }
            // 结束标记之后的内容帧是畸形注入：不再转发。
            if (sawDone) continue
            // 只有真正的 data 帧才续命：否则「200 + 只有 keepalive」会永久挂住。
            if (isPayloadLine(line)) armIdle(controller)
            // 每行都过一遍：空行负责结算多行事件，注释帧由 noteFrame 自行忽略。
            noteFrame(line)
            if (!line.trim()) {
              controller.enqueue(encoder.encode("\n"))
              continue
            }
            controller.enqueue(encoder.encode(`${fixLine(fixToolCallFinishLine(line))}\n`))
          }
        }
      }

      pump().catch(() => {
        if (!closed) {
          closed = true
          if (idleTimer) clearTimeout(idleTimer)
          try {
            controller.close()
          } catch {}
        }
      })
    },
    cancel() {
      closed = true
      if (idleTimer) clearTimeout(idleTimer)
      closeReader()
    },
  })
}

export function contentToSse(payload, { id, model = MODEL_ID } = {}) {
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null
  if (!choice) return null
  const message = choice.message ?? {}
  const base = {
    id: id || payload.id || "chatcmpl-agentone",
    object: "chat.completion.chunk",
    created: payload.created ?? Math.floor(Date.now() / 1000),
    model,
  }
  const frames = []
  if (message.reasoning_content) {
    frames.push({ ...base, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: message.reasoning_content }, finish_reason: null }] })
  }
  const delta = { role: "assistant" }
  if (typeof message.content === "string" && message.content) delta.content = message.content
  // AgentOne 的推理字段是 reasoning_details（加密块数组）：不搬过去，「只有推理没有正文」
  // 的合法响应合成后就成了空 delta，会被下面的空回答检查误判。
  if (Array.isArray(message.reasoning_details) && message.reasoning_details.length) delta.reasoning_details = message.reasoning_details
  // 残缺槽位（null / {function:5} / id 和 name 全空）不能搬进流式 delta：
  // 宿主的增量累加会产出幻影 tool_call（没法调用还占槽），与折叠路径 usableTools 同口径过滤。
  const usableCalls = Array.isArray(message.tool_calls)
    ? message.tool_calls.filter((c) => c && typeof c === "object" && (c.id || c.function?.name))
    : []
  if (usableCalls.length) {
    // 流式 delta 的 tool_calls 必须带 index（OpenAI 规范必需字段）：非流式 message 里没有，
    // 直接搬过去宿主的增量累加会错位/丢调用。
    delta.tool_calls = usableCalls.map((call, i) => ({
      ...call,
      index: Number.isInteger(call?.index) ? call.index : i,
    }))
  }
  // 只有工具调用时不能报 stop：宿主会当成「已结束的纯文本回复」而丢掉 tool_calls。
  // 上游不规范时会给 "stop"+tool_calls（OpenAI 规范此场景必须是 "tool_calls"），一并纠正。
  const hasToolCalls = Boolean(delta.tool_calls)
  // 空串/ null / undefined 的 finish_reason 都要落到默认值：原样输出 "" 会让宿主当成未结束。
  const finishRaw = choice.finish_reason || (hasToolCalls ? "tool_calls" : "stop")
  const finishOut = hasToolCalls && finishRaw === "stop" ? "tool_calls" : finishRaw
  frames.push({ ...base, choices: [{ index: 0, delta, finish_reason: finishOut }] })
  if (payload.usage) frames.push({ ...base, choices: [], usage: payload.usage })
  return frames
}

function parseFrame(line) {
  const text = String(line ?? "").trim()
  if (!text.startsWith("data:")) return null
  const body = text.slice(5).trim()
  if (!body || body === "[DONE]") return null
  try {
    const value = JSON.parse(body)
    return value && typeof value === "object" ? value : null
  } catch {
    return null
  }
}

/** 把 SSE 文本折回一个 chat.completion（调用方要非流式、上游却给了事件流时用）。 */
export function sseTextToCompletion(text, { model = MODEL_ID } = {}) {
  let id = ""
  let created = 0
  let content = ""
  let reasoning = ""
  const reasoningDetails = []
  let finish = null
  let usage = null
  let error = null
  const tools = new Map()
  let lastToolIndex = 0
  let sawFrame = false

  const takeFrame = (frame) => {
    if (!frame) return
    sawFrame = true
    // 错误帧也可能带 choices: []（空数组仍是数组）：不能因此把错误丢掉。
    if (frame.error) {
      error = frame.error
      if (!Array.isArray(frame.choices) || frame.choices.length === 0) return
    }
    id ||= String(frame.id ?? "")
    created ||= Number(frame.created) || 0
    if (frame.usage && typeof frame.usage === "object") usage = frame.usage
    const choice = Array.isArray(frame.choices) ? frame.choices[0] : null
    if (!choice) return
    const delta = choice.delta ?? choice.message ?? {}
    if (typeof delta.content === "string") content += delta.content
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content
    if (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length) reasoningDetails.push(...delta.reasoning_details)
    if (choice.finish_reason) finish = choice.finish_reason
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        // 厂商省略 index 的续片必须并进上一个槽位，否则每片都新建一个残缺 tool_call。
        const index = Number.isInteger(call?.index) ? call.index : lastToolIndex
        lastToolIndex = index
        const slot = tools.get(index) ?? { id: "", type: "function", function: { name: "", arguments: "" } }
        if (call?.id) slot.id = call.id
        if (call?.type) slot.type = call.type
        if (typeof call?.function?.name === "string") slot.function.name += call.function.name
        if (typeof call?.function?.arguments === "string") slot.function.arguments += call.function.arguments
        tools.set(index, slot)
      }
    }
  }

  // SSE 规范：一个事件的多条 data: 行要用 "\n" 拼接后再解析。
  // 之前逐行 parse 会把合法的多行事件拆成两个半成品 → 折回 502。
  let dataParts = []
  const flushParts = () => {
    if (!dataParts.length) return
    const joined = dataParts.join("\n")
    dataParts = []
    try {
      const value = JSON.parse(joined)
      takeFrame(value && typeof value === "object" ? value : null)
    } catch {}
  }

  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = String(line ?? "").trim()
    // [DONE] 是流结束标记：之后若还有畸形注入帧，绝不能继续累积正文。
    if (/^data:\s*\[DONE\]\s*$/i.test(trimmed)) {
      flushParts()
      break
    }
    if (!trimmed || !trimmed.startsWith("data:")) {
      if (!trimmed) flushParts()
      continue
    }
    const body = trimmed.slice(5).trim()
    if (!body) {
      flushParts()
      continue
    }
    dataParts.push(body)
    // 单行快路径：AgentOne 实际发的就是单行完整 JSON。
    if (dataParts.length === 1) {
      try {
        const value = JSON.parse(body)
        if (value && typeof value === "object") {
          takeFrame(value)
          dataParts = []
        }
      } catch {}
    }
  }
  flushParts()

  if (!sawFrame) return null
  // 中途错误绝不能折成 200 正文：没有正常收尾（finish_reason）就一律按错误上报。
  // id 和函数名全空的槽位是残缺垃圾（上游发 [null,{function:5}] 这类畸形帧时产生），
  // 宿主没法调用它；不能拿它冒充「有回答」，否则空回答又变成假 200。
  const usableTools = [...tools.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v)
    .filter((v) => v.id || v.function.name)

  if (error && !finish) return { error }
  if (error && !content && !reasoning && reasoningDetails.length === 0 && usableTools.length === 0) return { error }

  const message = { role: "assistant", content: content || null }
  if (reasoning) message.reasoning_content = reasoning
  if (reasoningDetails.length) message.reasoning_details = reasoningDetails
  if (usableTools.length) message.tool_calls = usableTools

  // 上游不规范时 "stop"+tool_calls 会让宿主丢掉工具调用：此时强制 "tool_calls"。
  let finishOut = finish ?? (usableTools.length ? "tool_calls" : "stop")
  if (usableTools.length && finishOut === "stop") finishOut = "tool_calls"

  return {
    id: id || "chatcmpl-agentone",
    object: "chat.completion",
    created: created || Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishOut }],
    ...(usage ? { usage } : {}),
  }
}
