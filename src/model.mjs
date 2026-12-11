import {
  BASE,
  CONTEXT_WINDOW,
  MAX_OUTPUT_TOKENS,
  MODEL_ID,
  MODEL_LABEL,
  PROVIDER,
  SDK,
} from "./constants.mjs"

export const INPUT_MODALITIES = Object.freeze({
  text: true,
  image: true,
  audio: false,
  video: false,
  pdf: true,
})

export const OUTPUT_MODALITIES = Object.freeze({
  text: true,
  image: false,
  audio: false,
  video: false,
  pdf: false,
})

export function modelEntry() {
  return {
    id: MODEL_ID,
    name: MODEL_LABEL,
    api: { id: MODEL_ID, url: BASE, npm: SDK },
    status: "active",
    default: true,
    limit: { context: CONTEXT_WINDOW, output: MAX_OUTPUT_TOKENS },
    toolcall: true,
    tool_call: true,
    reasoning: true,
    attachment: true,
    free: false,
    modalities: { input: ["text", "image", "pdf"], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: true,
      toolcall: true,
      attachment: true,
      input: { ...INPUT_MODALITIES },
      output: { ...OUTPUT_MODALITIES },
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  }
}

export function modelsForConfig() {
  return { [MODEL_ID]: modelEntry() }
}

export function stripProviderPrefix(model) {
  const raw = String(model ?? "").trim()
  // GUI 里 provider 显示名是「AgentOne」，用户/上游写出来的前缀大小写不一：
  // 大小写敏感会把合法请求判成「模型不存在」直接 404。
  const lower = raw.toLowerCase()
  for (const prefix of [`${PROVIDER}/`, `${PROVIDER}.`]) {
    if (lower.startsWith(prefix)) return raw.slice(prefix.length)
  }
  return raw
}

export function clientHeaders(version = "0.0.0") {
  return { "user-agent": `magpie-agentone/${version}` }
}
