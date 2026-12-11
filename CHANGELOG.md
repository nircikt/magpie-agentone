# CHANGELOG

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
