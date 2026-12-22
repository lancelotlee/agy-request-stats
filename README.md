# AGY Request Stats

本地零依赖的 Google Antigravity 模型请求统计插件，原生提供右侧边栏可视化看板与只读 MCP 查询工具，覆盖 7 大核心统计维度：

1. **请求次数**：支持区分 `主会话 / 子智能体`，并支持 `当前会话 / 全部会话` 与时间窗口（`今日 / 24h / 7天 / 30天 / 全部`）正交筛选。
2. **Tokens**：细分未缓存输入、缓存读取、缓存写入与输出 Tokens。
3. **缓存命中**：展示缓存命中率与缓存节省金额（基于 `cache_read / (uncached_input + cache_read)`）。
4. **费用（按 API 计费估算）**：自动同步 Antigravity 当前内置模型列表（`GetCascadeModelConfigData`），内置官方公开 API 参考单价（Gemini Neon / Carbon / Helium / Hydrogen、Claude Opus 5.5 / Sonnet 5.5），支持界面行内热改单价且非破坏性保留历史已下线模型。
5. **平均首字延迟（TTFT）**：附 P50 / P95 分位。
6. **平均输出速度（tok/s）**：按输出 Token 加权计算，默认过滤极短工具调用突发干扰。
7. **峰值速度（tok/s）**：附 P95 分位，点击峰值可直接定位并高亮对应请求明细。

## 核心能力

### 1. 原生右侧边栏面板（默认主形态）
- 在 Antigravity 右侧边栏 `+` 菜单中打开 **Request Stats**，或在对话中直接点击 `[Request Stats](sidecar://agy-request-stats/stats/)`。
- 4 大视图页签：
  - **按模型对比**：全量 7 维指标横向对比。
  - **趋势图表**：支持切换 `Tokens / 费用 / 请求数`，自动按本地时区对齐连续时间槽（单日显示 `HHh`，多日显示 `MM/DD`），带向上取整纵坐标刻度与网格线。
  - **请求明细流**：支持按时间、速度、TTFT、费用、Tokens 排序及 CSV / JSON 导出。
  - **API 定价与兼容设置**：自动同步内置模型，行内自定义单价与突刺过滤阈值。

### 2. 只读 MCP 查询工具
内置零依赖 stdio MCP Server（`mcp/server.mjs`），提供 3 个只读工具供 Agent 在对话中直接统计分析：
- `agy_stats_summary`
- `agy_stats_by_model`
- `agy_stats_recent_calls`

### 3. 可选实验性功能：输入框底部胶囊（默认关闭）
- 代码中保留了零补丁 CDP Isolated World + Shadow DOM 底部胶囊实现（`sidecars/stats/lib/cdp-bridge.mjs` 与 `sidecars/stats/ui/capsule.js`），**默认关闭**（`capsuleEnabled: false`），不要求开启 `--remote-debugging-port=9222`。
- 若希望启用底部胶囊，需在设置页手动开启并在 Antigravity 启动参数中显式加入 `--remote-debugging-port=9222`（仅建议在了解本地回环调试端口风险的前提下使用）。

## 面向 AGY 升级的兼容性设计

- **多源采集与降级**：综合读取 Language Server RPC（`GetAllCascadeTrajectories`、`ConversationService/ListConversations`、`GetCascadeTrajectoryGeneratorMetadata`）与本地 `brain/<uuid>` 扫描；若未来内部 RPC 变更，自动降级解析 `transcript.jsonl`，并在 RPC 恢复后无重复计数升级。
- **本地持久化**：全部历史去重存储在 `PLUGIN_DATA/stats.db`（Node.js 内置 `node:sqlite` WAL 模式），Sidecar 启动时自动切换工作目录至 `PLUGIN_DATA` 避免 Windows 目录锁占用。
- **零补丁安全边界**：不修改 Antigravity 任何安装文件或 `app.asar`；HTTP 面板仅监听 `127.0.0.1` 并通过恒定时间比较校验 `ANTIGRAVITY_SIDECAR_UI_TOKEN`。

## 安装与运行

### 环境要求
- Google Antigravity
- Node.js（需支持内置 `node:sqlite`，如 Node.js 22.5+ / 24+ / 26+）
- 零第三方 npm 依赖，无需 `npm install`

### 安装到本地 Antigravity
将本仓库目录复制到 Antigravity 插件目录：

- **Windows**: `%USERPROFILE%\.gemini\config\plugins\agy-request-stats\`
- **macOS / Linux**: `~/.gemini/config/plugins/agy-request-stats/`

随后在 Antigravity 的 **Plugins Manager** 中启用 **AGY Request Stats** 即可。

## 本地开发与测试

### 运行单元测试

```bash
node --test sidecars/stats/test/*.test.mjs
```

### 同步修改到本机 Antigravity（可选）

如果你在独立源码仓库中开发调试（推荐，避免把 `.git` 放在插件安装目录），可使用跨平台零依赖同步脚本：

```bash
node scripts/sync.mjs
```

脚本会先执行全部单元测试，再将运行时插件文件同步到 `~/.gemini/config/plugins/agy-request-stats/`（支持 `--dry-run`、`--skip-tests`、`--target <dir>`）。同步后在 **Plugins Manager** 开关一次插件即可热重启 Sidecar。
