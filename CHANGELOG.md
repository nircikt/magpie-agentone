# CHANGELOG

## 1.0.26 — 2026-12-23

- 续期不再把失败静默吞成空成功：到期登录若本机候选无法找到、无法校验、不是同一账号或没有更晚的有效期，会给出脱敏提示并保留原登录，等待宿主稍后重试。
- 只有厂商明确拒绝会话（401，或 `get-session` 明确答复 200 合法 JSON `null`）才标记需要重新登录；403、429、5xx、网络错误、超时、空白或残缺正文都不误报为失效。手工登录与额度读取对明确失效与上游异常采用同一区分。
- 本机候选只用于导入已有登录并核验，不冒充可独立签发的 refresh token；续期仍依赖本机桌面端有效登录，且绕过 30 秒短缓存读取当前候选、单飞键按完整 token 摘要隔离。重复使用同一 token 时只延长更晚的有效期，不伪造 refresh token；校验增加总时间预算，失败或迟到的结果不会写回插件凭据。
- 增加离线续期契约回归；实际本机登录恢复、宿主 GUI 显示与运行中进程加载状态须在安装后另行核验。

## 1.0.25 — 2026-12-16

- 参考 magpie-workbuddy 精简介绍页，保留安装、登录、验证和开发检查说明。
- 同步精简 package 与 registry 描述；运行时行为不变。
- 发布前离线验证：154 个单测、75 项静态检查全部通过。

## 1.0.24 — 2026-12-12

**第二十轮自检：流式 model 归一不再改写工具调用参数与正文。**

`src/sse.mjs` 原先：

```js
const MODEL_FIELD_RE = /"model"\s*:\s*"[^"]*"/g
return line.replace(MODEL_FIELD_RE, `"model":"${MODEL_ID}"`)
```

一行里**每一处** `"model"` 都会被改成 `agent-one-auto`。合法出现该键的地方不止顶层：

| 位置 | 后果 |
|---|---|
| `tool_calls[].function.arguments` 里的 `{"model":"gpt-4o-mini"}` | 宿主执行错的模型 id（模型路由/模型比较类工具直接跑错） |
| `delta.content` 里的代码或 JSON 片段 | 用户看到被篡改的答案，且无从察觉 |
| 回显的请求体 / `model_extra` 等嵌套对象 | 上游元数据被污染 |

现在按「字符串 / 转义 / 括号深度」扫描，只定位根对象（深度 1）的 `model` 值区间并
替换该区间，其余字节原样保留：仍然不整帧重序列化，浮点写法与键序都不动。残行
（缺开括号等不合法 JSON）原样透传，不做半截改写。

顺带修掉 `tests/plugin.test.mjs` 里一个长期“靠全行正则兜着”的坏 fixture：
`'id":"1",...'` 缺 `data: {"`、尾巴多 `\]`，根本不是合法 SSE 帧。已补成真帧，
并在新用例里锁住「残行必须原样透传」。

`tests/audit-round10.test.mjs` 10 条回归（R10-1..R10-10）。变异：把函数体换回全行
正则 → R10-2/R10-3 变红，恢复后全绿。`node --test tests/*.test.mjs` 154/154，
`scripts/check.mjs` 75 passed / 0 failed。


第二十二轮穷尽式自检（全模块逐行 + 1100 组状态码×内容类型×正文×流式矩阵 + 34 函数×15 畸形输入），一次修完 4 类真缺陷 + 6 处健壮性漏洞：

真缺陷：
- **残缺 tool_call 槽位流式假成功**：`frameHasAnswer` 把 null/`{}`/`{function:5}` 当回答，纯垃圾槽的流不补错误帧（实测假 200）。现与折叠/合成路径同口径，按 id||function.name 判可用。
- **finish_reason 纠正误触发/错修**：`fixToolCallFinishLine` 整行 replace 第一个 stop——多 choice 时错修纯文本 choice、漏修工具 choice，残缺槽也触发。现逐 choice 判定改写，只动「带可用 tool_call 且 stop」的 choice。
- **空串 finish_reason 原样输出**：`contentToSse` 用 `??` 让 `""` 漏网，宿主当成未结束。现用 `||` 落到默认值。
- **SSE 正文配错 content-type 假成功**：上游把事件流配成 application/json/text/plain 时头部判不出，「只有 [DONE]」「纯残缺槽」passthrough 成 200。现按正文形状（data: 行）兜底，流式套看门狗、非流式折叠。

健壮性（畸形入参不再抛 TypeError）：
- `rewriteModelLine` 防非字符串；`accountOf` 防 null；`retryAfterHeaders`/`finiteTimeout` 防 Symbol；`retryAfterSeconds` 防 null opts；`targetsOf` 防非数组；`finiteTimeout(NaN,NaN)` 不再返回 NaN。
- 额度钱包窗口 unit 统一小写 credits。

质量门加到 **144 个单测 + 75 项静态自查**。矩阵 1100 组 0 抛异常、纯函数 fuzz 0 抛。

## 1.0.23

## 1.0.22

第二十一轮自检修复 2 项（均有修复前/后数据）：

