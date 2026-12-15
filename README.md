# magpie-agentone

把 AgentOne（`agent-one.dev`）账号接入 magpie。提供 `agentone/agent-one-auto` 自动路由模型，支持工具调用、推理、文本 / 图片 / PDF 输入和额度查看。

安装：

```powershell
magpie plugin add github:nircikt/magpie-agentone
magpie provider on agentone
```

在 Provider 列表中选择 AgentOne 登录：优先「从本机导入」已有登录态，也可用「浏览器登录」或 session token。登录后选择 `AgentOne Auto` 即可使用。

验证：`magpie plugin list`、`magpie providers`、`magpie provider test agentone`、`magpie models`。预期提供 1 个模型：`agentone/agent-one-auto`。

开发检查：`node scripts/check.mjs && node --test tests/*.test.mjs`。两项检查均离线运行，不消耗 credits。
