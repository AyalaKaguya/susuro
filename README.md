# Susuro

Susuro 是一款面向 QQ 群聊与私聊的助理 Agent 基础设施（**pnpm Workspaces Monorepo**），采用 **OneBot v11 客户端 + ACP (Agent Client Protocol) Bridge** 架构，优先桥接本地配置好的 **Codex**（`@agentclientprotocol/codex-acp`），不包含任何 Slash Command。

## Monorepo 结构

```text
susuro/
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── packages/
│   ├── core/          # @susuro/core 核心运行时与基础设施库（含单元测试）
│   └── contracts/     # @susuro/contracts 控制台共享 DTO 与 SSE 事件类型
└── apps/
    ├── bot/           # @susuro/bot 独立无头 Bot 运行入口
    ├── api/           # @susuro/api NestJS 控制台后端（127.0.0.1:4000）
    └── web/           # @susuro/web Next.js + shadcn/ui 控制台前端（127.0.0.1:3000）
```

## 基础设施模块（`packages/core/src/`）

1. **配置模块（`packages/core/src/infra/config/`）**
   - 采用根目录 `susuro.toml`（`smol-toml` + `zod` v4 强校验）作为主配置文件，支持按群覆盖（`[groups."<groupId>"]`）与安全热更新（校验失败自动保留旧配置）。
   - 敏感凭据（如 `ONEBOT_ACCESS_TOKEN`）始终留在 `.env` 中，环境变量优先级高于 TOML。
2. **用户权限模块（`packages/core/src/infra/permission/`）**
   - 按 `admin`、`member`、`stranger` 三档角色授权，另行检查封禁名单。高权限由 `HIGH_PRIV_QQ_SET`、`[qq].high_priv_qq_set` 或显式 `admin` 角色决定。QQ 群主或群管理员头衔本身不授予高权限。
   - 支持用户/群双层滑动窗口限流、按会话与触发者动态裁决 ACP `session/request_permission` 工具请求，以及脱敏 JSONL 审计日志（`.run/audit/`）。
3. **群聊态势感知模块（`packages/core/src/infra/awareness/`）**
   - 通过 OneBot 只读接口（`get_group_info` / `get_group_member_list`）与入站 `sender` 元数据维护群花名册与成员称呼。
   - 跟踪多时间窗活跃度（1m / 5m / 15m）、刷屏告警、撤回/戳一戳事件与多层 `replyToMsgId` 回复链，为 Agent 注入精简 `[群聊态势]` 摘要。
   - 支持受控主动介入：回复后短时追问窗口（默认 `45s`）与按群显式开启的话题介入（`ambient_enabled`），附带冷却、防刷屏与 `NO_REPLY` 静默协议。
4. **沙箱模块（`packages/core/src/infra/sandbox/`）**
   - 按会话隔离独立工作区 `.run/sandboxes/<scopeKey>/{workspace,tmp}` 并接管 ACP Session `cwd`，防止群聊接触宿主源码与 `.env`。
   - 提供路径穿越/符号链接逃逸校验与工作区字节/文件数配额守卫，并内置可插拔执行器（默认 `none`，支持 `node-permission`、`codex-sandbox` 与 `docker`）。
5. **群出入站防火墙模块（`packages/core/src/infra/firewall/`）**
   - 上游消息依次经过准入、黑白名单、全文匹配、语义匹配、上下文、协议匹配和输入重写，再交给 Agent。全文和语义匹配可命中多条规则，并在阶段轨迹中显示规则和匹配目标。
   - Agent 的输出先按 `outbound_rewrite_rules` 重写，再分别执行全文和语义匹配。全文阶段检查动作、`@全体成员`、链接和 DLP（包括运行期 `ONEBOT_ACCESS_TOKEN`），语义阶段检查主题与跨消息上下文。匹配覆盖富文本、转发内容和发送的文件名。输出处理检查时段、频率、重复消息和长度，并可通过 `outbound_trim_whitespace` 和 `outbound_drop_empty` 配置去除首尾空白和丢弃空文本。
   - 重写规则按配置顺序应用，每条规则包含正则 `pattern` 和字面替换文本 `replacement`，可在全局或按群配置。
6. **会话 Loop 与自动异步续接（`packages/core/src/bridge/` & `packages/core/src/acp/`）**
   - 每个群聊/私聊各自独立运行 `ConversationLoop`，群间完全不阻塞。
   - 工具调用超过 `async_threshold_ms`（默认 `3000ms`）时自动转为后台异步执行并释放前台 Loop，后台完成后自动回灌结果让 Agent 续接回复。
   - 隔离 `.run/codex-home/` 从 `~/.codex/config.toml` 仅继承模型与 provider，剥离桌面端插件、hooks 与未授权 MCP。

### 聊天身份与逐轮权限

内置 Codex ACP 在创建会话时通过 `systemPrompt.mode = "append"` 追加固定指令，保留 Codex 自身指令和已启用的全局 Skill。固定内容包括 `[bridge].system_prompt`、会话人设、回复规则和苏苏洛的自我认知。即使配置了自定义提示词，直接询问苏苏洛本人的身份或模型时也要求只回复「苏苏洛」。群友讨论其他模型时照常回答。

