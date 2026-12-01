# Susuro 记忆子系统（`/memory` · 防火墙 Stage 08 仅输入）

Susuro 记忆模块直接处理真实的 QQ 群聊与私聊消息，作为输入流水线 **防火墙 Stage 08（`memory_ingest`）** 挂载在「07 协议匹配」之后、「09 输入重写」之前。当前处于**仅输入采集 + 增量梳理 + 离线召回测试**阶段，暂不向线上 Agent 回复流注入记忆。

## 1. 架构与流水线位置

- **核心引擎（严格解耦）**：[packages/core/src/infra/memory/](../packages/core/src/infra/memory/index.ts)（子路径 `@susuro/core/memory`）独立于 `onebot/`、`acp/`、`bridge/`、NestJS 与 Next.js。
- **防火墙阶段顺序（`08 memory_ingest`）**：
  - `07 protocol_match` → **`08 memory_ingest（记忆 · 仅输入）`** → `09 inbound_rewrite` → `10 agent_downstream`
  - 只有通过准入与内容安全检查的真实消息才会进入 `memory_ingest`，且采集的是**输入重写前的原始文本**（`dryRun` 模拟与被拦截消息均不写入记忆库）。
- **单文件 SQLite + 嵌入式向量库**：持久化在 `.run/memory/consolidation.sqlite`（Node 24 内置 `node:sqlite` + WAL 模式 + `sqlite-vec` `v0.1.9` 余弦检索引擎；宿主机不支持扩展时自动透明降级为纯 JS `Float32Array` 检索）。

## 2. 真实数据源与增量同步

- 每个真实 QQ 群 / 私聊维护独立的 `scope:<scopeId>` 持久记忆库：
  1. 启动及查询时自动合并 `.run/awareness/(group|private)_<id>.json` 与内存 `AwarenessEngine` 实时时间线；
  2. OneBot 在线时通过防火墙 Stage 08 钩子实时旁路追加原始入站消息；
  3. 新到达的消息追加在未梳理队列中（显示 `待梳理 N 条`），按需执行「单步 1 批」或「增量梳理全部」，不会破坏已完成的批次。

## 3. 模型复用（`/models`）

- 记忆梳理直接复用 [模型配置页面](http://127.0.0.1:3000/models) 配置的网关模型与受保护 API Key：
  - **主梳理模型**：使用 `Memory` 槽位（独立于 ACP 主对话模型）；
  - **向量模型**：复用与防火墙共用的 `BERT` 槽位，未配置时自动使用内置 128 维确定性本地向量，保证知识图谱与召回测试随时可用。

## 4. `/memory` 页面视图说明

1. **知识图谱（默认主视图）**：交互式力导向图（点阵画布、滚轮缩放/拖拽/平移、悬停 1-Hop 邻域聚光灯、多边防重叠弧线与胶囊标签、实体类型计数图例、置信度滑块），点击节点/边在右侧查看跨批对齐别名、1-Hop 跳转与原始 QQ 消息引用。
2. **召回与检索测试（`POST /api/memory/scopes/:scopeId/recall-test`）**：输入真实群聊问题（可选模拟发言人），测试向量情景召回 + 1-Hop 知识图谱扩散 + 画像/黑话匹配，并在右侧预览**拟注入 Agent 的 Prompt 上下文及 Token 估算**。
3. **情景与原始流水**：按增量批次过滤真实聊天流水与 `Episodes` / `Discarded` 审计卡片，支持双向点击联动高亮滚动。
4. **画像 / 黑话 & Trace**：按成员聚合长期画像、群黑话词典、红绿 `old_value -> new_value` Diff 演化时间轴以及每次 LLM 调用的完整 Prompt / Raw Response / 纠错重试 Trace。

## 5. 验证命令

```powershell
pnpm --filter @susuro/contracts build
pnpm --filter @susuro/core test
pnpm --filter @susuro/api build
pnpm --filter @susuro/web typecheck
```
