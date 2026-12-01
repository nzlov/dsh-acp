# dsh-acp

把 Codex、Antigravity 和其他 ACP v1 Agent 注册为 DeepSeek Harness 的模型提供方。通过 DSH 原生模型选择器在同一个会话中切换底座。

## 构建和配置

插件基于 DSH `0.2.2-rc.5` 和 Node.js 22.19 及以上版本。使用 `npm ci` 安装依赖，再用 `npm run build` 生成发布文件。将命令中的路径替换为本项目的绝对路径，执行 `dsh plugin --profile web add /absolute/path/to/dsh-acp` 安装。在该 profile 的 `cordis.patch.yml` 中配置插件条目。

```yaml
- id: dsh-acp
  config:
    agents:
      - id: codex
        command: codex-acp
      - id: agy
        command: agy
        args: [acp]
```

Codex 路由使用 `@agentclientprotocol/codex-acp` 提供的 `codex-acp` 命令，Antigravity 路由使用 `agy`。先用底座的登录流程完成认证，再在原生模型目录里选择 `acp-codex` 或 `acp-agy` 的模型。建议在当前回合结束后切换。已开始的请求使用当时选定的底座。底座注册项还支持 `args`、`env`、探测用 `cwd`、按模型定义的 `contextWindows` 和原生工具开关 `tools`。实际对话进程使用 DSH 会话工作区。可用 `startupTimeoutMs` 和 `turnTimeoutMs` 配置初始化和回合时限。

模型和推理档位来自底座公布的 ACP 会话选项。未公布模型选项的底座通过「底座默认模型」使用自己的默认设置。ACP v1 路由会明确拒绝无法应用的 `temperature`、`maxTokens` 和 `stop` 请求控制。标题和压缩等辅助请求使用单独的底座会话，需满足同样的请求能力。

插件从任意 ACP 底座的 [`usage_update`](https://agentclientprotocol.com/protocol/v1/prompt-turn#session-usage-updates) 读取上下文占用量和窗口。若底座在会话创建或选择模型时发布窗口，DSH 首次切换到该模型时就可检查是否需要压缩。回合中上报的占用量和窗口会即时更新原生上下文指示器，原生工具执行期间也能刷新。

只在回合中公布容量的底座可先从空白会话使用。Codex ACP 的首次切换可用本机 `codex debug models --bundled` 目录补齐容量。底座和目录均未提供容量时，可按模型配置 `contextWindows`，供 DSH 模型切换检查使用。

Web 输入框在模型名称左侧用一个菜单显示当前底座的可选设置。按钮显示已选值，例如 Codex 的「普通/默认」。模型与推理档位由 DSH 原生选择器保存。同一会话切回已用过的 ACP 模型时，会恢复该底座和模型最近选择且仍受支持的推理档位。主动选择「Default」会清除该模型的推理档位记忆。ACP 扩展选项按底座和模型记住最近选择，新会话会继承这些设置，已有会话的明确选择优先。设置从该模型的下一个 ACP 回合生效。

### 原生上下文指示器

对于 DSH `0.2.2-rc.5`，在同一份 profile 配置中添加以下条目。`name` 指向插件构建产物。

```yaml
- id: token-meter
  disabled: true
- insert:
    - id: token-meter-acp
      name: /absolute/path/to/dsh-acp/lib/token-meter.js
```

该入口调用当前安装的 DSH Token Meter，把 ACP 占用量接入 `contextPressure`。原生状态栏和弹窗显示底座上报的占用量与窗口，同一底座和模型的工具续步或回合中断期间也会沿用最近一次采样。嵌入式宿主可通过 `hostPackage` 提供 DSH 的 `package.json` 绝对路径。

## 会话与轨迹

同一底座按公布的 ACP 能力使用 `session/resume` 或 `session/load`。插件在底座确认处理输入后记录续接位置，续接时按消息 ID 发送未送达的输入。同一 DSH 回合中的子任务结果可继续发送给原 ACP 会话。内容相同但消息 ID 不同的输入会分别送达。

需要新建 ACP 会话时，插件从 DSH 历史和原生压缩摘要生成简短交接，优先摘录明确的用户约束、否定的方案和未决事项。交接可包含此前报告的进度、验证结果和产物引用。发送时附上本轮原始输入及触发本轮的子任务消息。完整记录可在原 DSH 会话查阅。图片按底座能力映射为 ACP 图片输入。

上下文预算优先使用 ACP 上报的容量和用量。预算不足时，已续接的会话优先使用底座公布的原生压缩命令。新建会话优先缩短交接。底座的请求限制可通过 `maxPromptRequestBytes` 和 `maxPromptTextCharacters` 配置。已识别的 Codex ACP 默认按 1,048,576 个文本字符检查。ACP 未提供模型 tokenizer 时，上下文预算使用估算值。

底座通过 `dsh` MCP 服务发起的请求走 DSH 原生工具执行与审批。原生 `tool/call` 和 `tool/result` 进入同一会话，工具结果返回给等待中的 ACP 回合。底座自行执行的工具、计划和上下文用量按 ACP 实报存入助手消息的重放元数据。底座主动发起的 ACP 工具审批请求由 DSH 审批服务处理一次性授权。底座内部工具的权限与沙箱由底座自身配置决定。

启用了 DSH 委派工具时，ACP 可通过 `dsh` MCP 使用 `subagent` 或 `subagent_fork`。使用程序化工具调用的会话通过 `run_code` 调用 SDK 公布的委派工具。DSH 创建并记录子会话，原生会话树和编队可显示子会话，子会话也可以使用 ACP 模型。DSH 会把跨 Agent 消息和子会话完成通知送入收件方当前的 ACP 回合。底座自行管理的子会话仍需单独的会话生命周期接入。[ACP 子会话协议](https://agentclientprotocol.com/protocol/v1/subagents)

底座通过 `usage_update.cost` 上报会话累计费用时，Web 输入框下方即时显示金额和原单位。挂载 `dsh-cost-meter` 后，底座在 `session/prompt` 响应中上报的 token 用量进入原生「本会话费用明细」，按费用插件对 `provider:model` 的价格配置结算。Codex ACP 上报的是整轮 token 用量，同一回合中的多次模型请求使用一条费用记录。

原生费用矩形图按计费步骤中记录的工具名归类。由 DSH 执行的工具进入工具步骤，底座自行执行的工具保留在 ACP 重放记录中。回合汇总计在该轮最后一个模型步骤，该步骤没有工具记录时归入「模型回复」。

## 本地验证

运行 `npm run check` 验证会话交接与用量转换。设定 `DSH_ACP_TEST_HOST` 为已安装的 `@deepseek-ai/dsh/package.json` 绝对路径，可同时验证原版 DSH 的用量实时刷新、模型切换、设置持久化和子会话。再设定 `DSH_ACP_TEST_COST_METER` 为已安装的 `dsh-cost-meter/package.json` 绝对路径，可验证费用明细。测试使用临时会话、临时账本和模拟 ACP 进程。
