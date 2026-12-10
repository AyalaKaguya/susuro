import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  GLOBAL_PERSONA_SCOPE_KEY,
  asRecord,
  buildUserAvatarUrls,
  fetchQqAvatarBytes,
  normalizeRawMemberProfile,
  positiveId,
  type ResolvedMemberPersona,
  type StoredPersonaLayer,
} from '@susuro/core';
import type {
  MemberPersonaDetailResponse,
  MemberPersonaLayer,
  MemberPersonaListItem,
  MemberPersonaSummary,
} from '@susuro/contracts';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

function layerImageEndpoint(userId: number, layer: StoredPersonaLayer): string | undefined {
  if (!layer.imageFile) return undefined;
  const cacheBust = layer.imageSha256?.slice(0, 12) ?? String(layer.updatedAt);
  const scopeParam = layer.scopeKind === 'global'
    ? 'scope=global'
    : `scope=group&scopeId=${encodeURIComponent(layer.scopeKey)}`;
  return `/api/personas/${userId}/image?${scopeParam}&v=${cacheBust}`;
}

function effectiveImageEndpoint(userId: number, resolved: ResolvedMemberPersona, scopeId?: string): string | undefined {
  const layer = resolved.effectiveImageLayer;
  if (!layer?.imageFile) return undefined;
  const cacheBust = layer.imageSha256?.slice(0, 12) ?? String(resolved.updatedAt ?? layer.updatedAt);
  const scopeQuery = scopeId ? `&scopeId=${encodeURIComponent(scopeId)}` : '';
  return `/api/personas/${userId}/image?scope=effective${scopeQuery}&v=${cacheBust}`;
}

function toLayerDto(layer: StoredPersonaLayer | null): MemberPersonaLayer | null {
  if (!layer) return null;
  const imageEndpoint = layerImageEndpoint(layer.userId, layer);
  return {
    scopeKey: layer.scopeKey,
    scopeKind: layer.scopeKind,
    hasImage: Boolean(layer.imageFile),
    ...(layer.imageMime ? { imageMimeType: layer.imageMime } : {}),
    ...(layer.imageBytes !== undefined ? { imageBytes: layer.imageBytes } : {}),
    ...(layer.imageSha256 ? { imageSha256: layer.imageSha256 } : {}),
    ...(layer.appearanceNote ? { appearanceNote: layer.appearanceNote } : {}),
    updatedAt: layer.updatedAt,
    ...(layer.updatedByUserId !== undefined ? { updatedByUserId: layer.updatedByUserId } : {}),
    updatedBySource: layer.updatedBySource,
    ...(imageEndpoint ? { imageEndpoint } : {}),
  };
}

function toSummaryDto(resolved: ResolvedMemberPersona, scopeId?: string): MemberPersonaSummary {
  const imageEndpoint = effectiveImageEndpoint(resolved.userId, resolved, scopeId);
  return {
    hasCustomImage: resolved.hasCustomImage,
    hasAppearanceNote: resolved.hasAppearanceNote,
    imageSource: resolved.imageSource,
    noteSource: resolved.noteSource,
    ...(resolved.appearanceNote ? { appearanceNote: resolved.appearanceNote } : {}),
    ...(resolved.updatedAt !== undefined ? { updatedAt: resolved.updatedAt } : {}),
    ...(imageEndpoint ? { imageEndpoint } : {}),
  };
}

@Injectable()
export class PersonaConsoleService {
  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {}

  private assertValidUserId(rawUserId: string): number {
    const uid = positiveId(rawUserId);
    if (!uid) {
      throw new BadRequestException('Invalid userId');
    }
    return uid;
  }

  private assertOptionalGroupScopeId(scopeId?: string): string | undefined {
    const clean = scopeId?.trim();
    if (!clean) return undefined;
    if (!/^[1-9]\d*$/u.test(clean)) {
      throw new BadRequestException('Invalid group scopeId');
    }
    const gid = Number(clean);
    const cfg = this.runtime.configService.get();
    if (
      !cfg.qq.groupIds.includes(gid)
      && !Object.prototype.hasOwnProperty.call(cfg.groups, clean)
      && !this.runtime.awareness.roster.getRoster(clean)
    ) {
      throw new NotFoundException('受管群聊不存在');
    }
    return clean;
  }