- **伪流式合成把残缺 tool_call 槽位发给宿主**：`contentToSse` 对非流式 JSON 合成 SSE 时不过滤 tool_calls（null / {function:5} / id 和 name 全空的槽都发出去，实测合成出 `{"index":1}`、`{"function":5,"index":2}` 残缺 delta）——宿主流式增量累加会产出无法调用的幻影 tool_call。现与折叠路径 usableTools 同口径过滤，只发 id 或 function.name 非空的槽。
- **顶层数组请求体被展开篡改**：`parseJson` 把 `[1,2,3]` 也当对象，`prepareChatBody` 展开成 `{"0":1,"1":2,"2":3,"model":…}` 转发给上游（实测 body 被改写）。现在顶层数组一律原样透传；响应侧顶层数组本来就走 passthrough，行为不变。
- 质量门加到 **138 个单测 + 74 项静态自查**。

## 1.0.21

第二十轮自检修复 2 项（均有修复前/后数据）：

- **用户主动刷新额度仍吃 60s 缓存**：usage 钩子忽略契约第三参的 `asked`/`printOnly`（用户点刷新），60s 内点刷新拿到的还是旧余额（实测上游已变仍返回缓存值、上游只被打 1 次）。现在 `asked===true || printOnly===true` 传 `force` 绕过缓存（在途请求仍合流不双打），普通周期读取照旧吃缓存。
- **超大 timeout 溢出成 1ms 自杀**：`finiteTimeout` 只兜下限，`timeout:1e10` 超过 setTimeout 的 2^31-1 ms 上限被 Node 溢出成 1ms（实测 TimeoutOverflowWarning + 3ms 超时）。现在上下限都兜：clamp 到 [1000, 2147483647]，fallback 同样受限。
- 质量门加到 **135 个单测 + 73 项静态自查**。

## 1.0.20

第十九轮自检修复 2 项（模糊测试取证，均有修复前/后数据）：

- **200 JSON 畸形 choices 直接 passthrough 成假成功**：`{"choices":5}`、`{"choices":"x"}`、自称 `chat.completion` 却没有 choices 的 200 响应原样放行，宿主显示「无回答」还当成功。现在折 502 upstream_error；非聊天 JSON（如 /models 的 `{object:"list"}`）不受影响（实测仍 200）。
- **残缺 tool_call 槽位冒充回答**：上游发 `[null,{"function":5}]` 这类畸形帧时，折叠路径生成 `id/name` 全空的槽位并当成有回答（假 200）。现在折叠只保留 `id || function.name` 的可用槽位，`frameHasAnswer`/`messageHasAnswer` 只认对象形态（流式）/有 id 或函数名（非流式）的调用；合法 tool_call 折叠实测仍 200 + `finish_reason:"tool_calls"`。
- 质量门加到 **132 个单测 + 72 项静态自查**。

## 1.0.19

第十八轮自检修复 1 项（两种 manifestation，均有修复前/后数据）：

- **SSE 多行 `data:` 事件没按规范拼事件**：一个事件拆成多条 `data:` 行、由空行分界时，流式与非流式都逐行 JSON.parse，两半都是残缺 JSON。实测同一个合法事件：非流式折回 `502 upstream_error`、流式在正文后面误补 `upstream_error`。现在两条路径都先攒 `dataParts`，事件边界（空行/[DONE]/流尾）用 `join("\n")` 拼好再解析；AgentOne 实际发的单行完整 JSON 仍走原快路径。
- 顺带修掉末尾 `data: [DONE]` 没有换行时的重复补发（实测拼接出 `data: [DONE]data: [DONE]\n\n` 畸形帧）；现在只由收尾统一补一个 `[DONE]`。
- 质量门加到 **128 个单测 + 71 项静态自查**。
## 1.0.18

第十七轮自检修复 2 项（均有修复前/修复后可复现数据）：

- **流式透传没纠正 `finish_reason:"stop"` + `tool_calls`**：第十三轮只在合成 SSE / SSE 折回两条路径修过，透传路径漏了。实测同一帧「透传=stop、折叠=tool_calls」，宿主会把带工具调用的回复当纯文本、丢掉整个 `tool_calls`。现在流式透传也做定点纠正（只改 `stop`→`tool_calls`，不动上游帧其它字段；纯文本帧与已是 `tool_calls` 的帧保持原样）。
- **Windows 凭据读取遇到 PowerShell 非零退出就放弃**：`powershell` 存在但 `Add-Type` 失败（退出码 1）时直接返回 null，不再试 `pwsh`。实测修复前 `calls:["powershell"] / tokenFound:false`，修复后 `calls:["powershell","pwsh"] / tokenFound:true`；`powershell` 成功时仍只 spawn 一次。
- 质量门加到 **124 个单测 + 70 项静态自查**。
## 1.0.17

第十六轮补充（1.0.16 装机实测 `magpie provider test agentone` 连续两次失败，抓到更深的真缺陷）：

- **`reasoning_details` 没被当成回答（假 502 / 假空流）**：AgentOne 的推理字段是 `reasoning_details`（加密块数组），不是 OpenAI 的 `reasoning_content`。上游在 `max_tokens` 用完时返回 `content: "" + reasoning_details:[1] + finish_reason:"length"` 的**合法截断响应**（实测 `max_tokens=16` 稳定复现），而 `messageHasAnswer` / 流式回答判据只认 `content` 和 `reasoning_content`，于是判成「空壳」折 502、流式判成「无回答」补错误帧 —— 装机实测 `provider test` 直接报 `200 · 上游事件流没有给出任何回答`。现在三条路径（非流式、SSE 折回、流式）都认 `reasoning_details`，且 `contentToSse` / `sseTextToCompletion` 会把它原样带过去。
- 质量门加了两项静态断言，锁住 `reasoning_details` 与「错误帧必在 [DONE] 之前」。

