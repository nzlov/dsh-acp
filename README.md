# dsh-acp

在 DeepSeek Harness 的同一会话中使用 ACP 底座。

## 安装

支持 DSH `>=0.2.2-rc.5`（已验证 `0.4.0-rc.1`），Node.js 版本以所用 DSH 版本的要求为准。

```sh
dsh plugin --profile web add @nzlov/dsh-acp
```

插件不再随附桥接器。升级前如果依赖插件自带的桥接器，请按需单独安装。已有「使用」一节列出的 ACP 命令时，确保 DSH 的 `PATH` 能找到它即可。

| 底座 | 缺少桥接器时执行 |
| --- | --- |
| Codex | `npm install -g @agentclientprotocol/codex-acp@2.14.0` |
| Claude | `npm install -g @agentclientprotocol/claude-agent-acp@0.117.1` |
| Pi | `npm install -g pi-acp@0.0.36` |

Antigravity 和 OpenCode 直接使用各自的 CLI。

## 使用

1. 按底座要求完成登录。
2. 在 DSH Web「设置 → ACP」点击「重新扫描」，启用所需底座。
3. 在输入框的模型选择器中选择模型。

| 底座 | ACP 命令 |
| --- | --- |
| Codex | `codex-acp` |
| Claude | `claude-agent-acp`、`claude-code-acp` |
| Pi | `pi-acp`、`openma-pi-acp` |
| Antigravity | `agy acp` |
| OpenCode | `opencode acp` |

`pi-acp` 使用 `PATH` 或 `~/.local/bin/pi` 中已有的 Pi，其他位置可在「编辑参数」中设置 `PI_ACP_PI_COMMAND`。`openma-pi-acp` 可用 `PI_ACP_PI_PACKAGE_DIR` 指定 Pi SDK 目录。

## 配置

在「设置 → ACP」可编辑底座命令、参数和环境变量，也可添加自定义 ACP 程序。底座公布匹配的权限选项时自动映射，手动填写的「权限映射」优先。

每个 CLI 首次请求成功后，模型列表和模型能力会缓存到 DSH 重启。点击对应程序的「刷新模型」可更新列表，模型能力在下次使用时重新读取。刷新失败时保留原缓存。

「注入 DSH 提示词」仅控制是否注入 DSH 原有系统提示词。新会话交接摘要、重启恢复证据和自动唤醒消息仍会按需发送。

### 手动配置

编辑 `$DSH_HOME/profiles/web/cordis.patch.yml`。`DSH_HOME` 默认为 `~/.dsh`。[默认补丁](./cordis.patch.yml)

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

### 升级上下文显示

曾手动配置旧版指示器时，从补丁中移除禁用原生 `token-meter` 的条目和添加 `token-meter-acp` 的条目，再重启 DSH 以恢复原生指示器。

## 本地验证

运行 `npm ci` 和 `npm run check`。从源码安装时，运行 `npm pack`，再把安装命令中的包名替换为生成的 `.tgz` 绝对路径。
