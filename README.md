# Magpie Gateway Bridge (`magpie-bridge` v1.2)

让 **Google Antigravity (AGY)** 在保持官方账号原生登录、完整使用 AGY 原生订阅模型且 **100% 遵守服务条款（ToS）** 的前提下，以**零前置探测轮次、无中间壳套娃**的方式直接把编码、重构、测试和并发 Swarm 任务指派给本地 **Magpie** 网关（默认 `http://127.0.0.1:3425`）上的第三方供应商模型。

---

## v1.2 核心突破：解决“无法直接指派”与“读 Skill 耗时”

1. **彻底消除前置读 Skill / 读 Schema / 查模型耗时（首轮直接执行，立省 10~25 秒）**
   - `skills/magpie/SKILL.md` 开启 `disable-model-invocation: true`：仅在你手动输入 `/magpie` 时触发，平时提到 Magpie 或 `gpt-6.2-astra` 时 **AGY 绝不再浪费一整轮去读 `SKILL.md`**。
   - 新增 **`SessionStart` 毫秒级启动快照 Hook**（`hooks.json` -> `scripts/session-hook.mjs`）：会话初始化时自动在 `<15ms` 内注入当前在线的 Magpie 模型清单与 CLI 路径，省掉首次 `magpie_list_models` 轮次。
   - `rules/AGENTS.md` 内联全部 7 个工具的精简 Schema，零轮次直调 `call_mcp_tool`。

2. **新增原生并行蜂群 `magpie_swarm`（直接由 Magpie 模型并行改代码 + 跑测试，告别 AGY Swarm 双层套娃）**
   - 过去在原生 `/swarm` 里让 Gemini Worker 通过 CLI 调 Magpie，每一步都要经过“AGY Gemini 思考 -> CLI 启动 -> Magpie 思考 -> Gemini 解析并改文件”的双重延迟。
   - 现在 AGY 只需调用一次 **`magpie_swarm`**，即可直接并行拉起 **1~8 路原生 Magpie 编码 Worker**（如 3 路 `auto/gpt-6.2-astra` 并发开发不同模块），每路直接具备：
     - `read_files_batch` / `search_text` / 首轮自动目录树 + `seedFiles`
     - `apply_edits`（单文件多块原子编辑）/ `edit_file` / `write_file`
     - `run_command`（`allowShell: true`，工作区受限构建与单测）
     - `verifyCommand`（修改完自动执行回归命令，失败自动把报错喂回模型自愈！）
   - 后台非阻塞派发子智能体 `magpie-worker` 已切换为 **`flash_lite`**（`<1s` 极速路由，彻底告别 `Neon XHigh` 思考外壳开销）。

3. **保持原生默认推理强度 & 标准 `1x` 用量 + 全链路低延迟传输**
   - **绝不默认开启 Fast 加速层**：`priority`/`ultrafast` 仅在显式指定 `serviceTier` 时启用，避免隐性 `1.5x`~`2x` 额度消耗。
   - **不改模型原生默认推理强度**：未传 `reasoningEffort` 时保持留空。
   - 底层保留 `TCP_NODELAY` Keep-Alive 长连接池、增量 SSE 流式解析、L1/SWR/L2 三级模型缓存、并发读盘 + `mtime` LRU 切片缓存与 `agy/*` ToS 上游阻断护栏。

---

## 一键安装

```bash
# 从 GitHub 仓库直接安装（或升级）
agy plugin install https://github.com/creep-crow/magpie-agy

# 或从 GitHub Releases 下载 zip 包安装
agy plugin install https://github.com/creep-crow/magpie-agy/releases/latest/download/magpie-bridge.zip
```

---

## 7 大 MCP 工具集（`magpie-bridge_gateway`）

| 工具名 | 适用场景 |
| :--- | :--- |
| `magpie_swarm` | **原生多路并行蜂群**：1 次调用并行拉起 1~8 路 Magpie 外部编码/审查 Worker（支持读写文件、Shell 构建测试与自动自愈回归）。 |
| `magpie_agent_task` | **单路自主编码代理**：直接把单模块开发、重构、排查任务交给外部模型（支持 `apply_edits`、`allowShell`、`verifyCommand`）。 |
| `magpie_ask` | 单模型流式问答/审查，支持 `files` 行切片与多模态附件、`sessionId` 多轮记忆、`saveToFile` 落盘。 |
| `magpie_batch` | 单次调用并发执行 2~12 个独立子提示词或文件分析任务。 |
| `magpie_council` | 单次读盘零拷贝共享，并发请求 2~6 个外部模型交叉审查。 |
| `magpie_list_models` | 0ms SWR 缓存查询可用外部模型与快捷别名（`sol`, `astra`, `terra`, `opus`, `sonnet`, `haiku`, `fable`, `flash`）。 |
| `magpie_config` | 网关健康自检（`doctor`）、持久化配置管理与多轮会话清理。 |
