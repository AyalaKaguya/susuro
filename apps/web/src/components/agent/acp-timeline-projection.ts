import type { AgentTraceEvent } from '@susuro/contracts';

export type AcpTimelineItem =
  | {
      readonly id: string;
      readonly kind: 'user';
      readonly ts: number;
      readonly text: string;
      readonly imageCount?: number;
    }
  | {
      readonly id: string;
      readonly kind: 'thought';
      readonly ts: number;
      readonly text: string;
    }
  | {
      readonly id: string;
      readonly kind: 'plan';
      readonly ts: number;
      readonly entries: ReadonlyArray<{ readonly content: string; readonly status?: string; readonly priority?: string }>;
    }
  | {
      readonly id: string;
      readonly kind: 'tool_call';
      readonly ts: number;
      readonly toolCallId: string;
      readonly title: string;
      readonly name?: string;
      readonly toolKind?: string;
      readonly status: string;
      readonly rawInput?: unknown;
      readonly rawOutput?: unknown;
      readonly contentText?: string;
      readonly permission?: { readonly allowed: boolean; readonly reason: string };
      readonly mcpDetail?: { readonly mode?: string; readonly durationMs: number; readonly args?: unknown; readonly resultPreview?: string; readonly isError: boolean };
    }
  | {
      readonly id: string;
      readonly kind: 'mcp_call';
      readonly ts: number;
      readonly toolName: string;
      readonly mode?: string;
      readonly args?: unknown;
      readonly resultPreview: string;
      readonly isError: boolean;
      readonly durationMs: number;
    }
  | {
      readonly id: string;
      readonly kind: 'message';
      readonly ts: number;
      readonly text: string;
    }
  | {
      readonly id: string;
      readonly kind: 'virtual_delivery';
      readonly ts: number;
      readonly deliveryKind: string;
      readonly text?: string;
      readonly fileName?: string;
      readonly bytes?: number;
      readonly nodeCount?: number;
      readonly toolName?: string;
      readonly reason?: string;
    }
  | {
      readonly id: string;
      readonly kind: 'cursor';
      readonly ts: number;
      readonly eventSeq: number;
      readonly cursorId: string;
      readonly forkable: boolean;
      readonly label?: string;
    }
  | {
      readonly id: string;
      readonly kind: 'lifecycle';
      readonly ts: number;
      readonly badge: string;
      readonly summary: string;
      readonly tone?: 'neutral' | 'ok' | 'warn' | 'danger';
      readonly detail?: unknown;
    };

function asObj(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val) ? val as Record<string, unknown> : {};
}

