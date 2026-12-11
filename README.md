# dsh-acp

把 Codex、Antigravity 和其他 ACP v1 Agent 注册为 DeepSeek Harness 的模型提供方。通过 DSH 原生模型选择器在同一个会话中切换底座。

## 安装

需要 DSH `0.2.2-rc.5` 和 Node.js `22.19.0` 或以上版本。使用 npm 包安装到 Web profile。

```sh
dsh plugin --profile web add @nzlov/dsh-acp
```

从源码打包时，依次运行 `npm ci` 和 `npm pack`，再把命令中的包名换成生成的 `.tgz` 文件的绝对路径。安装后可在 Web 侧栏的「插件 → 已安装」管理它。

请先在本机安装要使用的 ACP 程序，按对应底座的流程完成登录，并确保命令在 DSH 进程可见的 `PATH` 中。Windows 支持 `.cmd` 和 `.bat` shim。

Web profile 启动时，插件会从 DSH 进程的 `PATH` 扫描以下五类底座。`agents` 为空时，检测到的底座默认启用，可用模型会出现在 DSH 原生模型选择器。

- Codex 使用 `@agentclientprotocol/codex-acp` 提供的 `codex-acp`。
- Antigravity 使用 `agy acp`。
- Claude 使用 `claude-agent-acp` 或 `claude-code-acp`。
- OpenCode 使用 `opencode acp`。
- Pi 使用 `pi-acp` 或 `openma-pi-acp`，注册为 `acp-pi`。

### Pi

