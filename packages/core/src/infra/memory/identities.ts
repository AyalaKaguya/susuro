export function normalizePersonName(name: string): string {
  return name.trim()
    .replace(/(?:\s*[（(]\s*(?:\d{5,}|u\d+|bot)\s*[）)])+$/iu, '')
    .replace(/^QQ\s*[:：]\s*\d+$|^成员_\d{4}$/iu, '')
    .trim();
}

export function isIdentityAlias(alias: string): boolean {
  return /^(?:\d{5,15}|u\d+|QQ\s*[:：]\s*\d+)$/iu.test(alias.trim());
}