质量门：**120 个单测 + 69 项静态自查全绿**。
## 1.0.16

第十六轮全面自检（两条路径口径矩阵比对，发现 2 项真缺陷并修复）：

- **控制面读体超时同样没取消上游流（连接泄漏）**：`src/http.mjs` 的 `once()` 里先 `res.text()` 再 `res.body.cancel()`，与上一轮在 relay 修的是同一缺陷类 —— `text()` 已锁住 body，`cancel()` 只拿到 rejected promise。实测 `cancelled:0, locked:true`；改为显式 `getReader()` 读 + 超时 `reader.cancel()` + `releaseLock()` 后 `cancelled:1, locked:false`。影响 `/api/auth/*` 全部控制面请求（登录校验、设备码、额度）。
- **流式空回答仍算成功（静默空流）**：上游返回 200 SSE 但只有 `[DONE]`/心跳/usage 时，非流式路径折 502 `upstream_error`（第十二轮已修），流式路径却把空流当 200 成功透传 —— 宿主会显示「无回答」且不重试。现在流式收尾时若一条回答帧都没有，补 `{"error":{"code":"upstream_error"}}` 帧；并改为由本插件统一发 `[DONE]`，保证错误帧永远排在它之前（客户端读到 `[DONE]` 就停）。同时把 `[DONE]` 之后的内容帧一律丢弃。

质量门：**116 个单测 + 68 项静态自查全绿**。
## 1.0.15

第十五轮全面自检（上一轮独立复查留下的 4 项，全部实测确认为真缺陷并修复）：

- **模型错误在 SSE 路径折成 429 而不是 404**：同一个 `model not found` 错误，非流式 200 JSON 路径折 404 `model_not_found`，但 SSE 折出的 error 落到 `classifyRejection` 兜底成 429 `rate_limited` —— 宿主会把「模型不存在」当限流反复重试，而不是搁置该模型。现在两条路径同口径折 404。
- **读体超时后上游流没被真正取消（连接泄漏）**：原先先 `res.text()` 再 `res.body.cancel()`，但 `text()` 已锁住 body，`cancel()` 只拿到 rejected promise，上游流一直挂着。实测 `cancelled:0, locked:true`。改为显式 `getReader()` 读、超时 `reader.cancel()` + `releaseLock()`，实测 `cancelled:1, locked:false`。
- **`[DONE]` 之后仍继续累积正文**：上游畸形地在结束标记后再发内容帧时，正文会被拼进去（实测 `"前面后面注入"`）。现在遇到 `[DONE]` 立即停止累积。
- **`modelFixup=false` 时合成 SSE 仍写死 `agent-one-auto`**：`contentToSse` 默认 model 绕过了开关。现在关闭改写时保留上游 model（实测 `upstream-other-model` 原样保留，开启时仍改写为 `agent-one-auto`）。

质量门：**110 个单测 + 68 项静态自查全绿**。

## 1.0.14

- 修复额度周期日期越界导致整个额度读取失败：有限数字并不保证处于 JavaScript Date 的有效范围。`current_period_end: 1e20` 或超大数字字符串原先使 `toISOString()` 抛 `RangeError: Invalid time value`。现在仅省略无效的 until/resetsAt，保留有效 Credits 数值。
- 新增真实解析器及额度读取器回归测试，覆盖超大数字、数字字符串和 Number.MAX_VALUE；正常 ISO/epoch 既有测试保持通过。
- 验证：106 个单测、68 项静态自查。

## 1.0.13

第十三轮全面自检（工具调用收尾语义），修 1 项：

- **上游显式回 `finish_reason:"stop"` 但同时带 `tool_calls` 时原样透传，宿主丢掉工具调用**：1.0.8 只修了 `finish_reason` 为 null 的分支（`??` 兜底），漏了上游不规范地显式给 `"stop"` + `tool_calls` 的形态——OpenAI 规范此场景必须是 `"tool_calls"`。透传 `"stop"` 会让宿主把这条回复当「已结束的纯文本回复」，agent 的工具调用静默消失。现在 `contentToSse`（伪流式合成）与 `sseTextToCompletion`（SSE 折回）两条路径都在「有 tool_calls 且 finish 为 stop/null」时纠正为 `"tool_calls"`；纯文本的 `"stop"` 与上游的 `"length"` 等其他值原样保留。复现→修复：`contentToSse` stop+tool_calls `finish:"stop"` → `finish:"tool_calls"`；`sseTextToCompletion` 同 `stop` → `tool_calls`；纯文本 `stop` 保持 `stop`，`length` 保持 `length`。

质量门：**105 个单测 + 68 项静态自查全绿**。

## 1.0.12

第十二轮全面自检（空壳回答拦截），修 1 项：

- **choices 非空但 message 是空壳时仍当成功 200**：`normalizeResponse` 之前只拦「空 choices」，没拦第二形态 —— 上游返回 `choices:[{message:{role:"assistant",content:""}}]`（或 `content:null`、或连 `content` 键都没有）时，非流式直接回 **200 空正文**、流式照发空帧，宿主显示「无回答」却当成功，重试逻辑也不会触发。这与 1.0.8 修的空 choices 是同一缺陷类的第二处。现在正文、推理（`reasoning_content`）、工具调用（`tool_calls`）三者全空即折 **502 upstream_error**；非流式 JSON 与 SSE 折回两条路径都拦。复现→修复：`{msg:{role:"assistant",content:""}}` 非流式 `200 content:""` → `502 upstream_error`；流式 `200 空帧` → `502`；`{content:null}`、`{}` 同折 502；SSE 折回空正文 `502`。

