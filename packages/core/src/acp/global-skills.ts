import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const catalog = [{
  id: 'i-have-adhd',
  name: 'i-have-adhd',
  description: '先给结论或下一步，多步骤用编号，减少偏题和重复。',
}] as const;

export async function getGlobalAcpSkillCatalog() {
  return catalog;
}

export function hasGlobalAcpSkill(id: string): boolean {
  return catalog.some(skill => skill.id === id);
}

export function loadGlobalAcpSkills(ids: readonly string[] = []) {
  return [...new Set(ids)].map(id => {
    const entry = catalog.find(skill => skill.id === id);
    if (!entry) throw new Error('Unknown global ACP skill');
    const source = new URL(`../../skills/${entry.id}/`, import.meta.url);
    const markdown = readFileSync(new URL('SKILL.md', source), 'utf8');
    const instructions = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, '').trim();
    if (!instructions) throw new Error('Global ACP skill has no instructions');
    return { id: entry.id, source, markdown, instructions };
  });
}

export async function installGlobalAcpSkills(home: string, skills: ReturnType<typeof loadGlobalAcpSkills>): Promise<void> {
  for (const { id } of catalog) {
    const directory = path.join(home, 'skills', 'susuro-global', id);
    const target = path.join(directory, 'SKILL.md');
    const skill = skills.find(entry => entry.id === id);
    if (!skill) {
      await rm(target, { force: true });
      continue;
    }
    await mkdir(path.join(directory, 'agents'), { recursive: true, mode: 0o700 });
    const temporary = path.join(directory, `SKILL.${randomUUID()}.tmp`);
    try {
      await writeFile(path.join(directory, 'agents', 'openai.yaml'),
        readFileSync(new URL('agents/openai.yaml', skill.source)), { mode: 0o600 });
      await writeFile(temporary, skill.markdown, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}
