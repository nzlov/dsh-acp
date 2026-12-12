# dsh-acp

在 DeepSeek Harness 的同一会话中使用 ACP 底座。

## 安装

需要 DSH `0.2.2-rc.5` 和 Node.js `22.19.0` 或以上版本。

```sh
dsh plugin --profile web add @nzlov/dsh-acp
```

Codex、Claude 和 Pi 的桥接器随插件安装。使用 Antigravity 或 OpenCode 时，把对应 CLI 加入 DSH 的 `PATH`。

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

在「设置 → ACP」可编辑底座命令、参数和环境变量，也可添加自定义 ACP 程序。受限会话可在「权限映射」中填写底座支持的 `permissionOptions`。

要关闭 DSH 提示词，在同一页关闭「注入 DSH 提示词」。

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

### 原生上下文指示器

在同一份补丁中添加以下条目。

```yaml
- id: token-meter
  disabled: true
- insert:
    - id: token-meter-acp
      name: '@nzlov/dsh-acp/token-meter'
```

## 本地验证

运行 `npm ci` 和 `npm run check`。从源码安装时，运行 `npm pack`，再把安装命令中的包名替换为生成的 `.tgz` 绝对路径。
