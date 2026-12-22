import os from "node:os"
import path from "node:path"
import { readFile } from "node:fs/promises"

import { normalizeSecret, looksLikeToken } from "./token.mjs"
import { finiteTimeout } from "./http.mjs"
import { LOCAL_IMPORT_BUDGET_MS } from "./constants.mjs"

export const SECRET_SERVICES = ["dev.agent-one", "com.agentone.app"]
export const SECRET_KEYS = ["agent-one-web-auth-token", "AGENT_ONE_API_KEY"]
export const ENV_TOKEN = "MAGPIE_AGENTONE_TOKEN"

const RUN_TIMEOUT_MS = 15_000
const WINDOWS_CACHE_MS = 30_000

export function targetsOf(services = SECRET_SERVICES, keys = SECRET_KEYS) {
  // 非数组入参（null/数字/对象）会让 for...of 抛：兜回默认列表。
  const svc = Array.isArray(services) ? services : SECRET_SERVICES
  const ks = Array.isArray(keys) ? keys : SECRET_KEYS
  const out = []
  for (const service of svc) for (const key of ks) out.push(`${key}.${service}`)
  return out
}

export function defaultRun(file, args = [], { env = process.env, timeout = RUN_TIMEOUT_MS, input, signal } = {}) {
  return import("node:child_process").then(
    ({ spawn }) =>
      new Promise((resolve) => {
        // 调用方已取消（refresh 预算到点）就别再 spawn 一个孤儿进程。
        if (signal?.aborted) {
          resolve({ code: -3, stdout: "", stderr: "aborted", aborted: true })
          return
        }
        let child
        try {
          child = spawn(file, args, { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
        } catch (error) {
          resolve({ code: -1, stdout: "", stderr: String(error?.message ?? error), missing: true })
          return
        }
        let stdout = ""
        let stderr = ""
        let settled = false
        const onAbort = () => {
          try {
            child.kill()
          } catch {}
          finish(-3)
        }
        const finish = (code, missing = false) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener?.("abort", onAbort)
          resolve({ code: typeof code === "number" ? code : -1, stdout, stderr, ...(missing ? { missing: true } : {}) })
        }
        // Math.max(1000, NaN) 还是 NaN，setTimeout 会当成 1ms 立刻杀掉子进程。
        const timer = setTimeout(() => {
          try {
            child.kill()
          } catch {}
          finish(-2)
        }, finiteTimeout(timeout, RUN_TIMEOUT_MS))
        signal?.addEventListener?.("abort", onAbort, { once: true })
        child.stdout?.setEncoding?.("utf8")
        child.stderr?.setEncoding?.("utf8")
        child.stdout?.on("data", (chunk) => {
          stdout += chunk
        })
        child.stderr?.on("data", (chunk) => {
          stderr += chunk
        })
        child.on("error", (error) => {
          stderr += String(error?.message ?? error)
          finish(-1, error?.code === "ENOENT")
        })
        child.on("close", (code) => finish(code))
        try {
          if (input !== undefined) child.stdin?.end(input)
          else child.stdin?.end()
        } catch {}
      })
  )
}

export async function importLocalToken({
  platform = process.platform,
  run,
  env = process.env,
  home = os.homedir(),
  timeout = RUN_TIMEOUT_MS,
  now = () => Date.now(),
  windowsCache = true,
  signal,
  budgetMs = LOCAL_IMPORT_BUDGET_MS,
} = {}) {
  const baseRun = run ?? ((file, args, opts) => defaultRun(file, args, { env, timeout, ...opts }))
  // 本机搜索是「24 次 spawn」量级（linux: secret-tool 20 + keyctl 4），每次都可能卡满
  // RUN_TIMEOUT_MS：没有总预算时，一次登录能拖到 6 分钟。这里给整段搜索一个上限，
  // 并把取消一路传到子进程。
  const controller = new AbortController()
  const onCallerAbort = () => controller.abort(signal?.reason ?? new Error("aborted"))
  if (signal?.aborted) onCallerAbort()
  else signal?.addEventListener?.("abort", onCallerAbort, { once: true })
  let budgetExceeded = false
  const budgetTimer = setTimeout(() => {
    budgetExceeded = true
    controller.abort(new Error("local import budget"))
  }, finiteTimeout(budgetMs, LOCAL_IMPORT_BUDGET_MS))
  const inner = controller.signal
  // 取消信号要一路传到子进程：否则 refresh 预算到点后孤儿 PowerShell 还在跑。
  const exec = (file, args, opts = {}) => baseRun(file, args, { ...opts, signal: inner })
  const notes = []
  if (inner.aborted) {
    clearTimeout(budgetTimer)
    signal?.removeEventListener?.("abort", onCallerAbort)
    return { token: "", source: "", key: "", service: "", notes: ["已取消本机导入"] }
  }

  try {
    const fromEnv = normalizeSecret(env[ENV_TOKEN])
    if (looksLikeToken(fromEnv)) return { token: fromEnv, source: ENV_TOKEN, key: "", service: "", notes }

    const fromFile = await readTokenFile({ env, home })
    if (looksLikeToken(fromFile)) return { token: fromFile, source: "token file", key: "", service: "", notes }

    if (platform === "win32") {
      if (windowsCache) {
        const hit = cachedWindowsWindows(now)
        if (hit) return { ...hit, notes }
        const miss = cachedWindowsMiss(now)
        if (miss) return { token: "", source: "", key: "", service: "", notes: [...notes, ...miss] }
      }
      const before = notes.length
      const hit = await fromWindowsCredential(exec, notes, env, inner)
      if (hit) {
        // 续期要求读取当前候选（windowsCache:false）；迟到的旧读取也不得污染手工登录的短缓存。
        if (windowsCache) storeWindowsCache(now, hit)
        return hit
      }
      // 被取消/超预算而没找到，不是「本机真的没有」：写进 miss 缓存会让接下来 30s 的
      // 本机导入（含用户手动登录）全部假失败，还带着 aborted 的假原因。
      if (windowsCache && !inner.aborted) storeWindowsMiss(now, notes.slice(before))
    } else if (platform === "darwin") {
      const hit = await fromMacKeychain(exec, notes, inner)
      if (hit) return hit
    } else if (platform === "linux") {
      const hit = (await fromSecretTool(exec, notes, inner)) || (await fromKeyctl(exec, notes, inner))
      if (hit) return hit
    } else {
      notes.push(`不支持的本机平台：${platform}`)
    }

    if (budgetExceeded) notes.push(`本机导入超出预算（${Math.round(finiteTimeout(budgetMs, LOCAL_IMPORT_BUDGET_MS) / 1000)} 秒），已停止搜索`)
    return { token: "", source: "", key: "", service: "", notes }
  } finally {
    clearTimeout(budgetTimer)
    signal?.removeEventListener?.("abort", onCallerAbort)
  }
}

let windowsCacheEntry = { at: 0, value: null }
let windowsMissEntry = { at: 0, notes: [] }

function cachedWindowsWindows(now) {
  if (!windowsCacheEntry.value) return null
  if (now() - windowsCacheEntry.at > WINDOWS_CACHE_MS) return null
  return windowsCacheEntry.value
}

function storeWindowsCache(now, value) {
  windowsCacheEntry = { at: now(), value: { ...value, notes: [] } }
  windowsMissEntry = { at: 0, notes: [] }
}

/** 没找到也要缓存：否则每次 refresh 都白 spawn 一次 PowerShell。 */
function cachedWindowsMiss(now) {
  if (!windowsMissEntry.at) return null
  if (now() - windowsMissEntry.at > WINDOWS_CACHE_MS) return null
  return windowsMissEntry.notes
}

function storeWindowsMiss(now, notes) {
  windowsMissEntry = { at: now(), notes: [...notes] }
}

export function resetLocalCache() {
  windowsCacheEntry = { at: 0, value: null }
  windowsMissEntry = { at: 0, notes: [] }
}

async function readTokenFile({ env, home }) {
  const candidates = []
  if (env.AGENTONE_TOKEN_FILE) candidates.push(env.AGENTONE_TOKEN_FILE)
  const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config")
  candidates.push(path.join(configHome, "agentone", "token"))
  candidates.push(path.join(home, ".agentone", "token"))
  for (const file of candidates) {
    try {
      const text = await readFile(file, "utf8")
      const token = normalizeSecret(text)
      if (looksLikeToken(token)) return token
    } catch {}
  }
  return ""
}

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class MagpieAgentOneCred {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct CREDENTIAL {
        public UInt32 Flags;
        public UInt32 Type;
        public IntPtr TargetName;
        public IntPtr Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public UInt32 CredentialBlobSize;
        public IntPtr CredentialBlob;
        public UInt32 Persist;
        public UInt32 AttributeCount;
        public IntPtr Attributes;
        public IntPtr TargetAlias;
        public IntPtr UserName;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CredRead(string target, UInt32 type, UInt32 flags, out IntPtr credential);

    [DllImport("advapi32.dll")]
    static extern void CredFree(IntPtr buffer);

    public static string ReadBase64(string target) {
        IntPtr ptr;
        if (!CredRead(target, 1, 0, out ptr)) { return null; }
        try {
            CREDENTIAL cred = Marshal.PtrToStructure<CREDENTIAL>(ptr);
            if (cred.CredentialBlobSize == 0) { return ""; }
            byte[] blob = new byte[cred.CredentialBlobSize];
            Marshal.Copy(cred.CredentialBlob, blob, 0, (int)cred.CredentialBlobSize);
            return Convert.ToBase64String(blob);
        } finally {
            CredFree(ptr);
        }
    }
}
'@
$targets = ($env:MAGPIE_AGENTONE_TARGETS -split ';') | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
foreach ($target in $targets) {
    $value = [MagpieAgentOneCred]::ReadBase64($target)
    if ($null -ne $value) { Write-Output ($target + '|' + $value) }
}
`

export function parseWindowsOutput(stdout) {
  const rows = []
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const text = line.trim()
    if (!text) continue
    const idx = text.indexOf("|")
    if (idx <= 0) continue
    const target = text.slice(0, idx)
    const blob = text.slice(idx + 1)
    const token = normalizeSecret(decodeWindowsBlob(blob))
    if (looksLikeToken(token)) rows.push({ target, token })
    else rows.push({ target, token: "" })
  }
  return rows
}

async function fromWindowsCredential(exec, notes, baseEnv, signal) {
  const script = Buffer.from(PS_SCRIPT, "utf16le").toString("base64")
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", script]
  // 用注入的 env 作底：宿主/测试给的环境不能被 process.env 悄悄顶掉。
  const env = { ...(baseEnv ?? process.env), MAGPIE_AGENTONE_TARGETS: targetsOf().join(";") }

  let res = null
  let shell = ""
  for (const candidate of ["powershell", "pwsh"]) {
    if (signal?.aborted) return null
    const attempt = await exec(candidate, args, { env })
    res = attempt ?? res
    // 只有跑成功才停：powershell 存在但 Add-Type 失败（退出码非 0）时，
    // 必须继续试 pwsh，否则用户机器上有可用的 pwsh 也被判「本机没有登录态」。
    if (attempt?.code === 0 && !attempt?.missing) {
      shell = candidate
      break
    }
    if (attempt?.missing) notes.push(`找不到 ${candidate}`)
    else notes.push(`${candidate} 退出码 ${attempt?.code}${trimError(attempt?.stderr)}`)
  }
  if (!res || res.code !== 0) {
    notes.push("没有可用的 PowerShell，无法读取 Windows 凭据管理器")
    return null
  }

  const rows = parseWindowsOutput(res.stdout)
  for (const row of rows) {
    if (row.token) {
      const [key, service] = splitTarget(row.target)
      return { token: row.token, source: "Windows 凭据管理器", key, service, notes }
    }
  }
  for (const target of targetsOf()) {
    if (!rows.some((row) => row.target === target)) notes.push(`${target}：没有这条凭据`)
  }
  return null
}

export function splitTarget(target) {
  const text = String(target ?? "")
  for (const service of SECRET_SERVICES) {
    if (text.endsWith(`.${service}`)) return [text.slice(0, -(service.length + 1)), service]
  }
  const idx = text.lastIndexOf(".")
  if (idx <= 0) return [text, ""]
  return [text.slice(0, idx), text.slice(idx + 1)]
}

export function decodeWindowsBlob(stdout) {
  const b64 = String(stdout ?? "").trim().split(/\r?\n/).pop()?.trim() ?? ""
  if (!b64) return ""
  let bytes
  try {
    bytes = Buffer.from(b64, "base64")
  } catch {
    return ""
  }
  let text = bytes.toString("utf16le")
  if (!/^[\x20-\x7e"'{}[\]:,\s]+$/.test(text)) {
    const utf8 = bytes.toString("utf8")
    if (/^[\x20-\x7e"'{}[\]:,\s]+$/.test(utf8)) text = utf8
  }
  return text.replace(/\u0000+$/g, "").replace(/\0+$/g, "")
}

async function fromMacKeychain(exec, notes, signal) {
  for (const service of SECRET_SERVICES) {
    for (const key of SECRET_KEYS) {
      if (signal?.aborted) return null
      const res = await exec("security", ["find-generic-password", "-s", service, "-a", key, "-w"], {})
      if (res.code === 0) {
        const token = normalizeSecret(res.stdout)
        if (looksLikeToken(token)) return { token, source: "macOS 钥匙串", key, service, notes }
        notes.push(`${service}/${key}：内容不像 token`)
        continue
      }
      if (res.missing) {
        notes.push("找不到 security 命令，跳过 macOS 钥匙串")
        return null
      }
      if (res.code !== 44) notes.push(`${service}/${key}：security 退出码 ${res.code}${trimError(res.stderr)}`)
    }
  }
  return null
}

const SECRET_TOOL_ATTRS = [
  ["service", "username"],
  ["service", "user"],
  ["service", "account"],
  ["application", "username"],
  ["target"],
]

async function fromSecretTool(exec, notes, signal) {
  for (const service of SECRET_SERVICES) {
    for (const key of SECRET_KEYS) {
      for (const attrs of SECRET_TOOL_ATTRS) {
        // 锁定的钥匙串会让每次 lookup 卡满超时：预算到点必须立刻收手，别把 20 次跑满。
        if (signal?.aborted) return null
        const args = ["lookup"]
        if (attrs.length === 1) args.push(attrs[0], service)
        else args.push(attrs[0], service, attrs[1], key)
        const res = await exec("secret-tool", args, {})
        if (res.code === 0) {
          const token = normalizeSecret(res.stdout)
          if (looksLikeToken(token)) return { token, source: "Secret Service", key, service, notes }
        }
        if (res.missing) {
          notes.push("没有 secret-tool（libsecret 未安装），跳过 Secret Service")
          return null
        }
      }
    }
  }
  notes.push("Secret Service 里没找到 AgentOne 登录态")
  return null
}

async function fromKeyctl(exec, notes, signal) {
  for (const service of SECRET_SERVICES) {
    for (const key of SECRET_KEYS) {
      if (signal?.aborted) return null
      const desc = `${service}:${key}`
      const search = await exec("keyctl", ["search", "@u", "user", desc], {})
      if (search.missing) {
        notes.push("没有 keyctl / keyutils，跳过 kernel keyring")
        return null
      }
      if (search.code !== 0) continue
      const id = String(search.stdout ?? "").trim().split(/\s+/).pop() ?? ""
      if (!/^\d+$/.test(id)) continue
      const print = await exec("keyctl", ["print", id], {})
      if (print.code !== 0) continue
      const token = normalizeSecret(print.stdout)
      if (looksLikeToken(token)) return { token, source: "kernel keyring", key, service, notes }
    }
  }
  return null
}

function trimError(stderr) {
  const text = String(stderr ?? "").trim().replace(/\s+/g, " ")
  return text ? ` · ${text.slice(0, 160)}` : ""
}