  private assertMutationScope(
    rawScope?: string,
    rawScopeId?: string,
  ): { readonly scopeKey: string; readonly cleanScopeId?: string } {
    const cleanScopeId = this.assertOptionalGroupScopeId(rawScopeId);
    const scope = rawScope?.trim() || GLOBAL_PERSONA_SCOPE_KEY;
    if (scope !== GLOBAL_PERSONA_SCOPE_KEY && scope !== 'group') {
      throw new BadRequestException('scope 必须是 global 或 group');
    }
    if (scope === 'group') {
      if (!cleanScopeId) {
        throw new BadRequestException('scope=group 时须指定有效的群号 scopeId');
      }
      return { scopeKey: cleanScopeId, cleanScopeId };
    }
    return { scopeKey: GLOBAL_PERSONA_SCOPE_KEY, cleanScopeId };
  }

  private buildNameLookup(scopeId?: string): (userId: number) => string {
    const cfg = this.runtime.configService.get();
    const roster = scopeId ? this.runtime.awareness.roster.getRoster(scopeId) : undefined;
    const directoryMap = new Map(this.runtime.directory.listUsers(cfg).map(u => [u.userId, u.displayName]));
    return (userId: number) => {
      if (userId === cfg.qq.botId && cfg.qq.botId > 0) return 'Susuro(Bot)';
      const m = roster?.members.get(userId);
      if (m) return m.card || m.nickname || directoryMap.get(userId) || `QQ:${userId}`;
      return directoryMap.get(userId) ?? `QQ:${userId}`;
    };
  }

  private avatarEndpointFor(userId: number, scopeId?: string): string {
    return `/api/personas/${userId}/avatar${scopeId ? `?scopeId=${encodeURIComponent(scopeId)}` : ''}`;
  }

  listPersonas(opts: { readonly scopeId?: string; readonly q?: string } = {}): MemberPersonaListItem[] {
    const cleanScopeId = this.assertOptionalGroupScopeId(opts.scopeId);
    const term = opts.q?.trim().toLowerCase() ?? '';
    const resolveName = this.buildNameLookup(cleanScopeId);
    const layers = this.runtime.personas.listLayers();
    const out: MemberPersonaListItem[] = [];

    for (const layer of layers) {
      if (cleanScopeId && layer.scopeKey !== GLOBAL_PERSONA_SCOPE_KEY && layer.scopeKey !== cleanScopeId) {
        continue;
      }
      const displayName = resolveName(layer.userId);
      if (term) {
        const hay = `${layer.userId} ${displayName} ${layer.scopeKey} ${layer.appearanceNote ?? ''}`.toLowerCase();
        if (!hay.includes(term)) continue;
      }
      const imageEndpoint = layerImageEndpoint(layer.userId, layer);
      const avatarScope = layer.scopeKind === 'group' ? layer.scopeKey : cleanScopeId;
      out.push({
        userId: layer.userId,
        displayName,
        scopeKey: layer.scopeKey,
        scopeKind: layer.scopeKind,
        hasImage: Boolean(layer.imageFile),
        ...(layer.imageMime ? { imageMimeType: layer.imageMime } : {}),
        ...(layer.imageBytes !== undefined ? { imageBytes: layer.imageBytes } : {}),
        ...(layer.appearanceNote ? { appearanceNote: layer.appearanceNote } : {}),
        updatedAt: layer.updatedAt,
        updatedBySource: layer.updatedBySource,
        ...(imageEndpoint ? { imageEndpoint } : {}),
        avatarEndpoint: this.avatarEndpointFor(layer.userId, avatarScope),
      });
    }
    return out;
  }

