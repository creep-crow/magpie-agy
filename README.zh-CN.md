# Magpie Gateway Bridge

[English](README.md) · 简体中文 · [下载插件](https://github.com/creep-crow/magpie-agy/releases/latest)

在 [Antigravity](https://antigravity.google) 里通过 Magpie 网关调用外部模型。你可以让一个模型解释文件，请两个模型分别审阅同一段代码，也可以把开发和验收分配给不同成员。在 **Magpie 蜂群看板** 上能看到每个成员的进度、留言、验证结果和待合并文件。

Antigravity 继续使用自己的登录方式。插件在本机运行 stdio MCP 服务，将你指定的任务发往 Magpie。网关和外部模型访问权限需要另行准备。

## 安装

准备好带 `agy` 命令的 Antigravity、Node.js 20 或更高版本，以及已接入至少一个外部模型的 Magpie 网关。查看 Git 差异或使用独立工作树还需要安装 Git。插件已内置看板，无需另装 npm 运行时依赖。

```sh
agy plugin install https://github.com/creep-crow/magpie-agy/releases/latest/download/magpie-bridge.zip
```

如需手动安装，从[同一版本的下载页](https://github.com/creep-crow/magpie-agy/releases/latest)取回 `magpie-bridge.zip` 和 `SHA256SUMS.txt`。核对 ZIP 的 SHA-256 校验值，解压到空目录，在该目录中运行 `agy plugin install .`。

## 第一次审阅

1. 启动 Magpie。插件默认连接 `http://127.0.0.1:3425`。使用其他地址时，在启动插件的环境中设置[连接参数](#连接与数据存储)。
2. 在 Antigravity 输入 `/magpie`，或直接问“列出 Magpie 网关可用的外部模型”。从结果里选择模型 ID 或别名。
3. 试着说“请用 Magpie 只读审阅 README.md，找出安装步骤里漏掉的前提条件，标出对应行号。”
4. 想比较不同意见时，用 `magpie_council` 请两个可用模型分别审阅同一份文件。需要分工协作时，直接说“打开 Magpie 蜂群看板”。

| 需求 | MCP 工具 |
| --- | --- |
| 检查网关连接、修改偏好或管理已保存的会话 | `magpie_config` |
| 查看模型、供应商和模型别名 | `magpie_list_models` |
| 针对文件、指定行或支持的媒体附件提问 | `magpie_ask` |
| 批量处理独立问题，或让多个模型对照同一份材料回答 | `magpie_batch`、`magpie_council` |
| 在项目中执行任务，用返回的 `agentId` 继续上次工作 | `magpie_agent_task` |
| 创建由 1–8 个成员组成的蜂群、打开看板 | `magpie_swarm`、`open_magpie_swarm` |
| 查询进度、留言、重试、停止或合并 | `magpie_swarm_control` |

看板需要支持 MCP Apps 的客户端。只使用终端时，可以直接运行下方命令。

## 为不同成员分配任务

将下面的只读示例保存为解压目录下的 `swarm-spec.json`，将 `sol` 和 `opus` 换成网关中可用的模型。示例里的 `workspaceRoot` 指向当前目录，阅读者会先检查插件自身的中文说明，复核者再根据这份清单检查安装步骤。

```json
{
  "title": "检查安装说明",
  "workspaceRoot": ".",
  "allowWrite": false,
  "allowShell": false,
  "workers": [
    {
      "name": "reader",
      "role": "researcher",
      "model": "sol",
      "seedFiles": ["README.zh-CN.md"],
      "task": "列出 README.zh-CN.md 中安装所需的各项条件，注明行号。"
    },
    {
      "name": "reviewer",
      "role": "verifier",
      "model": "opus",
      "dependsOn": ["reader"],
      "task": "对照前置条件清单和 README.zh-CN.md 的安装命令，列出缺失的步骤。"
    }
  ]
}
```

在同一目录运行以下命令。把后两条命令中的 `SWARM_ID` 换成第一条返回的编号。

```sh
node scripts/mcp-server.mjs --cli swarm --spec swarm-spec.json --background
node scripts/mcp-server.mjs --cli swarm-status --id SWARM_ID
node scripts/mcp-server.mjs --cli swarm-status --id SWARM_ID --board --since 0
```

通过 `dependsOn` 指定前置成员后，当前成员会等待对方完成。你可以在看板上查看交接消息，或用 `@成员名` 补充要求。若有成员失败且蜂群仍在内存中，可调用 `magpie_swarm_control`，传入 `swarmId` 并将 `action` 设为 `retry`。通过 `workers` 指定要重试的失败成员。如果只剩磁盘快照，该操作不可用。

### 编辑、验证与合并

- 文件编辑需要 `allowWrite`。Shell 命令使用你的本机账号权限，即使关闭文件编辑也可能改动文件。只为可信任务启用 `allowShell`，或通过 `config.json`、CLI `--allow-cmd`/`--deny-cmd`、MCP 参数或蜂群启动表单配置受限的 `allowedCommands` 与 `deniedCommands`（采用最长前缀优先、等长拒绝，默认拦截 `rm`、`sudo`、`git push`、`curl | sh`、`Remove-Item`，并在受限策略下拦截复合命令与命令替换绕过）。`verifyCommand`（如 `npm test`）在未开启 `allowShell` 且 `allowedCommands` 为空时默认禁用，并且始终受当前生效的 `allowedCommands` / `deniedCommands` 策略约束；非零退出码会将成员标记为失败。
- 在 Git 项目中启用 `isolatedWorktree` 并保持 `autoMergeWorktrees` 关闭，即可先审阅再手动合并。使用独立工作树的后续成员可以在合并前检查前置成员的改动。
- 合并前先核对看板上的文件和验证结果。只有已完成的成员可以参与合并。若目标文件的基线已变、多人修改同一路径或本地改动产生冲突，先检查提示中的路径。写入中断后会尝试回滚，如有恢复失败，请保留提示中的备份。
- 停止蜂群时可能清理临时工作树。请先检查或备份尚未合并的文件。
- 可在终端 `agent` 命令传入 `--max-budget-usd <usd>`，或在 `magpie_agent_task` 与 `magpie_swarm`（顶层及单个成员）中设置 `maxBudgetUsd` 以启用硬性 USD 预算上限。触发预算上限停止时，隔离工作树会自动保留以便检查或合并。由于费用按每次 API 响应结算，并发执行中的成员最多可能超出蜂群总上限一个在途请求的费用。

## 终端命令

从插件解压目录运行。在子命令后加 `--help` 可查看选项。请把示例别名换成网关可用的模型，把 `AGENT_ID` 换成上一步返回的编号。

```sh
node scripts/mcp-server.mjs --cli doctor --json
node scripts/mcp-server.mjs --cli models --refresh
node scripts/mcp-server.mjs --cli ask --model sol --file README.zh-CN.md:1-20 "总结安装条件。"
node scripts/mcp-server.mjs --cli council --models sol,opus --file README.zh-CN.md "比较安装方式。"
node scripts/mcp-server.mjs --cli agent --model sol --cwd . --seed README.zh-CN.md "检查下载链接。"
node scripts/mcp-server.mjs --cli agent --resume AGENT_ID "只列出需要关注的链接。"
node scripts/mcp-server.mjs --cli swarm-list
node scripts/mcp-server.mjs --cli swarm-merge --help
```

## 连接与数据存储

| 环境变量 | 用途 |
| --- | --- |
| `MAGPIE_BASE_URL` | 网关地址，默认 `http://127.0.0.1:3425`。 |
| `MAGPIE_API_KEY` | 网关密钥，本机默认值为 `magpie`。密钥与网关来源绑定，协议、主机和端口都要匹配。 |
| `MAGPIE_ALLOWED_HOSTS` | 远程主机白名单，多个主机名或 `主机名:端口` 用逗号分隔。远程连接建议使用 HTTPS，通配符不能放行主机。 |
| `MAGPIE_DEFAULT_MODEL`、`MAGPIE_DEFAULT_EFFORT` | 默认模型为 `auto/gpt-6.2-sol`。未指定推理强度时沿用模型默认值。 |
| `MAGPIE_TIMEOUT_MS` | 请求超时毫秒数，默认 180000，可设为 5000–600000。 |
| `MAGPIE_EXCLUDE_PROVIDERS` | 额外排除的供应商。插件默认排除 Antigravity 上游。 |
| `MAGPIE_MAX_CONTEXT_BYTES`、`MAGPIE_MAX_SESSION_HISTORY_BYTES`、`MAGPIE_MAX_AGENT_HISTORY_BYTES` | 分别限制传入上下文、会话历史和代理历史的字节数。 |

插件支持 `/v1/responses`、`/v1/messages` 和 `/v1/chat/completions`。可用模型、用量明细及计费方式取决于网关和服务商。预估成本仅供参考，实际费用以账单为准。

**保护项目数据。** 任务描述、所选文件、项目规则、工具结果和看板留言可能发送给外部服务商。使用前请检查工作区内的 `AGENTS.md`、`GEMINI.md` 和 `.agents/rules/`，避免在提示词和附件中放入密钥。

配置、模型缓存、会话、成员状态和临时工作树保存在 `PLUGIN_DATA` 目录。未设置时依次使用 `MAGPIE_BRIDGE_DATA_DIR` 和 `~/.gemini/cache/magpie-bridge`。请妥善保管该目录及 `config.json` 中保存的凭据。若切换网关后找不到预期模型，先核对连接地址和主机白名单，再执行 `models --refresh`。

[MIT 许可证](LICENSE)
