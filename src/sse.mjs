import { MODEL_ID } from "./constants.mjs"

const MODEL_FIELD_RE = /"model"\s*:\s*"[^"]*"/

export function rewriteModelLine(line) {
  if (!line.includes('"model"')) return line
  return line.replace(MODEL_FIELD_RE, `"model":"${MODEL_ID}"`)
}

export function sseStreamWithModelFixup(upstream, { model = MODEL_ID, idleTimeoutMs = 120_000, onIdle } = {}) {
  if (!upstream || typeof upstream.getReader !== "function") return upstream

  const reader = upstream.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let pending = ""
  let idleTimer = null
  let closed = false

  const closeReader = () => {
    try {
      reader.cancel().catch(() => {})
    } catch {}
  }

  const armIdle = (controller) => {
    if (!(idleTimeoutMs > 0)) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (closed) return
      closed = true
      closeReader()
      try {
        const message = onIdle?.() ?? `上游 ${Math.round(idleTimeoutMs / 1000)} 秒没有任何数据，已中断`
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
            if (pending) {
              controller.enqueue(encoder.encode(rewriteModelLine(pending)))
              pending = ""
            }
            try {
              controller.close()
            } catch {}
            return
          }
          const text = decoder.decode(chunk.value, { stream: true })
          if (text.trim()) armIdle(controller)
          pending += text

          let idx
          while ((idx = pending.indexOf("\n")) >= 0) {
            const line = pending.slice(0, idx)
            pending = pending.slice(idx + 1)
            if (!line.trim()) {
              controller.enqueue(encoder.encode("\n"))
              continue
            }
            controller.enqueue(encoder.encode(`${rewriteModelLine(line)}\n`))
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
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) delta.tool_calls = message.tool_calls
  frames.push({ ...base, choices: [{ index: 0, delta, finish_reason: choice.finish_reason ?? "stop" }] })
  if (payload.usage) frames.push({ ...base, choices: [], usage: payload.usage })
  return frames
}