  getMemberPersonaDetail(rawUserId: string, scopeId?: string): MemberPersonaDetailResponse {
    const userId = this.assertValidUserId(rawUserId);
    const cleanScopeId = this.assertOptionalGroupScopeId(scopeId);
    const resolveName = this.buildNameLookup(cleanScopeId);
    const resolved = this.runtime.personas.resolveEffective(cleanScopeId, userId);

    return {
      ...(cleanScopeId ? { scopeId: cleanScopeId } : {}),
      userId,
      displayName: resolveName(userId),
      avatarEndpoint: this.avatarEndpointFor(userId, cleanScopeId),
      effective: toSummaryDto(resolved, cleanScopeId),
      global: toLayerDto(resolved.global),
      groupOverride: toLayerDto(resolved.groupOverride),
    };
  }

  async getMemberAvatar(
    rawUserId: string,
    scopeId?: string,
  ): Promise<{ readonly bytes: Buffer; readonly mimeType: string }> {
    const userId = this.assertValidUserId(rawUserId);
    const cleanScopeId = this.assertOptionalGroupScopeId(scopeId);
    const rosterMember = cleanScopeId ? this.runtime.awareness.roster.getMember(cleanScopeId, userId) : undefined;
    let explicitUrl: string | undefined;

    if (this.runtime.isOneBotConnected()) {
      const signal = AbortSignal.timeout(4_000);
      const [rawMember, rawStranger] = await Promise.all([
        cleanScopeId
          ? this.runtime.onebot.query('get_group_member_info', { group_id: Number(cleanScopeId), user_id: userId }, signal).catch(() => undefined)
          : Promise.resolve(undefined),
        this.runtime.onebot.query('get_stranger_info', { user_id: userId }, signal).catch(() => undefined),
      ]);
      explicitUrl = normalizeRawMemberProfile(userId, asRecord(rawMember), asRecord(rawStranger), rosterMember).avatarUrl;
    } else if (rosterMember) {
      explicitUrl = normalizeRawMemberProfile(userId, undefined, undefined, rosterMember).avatarUrl;
    }

    try {
      const fetched = await fetchQqAvatarBytes(buildUserAvatarUrls(userId, explicitUrl));
      return { bytes: fetched.buffer, mimeType: fetched.mimeType };
    } catch {
      throw new NotFoundException('成员头像暂时无法获取');
    }
  }

  async getPersonaImage(
    rawUserId: string,
    opts: { readonly scope?: string; readonly scopeId?: string } = {},
  ): Promise<{ readonly bytes: Buffer; readonly mimeType: string }> {
    const userId = this.assertValidUserId(rawUserId);
    const cleanScopeId = this.assertOptionalGroupScopeId(opts.scopeId);
    const scopeMode = opts.scope?.trim() || 'effective';

    let layer: StoredPersonaLayer | null = null;
    if (scopeMode === 'effective') {
      layer = this.runtime.personas.resolveEffective(cleanScopeId, userId).effectiveImageLayer;
    } else if (scopeMode === GLOBAL_PERSONA_SCOPE_KEY) {
      layer = this.runtime.personas.getLayer(GLOBAL_PERSONA_SCOPE_KEY, userId);
    } else if (scopeMode === 'group') {
      if (!cleanScopeId) {
        throw new BadRequestException('scope=group 时须提供 scopeId');
      }
      layer = this.runtime.personas.getLayer(cleanScopeId, userId);
    } else {
      throw new BadRequestException('scope 必须是 effective、global 或 group');
    }

    if (!layer?.imageFile) {
      throw new NotFoundException('该成员尚未设置自定义人设图');
    }
    const img = await this.runtime.personas.readPersonaImage(layer);
    if (!img) {
      throw new NotFoundException('人设图文件不存在或已损坏');
    }
    return img;
  }

