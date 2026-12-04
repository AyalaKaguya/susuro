import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { GroupConsoleService } from '../runtime/group-console.service.js';
import { GroupMessageMediaService } from '../runtime/group-message-media.js';

@UseGuards(ConsoleTokenGuard)
@Controller('api/groups')
export class GroupsController {
  constructor(
    @Inject(GroupConsoleService)
    private readonly groups: GroupConsoleService,
    @Inject(GroupMessageMediaService)
    private readonly media: GroupMessageMediaService,
  ) {}

  @Get()
  async listGroups() {
    return await this.groups.listGroups();
  }

  @Get(':scopeId')
  getGroup(
    @Param('scopeId') scopeId: string,
    @Query('limit') limit?: string,
    @Query('beforeTs') beforeTs?: string,
  ) {
    const raw = limit ? Number(limit) : 80;
    const clamped = Number.isFinite(raw) ? Math.max(10, Math.min(200, Math.floor(raw))) : 80;
    const parsedBefore = beforeTs !== undefined && beforeTs !== '' ? Number(beforeTs) : undefined;
    return this.groups.getGroupDetail(
      scopeId,
      clamped,
      parsedBefore !== undefined && Number.isFinite(parsedBefore) ? parsedBefore : undefined,
    );
  }

  @Get(':scopeId/messages/:messageId/media')
  async getMessageMedia(@Param('scopeId') scopeId: string, @Param('messageId') messageId: string) {
    return this.media.list(scopeId, messageId);
  }

  @Get(':scopeId/messages/:messageId/media/:kind/:index')
  async getMessageMediaContent(
    @Param('scopeId') scopeId: string,
    @Param('messageId') messageId: string,
    @Param('kind') kind: string,
    @Param('index') index: string,
    @Res() response: Response,
  ) {
    const media = await this.media.download(scopeId, messageId, kind, Number(index));
    response.setHeader('Content-Type', media.mimeType);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.send(media.bytes);
  }

  @Post(':scopeId/refresh-roster')
  @HttpCode(200)
  async refreshRoster(@Param('scopeId') scopeId: string) {
    return await this.groups.refreshGroupRoster(scopeId);
  }

  @Post(':scopeId/test-message')
  @HttpCode(200)
  async sendTestMessage(@Param('scopeId') scopeId: string, @Body() body: { text: string }) {
    return await this.groups.sendTestMessage(scopeId, body?.text);
  }
}