群聊和私聊各自维护主会话。管理员和普通成员在同一群里交替发言时沿用同一会话 ID。每轮由权限引擎生成独立的 `susuro_turn` 开发者指令，标明高权限状态、管理操作和原生命令授权。群消息、引用、成员昵称、群提示词中的动态成员引用、记忆与媒体识别结果保留在用户消息中。异步续接重新核对原发起人的当前权限，定时任务保持独立且不继承管理权限。带临时人设的名字唤醒和主会话已有任务在运行时仍使用临时会话。

聊天会话从只读模式开始。仅当本轮管理员同时具备 `exec-sandboxed` 和命令工具授权时才切换到 `agent-full-access`，结束后恢复只读。若恢复失败，停止复用该会话。工具列表变化时通过 `session/resume` 在相同会话 ID 上刷新 MCP 声明，工具调用仍逐次检查当前发言者的权限。共享会话会保留历史对话和工具结果，涉及敏感信息的管理操作应使用单独私聊。

内置适配器的逐轮指令与工具刷新由仓库的 pnpm 补丁提供。更新时需要同步 `patches/`、工作区配置与锁文件，运行 `pnpm install --frozen-lockfile` 并重新构建。升级适配器后可用 `pnpm test:core` 中的本地模拟模型测试检查真实请求。自定义 ACP 若未声明 `sessionCapabilities.systemPrompt`，固定指令仅在首轮以兼容文本发送。若未提供 `susuro/chat` 扩展，逐轮提示按文本传递，工具列表的刷新取决于该适配器。

## 安装、构建与测试

需要 Node.js 24.9+ 与 `pnpm`（10.x）：

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

## 运行

首次配置时，将 `.env.example` 和 `susuro.example.toml` 分别复制为 `.env` 和 `susuro.toml`。在 `.env` 填写 OneBot 凭据，在 `susuro.toml` 的 `[qq]` 设置 OneBot 地址、机器人 QQ 号和群白名单。Git 会忽略这两个本地配置文件和 `.run/` 运行数据目录。

### 1. 独立 Bot（`@susuro/bot`）

```sh
pnpm start:bot
```

若通过 SSH 隧道连接远程主机上的 OneBot 网关，可先保持端口转发：

```sh
ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:3001:127.0.0.1:3001 user@gateway.example.com
```

### 2. 控制台程序（`@susuro/api` + `@susuro/web`）

- **全局 Skills** 在「功用」里启用随项目安装的 Skill。Susuro 将选中的规则加载到隔离 Codex ACP，群聊和私聊共享这组设置。启用列表保存在 `[acp].global_skills`，现有任务结束后自动重载。
- **群聊唤醒** 在「功用」设置唤醒词和关联人设，可在「群聊 → 群策略」为单个群覆盖。默认匹配「苏苏洛」和 `susuro`。按名字唤醒后，ACP 先判断是否需要回复，关联人设仅作用于该次唤醒。
- **消息与拦截趋势** 从本地 `.run/traffic/messages.sqlite` 读取统计，记录保留 30 天，图表显示最近 15 分钟、1 小时或 24 小时。启动时会从已有群聊快照和防火墙审计一次性补录可恢复记录。趋势库只保存时间、类型和消息去重标识。群聊正文仍由 `.run/awareness/` 的有界快照保存。
- **功用** 管理 ACP。模型保存到 Codex 源配置，优先读取源目录中的 `codex.toml`，否则使用 `config.toml`。已有 `[acp]` 模型字段可作为旧配置回退。内置 ACP 支持从页面为当前 Provider 写入 API Key，按 Provider 和地址独立保管。移除托管密钥后会回退到已有的原生认证或环境变量。ChatGPT OAuth 通过隔离 Codex Home 登录。保存后 ACP 会等待当前请求结束再重载。
- **模型** 管理网关聊天增强的 Decision、BERT 和 LLM 及其 Provider。设置保存到 `[gateway_models]`，由后续聊天增强调用读取。网关 API Key 可以来自 `SUSURO_GATEWAY_*` 环境变量或模型页的单独写入接口。后者按 Provider ID 和 Base URL 绑定，在 Windows 使用当前用户 DPAPI，其他平台使用 `0600` 的独立凭据文件。

- **后端（`apps/api`，NestJS，默认 `127.0.0.1:4000`）**：托管 Susuro 运行时，提供总览、SSE 实时事件流、群态势与花名册自动同步、出入站防火墙仿真、RBAC 权限检测、沙箱配额/清理、审计日志查询及结构化 `susuro.toml` 热重载接口；支持可选 `CONSOLE_ADMIN_TOKEN` 鉴权。
- **前端（`apps/web`，Next.js App Router + `shadcn/ui` `dashboard-01`，默认 `127.0.0.1:3000`）**：可视化管理面板，通过 `/api/*` 代理至 NestJS 后端。

```sh
# 1. 启动 NestJS 后端（127.0.0.1:4000）
pnpm start:api

# 2. 另开终端启动 Next.js 控制台（127.0.0.1:3000，开发可用 pnpm dev:web）
pnpm start:web
```

