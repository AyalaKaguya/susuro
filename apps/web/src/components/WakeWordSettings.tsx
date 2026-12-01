'use client';

import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { SwitchField, TextField } from '@/components/ConfigFields';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { asArr, asObj, asStr, type PlainRecord } from '@/lib/use-config-editor';

interface PersonaWakeWord {
  readonly word: string;
  readonly persona: string;
}

interface WakeWordDraft {
  readonly words: string;
  readonly personas: readonly PersonaWakeWord[];
  readonly ownsWords: boolean;
  readonly ownsPersonas: boolean;
}

const DEFAULT_WAKE_WORDS = ['苏苏洛', 'susuro'] as const;

function personaRows(value: unknown): PersonaWakeWord[] {
  return Array.isArray(value) ? value.map(entry => {
    const row = asObj(entry);
    return { word: asStr(row.word), persona: asStr(row.persona) };
  }) : [];
}

function normalizeWord(word: string): string {
  return word.normalize('NFKC').trim().toLowerCase();
}

function duplicateWord(words: readonly string[]): string | undefined {
  const seen = new Set<string>();
  return words.find(word => {
    const normalized = normalizeWord(word);
    if (seen.has(normalized)) return true;
    seen.add(normalized);
    return false;
  });
}

export function WakeWordSettings({ awareness, inherited, path, updateFields }: {
  readonly awareness: PlainRecord;
  readonly inherited?: PlainRecord;
  readonly path: readonly string[];
  readonly updateFields: (entries: readonly (readonly [readonly string[], unknown])[], immediate?: boolean) => void;
}) {
  const [draft, setDraft] = useState<WakeWordDraft | null>(null);
  const words = awareness.wake_words ?? inherited?.wake_words;
  const saved: WakeWordDraft = {
    words: (Array.isArray(words) ? asArr<string>(words) : DEFAULT_WAKE_WORDS).join(', '),
    personas: personaRows(awareness.persona_wake_words ?? inherited?.persona_wake_words),
    ownsWords: !inherited || awareness.wake_words !== undefined,
    ownsPersonas: !inherited || awareness.persona_wake_words !== undefined,
  };
  const values = draft ?? saved;
  const displayedWords = values.ownsWords ? values.words
    : asArr<string>(inherited?.wake_words ?? DEFAULT_WAKE_WORDS).join(', ');
  const displayedPersonas = values.ownsPersonas ? values.personas : personaRows(inherited?.persona_wake_words);
  const nextWords = values.words.split(/[,，\n]/u).map(word => word.trim()).filter(Boolean);
  const nextPersonas = values.personas.map(({ word, persona }) => ({ word: word.trim(), persona: persona.trim() }));
  const duplicateName = values.ownsWords ? duplicateWord(nextWords) : undefined;
  const duplicateAlias = values.ownsPersonas ? duplicateWord(nextPersonas.filter(row => row.word).map(row => row.word)) : undefined;
  const incompleteAlias = values.ownsPersonas && nextPersonas.some(row => !row.word || !row.persona);
  const tooManyWords = values.ownsWords && (nextWords.length > 32 || nextWords.some(word => word.length > 64));
  const aliasOutOfRange = values.ownsPersonas
    && (nextPersonas.length > 32 || nextPersonas.some(row => row.word.length > 64 || row.persona.length > 2_000));
  const invalid = Boolean(duplicateName || duplicateAlias || incompleteAlias || tooManyWords || aliasOutOfRange);
  const changed = JSON.stringify(values) !== JSON.stringify(saved);
  const update = (patch: Partial<WakeWordDraft>) => setDraft(previous => ({ ...(previous ?? saved), ...patch }));
  const updatePersona = (index: number, patch: Partial<PersonaWakeWord>) => update({
    personas: values.personas.map((row, i) => i === index ? { ...row, ...patch } : row),
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>{inherited ? '本群唤醒词与人设' : '群聊唤醒词与人设'}</CardTitle>
        <CardDescription>群消息正文提到名字或人设别名时，Susuro 会先看上下文，再决定是否回复。</CardDescription>
      </CardHeader>
      <CardContent>
        <form className="space-y-4" onSubmit={event => {
          event.preventDefault();
          if (!changed || invalid) return;
          updateFields([
            [[...path, 'wake_words'], values.ownsWords ? nextWords : undefined],
            [[...path, 'persona_wake_words'], values.ownsPersonas ? nextPersonas : undefined],
          ], true);
          setDraft(null);
        }}>
          {inherited ? <SwitchField label="覆盖全局唤醒词" checked={values.ownsWords}
            onChange={ownsWords => update({ ownsWords })} /> : null}
          <fieldset disabled={!values.ownsWords} className="space-y-2">
            <TextField label="名字唤醒词" value={displayedWords} placeholder="苏苏洛, susuro"
              multiline rows={2} onChange={words => update({ words })} />
            {values.ownsWords ? <p className="text-xs text-muted-foreground">用逗号或换行分隔，留空可停用名字唤醒。</p>
              : <p className="text-xs text-muted-foreground">使用全局唤醒词。</p>}
            {duplicateName ? <p role="alert" className="text-sm text-destructive">唤醒词「{duplicateName}」重复。</p> : null}
            {tooManyWords ? <p role="alert" className="text-sm text-destructive">最多 32 个唤醒词，每个最多 64 个字符。</p> : null}
          </fieldset>
          {inherited ? <SwitchField label="覆盖全局人设关联" checked={values.ownsPersonas}
            onChange={ownsPersonas => update({ ownsPersonas })} /> : null}
          <fieldset disabled={!values.ownsPersonas} className="space-y-3">
            <legend className="text-sm font-medium">关联人设</legend>
            {displayedPersonas.map(({ word, persona }, index) => (
              <div key={index} className="relative grid gap-3 rounded-lg border p-3 pr-12 sm:grid-cols-3">
                <TextField label={`别名 ${index + 1}`} value={word} placeholder="例如 技术顾问"
                  onChange={word => updatePersona(index, { word })} />
                <div className="sm:col-span-2">
                  <TextField label={`人设 ${index + 1}`} value={persona} placeholder="命中别名时使用的人设指令"
                    multiline rows={2} onChange={persona => updatePersona(index, { persona })} />
                </div>
                {values.ownsPersonas ? <Button type="button" variant="ghost" size="icon" className="absolute right-2 top-2"
                  aria-label={`移除人设关联 ${index + 1}`}
                  onClick={() => update({ personas: values.personas.filter((_, i) => i !== index) })}>
                  <Trash2 aria-hidden="true" />
                </Button> : null}
              </div>
            ))}
            {values.ownsPersonas ? (
              <Button type="button" variant="outline" size="sm" disabled={values.personas.length >= 32}
                onClick={() => update({ personas: [...values.personas, { word: '', persona: '' }] })}>
                <Plus aria-hidden="true" /> 添加关联
              </Button>
            ) : <p className="text-xs text-muted-foreground">使用全局人设关联。</p>}
            {duplicateAlias ? <p role="alert" className="text-sm text-destructive">人设别名「{duplicateAlias}」重复。</p> : null}
            {incompleteAlias ? <p className="text-xs text-muted-foreground">请填写每条关联的别名和人设。</p> : null}
            {aliasOutOfRange ? <p role="alert" className="text-sm text-destructive">最多 32 条关联，别名最多 64 个字符，人设最多 2000 个字符。</p> : null}
          </fieldset>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={!changed || invalid}>保存唤醒设置</Button>
            {changed ? <Button type="button" variant="ghost" onClick={() => setDraft(null)}>放弃更改</Button> : null}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
