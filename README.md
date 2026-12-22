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
   - 上游消息依次经过准入、黑白名单、全文匹配、语义匹配、社交媒体解析、上下文、协议匹配、记忆、群提示词和输入重写，再交给 Agent。全文和语义匹配可命中多条规则，并在阶段轨迹中显示规则和匹配目标。
   - Agent 的输出先按 `outbound_rewrite_rules` 重写，再分别执行全文和语义匹配。全文阶段检查动作、`@全体成员`、链接和 DLP（包括运行期 `ONEBOT_ACCESS_TOKEN`），语义阶段检查主题与跨消息上下文。匹配覆盖富文本、转发内容、文件名和附件的 UTF-8 正文。输出处理检查时段、频率、重复消息和长度，并可通过 `outbound_trim_whitespace` 和 `outbound_drop_empty` 配置去除首尾空白和丢弃空文本。
   - 重写规则按配置顺序应用，每条规则包含正则 `pattern` 和字面替换文本 `replacement`，可在全局或按群配置。
6. **会话 Loop 与自动异步续接（`packages/core/src/bridge/` & `packages/core/src/acp/`）**
   - 每个群聊/私聊各自独立运行 `ConversationLoop`，群间完全不阻塞。
   - 工具调用超过 `async_threshold_ms`（默认 `3000ms`）时自动转为后台异步执行并释放前台 Loop，后台完成后自动回灌结果让 Agent 续接回复。
   - 隔离 `.run/codex-home/` 从 `~/.codex/config.toml` 仅继承模型与 provider，剥离桌面端插件、hooks 与未授权 MCP。

### 按功能簇授权

「权限 → 功能簇」按管理员、普通成员、陌生人分别授权。选择全局默认、私聊默认或受管群，展开名称可查看关联工具和使用条件。开关自动保存。点「恢复继承」只清除当前会话对应的覆盖项。「角色与仿真」可检查真实会话下的工具清单，不消耗限流额度。

- 全局值保存在 `[permissions.roles.member.tool_groups]` 等表中。群聊和私聊分别使用 `[groups."群号".permissions.roles.member.tool_groups]` 和 `[groups.private.permissions.roles.member.tool_groups]`。单个会话优先于私聊默认或全局默认。省略的键按旧版 `chat_capabilities`、ACP 基础列表和沙箱设置推导。显式设置单项不会改写其他项。
- 群文件和聊天附件共享 `read_chat_asset`，按资源来源分别检查。近期消息和历史查询共享 `search_chat_messages`，可用来源随权限变化。QQ 资料、绘图人设、长期画像、记忆召回分别授权。关掉画像后记忆召回会排除画像条目，关闭长期召回不会停止防火墙的记忆摄取。
- 私聊默认不附带群聊记忆。群聊可在防火墙 Stage 09 的群覆盖中开启 `memory_private_recall_enabled`。私聊点名群名，或在多个已授权群中选择编号后，系统每次通过 OneBot 核验成员身份，再只召回所选群的摘要。选择会短暂保留，来源群权限撤销后立即失效。
- 角色授权之外仍检查触发条件、服务开关、会话范围、文件配额和出站规则。运行管理、管理他人任务和原生命令仅限管理员。普通成员只能修改本人绘图人设和个人定时任务。
- 内置 Codex 在创建和恢复线程时应用原生权限。收回子代理权限时会新建线程并用近期聊天恢复上下文。外部 MCP 还受服务器白名单约束，资源发现工具可能仍显示。计划模式的 `request_user_input` 在 QQ 轮次不可用。已开始执行的原生调用和历史结果不会被追溯撤销。

### 聊天身份与逐轮权限

内置 Codex ACP 在创建会话时通过 `systemPrompt.mode = "append"` 追加固定指令，保留 Codex 自身指令和已启用的全局 Skill。固定内容包括 `[bridge].system_prompt`、会话人设、回复规则和苏苏洛的自我认知。即使配置了自定义提示词，直接询问苏苏洛本人的身份或模型时也要求只回复「苏苏洛」。群友讨论其他模型时照常回答。

群聊和私聊各自维护主会话。管理员和普通成员在同一群里交替发言时通常沿用同一会话 ID。每轮由权限引擎生成独立的 `susuro_turn` 开发者指令，标明高权限状态、管理操作和原生命令授权。群消息、引用、成员昵称、群提示词中的动态成员引用、记忆与媒体识别结果保留在用户消息中。异步续接重新核对原发起人的当前权限，定时任务保持独立且不继承管理权限。带临时人设的名字唤醒和主会话已有任务在运行时仍使用临时会话。

