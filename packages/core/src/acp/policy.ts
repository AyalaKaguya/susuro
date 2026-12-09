import type {
  ClientCapabilities,
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk/unstable';

export interface PermissionDecision {
  readonly allowed: boolean;
  readonly reason: string;
  readonly response: RequestPermissionResponse;
}

function normalizeToken(value: string): string {
  return value.trim().toLowerCase();
}

const READ_RULES = new Set(['read', 'fs:read', 'read_file', 'list_dir']);
const READ_EXACT_CANDIDATES = new Set([
  'read',
  'fs:read',
  'view_image',
  'viewimage',
  'read_file',
  'readfile',
  'list_dir',
  'listdir',
  'list_files',
  'listfiles',
  'stat',
]);
const READ_PREFIXES = ['read file', 'list files', 'view image'];

const VIEW_IMAGE_RULES = new Set(['view_image', 'viewimage']);
const VIEW_IMAGE_EXACT_CANDIDATES = new Set(['view_image', 'viewimage']);
const VIEW_IMAGE_PREFIXES = ['view image'];

const SEARCH_RULES = new Set(['search', 'grep', 'find', 'glob', 'fuzzy_search']);
const SEARCH_EXACT_CANDIDATES = new Set([
  'search',
  'grep',
  'grep_files',
  'find_files',
  'glob',
  'fuzzyfilesearch',
  'fuzzy_file_search',
  'web_search',
  'websearch',
  'web_search_call',
  'open_page',
  'openpage',
  'find_in_page',
  'findinpage',
]);
const SEARCH_PREFIXES = [
  'search for ',
  'search in ',
  'fuzzyfilesearch.',
  'web search',
  'open page:',
  'find in page',
];

const FETCH_RULES = new Set(['fetch', 'open_page', 'openpage', 'find_in_page', 'findinpage']);
const FETCH_EXACT_CANDIDATES = new Set([
  'fetch',
  'open_page',
  'openpage',
  'find_in_page',
  'findinpage',
  'web_fetch',
  'webfetch',
]);
const FETCH_PREFIXES = ['open page:', 'find in page'];

const WEB_SEARCH_RULES = new Set(['web_search', 'websearch']);
const WEB_SEARCH_EXACT_CANDIDATES = new Set([
  'web_search',
  'websearch',
  'web_search_call',
  'open_page',
  'openpage',
  'find_in_page',
  'findinpage',
]);
const WEB_SEARCH_PREFIXES = ['web search', 'open page:', 'find in page'];

const SUBAGENT_RULES = new Set([
  'subagent',
  'subagents',
  'multi_agent',
  'multi_agent_v2',
  'collab',
]);
const SUBAGENT_EXACT_CANDIDATES = new Set([
  'subagent',
  'subagents',
  'multi_agent',
  'multi_agent_v2',
  'collab',
  'collabagenttoolcall',
  'spawn_agent',
  'spawnagent',
  'send_input',
  'sendinput',
  'wait_agent',
  'waitagent',
  'close_agent',
  'closeagent',
  'resume_agent',
  'resumeagent',
  'list_agents',
  'listagents',
  'followup_task',
  'followuptask',
  'interrupt_agent',
  'interruptagent',
]);
const SUBAGENT_PREFIXES = [
  'start subagent ',
  'interact with subagent ',
  'interrupt subagent ',
  'complete subagent ',
];

function matchFamily(
  candidates: readonly string[],
  exactSet: ReadonlySet<string>,
  prefixes: readonly string[],
): boolean {
  return candidates.some(
    candidate =>
      exactSet.has(candidate) ||
      prefixes.some(prefix => candidate.startsWith(prefix)),
  );
}

function expandRuleMatches(normalizedRule: string, candidates: readonly string[]): boolean {
  if (READ_RULES.has(normalizedRule)) {
    return matchFamily(candidates, READ_EXACT_CANDIDATES, READ_PREFIXES);
  }
  if (VIEW_IMAGE_RULES.has(normalizedRule)) {
    return matchFamily(candidates, VIEW_IMAGE_EXACT_CANDIDATES, VIEW_IMAGE_PREFIXES);
  }
  if (SEARCH_RULES.has(normalizedRule)) {
    return matchFamily(candidates, SEARCH_EXACT_CANDIDATES, SEARCH_PREFIXES);
  }
  if (FETCH_RULES.has(normalizedRule)) {
    return matchFamily(candidates, FETCH_EXACT_CANDIDATES, FETCH_PREFIXES);
  }
  if (WEB_SEARCH_RULES.has(normalizedRule)) {
    return matchFamily(candidates, WEB_SEARCH_EXACT_CANDIDATES, WEB_SEARCH_PREFIXES);
  }
  if (SUBAGENT_RULES.has(normalizedRule)) {
    return matchFamily(candidates, SUBAGENT_EXACT_CANDIDATES, SUBAGENT_PREFIXES);
  }
  return false;
}

function matchesRule(rule: string, candidates: readonly string[]): boolean {
  const normalizedRule = normalizeToken(rule);
  if (!normalizedRule) return false;
  if (normalizedRule === '*') return true;
  if (normalizedRule.endsWith('*')) {
    const prefix = normalizedRule.slice(0, -1);
    return candidates.some(candidate => candidate.startsWith(prefix));
  }
  return candidates.includes(normalizedRule) || expandRuleMatches(normalizedRule, candidates);
}

function extractCandidates(request: RequestPermissionRequest): string[] {
  const candidates = new Set<string>();
  const toolCall = request.toolCall;
  if (typeof toolCall.kind === 'string' && toolCall.kind.trim()) {
    candidates.add(normalizeToken(toolCall.kind));
  }
  if (typeof toolCall.name === 'string' && toolCall.name.trim()) {
    candidates.add(normalizeToken(toolCall.name));
  }
  if (typeof toolCall.title === 'string' && toolCall.title.trim()) {
    candidates.add(normalizeToken(toolCall.title));
  }
  const rawInput = toolCall.rawInput;
  if (rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const record = rawInput as Record<string, unknown>;
    if (typeof record.server === 'string' && record.server.trim()) {
      candidates.add(`mcp:${normalizeToken(record.server)}`);
    }
    if (typeof record.serverName === 'string' && record.serverName.trim()) {
      candidates.add(`mcp:${normalizeToken(record.serverName)}`);
    }
    if (typeof record.tool === 'string' && record.tool.trim()) {
      candidates.add(normalizeToken(record.tool));
    }
    if (typeof record.type === 'string' && record.type.trim()) {
      candidates.add(normalizeToken(record.type));
    }
  }
  return [...candidates];
}

function pickOption(options: readonly PermissionOption[], allow: boolean): PermissionOption | undefined {
  if (allow) {
    return options.find(opt => opt.kind === 'allow_once') ?? options.find(opt => opt.kind === 'allow_always');
  }
  return options.find(opt => opt.kind === 'reject_once') ?? options.find(opt => opt.kind === 'reject_always');
}

/**
 * Evaluate an ACP permission request against the configured tool allowlist.
 * Empty allowlist denies every tool call by default.
 */
export function evaluatePermission(
  request: RequestPermissionRequest,
  allowedTools: readonly string[],
): PermissionDecision {
  const candidates = extractCandidates(request);
  const allowed =
    allowedTools.length > 0 &&
    allowedTools.some(rule => matchesRule(rule, candidates));

  const option = pickOption(request.options, allowed);
  if (allowed && option) {
    return {
      allowed: true,
      reason: `Matched allowlist (${candidates.join(', ') || 'unknown'})`,
      response: { outcome: { outcome: 'selected', optionId: option.optionId } },
    };
  }

  return {
    allowed: false,
    reason: allowedTools.length === 0
      ? 'Default zero-tool policy'
      : `Not in allowlist (${candidates.join(', ') || 'unknown'})`,
    response: option
      ? { outcome: { outcome: 'selected', optionId: option.optionId } }
      : { outcome: { outcome: 'cancelled' } },
  };
}

/**
 * Advertise minimal client capabilities matching the configured tool allowlist.
 */
export function buildClientCapabilities(allowedTools: readonly string[]): ClientCapabilities {
  const allowAll = allowedTools.some(rule => rule.trim() === '*');
  const allowRead = allowAll || allowedTools.some(rule => {
    const r = normalizeToken(rule);
    return r === 'read' || r === 'fs:read' || r === 'read_file';
  });
  const allowWrite = allowAll || allowedTools.some(rule => {
    const r = normalizeToken(rule);
    return r === 'edit' || r === 'fs:write';
  });
  const allowTerminal = allowAll || allowedTools.some(rule => {
    const r = normalizeToken(rule);
    return r === 'execute' || r === 'terminal' || r === 'shell' || r === 'shell_tool';
  });

  return {
    fs: {
      readTextFile: allowRead,
      writeTextFile: allowWrite,
    },
    terminal: allowTerminal,
    plan: {},
    session: {
      compaction: {},
      notices: {},
      cursors: {},
    },
  };
}
