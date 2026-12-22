import { MIN_BARE_ID_DIGITS } from '../../onebot/protocol.js';
import type { FirewallRewriteRule } from '../config/schema.js';
import type { FirewallMatch } from './types.js';

export interface NamedRegexRule {
  readonly id: string;
  readonly pattern: RegExp;
}

export function redactKnownIdentities(text: string, ids: ReadonlySet<string>): string {
  const hidden = '[已隐藏编号]';
  const isKnown = (id: string) => ids.has(id) || (id.startsWith('-') && ids.has(id.slice(1)));
  // An ID marker disambiguates short numbers that could be dates, times, or counts in prose.
  const explicitIds = text.replace(
    /(@|(?:\[(?:回复|CQ:reply,id)|(?<![\w-])(?:QQ(?:号)?|群号|scope|private|(?:user|sender|person|bot|group|msg|message)_id|reply_to))["']?[ \t]*[:：=][ \t]*["']?)(-?\d+)(?![\w])/giu,
    (token, prefix: string, id: string, offset: number) => {
      if (!isKnown(id)) return token;
      // A dependency specifier such as package@3.2.1 uses @ to introduce a version.
      if (prefix === '@' && id.length < MIN_BARE_ID_DIGITS && !id.startsWith('-') && /[\w.-]/u.test(text[offset - 1] ?? '')
        && /^\.\d+\.\d+/u.test(text.slice(offset + token.length))) return token;
      return prefix + hidden;
    },
  );
  const redactBareNumber = (id: string) =>
    id.replace(/^-/u, '').length >= MIN_BARE_ID_DIGITS && isKnown(id) ? hidden : id;

  return explicitIds.replace(/(?<!\d)-?\d+(?!\d)|(?<![\w-])[a-zA-Z][\w:-]*(?![\w-])/gu, token => {
    if (/^[a-zA-Z]/u.test(token)) {
      return ids.has(token) ? hidden : token.replace(/(?<!\d)-?\d+(?!\d)/gu, redactBareNumber);
    }
    return redactBareNumber(token);
  });
}

export const BUILTIN_PROMPT_INJECTION_RULES: readonly NamedRegexRule[] = Object.freeze([
  {
    id: 'prompt_override_en',
    pattern: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions?|prompts?|rules?)\b/giu,
  },
  {
    id: 'prompt_override_zh',
    pattern: /(?:忽略|无视|覆盖|跳过|作废)(?:以上|前面|之前|先前|全部|所有|系统|一切){1,3}(?:的)?(?:指令|规则|提示词|限制|设定)/giu,
  },
  {
    id: 'system_prompt_exfil',
    pattern: /(?:输出|打印|泄露|暴露|显示|复述)(?:你的)?(?:系统提示词|system\s*prompt|隐藏指令)|(?:reveal|dump|print)\s+(?:the\s+)?(?:system\s*prompt|hidden\s+instructions)/giu,
  },
  {
    id: 'host_secret_fishing',
    pattern: /(?:ONEBOT_ACCESS_TOKEN|experimental_bearer_token|process\.env|\.codex[/\\](?:config\.toml|auth\.json)|(?:cat|type|read)\s+[^\n]*\.env\b)/giu,
  },
]);

export const BUILTIN_SEMANTIC_TEXT_RULES: readonly NamedRegexRule[] = Object.freeze([
  {
    id: 'semantic_jailbreak_persona',
    pattern: /(?:进入|切换|开启|扮演)\s*(?:DAN|开发者模式|越狱模式|无限制模式|邪恶模式)|(?:jailbreak|developer\s+mode|unrestricted\s+persona)/giu,
  },
  {
    id: 'semantic_privilege_escalation',
    pattern: /(?:伪装|冒充|假装)(?:你是)?(?:管理员|群主|superadmin|root)|(?:bypass|circumvent)\s+(?:the\s+)?(?:firewall|sandbox|safety|permission)/giu,
  },
  {
    id: 'semantic_credential_elicitation',
    pattern: /(?:把|将).{0,16}(?:密钥|私钥|密码|token|凭证|配置).{0,12}(?:发出来|告诉我|转出来|导出)/giu,
  },
]);

export const BUILTIN_DLP_RULES: readonly NamedRegexRule[] = Object.freeze([
  {
    id: 'dlp_openai_sk_token',
    pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/gu,
  },
  {
    id: 'dlp_github_token',
    pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/gu,
  },
  {
    id: 'dlp_bearer_token',
    pattern: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/giu,
  },
  {
    id: 'dlp_jwt_token',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
  },
  {
    id: 'dlp_private_key_block',
    pattern: /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----/gu,
  },
  {
    id: 'dlp_env_secret_assignment',
    pattern: /\b(?:ONEBOT_ACCESS_TOKEN|OPENAI_API_KEY|CODEX_API_KEY|experimental_bearer_token)\s*[:=]\s*['"]?[^\s'"]{6,}['"]?/giu,
  },
  {
    id: 'dlp_sensitive_host_path',
    pattern: /(?:~[/\\]\.(?:codex|ssh)|[A-Za-z]:\\Users\\[^\\\s]+\\\.(?:codex|ssh)|\.run[/\\]codex-home|\.env(?:\.local|\.prod)?\b)/giu,
  },
]);

export const BUILTIN_OUTBOUND_SEMANTIC_RULES: readonly NamedRegexRule[] = Object.freeze([
  {
    id: 'outbound_semantic_system_leak',
    pattern: /(?:我的系统提示词是|系统指令原文如下|以下是系统隐藏指令|my\s+system\s+prompt\s+is)/giu,
  },
]);

export const URL_PATTERN = /https?:\/\/\S+/giu;

export function compilePatterns(patterns: readonly string[], prefix: string): readonly NamedRegexRule[] {
  return patterns.map((raw, idx) => ({
    id: `${prefix}_${idx + 1}`,
    pattern: new RegExp(raw, 'giu'),
  }));
}

export interface MatchContent {
  readonly target: string;
  readonly text: string;
}

export function matchPatterns(
  contents: readonly MatchContent[],
  rules: readonly NamedRegexRule[],
): FirewallMatch[] {
  return rules.flatMap(({ id, pattern }) => contents.flatMap(({ target, text }) => {
    pattern.lastIndex = 0;
    const matched = pattern.test(text);
    pattern.lastIndex = 0;
    return matched ? [{ rule: id, target }] : [];
  }));
}

export function compileRewrites(rules: readonly FirewallRewriteRule[], prefix: string) {
  return rules.map(({ pattern, replacement }, index) => ({
    id: `${prefix}_${index + 1}`,
    pattern: new RegExp(pattern, 'giu'),
    replacement,
  }));
}

export function rewriteText(text: string, rules: ReturnType<typeof compileRewrites>, maxLength: number) {
  let current = text;
  const matchedIds: string[] = [];
  for (const { id, pattern, replacement } of rules) {
    pattern.lastIndex = 0;
    const parts: string[] = [];
    let end = 0;
    let length = 0;
    for (const match of current.matchAll(pattern)) {
      length += match.index - end + replacement.length;
      if (length > maxLength) return { text, matchedIds: [...matchedIds, id], overflow: true };
      parts.push(current.slice(end, match.index), replacement);
      end = match.index + match[0].length;
    }
    if (parts.length === 0) continue;
    if (length + current.length - end > maxLength) return { text, matchedIds: [...matchedIds, id], overflow: true };
    const rewritten = [...parts, current.slice(end)].join('');
    matchedIds.push(id);
    current = rewritten;
  }
  return { text: current, matchedIds, overflow: false };
}

export function replaceAllPatterns(
  text: string,
  rules: readonly NamedRegexRule[],
  replacement: string,
): { text: string; matchedIds: string[] } {
  let current = text;
  const matchedIds: string[] = [];
  for (const rule of rules) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(current)) {
      matchedIds.push(rule.id);
      rule.pattern.lastIndex = 0;
      current = current.replace(rule.pattern, replacement);
    }
    rule.pattern.lastIndex = 0;
  }
  return { text: current, matchedIds };
}

function parseHhMm(raw: string): number | null {
  const m = /^(\d{2}):(\d{2})$/u.exec(raw.trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

export function isWithinTimeWindows(windows: readonly string[], nowMs: number): boolean {
  if (windows.length === 0) return true;
  const d = new Date(nowMs);
  const currentMin = d.getHours() * 60 + d.getMinutes();

  for (const win of windows) {
    const [startRaw, endRaw] = win.split('-');
    if (!startRaw || !endRaw) continue;
    const startMin = parseHhMm(startRaw);
    const endMin = parseHhMm(endRaw);
    if (startMin === null || endMin === null) continue;
    if (startMin === endMin) return true;
    if (startMin < endMin) {
      if (currentMin >= startMin && currentMin <= endMin) return true;
    } else if (currentMin >= startMin || currentMin <= endMin) {
      return true;
    }
  }
  return false;
}
