import type { OpaqueIdMapper } from './opaque-ids.js';
import {
  GROUP_PROMPT_MENTION_PATTERN,
  countGroupPromptMentions,
} from '../infra/text/group-prompt-mentions.js';

export { countGroupPromptMentions };

export const QQ_SINGLE_MESSAGE_MAX_CHARS = 100;
export const MAX_INLINE_FILE_BYTES = 16 * 1024;

// A style preference shared by the system prompt, turn plan and MCP descriptions.
export const GROUP_SHORT_REPLY_GUIDANCE =
  '日常群聊默认一轮发一个气泡，一句说清就收。整轮 20～40 字仅供参考，更短也好，不用凑字数。即使查了很多资料，也先说最有用的结论，细节留给追问。确有独立且必要的补充时再发第二条，避免逐个要点连发。对方明确要求详解时按需展开。';

export interface MarkdownStripResult {
  readonly text: string;
  readonly stripped: boolean;
  readonly detectedKinds: readonly string[];
}

const MARKDOWN_KIND_LABELS: Readonly<Record<string, string>> = {
  code_fence: '代码块',
  inline_code: '行内代码',
  image_link: '图片语法',
  markdown_link: '链接语法',
  heading: '标题',
  horizontal_rule: '分割线',
  blockquote: '引用',
  list_marker: '列表',
  table: '表格',
  bold: '粗体',
  italic: '斜体',
  strikethrough: '删除线',
};

export function formatMarkdownKindsZh(kinds: readonly string[]): string {
  const labels: string[] = [];
  for (const kind of kinds) {
    const mapped = MARKDOWN_KIND_LABELS[kind] ?? kind;
    if (!labels.includes(mapped)) labels.push(mapped);
  }
  return labels.join('、') || 'Markdown 格式';
}

export function countVisibleChars(text: string): number {
  return Array.from(text.trim()).length;
}

/**
 * Strips Markdown formatting constructs from QQ reply text while preserving
 * clean plain text (including spacing around inline `@` / face segments,
 * snake_case identifiers, arithmetic `*`, and `[表情:...]` markers).
 */
