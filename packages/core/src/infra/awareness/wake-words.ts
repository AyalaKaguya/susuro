import type { AwarenessConfig } from '../config/schema.js';
import type { WakeWordMatch } from './types.js';

function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

function containsWakeWord(text: string, word: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  if (!escaped) return false;
  const latinWordChar = '[\\p{Script=Latin}\\p{M}\\p{N}_]';
  const start = new RegExp(`^${latinWordChar}`, 'u').test(word);
  const end = new RegExp(`${latinWordChar}$`, 'u').test(word);
  return new RegExp(`${start ? `(?<!${latinWordChar})` : ''}${escaped}${end ? `(?!${latinWordChar})` : ''}`, 'u').test(text);
}

export function findWakeWord(directText: string, awareness: AwarenessConfig): WakeWordMatch | undefined {
  if (!directText.trim()) return undefined;
  const text = normalize(directText)
    .replace(/(?:https?:\/\/|www\.)[^\s<>()「」『』，。！？]+/gu, ' ')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu, ' ');
  let bestPersona: WakeWordMatch | undefined;
  let longest = 0;
  for (const entry of awareness.personaWakeWords) {
    const word = normalize(entry.word);
    if (word.length > longest && containsWakeWord(text, word)) {
      bestPersona = entry;
      longest = word.length;
    }
  }
  if (bestPersona) return bestPersona;

  const word = awareness.wakeWords.find(word => containsWakeWord(text, normalize(word)));
  return word ? { word } : undefined;
}
