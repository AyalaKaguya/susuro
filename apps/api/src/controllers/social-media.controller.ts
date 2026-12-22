import { BadRequestException, Body, Controller, Get, HttpCode, Inject, NotFoundException, Post, Put, Query, UseGuards } from '@nestjs/common';
import { SocialMediaTomlSchema } from '@susuro/core';
import type { SocialRecord, SocialSettings } from '@susuro/contracts';
import { ModelConfigGuard } from '../auth/model-config.guard.js';
import { SusuroRuntimeService } from '../runtime/susuro-runtime.service.js';

@UseGuards(ModelConfigGuard)
@Controller('api/social-media')
export class SocialMediaController {
  constructor(@Inject(SusuroRuntimeService) private readonly runtime: SusuroRuntimeService) {}

  private get social() { return this.runtime.bridge.social!; }

  private scope(value: unknown) {
    if (typeof value !== 'string' || !this.runtime.webScopes().some(item => item.id === value)) throw new NotFoundException('会话不存在或未启用');
    return value;
  }

  @Get()
  list(@Query('scope') requested?: string) {
    const scopes = this.runtime.webScopes();
    const scope = requested === undefined ? scopes[0]?.id : this.scope(requested);
    const records: SocialRecord[] = scope ? this.social.list(scope).filter(row =>
      !row.messageId || !this.runtime.bridge.contextStore.isMessageRecalled(scope, row.messageId)) : [];
    return { config: this.social.settings, scopes, records, enabled: !!scope && this.social.enabled(scope) };
  }

  @Put('config')
  async update(@Body() body: unknown): Promise<SocialSettings> {
    const input = SocialMediaTomlSchema.safeParse(body);
    if (!input.success) throw new BadRequestException('无效的社交媒体设置，请检查平台模式、范围和数值');
    await this.runtime.mutateToml(current => ({ ...current, social_media: input.data }));
    return this.social.settings;
  }

  @Post('read')
  @HttpCode(200)
  async read(@Body() body: { scope?: unknown; url?: unknown; messageId?: unknown; linkRef?: unknown; refresh?: unknown }): Promise<{records: SocialRecord[]}> {
    const scope = this.scope(body?.scope);
    if (!this.social.enabled(scope)) throw new BadRequestException('请在防火墙 06 启用当前会话的社交媒体解析');
    const { url, messageId, linkRef, refresh } = body;
    if ([url, messageId, linkRef].filter(v => v !== undefined).length !== 1) {
      throw new BadRequestException('请指定一个网址、消息或分享记录');
    }
    const store = this.runtime.bridge.contextStore;
    if (typeof messageId === 'string') {
      const known = this.runtime.getAwarenessTimeline(scope, 200).find(m => m.messageId === messageId && m.kind === 'message');
      if (!known || known.recalled || store.isMessageRecalled(scope, messageId)) throw new NotFoundException('消息不存在或已撤回');
      return { records: await store.socialForMessage(scope, messageId) };
    }
    if (typeof linkRef === 'string') {
      const record = this.social.entry(scope, linkRef);
      if (!record || record.messageId && store.isMessageRecalled(scope, record.messageId)) throw new NotFoundException('分享不存在或已撤回');
    }
    try {
      if (typeof linkRef === 'string') return { records: [await this.social.read(scope, linkRef, refresh === true)] };
      if (typeof url === 'string') return { records: [await this.social.probe(scope, url)] };
      throw new BadRequestException('无效的读取请求');
    } catch (error) {
      throw new BadRequestException(error instanceof Error && /^[\u4e00-\u9fff]/u.test(error.message) ? error.message : '网页读取失败');
    }
  }

  @Post('clear')
  @HttpCode(200)
  async clear(@Body() body: { scope?: unknown; target?: unknown }) {
    const scope = this.scope(body?.scope);
    if (body.target !== 'links') throw new BadRequestException('须指定清理链接记录');
    this.social.forget(scope);
    return { ok: true };
  }
}