function extractToolContentText(rawContent: unknown): string | undefined {
  if (!Array.isArray(rawContent)) return undefined;
  const parts: string[] = [];
  for (const item of rawContent) {
    const rec = asObj(item);
    if (rec.type === 'content') {
      const inner = asObj(rec.content);
      if (inner.type === 'text' && typeof inner.text === 'string') {
        parts.push(inner.text);
      }
    } else if (rec.type === 'text' && typeof rec.text === 'string') {
      parts.push(rec.text);
    } else if (rec.type === 'terminal' && typeof rec.terminalId === 'string') {
      parts.push(`[terminal:${rec.terminalId}]`);
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function matchesMcpTool(toolTitleOrName: string, mcpToolName: string): boolean {
  const hay = toolTitleOrName.toLowerCase();
  const needle = mcpToolName.toLowerCase();
  return hay === needle || hay.includes(needle);
}

export function applyUserRefMapping(
  text: string,
  labels: Readonly<Record<string, string>>,
): string {
  if (!text) return text;
  const keys = Object.keys(labels);
  if (keys.length === 0) return text;
  return text.replace(/\b(u[1-9]\d*|bot)\b/gu, match => {
    const label = labels[match];
    return label ? `${label}(${match})` : match;
  });
}

/**
 * Projects raw AgentTraceEvent entries (from live SSE tap or native ACP session/load)
 * into structured UI blocks, merging incremental chunks & matching MCP/permission telemetry.
 */
export function projectAcpTraceTimeline(events: readonly AgentTraceEvent[]): AcpTimelineItem[] {
  const items: AcpTimelineItem[] = [];
  const toolIndexById = new Map<string, number>();

  for (const ev of events) {
    if (ev.kind === 'prompt_started') {
      const text = typeof ev.payload.text === 'string' ? ev.payload.text : '';
      const imageCount = typeof ev.payload.imageCount === 'number' ? ev.payload.imageCount : 0;
      if (text) {
        items.push({
          id: `user-${ev.seq}`,
          kind: 'user',
          ts: ev.ts,
          text,
          ...(imageCount > 0 ? { imageCount } : {}),
        });
      }
      continue;
    }

    if (ev.kind === 'prompt_finished') {
      const error = typeof ev.payload.error === 'string' ? ev.payload.error : undefined;
      const stopReason = typeof ev.payload.stopReason === 'string' ? ev.payload.stopReason : undefined;
      const durationMs = typeof ev.payload.durationMs === 'number' ? ev.payload.durationMs : undefined;
      items.push({
        id: `done-${ev.seq}`,
        kind: 'lifecycle',
        ts: ev.ts,
        badge: error ? 'Turn 失败' : 'Turn 完成',
        summary: [
          stopReason ? `stopReason=${stopReason}` : '',
          durationMs !== undefined ? `${durationMs}ms` : '',
          error ?? '',
        ].filter(Boolean).join(' · ') || '已完成',
        tone: error ? 'danger' : 'ok',
      });
      continue;
    }

    if (ev.kind === 'error') {
      items.push({
        id: `err-${ev.seq}`,
        kind: 'lifecycle',
        ts: ev.ts,
        badge: '错误',
        summary: typeof ev.payload.message === 'string' ? ev.payload.message : '未知错误',
        tone: 'danger',
      });
      continue;
    }

    if (ev.kind === 'session_lifecycle') {
      const phase = typeof ev.payload.phase === 'string' ? ev.payload.phase : 'event';
      items.push({
        id: `life-${ev.seq}`,
        kind: 'lifecycle',
        ts: ev.ts,
        badge: phase === 'created' ? '会话创建' : phase === 'closed' ? '会话关闭' : '会话初始化',
        summary: [
          ev.payload.model ? `model=${String(ev.payload.model)}` : '',
          ev.payload.reasoningEffort ? `effort=${String(ev.payload.reasoningEffort)}` : '',
          ev.payload.parentSessionId ? `forkFrom=${String(ev.payload.parentSessionId).slice(0, 12)}` : '',
          ev.payload.forkCursorId ? `cursor=${String(ev.payload.forkCursorId)}` : '',
        ].filter(Boolean).join(' · ') || phase,
        tone: 'neutral',
        detail: ev.payload.systemPreview ? ev.payload.systemPreview : undefined,
      });
      continue;
    }

    if (ev.kind === 'virtual_delivery') {
      items.push({
        id: `vdel-${ev.seq}`,
        kind: 'virtual_delivery',
        ts: ev.ts,
        deliveryKind: String(ev.payload.kind ?? 'message'),
        ...(typeof ev.payload.text === 'string' ? { text: ev.payload.text } : {}),
        ...(typeof ev.payload.fileName === 'string' ? { fileName: ev.payload.fileName } : {}),
        ...(typeof ev.payload.bytes === 'number' ? { bytes: ev.payload.bytes } : {}),
        ...(typeof ev.payload.nodeCount === 'number' ? { nodeCount: ev.payload.nodeCount } : {}),
        ...(typeof ev.payload.toolName === 'string' ? { toolName: ev.payload.toolName } : {}),
        ...(typeof ev.payload.reason === 'string' ? { reason: ev.payload.reason } : {}),
      });
      continue;
    }

    if (ev.kind === 'permission_decision') {
      const toolCallId = typeof ev.payload.toolCallId === 'string' ? ev.payload.toolCallId : '';
      const allowed = ev.payload.allowed === true;
      const reason = typeof ev.payload.reason === 'string' ? ev.payload.reason : '';
      const existingIdx = toolCallId ? toolIndexById.get(toolCallId) : undefined;
      if (existingIdx !== undefined) {
        const cur = items[existingIdx];
        if (cur && cur.kind === 'tool_call') {
          items[existingIdx] = {
            ...cur,
            permission: { allowed, reason },
          };
          continue;
        }
      }
      items.push({
        id: `perm-${ev.seq}`,
        kind: 'lifecycle',
        ts: ev.ts,
        badge: allowed ? '权限放行' : '权限拒绝',
        summary: `${String(ev.payload.toolName ?? ev.payload.title ?? toolCallId)}: ${reason}`,
        tone: allowed ? 'ok' : 'warn',
        detail: ev.payload.rawInput,
      });
      continue;
    }

    if (ev.kind === 'mcp_tool_call') {
      const toolName = typeof ev.payload.toolName === 'string' ? ev.payload.toolName : 'mcp_tool';
      const mcpDetail = {
        ...(typeof ev.payload.mode === 'string' ? { mode: ev.payload.mode } : {}),
        durationMs: typeof ev.payload.durationMs === 'number' ? ev.payload.durationMs : 0,
        args: ev.payload.args,
        resultPreview: typeof ev.payload.resultPreview === 'string' ? ev.payload.resultPreview : '',
        isError: ev.payload.isError === true,
      };
      let matched = false;
      for (let i = items.length - 1; i >= Math.max(0, items.length - 10); i -= 1) {
        const cand = items[i];
        if (cand?.kind === 'tool_call' && !cand.mcpDetail && matchesMcpTool(`${cand.name ?? ''} ${cand.title}`, toolName)) {
          items[i] = { ...cand, mcpDetail };
          matched = true;
          break;
        }
      }
      if (!matched) {
        items.push({
          id: `mcp-${ev.seq}`,
          kind: 'mcp_call',
          ts: ev.ts,
          toolName,
          ...mcpDetail,
        });
      }
      continue;
    }

    if (ev.kind === 'acp_update') {
      const update = asObj(ev.payload.update);
      const kind = String(update.sessionUpdate ?? ev.payload.sessionUpdate ?? '');

      if (kind === 'user_message_chunk') {
        const content = asObj(update.content);
        const text = content.type === 'text' && typeof content.text === 'string' ? content.text : '';
        if (!text) continue;
        const last = items[items.length - 1];
        if (last?.kind === 'user') {
          items[items.length - 1] = { ...last, text: `${last.text}${text}` };
        } else {
          items.push({ id: `uchunk-${ev.seq}`, kind: 'user', ts: ev.ts, text });
        }
        continue;
      }

      if (kind === 'agent_thought_chunk') {
        const content = asObj(update.content);
        const text = content.type === 'text' && typeof content.text === 'string' ? content.text : '';
        if (!text) continue;
        const last = items[items.length - 1];
        if (last?.kind === 'thought') {
          items[items.length - 1] = { ...last, text: `${last.text}${text}` };
        } else {
          items.push({ id: `thought-${ev.seq}`, kind: 'thought', ts: ev.ts, text });
        }
        continue;
      }

      if (kind === 'agent_message_chunk') {
        const content = asObj(update.content);
        const text = content.type === 'text' && typeof content.text === 'string' ? content.text : '';
        if (!text) continue;
        const last = items[items.length - 1];
        if (last?.kind === 'message') {
          items[items.length - 1] = { ...last, text: `${last.text}${text}` };
        } else {
          items.push({ id: `msg-${ev.seq}`, kind: 'message', ts: ev.ts, text });
        }
        continue;
      }

      if (kind === 'tool_call') {
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : `tc-${ev.seq}`;
        const item: AcpTimelineItem = {
          id: `tc-${ev.seq}`,
          kind: 'tool_call',
          ts: ev.ts,
          toolCallId,
          title: typeof update.title === 'string' ? update.title : 'Tool Call',
          ...(typeof update.name === 'string' ? { name: update.name } : {}),
          ...(typeof update.kind === 'string' ? { toolKind: update.kind } : {}),
          status: typeof update.status === 'string' ? update.status : 'pending',
          ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
          ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
          ...(extractToolContentText(update.content) ? { contentText: extractToolContentText(update.content) } : {}),
        };
        toolIndexById.set(toolCallId, items.length);
        items.push(item);
        continue;
      }

      if (kind === 'tool_call_update') {
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
        const existingIdx = toolCallId ? toolIndexById.get(toolCallId) : undefined;
        const contentText = extractToolContentText(update.content);
        if (existingIdx !== undefined) {
          const prev = items[existingIdx];
          if (prev?.kind === 'tool_call') {
            items[existingIdx] = {
              ...prev,
              title: typeof update.title === 'string' && update.title ? update.title : prev.title,
              ...(typeof update.name === 'string' && update.name ? { name: update.name } : {}),
              ...(typeof update.kind === 'string' && update.kind ? { toolKind: update.kind } : {}),
              status: typeof update.status === 'string' && update.status ? update.status : prev.status,
              ...(update.rawInput !== undefined && update.rawInput !== null ? { rawInput: update.rawInput } : {}),
              ...(update.rawOutput !== undefined && update.rawOutput !== null ? { rawOutput: update.rawOutput } : {}),
              ...(contentText ? { contentText } : {}),
            };
            continue;
          }
        }
        const item: AcpTimelineItem = {
          id: `tcu-${ev.seq}`,
          kind: 'tool_call',
          ts: ev.ts,
          toolCallId: toolCallId || `tcu-${ev.seq}`,
          title: typeof update.title === 'string' ? update.title : typeof update.name === 'string' ? update.name : 'Tool Call',
          ...(typeof update.name === 'string' ? { name: update.name } : {}),
          ...(typeof update.kind === 'string' ? { toolKind: update.kind } : {}),
          status: typeof update.status === 'string' ? update.status : 'in_progress',
          ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
          ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
          ...(contentText ? { contentText } : {}),
        };
        if (toolCallId) toolIndexById.set(toolCallId, items.length);
        items.push(item);
        continue;
      }

      if (kind === 'plan' || kind === 'plan_update') {
        const entries = Array.isArray(update.entries)
          ? update.entries.map(e => {
              const rec = asObj(e);
              return {
                content: String(rec.content ?? ''),
                ...(typeof rec.status === 'string' ? { status: rec.status } : {}),
                ...(typeof rec.priority === 'string' ? { priority: rec.priority } : {}),
              };
            })
          : [];
        items.push({ id: `plan-${ev.seq}`, kind: 'plan', ts: ev.ts, entries });
        continue;
      }

      if (kind === 'cursor_update') {
        const cursorId = typeof update.cursorId === 'string' ? update.cursorId.trim() : '';
        if (!cursorId) continue;
        const caps = update.capabilities;
        const forkable = Boolean(caps && typeof caps === 'object' && (caps as Record<string, unknown>).fork !== null);
        const anchor = asObj(update.anchor);
        const label = typeof anchor.messageId === 'string' ? `锚点 ${anchor.messageId}` : undefined;
        items.push({
          id: `cursor-${ev.seq}-${cursorId}`,
          kind: 'cursor',
          ts: ev.ts,
          eventSeq: ev.seq,
          cursorId,
          forkable,
          ...(label ? { label } : {}),
        });
        continue;
      }

      if (kind === 'usage_update') {
        items.push({
          id: `usage-${ev.seq}`,
          kind: 'lifecycle',
          ts: ev.ts,
          badge: 'Token 用量',
          summary: [
            update.used !== undefined ? `used=${String(update.used)}` : '',
            update.size !== undefined ? `size=${String(update.size)}` : '',
          ].filter(Boolean).join(' / ') || 'usage_update',
          tone: 'neutral',
          detail: update,
        });
        continue;
      }

      if (kind === 'compaction_update' || kind === 'notice' || kind === 'subagent_update') {
        items.push({
          id: `upd-${ev.seq}`,
          kind: 'lifecycle',
          ts: ev.ts,
          badge: kind === 'compaction_update' ? '上下文压缩' : kind === 'subagent_update' ? '子 Agent' : '通知',
          summary: typeof update.message === 'string'
            ? update.message
            : typeof update.summary === 'string'
              ? update.summary
              : kind,
          tone: 'neutral',
          detail: update,
        });
      }
    }
  }

  return items;
}