Pi 路由复用本机已有的 Pi 运行时、登录和模型配置。`pi-acp` 在 `PATH` 中查找 `pi`，也可用 `PI_ACP_PI_COMMAND` 指定可执行文件。[pi-acp 文档](https://github.com/svkozak/pi-acp#readme)

`openma-pi-acp` 加载已安装的 Pi SDK，支持接收 DSH 传入的 MCP 工具。使用非标准安装位置时，可用 `PI_ACP_PI_PACKAGE_DIR` 指定 SDK 包目录。[openma-pi-acp 文档](https://github.com/openma-ai/pi-acp#readme)

两种命令都可用时，自动发现优先选择 `pi-acp`。可在「设置 → ACP」更改命令及底座环境变量。DSH 进程中的 `PI_CODING_AGENT_DIR` 会随启动传给桥接器，底座配置可以覆盖它。

## 配置

在 DSH Web「设置 → ACP」查看扫描结果、重新扫描、启用或停用单个程序、编辑命令及参数，也可以添加自定义 ACP 程序。保存后即时生效。

「注入 DSH 提示词」默认开启，应用于当前配置档的所有 ACP 底座。关闭后，ACP 对话请求只发送待投递的输入正文和附件，跨底座或续接失败时也只发送本轮输入。保存后的设置从下一次构建 ACP 请求时生效。

### 手动配置

在 Web profile 的 `$DSH_HOME/profiles/web/cordis.patch.yml` 中覆盖 `dsh-acp` 条目的配置。`DSH_HOME` 默认为 `~/.dsh`，对应路径是 `~/.dsh/profiles/web/cordis.patch.yml`。插件包内的 [cordis.patch.yml](./cordis.patch.yml) 提供默认配置，DSH 随后应用 profile 补丁。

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

设置非空的 `agents` 列表后，未列入的扫描项可在设置页单独启用。在原生模型选择器里可选择 `acp-codex`、`acp-agy` 等提供方的模型。建议在当前回合结束后切换。已开始的请求使用当时选定的底座。

底座注册项还支持 `env`、探测用 `cwd` 和按模型定义的 `contextWindows`。实际对话进程使用 DSH 会话工作区。可用 `startupTimeoutMs` 和 `turnTimeoutMs` 配置初始化和回合时限。在 `config` 下设置 `injectDshPrompt: false` 可关闭提示词注入，Web 设置中已保存的值优先。

底座子进程继承启动和读取本机登录配置所需的环境。通过环境变量向底座提供 API 凭证或其他自定义设置时，在对应底座的 `env` 中配置。原生 DSH 工具桥接始终启用，有可用的原生工具时会通过 `dsh` MCP 提供给底座。旧配置中的 `tools: false` 会自动忽略。

### 模型与会话选项

模型和推理档位来自底座公布的 ACP 会话选项。未公布模型选项的底座通过「底座默认模型」使用自己的默认设置。ACP v1 路由会明确拒绝无法应用的 `temperature`、`maxTokens` 和 `stop` 请求控制。标题和压缩等辅助请求使用单独的底座会话，需满足同样的请求能力。

插件从任意 ACP 底座的 [`usage_update`](https://agentclientprotocol.com/protocol/v1/prompt-turn#session-usage-updates) 读取上下文占用量和窗口。若底座在会话创建或选择模型时发布窗口，DSH 首次切换到该模型时就可检查是否需要压缩。回合中上报的占用量和窗口会即时更新原生上下文指示器，原生工具执行期间也能刷新。

只在回合中公布容量的底座可先从空白会话使用。Codex ACP 的首次切换可用本机 `codex debug models --bundled` 目录补齐容量。底座和目录均未提供容量时，可按模型配置 `contextWindows`，供 DSH 模型切换检查使用。

Web 输入框在模型名称左侧用一个菜单显示当前底座的可选设置。按钮显示已选值，例如 Codex 的「普通/默认」。使用 AGY 路由时，扩展选项左侧会额外显示 Gemini 的 5h/周订阅剩余额度，点击弹窗可查看全部分组的额度明细与重置时间，并支持手动刷新。在 DSH 原生模型选择器里设置推理档位。插件按底座和模型保存最近明确选择的档位，新建、重新打开会话和切回模型时恢复仍受支持的档位。当前会话为该模型记录的档位优先，主动选择「Default」也会保留。ACP 扩展选项按底座和模型记住最近选择，新会话会继承这些设置，已有会话的明确选择优先。设置从该模型的下一个 ACP 回合生效。

在 DSH 输入框键入 `/` 可查看当前 ACP 底座通过 `available_commands_update` 公布的指令。选中带参数的指令后，输入框显示底座提供的提示。例如，底座公布 `review` 时可直接输入 `/review src/`。切换底座或模型后，菜单随当前会话更新。[ACP 斜杠指令协议](https://agentclientprotocol.com/protocol/v1/slash-commands)

DSH 已占用的名字保留给原生命令。例如，同时有两种压缩命令时，`/compact` 执行 DSH 压缩，`/acp-compact` 调用 ACP 的 `/compact`。插件使用底座原名发送指令，保留参数中的空格和换行。带参数的指令可随附图片或文件，沿用当前模型的附件处理方式。回复、工具调用和审批都在当前会话中进行。

### 会话权限

每次打开或续接 ACP 会话时，插件读取 DSH 会话的有效沙箱模式和审批策略。通过 DSH 权限菜单切换后，下一轮启动的底座使用新权限。已在执行的底座进程沿用启动时的权限。

| DSH 沙箱 / 审批 | Codex ACP | Antigravity ACP |
| --- | --- | --- |
| `read-only` / `ask` 或 `never` | `read-only` | AGY 没有原生只读沙箱，报错并等待切换权限或底座 |
| `workspace-write` / `ask` 或 `never` | `workspace-write` | 启用终端沙箱，关闭跳过审批 |
| `danger-full-access` / `ask` | `workspace-write`，沙箱外执行可申请审批 | 关闭终端沙箱和跳过审批，继续按 AGY 审批规则处理 |
| `danger-full-access` / `never` | `agent-full-access` | 关闭终端沙箱，启用 `--dangerously-skip-permissions` |
| DSH Auto review | `agent`，使用 Codex 自身的自动审核 | 启用终端沙箱，关闭跳过审批 |

Codex 和 AGY 发出的 ACP 审批仍由 DSH 处理。DSH 的 `ask` 请求确认，`never` 拒绝审批请求。底座自身的配置、命令规则及受管理权限也会参与执行判断。AGY 的模型和选项探测始终启用终端沙箱和审批。

Claude、OpenCode、Pi 和自定义程序等通用底座在 DSH 默认的受限权限下，需要配置 `permissionOptions`，将当前 `沙箱模式:审批策略` 映射到底座公布的选项。选项值支持字符串和布尔值。DSH Auto review 可用 `auto:ask` 或 `auto:never` 匹配。`permissionOptions` 也可用于指定 Codex 的自定义权限 profile。

下面假定自定义程序 `my-agent-acp` 用 `execution` 和 `confirm` 分别控制执行范围和审批。请按底座实际公布的选项 ID 和取值修改。已有 `agents` 列表时，将示例底座条目加入该列表。

```yaml
- id: dsh-acp
  config:
    agents:
      - id: my-agent
        command: my-agent-acp
        permissionOptions:
          'read-only:ask':
            execution: read
            confirm: true
```

插件优先用 `session/set_config_option`，仅公布旧版 `modes` 时可为 `mode` 使用 `session/set_mode`。缺少限制权限的映射或底座未接受设置时，本轮在发送输入前返回错误。未配置映射的通用底座在「完全权限」（`danger-full-access:never`）下沿用自己的权限配置，仍可向 DSH 发起单次审批请求。

### 原生上下文指示器

对于 DSH `0.2.2-rc.5`，在同一份 Web profile 补丁中添加以下条目。从本地源码目录开发时，`name` 也可使用构建后的 `lib/token-meter.js` 的绝对路径。

```yaml
- id: token-meter
  disabled: true
- insert:
    - id: token-meter-acp
      name: '@nzlov/dsh-acp/token-meter'
```

该入口调用当前安装的 DSH Token Meter，把 ACP 占用量接入 `contextPressure`。原生状态栏和弹窗显示底座上报的占用量与窗口，同一底座和模型的工具续步或回合中断期间也会沿用最近一次采样。嵌入式宿主可通过 `hostPackage` 提供 DSH 的 `package.json` 绝对路径。

## 会话与轨迹

同一底座按公布的 ACP 能力使用 `session/resume` 或 `session/load`。插件在底座确认处理输入后记录续接位置，续接时按消息 ID 发送未送达的输入。同一 DSH 回合中的子任务结果可继续发送给原 ACP 会话。内容相同但消息 ID 不同的输入会分别送达。

DSH Web 宿主重启后，插件自动在原会话开启一轮，继续因宿主退出而中断的普通 ACP 回合。恢复优先接回原底座的会话，旧会话失效时使用交接摘要。已尝试发送的输入按消息 ID 去重，恢复消息会要求核对已启动的命令和文件修改。用户主动停止的回合按停止结果结算。DSH 子代理管理器在收到投递时唤醒子会话。

需要新建 ACP 会话时，插件从 DSH 历史和原生压缩摘要生成简短交接，优先摘录明确的用户约束、否定的方案和未决事项。交接可包含此前报告的进度、验证结果和产物引用。发送时附上本轮普通输入及触发本轮的子任务消息。重建时按消息 ID 跳过底座已经确认的斜杠指令。完整记录可在原 DSH 会话查阅。图片按底座能力映射为 ACP 图片输入。

上下文预算优先使用 ACP 上报的容量和用量。预算不足时，已续接的会话优先使用底座公布的原生压缩命令。新建会话优先缩短交接。底座的请求限制可通过 `maxPromptRequestBytes` 和 `maxPromptTextCharacters` 配置。已识别的 Codex ACP 默认按 1,048,576 个文本字符检查。ACP 未提供模型 tokenizer 时，上下文预算使用估算值。

底座通过 `dsh` MCP 服务发起的请求走 DSH 原生工具执行与审批。原生 `tool/call` 和 `tool/result` 进入同一会话，工具结果返回给等待中的 ACP 回合。计划和上下文用量按 ACP 实报存入助手消息的重放元数据。

启用了 DSH 委派工具时，ACP 可通过 `dsh` MCP 使用 `subagent` 或 `subagent_fork`。使用程序化工具调用的会话通过 `run_code` 调用 SDK 公布的委派工具。DSH 创建并记录子会话，原生会话树和编队可显示子会话，子会话也可以使用 ACP 模型。DSH 会把跨 Agent 消息和子会话完成通知送入收件方当前的 ACP 回合。

插件记录 AGY Headless 和 Codex ACP 自建子会话的历史和逐笔用量。AGY 读取底座的 JSONL 转录，Codex 核对父子线程后读取 App Server 已保存的轮次和条目，并用本地 Rollout Trace 取得独立用量。历史和用量保存在当前 DSH profile 的插件存储中，按源记录 ID 更新并对请求 ID 去重。

底座自建子会话的逐笔记录保留可核实的模型和 token 分项，独立于父会话的原生费用。AGY 和 Codex 的当前子会话接口没有逐笔实报金额。由 DSH 委派的子会话沿用原生会话统计。

底座通过 `usage_update.cost` 上报会话累计费用时，Web 输入框下方即时显示金额和原单位。会话创建时已收到的占用和费用也会在首个请求开始时显示。挂载 `dsh-cost-meter` 后，底座提供的 token 用量进入原生「本会话费用明细」。同一 DSH 步骤内的多笔用量按 token 分项合计。费用插件优先按配置的模型结算，Codex ACP 提供唯一响应模型时可用其匹配备用价格。

Codex ACP 和 AGY Headless 在请求运行期间向 DSH 会话投影推送已完成的调用数和 token，工具等待期间也会更新。当前路由在 `dsh-cost-meter` 中显式配置固定自定义单价时，投影还提供估算金额。正式账单在 ACP 请求返回并完成用量对账后更新。

Codex ACP 的逐请求用量通过本地 Rollout Trace 获取。插件使用录制对应的 Codex CLI 还原当前回合，按请求 ID 保存模型、token 和能核对的工具关联。临时 trace 可含提示和工具数据，会话进程结束时清理。原生 ACP 汇总是 trace 不可用或用量对账失败时的计费来源。

无需宿主审批且权限兼容的 AGY 纯文本新回合通过 Headless `stream-json` 在同一远端会话中执行，并按会话 ID 和步骤索引保存已完成步骤的用量。需要 DSH 审批、DSH MCP 桥接、发送附件或执行 ACP 斜杠命令的回合继续使用 ACP。Headless 计费用量来自步骤事件，上下文占用则在回合结束后尝试通过 ACP 采样。

原生费用矩形图按 DSH 计费步骤中的原生工具名归类。当前费用插件按 DSH 步骤聚合，一个 ACP 回合内已经执行完毕的多个底座请求仍共享同一步骤。DSH 会话日志的用量记录提供 `granularity`，其中 `request` 是逐模型请求，`step` 是底座执行步骤，`prompt` 是回合汇总。较早写入的记录可能没有该字段。AGY Headless 单独上报工具和计费步骤，公开事件没有可用于归账的关联 ID。只上报上下文占用或累计金额的底座没有逐次 token 费用条目。

## 本地验证

运行 `npm run check` 验证会话交接与用量转换。设定 `DSH_ACP_TEST_HOST` 为已安装的 `@deepseek-ai/dsh/package.json` 绝对路径，可同时验证原版 DSH 的斜杠指令发现与执行、用量实时刷新、模型切换、设置持久化、子会话和跨进程重启恢复。再设定 `DSH_ACP_TEST_COST_METER` 为已安装的 `dsh-cost-meter/package.json` 绝对路径，可验证费用明细。测试使用临时会话、临时账本和模拟 ACP 进程。