另外复核：仅推理、仅工具调用仍正确保留 200（它们是有效回答，不算空壳）。

质量门：**102 个单测 + 67 项静态自查全绿**。

## 1.0.11

第十一轮全面自检（对照官方契约逐钩子核对第三参与取消语义），修 2 项：

- **usage 忽略宿主第三参的取消信号**：契约里 `usage(getAuth, provider, {signal,printOnly,asked}?)` 的 `signal` 是宿主的取消，而插件的 `usage(getAuth)` 只接一个参数 —— 宿主已经放弃这次额度读取，插件仍然照打上游，请求还会跑完（GET 甚至会自动重试一次）。现在第三参的 signal 一路传到额度请求，已取消时直接返回空窗口不打网络。复现→修复（宿主 signal 已 aborted）：上游调用 `1 次` → `0 次`。
- **被取消的额度读取污染失败缓存**：取消导致的异常被当成「读取失败」写进 5 秒失败缓存，接下来正常的额度读取直接拿到同一条假错误，且**不再访问上游**。这与 1.0.9 修的本机导入 miss 缓存是同一类问题。现在取消不写缓存。复现→修复（装机 1.0.10 对照工作树）：`{upstreamCalls:1, firstError:"读取额度失败：aborted", secondError:"读取额度失败：aborted", secondWindows:0}` → `{upstreamCalls:2, firstError:null, secondError:null, secondWindows:1}`。

另外按契约复核未见缺陷：`loader` 每账号一次、登录变化后重跑（闭包持 token 正确）；`refresh` 返回字段合并旧账号；`callback` 返回字段在顶层；`usage` 成功读取不带 signIn/error（可清 lapsed 标记），失败一律 `signIn:"kept"`，只有 401 才 `expired`；静态模型未登录也在。`printOnly` 语义官方正文未展开，本轮不臆测改动。

质量门：**98 个单测 + 66 项静态自查全绿**。

## 1.0.10

第十轮全面自检（模型名归一、额度周期时间解析），修 2 项：

- **provider 前缀大小写敏感，合法请求被判「模型不存在」**：GUI 里 provider 显示名是 `AgentOne`，而 `stripProviderPrefix` 只认小写 `agentone/`。用户或上游写成 `AgentOne/agent-one-auto`、`AGENTONE/agent-one-auto` 时，relay 直接回 **404 model_not_found**，一次本该正常的对话被打死。现在前缀与模型 id 都按小写比较（真正不同的模型仍然 404）。复现→修复：`AgentOne/agent-one-auto` `404` → `200`；`AGENTONE/agent-one-auto` `404` → `200`；`AgentOne.Agent-One-Auto` `404` → `200`；`agentone/gpt-4o` 仍是 `404`。
- **额度周期结束时间是 epoch 时「下次重置」整个消失**：`usage.mjs` 的 `isoOr` 只走 `Date.parse`，`current_period_end` 是数字或数字字符串（`1797220264212` / `1797220264`）时一律解析失败，额度卡片的 `until` 与 `windows[].resetsAt` 全部为空 —— 用户看不到额度什么时候恢复。这与 1.0.9 修的 `expiresAt` 是同一类问题的第二处。现在数字/数字串按毫秒与秒归一，ISO 串行为不变。复现→修复：`until:null, resetsAt:null` → `2026-12-14T03:51:04.212Z`（毫秒）、`2026-12-14T03:51:04.000Z`（秒）。

另外复核了 `relay.mjs` 的错误分类：实测抓到的未知模型 400 原文（"Model unavailable. Switch to …"）**已经**正确归一为 404 model_not_found，无需改动。

质量门：**95 个单测 + 65 项静态自查全绿**。

## 1.0.9

第九轮全面自检（这次挖本机凭据搜索的时间预算、取消后的缓存副作用、到期时间的解析），再修 3 项：

- **本机导入没有总预算（最坏 6 分钟）**：`importLocalToken` 只有「每次 spawn 15s」的超时，没有整段上限。Linux 路径是 `secret-tool` 20 次 + `keyctl` 4 次 = **24 次 spawn**，锁定的钥匙串会让每次都卡满超时 —— 一次「从本机导入」登录能拖到 **360 秒**。现在整段搜索有 `LOCAL_IMPORT_BUDGET_MS = 10_000` 的硬预算，内部 `AbortController` 与调用方信号联动，四个平台循环每轮检查取消，到点立刻收手并给出「超出预算」的说明。复现→修复（每次 lookup 700ms 的锁定钥匙串）：`16814ms / 24 次 spawn` → `10505ms / 15 次 spawn + 超出预算提示`。
- **被取消的导入污染 miss 缓存（30 秒内本机登录全部假失败）**：refresh 预算到点会取消本机读取，而取消造成的「没找到」被写进了 30s 的 negative cache —— 接下来用户手动点「从本机导入」，即使命令行能读出凭据，也直接返回「本机没有找到 AgentOne 登录态（powershell 退出码 -3 · aborted）」。现在只有**真正搜完**才写 miss 缓存。复现→修复：取消后紧接一次正常导入 `found:false（notes: aborted）` → `found:true`。
- **`expiresAt` 是数字字符串时到期时间整个丢失**：`accountOf` 只认 `typeof raw === "number"`，`"1765684264212"` / `"1765684264"` 这类 JSON 序列化出来的时间戳走到 `Date.parse` 得到 NaN，`expires` 被丢掉 —— 宿主没有到期时间，`refreshLead`（6 小时）的提前续期就无从触发。现在数字字符串同样按毫秒/秒识别。复现→修复：`expires:null` → `1765684264212`（毫秒串）、`1765684264000`（秒串）；ISO 字符串与非法值行为不变。

