/** Sticker refs are global. The caller enforces conversation permissions. Labels come from untrusted images. */
export interface StickerRef {
  readonly ref: string;
  readonly label: string;
  readonly slot?: number;
}

export interface StickerHooks {
  readonly account?: string;
  slots(): readonly StickerRef[];
  browse(page: number): Promise<{
    readonly items: readonly StickerRef[];
    readonly total: number;
    readonly jpeg?: Buffer;
  }>;
  /** Resolved only in the bridge. The model never sees account identifiers or media URLs. */
  nativeId(ref: string): string | undefined;
  refForFile?(file: string): string | undefined;
  sent(ref: string): void;
}

export type GroupInteraction =
  | { kind: 'poke'; userId: number }
  | { kind: 'reaction'; messageId: string; emojiId: string; set: boolean };
