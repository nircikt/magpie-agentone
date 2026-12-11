# AgentOne

把 AgentOne（`agent-one.dev`）的账号接进 magpie：登录后用 `AgentOne Auto` 一个模型通道，服务端自动路由到上游模型。

## 功能

- 三种登录：浏览器设备码授权、从本机 AgentOne 客户端的凭据_store 导入（Windows 凭据管理器 / macOS 钥匙串 / Linux Secret Service）、粘贴 32 位 session token。
- 一个模型 `agent-one-auto`：支持工具调用、思路输出、文本 / 图片 / PDF 输入；服务端路由，响应里的 `model` 会被归一回 `agent-one-auto`。
- 额度卡片：套餐、credits 已用 / 总量、余额、重置时间，账号用邮箱区分。60 秒成功缓存 / 5 秒失败缓存 + 同 token 去重。
- 可靠性：按响应 `content-type` 分路；200 JSON 错误信封归一；上游 `429 provider_error` 改 502 + `Retry-After`；余额不足改 429 且错误体含「余额不足 / 充值」；SSE 空闲看门狗 + 提前取消；单账号并发闸门 1。
- Windows 凭据读取：一次 PowerShell 进程批量查询 4 个 target，30 秒内缓存。
- 不写 token 到文件；日志 / 测试 / 文档只出现长度或假 token。

## 安装

```bash
magpie plugin add github:nircikt/magpie-agentone
```

安装后执行 `magpie provider on agentone`（rm/add、off/on 之后 provider 会被置 off）。

## 使用

在 provider 列表里选 AgentOne 登录：本机装过 AgentOne 就选「本机导入」，否则选「浏览器登录」（或粘贴 token）。然后选 `AgentOne Auto` 开始对话。

## 自检

在仓库根目录运行：

```bash
node --test tests/*.test.mjs
node scripts/check.mjs
```

两个命令都离线、不联网、不花 credits。当前基线：**74 个单测 + 51 项静态自查**。

## 协议事实

- 网关：`https://www.agent-one.dev/api/openai-compat/v1`（OpenAI 兼容 Bearer）。
- 模型目录 `/models` 与 `/responses` 都是 404，只有一个静态模型；`clientHeaders` 只发 `user-agent`，鉴权只需 Bearer。
- 图片与 PDF 通过 `image_url` 的 data URI 传入；PDF 用 `data:application/pdf;base64,…` 放进 `image_url.image_url.url`。
- 会话不滑动续期，`expiresAt` 固定为登录 + 7 天；到期后 `refresh()` 只能在本机有新 token 时续期，否则需重新登录。
- 上游把内部故障伪装成 429 `provider_error`，耗时 25–42 秒且无 `Retry-After`；本插件把它改写成 502 并补 3 秒头。
- 流式是伪流式：首个 delta 可能晚于 14 秒，期间没有保活帧；空闲看门狗设为 30 秒，且只有真正的 `data:` 帧才续命（`: keepalive` 注释帧不算正文）。
- 调用方 `stream:false` 但上游回事件流时，插件会把 SSE 折回一个 `chat.completion`（含分段工具调用拼接与 usage）；非 200 的事件流先折出错误体再分类。
- 连接/首字节 45 秒上限（超时 504 + `Retry-After`），响应头到达后交给 30 秒 SSE 空闲看门狗；取消信号用 `AbortSignal.any` 全程传导。
- 额度接口 403 只报 `kept`（不打死账号），只有 401 才 `expired`；Polar 订阅金额是 cents，按 `/100` 显示。