质量门：**92 个单测 + 63 项静态自查全绿**。

## 1.0.8

第八轮全面自检（这次挖数据面：聊天请求的挂死、错误终局的分类、空回答、伪流式的字段完整性），再修 4 项，其中 1 项是**聊天请求永久挂死**：

- **聊天请求在宿主 fetch 下永久挂死**：`createRelay` 的首字节看门狗只 `controller.abort()`，而宿主可能**吞掉 AbortSignal**（契约 line 368）—— 上一轮修了控制面，数据面同源的洞还在：上游 TCP 黑洞时整轮对话无限挂住，SSE 看门狗要等响应头才启动，根本轮不到它。现在 fetch 也走 `Promise.race` + resolve 哨兵，超时报 **504 timeout**，迟到的 fetch 失败被接住（不产生 unhandledRejection）。复现→修复：`HUNG（>2.5s 无响应）` → `504（1033ms）`。
- **403 原样透传让宿主搁置账号**：403 分支只在命中 provider/credit 词时改写，**空体或无法识别的文案**（含裸 `Forbidden`）直接 `passthrough(403)` —— 宿主按权限终局搁置账号/模型，而 AgentOne 的 403 实际是风控/内部故障。现在明确限流词折 **429 rate_limited**，其余折 **502 provider_error**（可重试、账号保留）。复现→修复：空体 403 `403 → 502`；`too many requests` 的 403 `403 → 429`。
- **200 + `choices: []` 被当成回答**：空 choices 直接 `jsonResponse(200)`，宿主显示「无回答」且不重试；更糟的是**流式调用**会收到 `application/json` 而不是 SSE，SDK 解析错位。现在一律折 **502 upstream_error「上游返回了空 choices（没有任何回答）」**。复现→修复：`200 application/json {"choices":[]}` → `502 upstream_error`（流式/非流式两种调用都修）。
- **伪流式合成的 `tool_calls` 缺 `index`**：上游给非流式 JSON、调用方要流式时，`contentToSse` 把 `message.tool_calls` 原样塞进 `delta.tool_calls`，而非流式的 tool_calls **没有 `index`** —— OpenAI 流式 delta 规范要求该字段，宿主的增量累加会错位或丢调用。现在按下标补 `index`，上游自带的值保留。复现→修复：`indices:[null,null]` → `[0,1]`；上游 `index:7` 仍为 `7`。

质量门：**88 个单测 + 60 项静态自查全绿**。

## 1.0.7

第七轮全面自检（这次挖控制面请求的挂死、authorize 的秒回契约、续期语义、取消传导），再修 5 项，其中 1 项会让**登录/额度全部永久挂死**：

- **控制面请求在宿主 fetch 下永久挂死**：`http.request` 的超时只 `controller.abort()`，而宿主的 fetch **吞掉 AbortSignal**（契约明写）—— 于是 `verifySession`（登录校验）、`readCustomerState`（额度）、`requestDeviceCode`（设备码）、`waitForDeviceToken`（换 token）在上游黑洞时全部无限挂住。现在连接与读体都用 `Promise.race` 兜住（resolve 哨兵，不 reject，避免迟到失败变成 unhandledRejection），超时报 timeout 并尽力取消响应体。复现→修复：设备码 authorize `HUNG（>4s 不返回）` → `3001ms 失败：申请设备码超时（3 秒）…`。
- **「从本机导入」的 authorize 里等子进程**：`authorize()` 直接 `await importLocalToken()`，要跑 PowerShell / security / secret-tool，违反契约「authorize 必须秒回，网络等待放 callback」。现在 authorize 立刻返回，导入与校验都在 callback，并接住 `{signal}`。复现→修复：`authorizeMs 1201` → `authorizeMs 0`。
- **设备码请求可挂满 8s**：新增 `AUTHORIZE_BUDGET_MS = 3_000`，authorize 里唯一允许的网络等待压到 3 秒，超时给可读错误并提示改用 session token 登录。
- **200 但正文不是预期 JSON 被判「登录失效」**：`verifySession` 在 `status===200 && !user` 时返回 `unauthorized`，于是一次网关插页/挑战页就把好账号打成「这个 token 已经失效，请重新登录」。按契约只有 401 是登录终局：现在返回 `upstream_error`，登录文案改为「校验响应不完整（HTTP 200 但没有用户信息，可能是网关插页）：token 未失效，请稍后重试」。复现→修复：`reason unauthorized` → `reason upstream_error`。
- **同串 token 的滑动续期被丢弃 + 预算到点留孤儿**：better-auth 会滑动延长服务端有效期，但 `found.token === current` 直接 `return undefined`，`expires` 一直沿用旧值 —— 账号在 `refreshLead`（6 小时）窗口里被反复续期、最后判过期。现在同串也比有效期，服务端更晚就回写。同时 refresh 预算到点会 `AbortController.abort()` 掐掉在跑的本机读取/校验（信号一路传到 `spawn`，`defaultRun` 收到取消立刻杀子进程），锁改为**等工作真正收尾才放**，避免预算一返回就有第二个 refresh 并发再 spawn 一个 PowerShell。复现→修复：`refresh → undefined（expires 仍 1h）` → `renewed（expires 168h）`；连续两次 refresh 的子进程数 `2` → `1`，孤儿收到 abort。