聊天会话从只读模式开始。仅当本轮管理员同时具备 `exec-sandboxed`、原生命令功能簇与命令工具授权时才切换到 `agent-full-access`，结束后恢复只读。若恢复失败，停止复用该会话。工具列表变化时通过 `session/resume` 在相同会话 ID 上刷新 MCP 声明，工具调用仍逐次检查当前发言者的权限。共享会话会保留历史对话和工具结果，涉及敏感信息的管理操作应使用单独私聊。

内置 Codex 可用 `view_image` 查看工作区图片。有工作区写入和文件发送权限时，可用 `write_workspace_file` 准备附件。列目录、查找等操作可用本轮明确授权的 `exec_command`。普通成员可用 `list_group_files` 按名称搜索或按目录翻页，用 `read_chat_asset` 获取附件和文本预览。自定义 ACP 适配器提供通用文件和沙箱命令工具，具体可用范围取决于当前角色。

普通成员默认可以让苏苏洛生成并发送附件。解码后不超过 16 KiB 的小文件可直接用 `send_file(name, content)`，保留 UTF-8 文本的缩进和换行，二进制数据可指定 `encoding="base64"`。大文件先用 `write_workspace_file` 写入 `outbox/`，然后用 `send_file(workspace_path=...)` 发送。已有附件可通过 `asset_ref` 发送。内联和引用发送都会检查附件的 UTF-8 正文及文件名。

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

## 社交媒体增强

在「防火墙 → 06 社交媒体解析」用 `social_media_enabled` 控制全局、群聊和私聊。私聊联系人先继承私聊默认设置，再应用个人覆写。入站防火墙关闭或未启用解析时，原始文字、卡片标题和网址仍是消息的一部分。该会话的分享工具、预取和解析结果注入会停用。

在「社交媒体增强」配置各平台的处理模式与读取限制，查看记录或调试。支持 OneBot 链接分享、JSON 小程序、XML 卡片、混合文本中的网址和 BV 号，每条最多识别 8 个链接。B 站和公众号默认按需读取，通用网页默认关闭。自动预取只在全部入站检查通过后发起，不会单独触发回复。主 Agent 用 `list_social_links(msg_ref)` 定位分享，再用 `read_social_link(link_ref)` 获取资料。B 站返回视频元数据，公众号在正文公开可读时返回文章内容。「权限 → 功能簇」分别控制分享工具和浏览器。默认不向陌生人开放，工作台回放和定时任务也无法调用。

新消息的读取结果经过内容检查后，摘录按原消息进入当前、引用或近期对话。「09 记忆」在接收消息和处理结果时都启用摄取，才会把成功读取的外部资料关联到原消息并进入待梳理队列。失败、验证页、粘贴测试和历史导入不会新增资料记忆。撤回后清除对应链接并标记已归档的分享资料。清理链接缓存不会删除长期记忆。旧版分享作用域和浏览器字段在读取时兼容，结构化保存后使用新的配置位置。

## 主 Agent 浏览器

在「功用 → 主 Agent 浏览器」按会话授权和清理状态。配置保存在 `[browser]`，默认仅群聊可用。Codex 通过苏苏洛的 `browser` 工具调用本机 Chrome 或 Chromium。需要可用的浏览器沙箱，可用环境变量 `SUSURO_BROWSER_EXECUTABLE` 指定可执行文件。支持打开公开 HTTPS 网页、跟随链接、回退和按偏移量续读。页面快照、最近 20 个网址和受限大小的站点本地存储保存在 `.run/browser/`，重启后可恢复。同群成员共用浏览状态，私聊按联系人隔离。浏览器不携带登录 Cookie，不能提交表单，部分依赖跨站资源的页面可能显示不完整。浏览器快照不会作为分享解析结果写入长期记忆。

## 戳一戳、QQ 表情与表情包

在「权限 → 功能簇 → QQ 互动」分别管理戳一戳、消息贴表情与表情包收藏。管理员和普通成员默认可用，陌生人默认关闭。戳一戳和贴表情只在实时群聊提供。工作台回放与定时任务不发送这些互动。

在「拟人化 → 全局配置」或单群拟人化设置中独立调整以下概率，填 0 可关闭对应行为。主动贴表情和复读仅在拟人化开启的群聊生效，遵守角色的主动触发权限、限流和防火墙。

