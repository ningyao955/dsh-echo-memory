# dsh-echo-memory

> **一库双端、本地优先、透明可控的跨对话 & 跨 AI 记忆引擎**  
> 原生 **DeepSeek Harness (DSH)** Cordis 插件 + 标准 **MCP Server** + **DeepSeek 透明验证台**，共用同一份本地记忆库（默认 `~/.echo-memory`）。

---

## 核心特色

1. **一库双端（DSH 原生 + 标准 MCP 共用同一份记忆）**
   - 在 **DSH** 里作为原生 Cordis 插件运行：每轮 `agent/pre-step`（`step === 1`）自动检索注入，每轮 `turn/end` 自动复用 DSH 的 `ctx.llm` 后台提取更新（**零额外 API Key**），并注册 5 个原生工具。
   - 在 **Antigravity / Claude Desktop / Claude Code / Cursor** 里作为标准 **MCP Server**（`echo-memory-mcp`）挂载，读写同一份本地记忆库，并暴露 `memory://summary` 和 `memory://traces` 资源。
2. **抗腐烂记忆引擎（Anti-Rot）**
   - 三态合并（`ADD` / `UPDATE` / `REINFORCE` / `FORGET`）：新旧冲突自动覆盖并保留历史修订记录（`history[]`），重复表述只强化置信度不冗余堆积。
   - 作用域隔离（`global` vs 按目录生成的 `project:<slug>-<hash>`）+ 短期动态记忆 TTL 自动过期归档。
3. **完全透明 + 安全硬拦截**
   - 原子写入 `memories.json`（带跨进程文件锁 + `.bak` 滚动备份），同时自动同步渲染人类可读的 **`MEMORY.md`** 镜像。
   - 每次召回与提取都会记录命中分数、原因和耗时到 `traces.jsonl`。
   - **代码级隐私护栏**：落盘前硬拦截 API Key（`sk-`、`ghp_`、`AIza`、`AKIA`）、JWT、私钥、明文密码赋值、Luhn 校验银行卡号及身份证号。
4. **零外部依赖 & 中文友好检索**
   - 零运行时依赖、免原生 C++ 编译、免 Embedding API 费用。
   - 针对中文采用 **Bi-gram / Tri-gram / 单字 + 概念联想词表 + BM25 风格 IDF 加权 + 作用域亲和 + 时间衰减** 混合打分。

---

## 快速上手

### 1. 构建与运行测试

```bash
npm install
npm test
```

### 2. 用 DeepSeek 验证台立刻体验完整五步闭环

**离线演练模式（无需 API Key）：**
```bash
npm run lab:mock
```

**连接真实 DeepSeek API（推荐 `deepseek-chat`）：**
```powershell
$env:DEEPSEEK_API_KEY="sk-你的key"
npm run lab
```

在验证台里可以实时看到每轮对话的 **[1. 检索与注入溯源]** 与 **[2. 提取与合并结果]**，输入 `/new` 即可立刻模拟新对话验证跨会话召回，输入 `/md` 可直接查看生成的 `MEMORY.md`。

---

### 3. 接入 DeepSeek Harness (DSH)

本项目内置标准 `dsh.bundle.patch`（`./cordis.patch.yml`）及 `./dsh` 插件入口，可直接从 GitHub 安装到你的 DSH Profile：

```bash
dsh plugin add github:ningyao955/dsh-echo-memory
```

或从本地源码目录安装：

```bash
npm run build
dsh plugin add /path/to/dsh-echo-memory
```

*(如果你的 DSH 使用了自定义 profile，加上 `--profile <名称>`。)*

插件默认配置见 [`cordis.patch.yml`](./cordis.patch.yml)，支持配置 `dataDir`、`autoInject`、`autoExtract`、`maxInjectMemories`、`minScore`、`extractProvider`/`extractModel` 等参数。

---

### 4. 作为标准 MCP Server 接入其他 AI（共用同一份记忆）

在 Antigravity（`~/.gemini/config/mcp_config.json`）、Claude Desktop、Claude Code 或 Cursor 中添加：

```json
{
  "mcpServers": {
    "echo-memory": {
      "command": "node",
      "args": [
        "/path/to/dsh-echo-memory/dist/mcp/cli.js",
        "--client",
        "antigravity"
      ]
    }
  }
}
```

默认与 DSH 共享 `~/.echo-memory` 目录；如需指定独立目录，传入 `--data-dir <路径>` 或设置环境变量 `ECHO_MEMORY_DIR`。

---

### 5. 接入豆包电脑版 / 任意 HTTP MCP 客户端（Streamable HTTP 模式）

豆包桌面版（工作 / 本地电脑模式下的 **技能·连接器 → 新建自定义连接器**）使用 **Streamable HTTP MCP** 协议。一键启动本机 HTTP MCP 服务（与 DSH / stdio MCP 共用同一份 `~/.echo-memory`）：

```powershell
# 本地无鉴权启动（仅监听 127.0.0.1:3789）
npm run mcp:http

# 推荐：带 Bearer Token 鉴权启动
node dist/mcp/cli.js --http --port 3789 --client doubao --token "你自定义的密钥"
```

启动后即可获得：
* **MCP 地址**：`http://127.0.0.1:3789/mcp`
* **健康检查**：`http://127.0.0.1:3789/health`
* **自定义请求头**（如设置了 `--token`）：`Authorization: Bearer 你自定义的密钥`（也兼容 `X-API-Key`）

> 如豆包连接器要求公网 HTTPS 地址，可用 `cloudflared tunnel --url http://127.0.0.1:3789` 映射为临时 `https://xxx.trycloudflare.com/mcp`（**公网暴露时请务必加上 `--token` 鉴权**）。

---

## 提供的工具与资源

*(注：MCP 模式对外暴露带 `echo_` 前缀的防撞名工具，避免与豆包、Claude 等客户端内置记忆工具冲突；同时兼容无前缀调用。)*

| MCP 工具名 / DSH 工具名 | 类型 | 说明 |
| :--- | :--- | :--- |
| `echo_memory_save` / `memory_save` | Tool | 保存/去重强化/指定 ID 更新记忆（内置敏感信息拦截） |
| `echo_memory_search` / `memory_search` | Tool | 中文友好混合检索，返回得分与透明命中原因 |
| `echo_memory_update` / `memory_update` | Tool | 按 ID 更新内容、标签、置顶或过期时间，保留历史修订 |
| `echo_memory_forget` / `memory_forget` | Tool | 按 ID 或关键词永久遗忘记忆 |
| `echo_memory_list` / `memory_list` | Tool | 查看活跃记忆、统计信息与最近溯源记录 |
| `memory://summary` | MCP Resource | 实时 `MEMORY.md` 人类可读镜像 |
| `memory://traces` | MCP Resource | 最近的召回与提取溯源日志 |