质量门：**83 个单测 + 56 项静态自查全绿**。

## 1.0.6

第六轮全面自检（这次挖错误分类的词序、响应正文的读体上限、看门狗的绕过路径、入站 header），再修 5 项，其中 2 项是**永久挂死**：

- **内部故障文案提到 credits 就被判「额度耗尽」**：`no\s+credits` 命中了 `provider_error: … no credits were charged`（这是"没扣你钱"的安抚话），加上弱额度词抢在 provider 判定之前，上游内部故障被折成 **429 credits_exhausted + Retry-After 3600** —— 宿主一小时不重试，还提示用户去充值。现在强额度词收紧为 `no credits left/remaining/available`，且 provider 判定优先于弱额度词。复现→修复：`429 credits_exhausted retry-after:3600` → `502 provider_error retry-after:3`；真耗尽文案（no credits left / insufficient balance / credits exhausted / 余额不足 / out of credits）仍全部判 credit。
- **非流式响应正文没有读体上限（永久挂死）**：首字节看门狗在响应头到达时就停表，之后 `await res.text()` 没有任何截止时间 —— 上游"200 之后一个字节都不吐"会让请求永久挂住。现在两条读体路径（普通 JSON、SSE 折非流式）都走 `readTextBounded`，超时取消连接并报 **504 timeout**。复现→修复：`HUNG（>2.5s 无响应）` → `504 上游 1 秒没有吐完响应正文`。
- **`modelFixup:false` 的流绕过空闲看门狗（永久挂死）**：关掉模型改写时直接 `return res`，"200 + 只有 keepalive" 永久挂住。现在照样套看门狗，只是不改写模型字段。复现→修复：`HUNG` → 1 秒后收到 `stream_idle` 错误帧 + `[DONE]`，原始 keepalive 帧保留。
- **只有工具调用时 `finish_reason` 报 `stop`**：上游 `finish_reason:null` 的纯 tool_calls 消息被伪造成"已结束的纯文本回复"，宿主可能丢掉工具调用。现在按 `tool_calls` 收尾。复现→修复：`["stop"]` → `["tool_calls"]`。
- **入站非法 header 值炸掉整个请求**：`new Headers({...})` 遇到含换行的值抛 `TypeError`，直接从 relay 里逃出去（不是 OpenAI 形状的错误体）。现在逐条设置、坏值丢弃。复现→修复：`THREW TypeError Headers.append: "bad\nvalue" is an invalid header value` → `200 {}`。

质量门：**74 个单测 + 51 项静态自查全绿**。

## 1.0.5

第五轮全面自检（这次挖粘贴登录的鉴权判定、本机导入的子进程、会话到期时间、usage 缓存淘汰），再修 5 项，每条先复现再修：

- **`/get-session` 回 403 被判「token 已失效」**：`verifySession` 把 401 和 403 一起当登录终局，而 AgentOne 会把风控/内部故障也写成 403 —— 粘贴一个有效 token 会被回「这个 token 已经失效：请重新登录」。按契约只有 401 才是终局。复现→修复：`reason:"unauthorized"` + "已经失效" → `reason:"provider_error"` + "AgentOne 暂时拒绝校验（HTTP 403），token 未失效：请稍后重试"。
- **本机导入的子进程超时兜底缺失**：`Math.max(1_000, NaN)` 仍是 `NaN`，`setTimeout` 当成 1ms，PowerShell/node 刚起就被杀，本机导入永远失败（宿主传 `timeout: NaN` 即可触发）。复现→修复：`code:-2 / stdout:"" / 10ms`（并伴 TimeoutNaNWarning）→ `code:0 / stdout:"ok" / 83ms`。
- **`session.expiresAt` 是 epoch 秒时被当毫秒**：算出 **1970-01-21** 的到期时间，凭据一存进去就是「早已过期」，宿主会反复刷新/要求重登。现在秒级（<1e12）归一到毫秒。复现→修复：`1970-01-21T19:09:57Z` → `2026-12-11T13:52:50Z`。
- **响应体读中断被当「上游返回了空响应」**：relay 两处 `res.text()` 的 catch 把失败吞成空串，连接中断被报成 502 上游空响应（错误分类失真）。现在两条路径都报 **504 `network_error`**（可重试）。复现→修复：`502 上游返回了空响应` → `504 上游响应体读到一半连接中断`。
- **usage 缓存淘汰赶走最热的令牌**：`Map.set` 不会挪动已有键的位置，插入序≠写入序，注释说的「按写入时间淘汰」并未成立，常用账号反被优先淘汰、反复重取额度。现在先 `delete` 再 `set`。复现→修复：`calls=[AA,BB,AA,CC,AA]`（多一次重取）→ `[AA,BB,AA,CC]`。

质量门：**67 个单测 + 46 项静态自查全绿**。

## 1.0.4

第四轮全面自检（这次挖设备码轮询、HTTP 响应体读取、SSE 折叠的边界形状），再修 6 项，每条先复现再修：