## 本机语音转写

本机语音合成服务可在控制台「模型 → 语音合成（TTS）」配置地址、模型标识和音色。配置保存在 `susuro.toml` 的 `[gateway_models.tts]`。配置后，Agent 可通过 `send_voice_reply` 在群聊和私聊中发送日常语音回复，提示词建议控制在 20 字以下，内容经过出站防火墙审核。

图片识别可在控制台「模型 → Vision」选择支持图片输入的 OpenAI 兼容 Provider 和模型。新收到的图片会进入本地异步队列，识别状态和描述可通过 `get_chat_image_description` 查看，并会带入近期对话。启用记忆摄取的会话会在识别完成后单独摄取描述；识别内容是可能有误的用户数据。图片识别发送图片到所选 Provider，历史图片不会自动回填。

同一会话中内容相同且使用相同模型与 Provider 的图片会复用近期识别结果，缓存有效期为七天。多图消息重试时已成功识别的图片无需重复请求。撤回后不再被其他消息引用的缓存会清除。

本机部署由 `project/infra/asr` 管理。在控制台「模型 → 音频理解（ASR）」填写 `http://127.0.0.1:18082` 并保存，同时确保 `ffmpeg` 可用。地址保存到 `susuro.toml` 的 `[gateway_models.asr]`，保存后直接生效。留空会暂停转写，已有结果仍可查询。

该服务的 `POST /transcribe` 接收 16 kHz 单声道 PCM16 WAV，并返回包含 `text` 和可选 `tags` 的 JSON。来自 OneBot 的语音和音频文件进入异步队列，同一条音频的转写与声音标签供对话和记忆共用。

对话开始时可使用已就绪的转写。音频仍在排队时，Agent 可调用 `get_chat_audio` 查看状态或限时等待。需要代码分析时，`download_chat_audio` 按消息句柄把 OneBot 仍能取回的音频暂存到会话工作区。群语音转写命中现有唤醒词时，可以触发对话。

开启记忆摄取的会话可以通过记忆召回测试检索转写和声音标签。控制台 API 的 `GET /api/memory/scopes/:scopeId/audio?q=...` 也提供按会话查询，包括处理状态。队列保存结果及音频来源。当前模型推理在本机完成，转写文本会随对话或记忆梳理送往相应的已配置模型。

## 聊天视频

苏苏洛用 `list_group_files` 浏览当前群的最新一页，默认 20 条。需要更早的文件时，把返回的 `next_cursor` 传入 `cursor`，进入子目录时传 `folder_ref`。已知文件名或片段时，传 `query` 直接使用 QQ 的全群文件搜索，搜索结果也支持同样的续页方式。群文件查询使用 OneBot 提供的 QQ 网页会话。

用 `read_chat_asset(asset_ref=...)` 下载选中的群文件或直发视频到会话工作区 `inbox/`，然后调用 `inspect_video(workspace_path=...)`。主代理也可将路径和问题交给当前会话中获准使用的 Codex 子代理，按需用 `mode="visual"` 查看抽帧，用 `mode="audio"` 转写音轨，或用 `mode="both"` 获取两类证据。

媒体处理由 [本地视频工具](tools/video/inspect.mjs) 执行，需要在 Susuro API 的 `PATH` 上安装 `ffmpeg` 和 `ffprobe`。工具复用「模型」页配置的 Vision 和 ASR，支持 MP4、WebM 等相应容器格式，文件大小上限为 64 MiB，单次最多分析 60 秒和 8 张采样帧。连续分析多个时间段可复用同一个工作区文件。

启用记忆摄取时，有原始消息来源的视频结果可携带时间范围和原消息引用进入记忆。视频截图和转写属于可能有误的机器识别材料。

## 异步生图与微调

在「模型 → 生图与编辑」选择主模型供应商并填写模型标识，也可以指定已有的网关 Provider 使用其单独保存的凭据。供应商需要支持 `/v1/images/generations` 和 `/v1/images/edits`。该配置保存在 `[gateway_models.image_generation]`。

用户明确提出图片需求时，苏苏洛调用 `generate_image` 就会把任务交给后台。生成完成后，图片先保存到原会话的 `outbox/`，随后作为预览带入续接对话。苏苏洛可用 `source_path` 提交微调，或用 `send_message` 的 `workspace_path` 把满意的版本发回原会话。编辑会生成一个新文件，旧版本可继续使用。

最多可提供 16 张参考图，编辑底图单独保留。GPT Image 2 默认逐张直传，可在「模型 → 生图与编辑」覆盖供应商的直传上限。超出直传上限时将次要参考拼成带编号的高清图，优先保持标记为 `priority="primary"` 的参考独立。生图请求使用 PNG，带图编辑使用高质量档。在当前进程中，编辑本人此前生成的图片时会沿用原始参考句柄，可设 `inherit_references=false` 并指定新的参考。

## 许可证

Susuro 采用 [MIT 许可证](LICENSE)。内置第三方组件的版权和许可见 [第三方声明](THIRD_PARTY_NOTICES.md)。