  async updatePersonaNote(
    rawUserId: string,
    body: {
      readonly scope?: string;
      readonly scopeId?: string;
      readonly appearanceNote?: string | null;
    },
  ): Promise<MemberPersonaDetailResponse> {
    const userId = this.assertValidUserId(rawUserId);
    const { scopeKey, cleanScopeId } = this.assertMutationScope(body.scope, body.scopeId);
    if (body.appearanceNote === undefined || (body.appearanceNote !== null && typeof body.appearanceNote !== 'string')) {
      throw new BadRequestException('appearanceNote 必须是字符串或 null');
    }

    try {
      await this.runtime.personas.upsertPersona({
        scopeKey,
        userId,
        appearanceNote: body.appearanceNote,
        updatedBySource: 'console',
      });
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : String(err));
    }

    this.runtime.consoleEvents.pushEvent('runtime', `Updated persona note (${scopeKey})`, {
      scopeId: cleanScopeId ?? scopeKey,
      scopeKey,
      userId,
    });
    return this.getMemberPersonaDetail(String(userId), cleanScopeId);
  }

  async uploadPersonaImage(
    rawUserId: string,
    opts: {
      readonly scope?: string;
      readonly scopeId?: string;
      readonly bytes: Buffer;
    },
  ): Promise<MemberPersonaDetailResponse> {
    const userId = this.assertValidUserId(rawUserId);
    const { scopeKey, cleanScopeId } = this.assertMutationScope(opts.scope, opts.scopeId);

    try {
      await this.runtime.personas.upsertPersona({
        scopeKey,
        userId,
        imageBytes: opts.bytes,
        updatedBySource: 'console',
      });
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : String(err));
    }

    this.runtime.consoleEvents.pushEvent('runtime', `Updated persona image (${scopeKey})`, {
      scopeId: cleanScopeId ?? scopeKey,
      scopeKey,
      userId,
    });
    return this.getMemberPersonaDetail(String(userId), cleanScopeId);
  }

  async deletePersona(
    rawUserId: string,
    opts: {
      readonly scope?: string;
      readonly scopeId?: string;
      readonly clearImage?: boolean;
      readonly clearNote?: boolean;
    } = {},
  ): Promise<MemberPersonaDetailResponse> {
    const userId = this.assertValidUserId(rawUserId);
    const cleanScopeId = this.assertOptionalGroupScopeId(opts.scopeId);
    const scopeMode = opts.scope?.trim() || GLOBAL_PERSONA_SCOPE_KEY;
    if (scopeMode !== GLOBAL_PERSONA_SCOPE_KEY && scopeMode !== 'group' && scopeMode !== 'all') {
      throw new BadRequestException('scope 必须是 global、group 或 all');
    }
    if (scopeMode === 'group' && !cleanScopeId) {
      throw new BadRequestException('scope=group 时须提供 scopeId');
    }

    const clearImage = opts.clearImage !== false;
    const clearNote = opts.clearNote !== false;
    if (!clearImage && !clearNote) {
      throw new BadRequestException('clearImage 与 clearNote 不能同时为 false');
    }

    const clearOpts = {
      clearImage,
      clearNote,
      updatedBySource: 'console' as const,
    };

    if (scopeMode === GLOBAL_PERSONA_SCOPE_KEY) {
      await this.runtime.personas.clearPersona(GLOBAL_PERSONA_SCOPE_KEY, userId, clearOpts);
    } else if (scopeMode === 'group') {
      await this.runtime.personas.clearPersona(cleanScopeId!, userId, clearOpts);
    } else {
      if (cleanScopeId) {
        await this.runtime.personas.clearPersona(cleanScopeId, userId, clearOpts);
      }
      await this.runtime.personas.clearPersona(GLOBAL_PERSONA_SCOPE_KEY, userId, clearOpts);
    }

    this.runtime.consoleEvents.pushEvent('runtime', `Cleared persona (${scopeMode})`, {
      scopeId: cleanScopeId ?? GLOBAL_PERSONA_SCOPE_KEY,
      scopeMode,
      userId,
    });
    return this.getMemberPersonaDetail(String(userId), cleanScopeId);
  }
}
