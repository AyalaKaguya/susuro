export const GROUP_PROMPT_MENTION_PATTERN = /@\{([^{}\r\n]+)\}/gu;

export function countGroupPromptMentions(template: string): number {
  if (!template) return 0;
  let count = 0;
  for (const _match of template.matchAll(GROUP_PROMPT_MENTION_PATTERN)) {
    count += 1;
  }
  return count;
}