- **带 `choices: []` 的错误帧被折成 200 空回复**：`frame.error && !Array.isArray(frame.choices)` 里空数组仍是数组，于是「余额不足」这类错误被丢掉，调用方拿到 `content:null / finish_reason:"stop"` 的成功响应。现在先收 error 再看 choices。复现→修复：200 空 completion → `{error:{code:"credits_exhausted"}}`。
- **省略 `index` 的工具调用续片被拆成多个残缺调用**：缺省 index 用 `tools.size`，每片新建槽位，`{"ci` 与 `ty":"SZ"}` 成了两个 tool_call，工具必然执行失败。现在并进上一个槽位。复现→修复：2 个残缺调用 → 1 个 `{"city":"SZ"}`。
- **响应体读失败被当「200 + 空体」**：`safeText` 把 `res.text()` 的异常吞成空串，`/get-session` 连接中断时 `verifySession` 返回 `unauthorized`，**账号被误标登录失效**。现在读失败按 `network_error` 抛出（GET 还会重试一次）。复现→修复：`{ok:false,status:200,reason:"unauthorized"}` → 抛 `network_error`。
- **对象形 OAuth 错误码不认**：`{error:{code:"expired_token"}}` 被 `deviceTokenError` 判成空，于是一直轮询到设备码 TTL。现在认 `error.code / error.error / error.type / code`。复现→修复：**361 次轮询 / 1800 秒** → **1 次 / 0 秒**。
- **无可识别错误码的 4xx 不计瞬时失败**：404/401 空体既不抛错也不计数，同样空转到 TTL。现在计入 transient，超过上限报上游错误。复现→修复：**361 次 / 1800 秒** → **7 次 / 30 秒**。
- **relay 自己的超时没走兜底**：`connectTimeoutMs: NaN` 被 `setTimeout` 当成 1ms（Node 报 TimeoutNaNWarning），请求刚发出就自杀。现在 connect/idle 都过 `finiteTimeout`，`idleTimeoutMs: 0` 仍表示关闭看门狗。

质量门：**60 个单测 + 41 项静态自查全绿**。

## 1.0.3

第三轮全面自检（重点转向前三轮没深挖的 `local.mjs` / `token.mjs` / 请求体与 refresh 时序），再修 7 项，每条都先复现再修：

- **已取消的旧订阅盖掉生效中的新订阅**：`active_subscriptions.find(第一个对象)` 取到 canceled 的旧记录，于是有付费套餐也报「订阅已失效」并清空额度窗口。现在优先取 `status:"active"` 的那条。复现→修复：`{plan:"Free", error:"订阅已失效", windows:[]}` → `{plan:"USD 19/mo", windows:[12/500]}`。
- **`ReadableStream` 请求体被当「没有 body」**：`readBodyText` 只认字符串/TypedArray，流式请求体读不出来 → `stream:false` → 上游 SSE 被折成一坨 JSON 返回给流式调用方。现在 `chatBodyText()` 覆盖 ReadableStream/Blob。复现→修复：`content-type: application/json` → `text/event-stream`。
- **URL 编码的 cookie 令牌被拒**：从浏览器复制的 `__Secure-better-auth.session_token=s%3A…` 含 `%`，形状检查直接判 BAD_TOKEN，登录失败。现在 cookie 值先 `decodeURIComponent`。复现→修复：`encoded_ok:false` → `true`。
- **`num()` 把非十进制串当数字**：`num("0x10")=16`、`"0b101"=5`、`"0o17"=15`，上游异常字段会被编造成额度。现在只认十进制（含小数与科学计数）。
- **refresh 可能拖过宿主 15 秒等待窗口**：本机读取（最长 `RUN_TIMEOUT_MS`）+ 20 秒校验串行相加。现在校验降到 10 秒，整个 refresh 加 12 秒总预算 `Promise.race`，超时保持原凭据。
- **无 `AbortSignal.any` 时首字节超时被丢掉**：兜底分支直接 `return caller`，等于没有超时。现在手工 composite 控制器，两个信号都传导。
- **Windows 凭据分支忽略注入的 `env`**：硬用 `process.env`，宿主/测试给的环境被顶掉（其他平台分支都用注入值）。现在 `baseEnv ?? process.env`。

其他：SSE 结束时补 `decoder.decode()` 冲刷，避免最后一个多字节字符被吞。

质量门：**53 个单测 + 35 项静态自查全绿**。

## 1.0.2

第二轮全面自检（逐文件重读 + 契约逐条核对）又发现 12 个缺陷，全部修复并补回归：

