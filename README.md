# Magpie Gateway Bridge (`magpie-bridge`)

让 **Google Antigravity (AGY)** 在保持官方账号原生登录、完整使用 AGY 原生订阅模型且 **100% 遵守服务条款（ToS）** 的前提下，以极低延迟直接调用本地 **Magpie** 网关（默认 `http://127.0.0.1:3425`）接入的其他第三方供应商模型（如 `codex`、`cpa`、`ai-studio`、OpenRouter 等）。

---

## 核心设计原则

1. **严格合规（ToS Safe）**：Antigravity 保持官方原生登录，无需在 Magpie 中登录 AGY；代码层内置 `tosBlockedProviders` 护栏（自动拦截 `agy` / `antigravity` 上游路由）。
2. **尊重模型原生默认参数与标准 1x 用量**：
   - **不篡改默认推理强度**：未显式指定 `reasoningEffort` 时不注入覆盖参数，100% 沿用模型在 Magpie 上的原生默认推理档位。
   - **绝不默认开启 Fast 加速层**：`priority` / `ultrafast` 会消耗 1.5x~2x 用量配额，仅在用户明确指定 `serviceTier` 时按需启用。
3. **纯架构层全链路提速**：
   - **免读 Schema 首轮直调**：`rules/AGENTS.md` 内联精简签名，省去首次调用前读取磁盘 Schema 的整轮往返。
   - **`TCP_NODELAY` 长连接池 + 增量 SSE 流式传输**：复用 `127.0.0.1` 持久连接、禁用 Nagle 算法，实时统计 `TTFT` 与总耗时，首包前遇 `429`/`5xx` 自动平滑切换同模型其他合规路由。
   - **启动预热 + 三级模型缓存（L1 内存 + SWR 静默刷新 + L2 磁盘缓存）**：消除每次请求前的 `/v1/models` 阻塞往返。
   - **并发读盘 + `mtime` LRU 切片缓存 + Council 零拷贝共享**：直接传文件路径切片（`src/app.ts:10-120`），多模型会审仅读盘一次。
   - **`magpie_batch` 并发批处理 & 外部智能体首轮文件树预注入**：单次调用并发处理最多 12 个独立子任务；`magpie_agent_task` 第 0 轮预置目录树与 `seedFiles` 并支持 `Promise.all` 多工具并发。

---

## 一键安装

### 方式一：直接从 GitHub 仓库安装（推荐）

```bash
agy plugin install https://github.com/creep-crow/magpie-agy
```

### 方式二：从 GitHub Releases 下载打包好的 `.zip` 安装

```bash
agy plugin install https://github.com/creep-crow/magpie-agy/releases/latest/download/magpie-bridge.zip
```

### 方式三：克隆到本地校验并安装

```bash
git clone https://github.com/creep-crow/magpie-agy.git
cd magpie-agy
agy plugin validate --strict .
agy plugin install .
```

---

## MCP 工具集（`magpie-bridge_gateway`）

| 工具名 | 功能说明 |
| :--- | :--- |
| `magpie_ask` | 单模型流式直调，支持 `files` 行号切片与图片/音频附件、`sessionId` 多轮会话记忆、`saveToFile` 落盘，以及可选显式 `reasoningEffort` / `serviceTier`。 |
| `magpie_batch` | 单次工具调用内并发执行 2~12 个独立提问或文件分析任务。 |
| `magpie_council` | 共享单次预读上下文，并发请求 2~6 个外部模型进行交叉代码审查或方案对比。 |
| `magpie_agent_task` | 首轮预置工作区文件树与 `seedFiles`、支持 `read_files_batch` 与多工具并发的外部模型自主循环。 |
| `magpie_list_models` | 0ms SWR 缓存查看网关模型、推理档位、可选加速层与内置别名（`sol`, `astra`, `terra`, `opus`, `sonnet`, `haiku`, `fable`, `flash`）。 |
| `magpie_config` | 网关健康自检（`doctor`）、持久化配置更新（`baseUrl`, `apiKey`, `defaultModel`, `aliases`）与会话管理。 |

---

## 命令行直调模式（支持终端与 `/swarm` Worker）

```bash
# 网关连通性与合规状态自检
node ./scripts/mcp-server.mjs --cli doctor

# 列出可用模型
node ./scripts/mcp-server.mjs --cli models

# 携带本地代码切片直接向外部模型提问（保持模型原生默认推理强度与 1x 标准用量）
node ./scripts/mcp-server.mjs --cli ask --model sol --file plugin.json "检查这个插件清单"

# 如需显式指定推理强度或加速层
node ./scripts/mcp-server.mjs --cli ask --model sol --effort xhigh --tier priority "深度分析并发边界"
```

---

## 自定义配置优先级

1. **环境变量**：`MAGPIE_BASE_URL`（默认 `http://127.0.0.1:3425`）、`MAGPIE_API_KEY`（默认 `magpie`）、`MAGPIE_DEFAULT_MODEL`（默认 `auto/gpt-6.2-sol`）、`MAGPIE_DEFAULT_EFFORT`（默认留空，沿用模型原生默认值）、`MAGPIE_TIMEOUT_MS`（默认 `180000`）。
2. **持久化配置**（`${PLUGIN_DATA}/config.json`）：可在对话中通过 `magpie_config` 动态更新，插件升级不会覆盖。
