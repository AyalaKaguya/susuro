# Civilis

Civilis 为 DeepSeek Harness 提供两个插件。配置插件从环境读取 QQ 账号和允许访问的会话，连接器通过 OneBot v11 正向 WebSocket 接入 QQ。收到消息只发布事件，出站由调用方显式发起。

## 启动

需要 Node.js 24.9 或更高版本。首次部署时，将 `.env.example` 的字段填入本地 `.env`。其中 `QQ_BOT_ID` 是网关登录的账号，`ONEBOT_URL` 是网关监听地址。网关启用了认证时填写 `ONEBOT_ACCESS_TOKEN`。

```sh
npm ci
npm run typecheck
npm run build
npm start
```

`npm start` 使用锁定版本的 DSH 和 `sdk-minimal` profile，通过 `cordis.patch.yml` 装配插件。默认状态目录是 `.run/dsh`。需要复用独立状态目录时，从进程环境设置 `DSH_HOME`。OneBot 连接状态输出到标准错误。当前部署可通过 `journalctl --user -u civilis-qq-bot.service` 查看连接日志。

- `QQ_GROUP_IDS` 是以逗号分隔的群白名单。留空时所有群都被过滤。
- `QQ_PRIVATE_ENABLED` 默认为 `0`，设为 `1` 才启用私聊。可以通过 `QQ_READ_ONLY_GROUP_IDS` 将已允许的群设为只读。
- 默认复用同一个连接收消息和发动作。网关分开提供 API 和事件连接时，额外设置 `ONEBOT_EVENT_URL`。

## 插件接口

配置插件提供 `ctx.qqConfig`。连接器提供 `ctx.qq`，依赖它的 Cordis 插件声明 `inject = ['qq']`。

| 接口 | 行为 |
| --- | --- |
| `qq/connection` | 报告网关连接、关闭和连接错误 |
| `qq/inbound/normalized` | 发布当前会话的消息、群撤回和戳一戳，附带规范化字段和 OneBot 消息段 |
| `ctx.qq.send(groupId, action, signal?)` | 显式发起动作，支持文本、引用、图片、表情、戳一戳、撤回、文件和合并转发 |
| `qq/outbound/result` | 发布网关回执。超时、发送后取消或断开等无法确认结果的情况记为 `unknown` |

调用 `send` 时，群聊传群号字符串，私聊传 `private:<QQ号>`。动作目标必须属于该会话。引用、贴表情和合并转发可引用连接器近期见过的同会话消息。撤回限机器人自己最近发出的消息。会话或目标校验失败会拒绝调用。结果未知的动作不会自动重发。