- **额度接口 403 被打成账号失效**（契约违背，最危险）：`usage()` 把 401 与 403 一起标 `signIn:"expired"`，而额度接口的 403 往往只是权限/风控。按契约 403 必须 `kept`。现在 401 → expired，403 → kept 并给出可读文案。
- **聊天请求没有首字节超时**：SSE 看门狗要等响应头到达才启动，上游 TCP 黑洞时 `fetch` 会永久挂住。现在连接/首字节 45 秒上限 → 504 + `Retry-After`；响应头一到就清掉该计时器，长流交给 SSE 看门狗，取消信号用 `AbortSignal.any` 全程传导。
- **非 200 的事件流错误没被分类**：上游把 429/403 错误也装进 SSE 帧时原样透传，宿主按上游原文分类（额度耗尽被当限流无限重试）。现在先折出错误体再走同一套分类。
- **流中途错误被折成 200 正文**：`sseTextToCompletion` 在已有半句正文时丢弃错误帧，返回 200 + 截断内容 + `finish_reason:"stop"`（`provider test` 会假 ✓）。现在没有正常收尾就一律按错误上报。
- **付费套餐金额放大 100 倍**：Polar 的 `subscription.amount` 是最小货币单位（cents），`1900` 被显示成 `USD 1900/month`。现在按 `/100` 折算并把周期缩写成 `mo`/`yr`（`USD 19/mo`）。
- **`authorize()` 会卡住登录框**：申请设备码沿用 20 秒通用超时，而上游故障常拖 25–42 秒。现在设备码单独 8 秒上限，失败快速给文案。
- **超时数值没有兜底**：`Math.max(1000, NaN)` 仍是 `NaN`，`setTimeout(NaN)` 等于 0 —— 请求刚发出就被自己掐断。现在 `finiteTimeout()` 拒绝 NaN/0/空串。
- **GET/HEAD 会带上 body**：`...init` 里的残留 body 没清掉，`fetch` 直接抛「GET cannot have body」。现在显式 `body: undefined`。
- **限流文案里出现 balance/credit 就被判额度耗尽**：强额度词含裸 `余额|balance|credits?\b`，`rate limit … check your balance` 会被当耗尽而放弃重试。现在强词只认耗尽语义（insufficient/exhausted/余额不足/credit limit…），裸词降级为弱信号。
- **`Retry-After` 可能写成 `NaN`**：`retryAfterHeaders(NaN)` 产出非法头。现在非有限/非正数回退 3。
- **设备码轮询的抖动计数不清零**：30 分钟里零散 6 次网络抖动就判登录失败。现在收到 `authorization_pending` 即归零。
- **老配置条目不补模型**：`??=` 只在整个 provider 条目缺失时生效，历史留下的空 `models` 会让卡片显示 0 models。现在空表也回填。

其他：`"model"` 字段归一改为全局替换；新增 `CODES.TIMEOUT`，本机请求超时与网络失败分开报。

质量门：**47 个单测 + 28 项静态自查全绿**。

## 1.0.1

本轮全面自检发现并修复 9 个缺陷（每条都有回归用例）：

- **SSE 看门狗被心跳无限续命**：原实现只要 chunk 非空就重置计时器，上游「200 + 只发 `: keepalive`、正文永不吐」会永久挂住。现在只有真正的 `data:` 帧才续命，注释帧与空行不算正文。
- **非流式请求遇 SSE 会解析失败**：调用方 `stream:false` 但上游回事件流时，原样透传给 SDK。现在折回一个 `chat.completion`（含分段 `tool_calls` 拼接、`reasoning_content`、`usage`、`finish_reason`）。
- **上游 `Retry-After` 被丢弃**：原来一律用自己的固定值。现在数字秒只走数字分支（不被 `Date.parse` 误解析）、非数字才试 HTTP-date、缺失/0/负/非法回退默认，统一 clamp（限流 60s，额度 3600s）。
- **`credit limit exceeded` 被误判成临时限流**：额度词优先级低于限流词，导致余额耗尽被无限重试。现在强额度词优先，并且限流文案显式含 `rate limit`、额度文案同时含 `余额不足` + `credit`，对齐宿主按错误体文案分类的规则。
- **403 `provider_error` 被当权限错误**：上游把内部故障也写成 403，会让宿主搁置模型/账号。现在这类 403 → 502 + Retry-After；纯权限 403 仍原样透传。
- **续期记录丢 `uid`**：`renewalRecord` 没带 uid，使 refresh 里的跨账号守卫成为死代码。现在保留 uid。
- **Cookie 整串取错字段**：原来锚定第一对 `name=value`，粘贴完整 Cookie 头会取到无关字段。现在优先 `session_token`（含 `__Secure-`/`better-auth.` 前缀），否则在会话/令牌类 cookie 名里找。
- **Windows 凭据未命中不缓存**：每次 refresh 都白 spawn 一次 PowerShell。现在命中与未命中都缓存 30 秒。
- **额度缓存无上限 + 非 active 订阅仍报旧额度**：缓存按写入序淘汰（默认 8 条）；订阅非 active 时不再上报过期 meter，并给出明确错误文案。

其他：无凭据的 chat 请求本地直接 401（不再空跑一次上游）；relay 合并 `Request`/`init` 头并透传 `signal`；5xx 透传补 `Retry-After`。

质量门：**34 个单测 + 19 项静态自查全绿**。

## 1.0.0

- 独立实现（provider id `agentone` 不变）：只导出一个插件工厂，helper 全部移入 `src/`，`_internal` 只放纯函数。
- relay 重写：按响应 `content-type` 分路；200 JSON 错误信封归一；流式 model 归一；SSE 空闲看门狗 + cancel；改 body 删除 hop-by-hop 头；429 合成 `Retry-After` + 文案分类；`provider_error` 429→502；402/credit 文案→余额不足 429。
- 模型能力按真机实测：图片 / PDF 开启，五类模态布尔写全，`attachment:true`、`free:false`、`api.id` 正确。
- `stream_options.include_usage` 默认注入。
- usage：60s/5s TTL + inflight 去重；无 token 报 `kept`；数字解析拒绝 boolean / 数组 / 空白；余额窗口省略 `used`。
- 凭据：`access` 顶层；登录成功项无伪 `refresh`；refresh 合并语义且做 uid/account 双校验；单飞去重。
- 登录：三种方式；浏览器设备码轮询对 5xx/429/408 做有限退避而不是立即失败。
- Windows 本机导入：一次 PowerShell 批量读取 4 个 target，30 秒内缓存；缺失命令快速跳过。
- 并发闸门：`maxConcurrency: 1`（上游 3 并发实测总耗时 63s）。
- 质量门：19 个单测 + 14 项静态自查全绿。


## 1.0.23