- 群友闲聊中有明确线索时，默认 20% 概率主动贴表情，同群冷却 60 秒。自嘲犯迷糊可用「祝」谐音“猪”，报喜用鼓掌，感谢用比心，围观用吃瓜。模型也可调用 `react_to_message` 贴「祝」或「㊗️」。这是原消息的回应，和发一条“庆祝”表情不同。
- 慢任务的「学习」标记仍由 `bridge.async_notice` 控制，在等待达到阈值时按 20% 概率抽一次，确认贴上后会在任务结束时取消。
- 至少两位群友连续发送三条相同消息且相邻间隔不超过 60 秒时，默认 50% 概率跟读一次。支持短文本、QQ 系统表情、带稳定 QQ 文件标识的单图。QQ 成员提及和显示文字相同的纯文本计入同一串，跟读时以纯文本显示「@昵称」。引用、@全体成员、链接和附件不参与复读。
- 第一条打破复读的消息独立以 50% 概率触发主对话，附上复读内容、参与人数、连续条数、跟读情况和打断者句柄。若该消息本身已触发对话，情形会合并到同一轮。主模型仍可根据上下文决定是否发言。

- `poke_member(user_ref)` 轻戳当前群的成员，每轮最多一次，同一群有 30 秒冷却。收到群友戳机器人时也可唤醒主模型，由模型自行决定是否回应。OneBot 动作由 `qq.poke_action` 选择，出站白名单需包含对应的 `send_poke` 或 `group_poke`，入站需允许 `poke`。
- `react_to_message(msg_ref, name)` 对本群近期消息贴 QQ 表情，传 `remove=true` 可取消。需要 OneBot 支持并在出站白名单允许 `set_msg_emoji_like`。聊天消息中的系统表情仍用 `list_qq_faces` 和 `send_message` 的 `face` 段。
- 「拟人化 → 表情包」同步当前 QQ 账号的原生收藏。所有获授权的群聊和私聊共享收藏、五个常用槽位、使用统计和自动收藏开关。私聊收藏的表情包也可在群里发送。修改备注和确认删除会更新 QQ 账号。固定槽位只影响苏苏洛，其余位置按发送次数、出现次数和收藏时间补齐。
- `browse_stickers(page=1)` 返回一张四列三行的编号拼图。选择一个槽位或拼图中的句柄，调用 `send_sticker(sticker_ref)`，每条消息只发一张 QQ 收藏表情。该工具需要表情包与基础回复权限，出站白名单须同时允许 `send_custom_face` 和对应的 `send_group_msg` 或 `send_private_msg`。只有确认发送成功才计入使用次数。未收到确认时不自动重发。普通图片仍使用 `send_message` 的 `image` 段，可和文字、系统表情混发。

使用 SnowLuma 的 `fetch_custom_face_detail` 读取清单，连接后及每分钟自动同步，也可手动同步。添加、改备注、移除分别调用 `add_custom_face`、`modify_custom_face`、`delete_custom_face`。只用 `send_custom_face` 单发收藏表情，网关不支持时不会改发普通图片。同步失败会保留上次成功同步的缓存。升级时不会自动上传旧版的本地图片。

Vision 在描述图片的同一次请求中判断是否为表情包。只有模型明确认定、通过内容检查且可生成缩略图的新表情包才有 30% 概率加入 QQ 收藏，单张最多 8 MiB。非结构化回复只作为图片描述。动图拼图只取首帧。未配置 Vision 时暂停自动收藏，已有 QQ 收藏仍可使用。

全局判定、预览缓存和各会话的图片识别结果存放在 `.run/images/jobs.sqlite`。静图优先按解码像素去重，动画和超过解码限制的图片按原文件去重。每张图在所有会话中合计只抽一次，包括未抽中、移除或关闭自动收藏时已识别的图。换模型或识别缓存过期不会重抽。撤回按会话和消息定位。所有来源都撤回后，只清理能确认由苏苏洛自动添加的收藏，保留去重记录。

## 本机语音转写

本机语音合成服务可在控制台「模型 → 语音合成（TTS）」配置地址、模型标识和音色。配置保存在 `susuro.toml` 的 `[gateway_models.tts]`。配置后，Agent 可通过 `send_voice_reply` 在群聊和私聊中发送日常语音回复，提示词建议控制在 20 字以下，内容经过出站防火墙审核。

图片识别可在控制台「模型 → Vision」选择支持图片输入的 OpenAI 兼容 Provider 和模型。新收到的图片会进入本地异步队列，识别状态和描述可通过 `get_media_description` 查看，并会带入近期对话。启用记忆摄取的会话会在识别完成后单独摄取描述；识别内容是可能有误的用户数据。图片识别发送图片到所选 Provider，历史图片不会自动回填。

同一会话中内容相同且使用相同模型与 Provider 的图片会复用近期识别结果，缓存有效期为七天。多图消息重试时已成功识别的图片无需重复请求。撤回后不再被其他消息引用的缓存会清除。