export function stripMarkdownFormatting(input: string): MarkdownStripResult {
  if (!input) {
    return { text: input, stripped: false, detectedKinds: [] };
  }

  let out = input;
  const kinds = new Set<string>();

  // 1. Fenced code blocks ```lang\n...\n```
  out = out.replace(/```[^\n`]*\r?\n([\s\S]*?)```/gu, (_m, body: string) => {
    kinds.add('code_fence');
    return body.replace(/\r?\n$/u, '');
  });
  out = out.replace(/```([^`]+)```/gu, (_m, body: string) => {
    kinds.add('code_fence');
    return body.trim();
  });

  // 2. Inline code `...`
  out = out.replace(/`([^`\r\n]+)`/gu, (_m, body: string) => {
    kinds.add('inline_code');
    return body;
  });

  // 3. Markdown images ![alt](url)
  out = out.replace(/!\[([^\]\r\n]*)\]\(([^)\r\n]+)\)/gu, (_m, alt: string) => {
    kinds.add('image_link');
    return alt.trim();
  });

  // 4. Markdown links [label](url)
  out = out.replace(/\[([^\]\r\n]+)\]\((https?:\/\/[^\s)]+|[^)\s]+)\)/gu, (_m, label: string, url: string) => {
    kinds.add('markdown_link');
    const cleanLabel = label.trim();
    const cleanUrl = url.trim();
    if (!cleanLabel || cleanLabel === cleanUrl) return cleanUrl;
    return `${cleanLabel} (${cleanUrl})`;
  });

  // 5. Horizontal rules
  out = out.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gmu, () => {
    kinds.add('horizontal_rule');
    return '';
  });

  // 6. ATX headings (# Title)
  out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/gmu, (_m, title: string) => {
    kinds.add('heading');
    return title;
  });

  // 7. Markdown table separator & pipe rows
  out = out.replace(/^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*:?-{2,}:?[ \t]*\|?[ \t]*$/gmu, () => {
    kinds.add('table');
    return '';
  });
  out = out.replace(/^[ \t]*\|(.+)\|[ \t]*$/gmu, (_m, rowBody: string) => {
    kinds.add('table');
    return rowBody
      .split('|')
      .map(cell => cell.trim())
      .filter(Boolean)
      .join(' / ');
  });

  // 8. Blockquotes (> quote)
  out = out.replace(/^[ \t]*>[ \t]?/gmu, () => {
    kinds.add('blockquote');
    return '';
  });

  // 9. Unordered list markers (- item, * item, + item)
  out = out.replace(/^[ \t]*[-*+][ \t]+/gmu, () => {
    kinds.add('list_marker');
    return '';
  });

  // 10. Bold (**text** and __text__)
  out = out.replace(/\*\*([^\r\n*]+(?:\*(?!\*)[^\r\n*]*)*)\*\*/gu, (_m, body: string) => {
    kinds.add('bold');
    return body;
  });
  out = out.replace(/(?<![\p{L}\p{N}_])__([^_\r\n]+?)__(?![\p{L}\p{N}_])/gu, (_m, body: string) => {
    kinds.add('bold');
    return body;
  });

  // 11. Strikethrough (~~text~~)
  out = out.replace(/~~([^~\r\n]+?)~~/gu, (_m, body: string) => {
    kinds.add('strikethrough');
    return body;
  });

  // 12. Italic (*text* and _text_, avoiding math spacing and snake_case identifiers)
  out = out.replace(/(?<!\*)\*(?!\s)([^*\r\n]+?)(?<!\s)\*(?!\*)/gu, (_m, body: string) => {
    kinds.add('italic');
    return body;
  });
  out = out.replace(/(?<![\p{L}\p{N}_])_(?!\s)([^_\r\n]+?)(?<!\s)_(?![\p{L}\p{N}_])/gu, (_m, body: string) => {
    kinds.add('italic');
    return body;
  });

  if (kinds.size === 0) {
    return { text: input, stripped: false, detectedKinds: [] };
  }

  out = out
    .replace(/[ \t]+$/gmu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();

  return {
    text: out,
    stripped: true,
    detectedKinds: [...kinds],
  };
}

export interface ResolvedGroupPromptMention {
  readonly raw: string;
  readonly userRef: string;
  readonly displayName?: string;
}

/**
 * Resolves `@{昵称|QQ号}`, `@{QQ号}`, `@{昵称}`, and `@{bot}` placeholders in
 * a per-group firewall prompt into Susuro opaque framework handles (`@昵称(uN)` /
 * `@Susuro(bot)`) and registers referenced members in `OpaqueIdMapper`.
 */
export function resolveGroupPromptMentions(
  template: string,
  options: {
    readonly mapper?: OpaqueIdMapper;
    readonly resolveDisplayName?: (userId: number) => string | undefined;
    readonly findUserIdByName?: (name: string) => number | undefined;
  } = {},
): {
  readonly text: string;
  readonly resolvedMentions: readonly ResolvedGroupPromptMention[];
} {
  if (!template) {
    return { text: template, resolvedMentions: [] };
  }

  const resolvedMentions: ResolvedGroupPromptMention[] = [];
  const { mapper, resolveDisplayName, findUserIdByName } = options;

  const replaced = template.replace(GROUP_PROMPT_MENTION_PATTERN, (raw, inner: string) => {
    const body = inner.trim();
    if (!body) return raw;

    if (body.toLowerCase() === 'bot') {
      resolvedMentions.push({ raw, userRef: 'bot', displayName: 'Susuro' });
      return '@Susuro(bot)';
    }

    const explicitMatch = /^(.+?)\|([1-9]\d{4,15})$/u.exec(body);
    if (explicitMatch) {
      const hintName = explicitMatch[1]!.trim();
      const uid = Number(explicitMatch[2]!);
      if (Number.isSafeInteger(uid) && uid > 0) {
        const ref = mapper ? mapper.toUserRef(uid) : `QQ:${uid}`;
        if (ref === 'bot') {
          resolvedMentions.push({ raw, userRef: 'bot', displayName: 'Susuro' });
          return '@Susuro(bot)';
        }
        const name = resolveDisplayName?.(uid) || hintName;
        resolvedMentions.push({ raw, userRef: ref, displayName: name });
        return `@${name}(${ref})`;
      }
    }

    const idOnlyMatch = /^(?:qq:)?([1-9]\d{4,15})$/iu.exec(body);
    if (idOnlyMatch) {
      const uid = Number(idOnlyMatch[1]!);
      if (Number.isSafeInteger(uid) && uid > 0) {
        const ref = mapper ? mapper.toUserRef(uid) : `QQ:${uid}`;
        if (ref === 'bot') {
          resolvedMentions.push({ raw, userRef: 'bot', displayName: 'Susuro' });
          return '@Susuro(bot)';
        }
        const name = resolveDisplayName?.(uid);
        resolvedMentions.push({ raw, userRef: ref, ...(name ? { displayName: name } : {}) });
        return name ? `@${name}(${ref})` : `@${ref}`;
      }
    }

    const matchedUid = findUserIdByName?.(body);
    if (matchedUid !== undefined && Number.isSafeInteger(matchedUid) && matchedUid > 0) {
      const ref = mapper ? mapper.toUserRef(matchedUid) : `QQ:${matchedUid}`;
      if (ref === 'bot') {
        resolvedMentions.push({ raw, userRef: 'bot', displayName: 'Susuro' });
        return '@Susuro(bot)';
      }
      const name = resolveDisplayName?.(matchedUid) || body;
      resolvedMentions.push({ raw, userRef: ref, displayName: name });
      return `@${name}(${ref})`;
    }

    return `@${body}`;
  });

  const finalText = mapper ? mapper.sanitizeText(replaced, resolveDisplayName) : replaced;
  return {
    text: finalText,
    resolvedMentions,
  };
}
