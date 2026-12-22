import type { RoleName, RolePolicy } from '../config/schema.js';
import type { EffectivePermissions } from './types.js';

function group<const K extends string>(
  id: K, section: string, label: string, tools: string[], note: string,
  options: { adminOnly?: boolean; groupOnly?: boolean } = {},
) {
  return { id, section, label, tools, note, ...options };
}

// One catalog for config validation, the permissions page, simulation and dispatch.
// Some operations share a handler (history sources, attachment handles). Those check the input too.
export const TOOL_GROUPS = [
  group('group_files', '群文件与附件', '群文件目录与下载', ['list_group_files', 'read_chat_asset'], '按名称搜索、浏览目录、下载选中的群文件。', { groupOnly: true }),
  group('chat_assets', '群文件与附件', '聊天附件', ['list_chat_assets', 'read_chat_asset'], '查看消息中的文件、图片、视频与合并转发。'),
  group('send_files', '群文件与附件', '生成与发送文件', ['send_file'], '发送现有文件。直接生成附件还需工作区写权限。'),
  group('messages', '聊天消息', '近期消息', ['search_chat_messages', 'get_chat_message'], '查询当前会话近期消息、引用与消息详情。'),
  group('history', '聊天消息', '历史与归档', ['search_chat_messages'], '向 QQ 翻页查历史。本群归档还需开启记忆召回。'),
  group('reply', '聊天消息', '基础回复', ['send_message', 'list_qq_faces'], '发送文字、图片、表情和引用。关闭后仍可使用单独授权的其他发送方式。'),
  group('poke', 'QQ 互动', '戳一戳', ['poke_member'], '接收群友的戳一戳并按需回应。只可戳本群成员，每轮一次，同一群冷却 30 秒。', { groupOnly: true }),
  group('reactions', 'QQ 互动', '消息贴表情', ['react_to_message'], '给本群消息添加或取消 QQ 表情回应。', { groupOnly: true }),
  group('stickers', 'QQ 互动', 'QQ 收藏表情', ['browse_stickers', 'send_sticker'], '参与新表情抽取，查看共享槽位和拼图。发送还需基础回复权限，单条只发一个 QQ 收藏表情。'),
  group('forward', '聊天消息', '合并转发', ['send_forward_bundle'], '把长文或已有消息打包发到当前会话。'),
  group('voice', '聊天消息', '语音回复', ['send_voice_reply'], '通过已配置的 TTS 服务发送语音。'),
  group('members', '群及用户资料', '成员列表', ['list_chat_members'], '按名称、别名或活跃状态查找当前会话成员。'),
  group('member_info', '群及用户资料', 'QQ 用户资料', ['get_chat_member_profile'], '查询昵称、群名片、等级与头像等资料。'),
  group('group_info', '群及用户资料', '群资料', ['get_chat_group_info'], '查询群公告、人数、管理名单和群头像。', { groupOnly: true }),
  group('profiles', '长期画像与记忆', '成员画像', ['get_person_profile'], '基于本群历史的发言统计、印象、关系与原话。需开启记忆召回。', { groupOnly: true }),
  group('memory', '长期画像与记忆', '长期记忆召回', ['recall_memory'], '允许按主题召回和向本轮补充记忆。按人查画像另需成员画像权限。', { groupOnly: true }),
  group('personas', '绘图人设', '绘图人设', ['get_member_persona', 'set_member_persona', 'clear_member_persona'], '查看设定、设置或清除人设。普通成员只能修改本人，管理员可代改。'),
  group('media', '图片与音视频', '图片描述与语音识别', ['get_media_description', 'download_chat_audio'], '读取图片描述和语音转写。下载原音频需工作区可读。'),
  group('video', '图片与音视频', '视频分析', ['inspect_video'], '分析本地视频，需工作区可读。读取聊天视频或群文件另需相应权限。'),
  group('image_generation', '图片与音视频', '图片生成与编辑', ['generate_image'], '需工作区可写且生图服务可用。参考资料按来源授权。'),
  group('social', '社交媒体与浏览器', '社交媒体增强', ['list_social_links', 'read_social_link'], '按防火墙及平台设置解析分享，控制本轮分享上下文。'),
  group('browser', '社交媒体与浏览器', '独立浏览器', ['browser'], '还需在「功用」中启用浏览器并允许当前会话。'),
  group('scheduled_tasks', '定时任务', '个人定时任务', ['list_scheduled_tasks', 'schedule_task', 'cancel_scheduled_task'], '本人任务的查询、创建、取消和到期执行。需开启定时任务。'),
  group('admin_tasks', '定时任务', '管理所有人的任务', ['manage_scheduled_tasks_admin'], '查看、取消当前会话内任意成员的任务。', { adminOnly: true }),
  group('admin', '运行管理', '运行管理', ['get_runtime_status', 'manage_group_mode', 'recall_bot_message'], '查询运行状态、切换群设置、撤回机器人自己的消息。', { adminOnly: true }),
  group('codex_shell', 'Codex 命令与文件', '原生命令', ['exec_command', 'write_stdin'], '仅限管理员。另需 exec-sandboxed 及 execute 授权，定时轮次禁用。', { adminOnly: true }),
  group('codex_images', 'Codex 命令与文件', '本地看图', ['view_image'], '查看本地图片，与图片识别及生成分开授权。'),
  group('codex_web', 'Codex 联网', '网页搜索', ['web_search'], '使用 Codex 原生搜索，与独立浏览器分开授权。'),
  group('codex_agents', 'Codex 子代理', '子代理协作', ['collaboration.spawn_agent', 'collaboration.list_agents', 'collaboration.send_message', 'collaboration.followup_task', 'collaboration.wait_agent', 'collaboration.interrupt_agent'], '允许当前会话使用 Codex 子代理。'),
  group('codex_resources', 'Codex 资源', '外部 MCP 服务与资源', ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'], '仅开放服务器白名单内的外部 MCP。不影响内置聊天工具。资源入口可能仍显示。'),
  group('codex_goals', 'Codex 交互与目标', '线程目标', ['get_goal', 'create_goal', 'update_goal'], '管理当前 Codex 线程目标。request_user_input 仅在计划模式可用，QQ 聊天无此模式。'),
] as const;

export type ToolGroup = typeof TOOL_GROUPS[number]['id'];
export type ToolGroupFlags = Readonly<Record<ToolGroup, boolean>>;
export type ToolGroupPatch = Partial<ToolGroupFlags>;
export const TOOL_GROUP_IDS = TOOL_GROUPS.map(g => g.id);
export const TOOL_GROUPS_BY_TOOL = new Map<string, ToolGroup[]>();
for (const group of TOOL_GROUPS) {
  for (const name of group.tools) {
    const keys = TOOL_GROUPS_BY_TOOL.get(name) ?? [];
    keys.push(group.id);
    TOOL_GROUPS_BY_TOOL.set(name, keys);
  }
}

export function roleToolGroups(role: RoleName, policy: RolePolicy, tools: readonly string[], servers: readonly string[]): ToolGroupFlags {
  const caps = policy.chatCapabilities;
  const memory = caps.memoryAccess;
  const memberInfo = memory && role !== 'stranger';
  const has = (...names: string[]) => tools.some(raw => raw.trim() === '*' || names.includes(raw.trim().toLowerCase()));
  const defaults: Record<ToolGroup, boolean> = {
    group_files: memberInfo, chat_assets: memory, send_files: caps.richOutbound,
    poke: role !== 'stranger', reactions: role !== 'stranger', stickers: role !== 'stranger' && caps.richOutbound,
    messages: true, history: memory, reply: true, forward: caps.richOutbound, voice: caps.richOutbound,
    members: true, member_info: memberInfo, group_info: memberInfo, profiles: memory, memory, personas: memberInfo,
    media: memory, video: policy.sandboxLevel !== 'none', image_generation: caps.richOutbound,
    social: memberInfo && has('fetch'), browser: memberInfo && has('fetch'),
    scheduled_tasks: caps.scheduledTasks, admin_tasks: caps.adminActions, admin: caps.adminActions,
    codex_shell: has('execute', 'shell', 'shell_tool'), codex_images: has('read', 'view_image', 'viewimage'),
    codex_web: has('web_search', 'websearch', 'fetch'),
    codex_agents: has('subagent', 'subagents', 'multi_agent', 'multi_agent_v2', 'collab', 'spawn_agent'),
    codex_resources: servers.length > 0, codex_goals: role !== 'stranger',
  };
  for (const { id, adminOnly } of TOOL_GROUPS) {
    defaults[id] = (!adminOnly || role === 'admin') && (policy.toolGroups?.[id] ?? defaults[id]);
  }
  return Object.freeze(defaults);
}

export function canUseGroup(perms: EffectivePermissions | undefined, id: ToolGroup): boolean {
  return Boolean(perms && !perms.isBlocked && perms.canTrigger && perms.toolGroups[id]);
}

export function nativeToolPolicy(perms: EffectivePermissions, mode: 'chat' | 'scheduled' | 'reminder' | 'virtual') {
  const allow = (key: ToolGroup) => mode !== 'reminder' && canUseGroup(perms, key);
  return {
    shell: mode === 'chat' && allow('codex_shell') && perms.role === 'admin' && perms.sandboxLevel === 'exec-sandboxed'
      && perms.allowedTools.some(t => ['*', 'execute', 'shell', 'shell_tool'].includes(t.trim().toLowerCase())),
    images: allow('codex_images'),
    web: allow('codex_web'),
    agents: allow('codex_agents'),
    goals: mode === 'chat' && allow('codex_goals'),
    servers: mode === 'chat' && allow('codex_resources') ? perms.allowedMcpServers : [],
  };
}
export type NativeToolPolicy = ReturnType<typeof nativeToolPolicy>;