本机部署由 `project/infra/asr` 管理。在控制台「模型 → 音频理解（ASR）」填写 `http://127.0.0.1:18082` 并保存，同时确保 `ffmpeg` 可用。地址保存到 `susuro.toml` 的 `[gateway_models.asr]`，保存后直接生效。留空会暂停转写，已有结果仍可查询。

该服务的 `POST /transcribe` 接收 16 kHz 单声道 PCM16 WAV，并返回包含 `text` 和可选 `tags` 的 JSON。来自 OneBot 的语音和音频文件进入异步队列，同一条音频的转写与声音标签供对话和记忆共用。

对话开始时可使用已就绪的转写。`get_media_description(msg_ref)` 自动识别消息中的媒体，同一条消息可以同时返回图片描述和语音转写。`wait_ms` 默认为 0，两种识别共用最多 5000 毫秒的等待时间。音频每页最多 16 段，用返回的 `next_offset` 作为下次的 `offset` 续读。需要分析原件时，`download_chat_audio` 按消息句柄和分段编号把 OneBot 仍能取回的音频暂存到会话工作区。群语音转写命中现有唤醒词时，可以触发对话。

开启记忆摄取的会话可以通过记忆召回测试检索转写和声音标签。控制台 API 的 `GET /api/memory/scopes/:scopeId/audio?q=...` 也提供按会话查询，包括处理状态。队列保存结果及音频来源。当前模型推理在本机完成，转写文本会随对话或记忆梳理送往相应的已配置模型。

## 聊天视频

苏苏洛用 `list_group_files` 浏览当前群的最新一页，默认 20 条。需要更早的文件时，把返回的 `next_cursor` 传入 `cursor`，进入子目录时传 `folder_ref`。已知文件名或片段时，传 `query` 直接使用 QQ 的全群文件搜索，搜索结果也支持同样的续页方式。群文件查询使用 OneBot 提供的 QQ 网页会话。

用 `read_chat_asset(asset_ref=...)` 下载选中的群文件或直发视频到会话工作区 `inbox/`，然后调用 `inspect_video(workspace_path=...)`。主代理也可将路径和问题交给当前会话中获准使用的 Codex 子代理，按需用 `mode="visual"` 查看抽帧，用 `mode="audio"` 转写音轨，或用 `mode="both"` 获取两类证据。

媒体处理由 [本地视频工具](tools/video/inspect.mjs) 执行，需要在 Susuro API 的 `PATH` 上安装 `ffmpeg` 和 `ffprobe`。工具复用「模型」页配置的 Vision 和 ASR，支持 MP4、WebM 等相应容器格式，文件大小上限为 64 MiB，单次最多分析 60 秒和 8 张采样帧。连续分析多个时间段可复用同一个工作区文件。

启用记忆摄取时，有原始消息来源的视频结果可携带时间范围和原消息引用进入记忆。视频截图和转写属于可能有误的机器识别材料。

## 异步生图与微调

在「模型 → 生图与编辑」选择主模型供应商并填写模型标识，也可以指定已有的网关 Provider 使用其单独保存的凭据。供应商需要支持 `/v1/images/generations` 和 `/v1/images/edits`。该配置保存在 `[gateway_models.image_generation]`。

用户明确提出图片需求时，苏苏洛调用 `generate_image` 就会把任务交给后台。生成完成后，图片先保存到原会话的 `outbox/`，随后作为预览带入续接对话。苏苏洛可用 `source_path` 提交微调，或用 `send_message` 的 `workspace_path` 把满意的版本发回原会话。编辑会生成一个新文件，旧版本可继续使用。

生图结果和后续微调复用本群或本私聊的主会话。主会话忙时，结果排队等它空闲，其他消息仍可先处理。预览前重新检查原发起人的权限和消息撤回状态。空闲时间与轮次上限在普通对话时检查，主会话失效、模型设置变更或权限要求隔离时仍会重建主会话。

最多可提供 16 张参考图，编辑底图单独保留。GPT Image 2 默认逐张直传，可在「模型 → 生图与编辑」覆盖供应商的直传上限。超出直传上限时将次要参考拼成带编号的高清图，优先保持标记为 `priority="primary"` 的参考独立。生图请求使用 PNG，带图编辑使用高质量档。在当前进程中，编辑本人此前生成的图片时会沿用原始参考句柄，可设 `inherit_references=false` 并指定新的参考。

## 许可证

Susuro 采用 [MIT 许可证](LICENSE)。内置第三方组件的版权和许可见 [第三方声明](THIRD_PARTY_NOTICES.md)。
