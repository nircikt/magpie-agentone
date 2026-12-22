# magpie-agentone

把 AgentOne（`agent-one.dev`）账号接入 magpie。提供 `agentone/agent-one-auto` 自动路由模型，支持工具调用、推理、文本 / 图片 / PDF 输入和额度查看。

安装：

```powershell
magpie plugin add github:nircikt/magpie-agentone
magpie provider on agentone
```

在 Provider 列表中选择 AgentOne 登录：优先「从本机导入」已有登录态，也可用「浏览器登录」或 session token。登录后选择 `AgentOne Auto` 即可使用。

续期说明：本插件不是独立 OAuth 客户端，不会签发 refresh token。自动续期只读取本机 AgentOne 桌面端保存的登录候选，经厂商校验确认仍属于原账号且有效期更晚后才更新插件凭据；因此本机没有有效候选时，请重新登录 AgentOne 桌面端后重试。明确的失效答复会提示重新登录；网络、限流、服务端或候选异常只报告本次未更新并保留原凭据，不会把暂时故障当成退出登录。额度读取与界面展示由宿主解释，文件安装不等于已运行进程加载了新版本。

验证：`magpie plugin list`、`magpie providers`、`magpie provider test agentone`、`magpie models`。预期提供 1 个模型：`agentone/agent-one-auto`。

开发检查：`node scripts/check.mjs && node --test tests/*.test.mjs`。两项检查均离线运行，不消耗 credits。
