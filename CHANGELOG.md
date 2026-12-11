# CHANGELOG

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
