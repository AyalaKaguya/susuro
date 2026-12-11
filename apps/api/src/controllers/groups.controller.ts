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

  @Get(':scopeId/info')
  async getGroupInfo(
    @Param('scopeId') scopeId: string,
    @Query('includeNotices') includeNotices?: string,
    @Query('includeHonors') includeHonors?: string,
    @Query('noCache') noCache?: string,
  ) {
    return await this.groups.getGroupInfo(scopeId, {
      includeNotices: includeNotices !== '0' && includeNotices !== 'false',
      includeHonors: includeHonors === '1' || includeHonors === 'true',
      noCache: noCache === '1' || noCache === 'true',
    });
  }

  @Get(':scopeId/avatar')
  async getGroupAvatar(@Param('scopeId') scopeId: string, @Res() response: Response) {
    const avatar = await this.groups.getGroupAvatar(scopeId);
    response.setHeader('Content-Type', avatar.mimeType);
    response.setHeader('Cache-Control', 'private, max-age=300');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.send(avatar.bytes);
  }

  @Get(':scopeId/members/:userId/profile')
  async getMemberProfile(
    @Param('scopeId') scopeId: string,
    @Param('userId') userId: string,
    @Query('noCache') noCache?: string,
  ) {
    return await this.groups.getMemberProfile(scopeId, userId, {
      noCache: noCache === '1' || noCache === 'true',
    });
  }

  @Get(':scopeId/members/:userId/avatar')
  async getMemberAvatar(
    @Param('scopeId') scopeId: string,
    @Param('userId') userId: string,
    @Res() response: Response,
  ) {
    const avatar = await this.groups.getMemberAvatar(scopeId, userId);
    response.setHeader('Content-Type', avatar.mimeType);
    response.setHeader('Cache-Control', 'private, max-age=300');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.send(avatar.bytes);
  }

  @Get(':scopeId/files')
  async listGroupFiles(
    @Param('scopeId') scopeId: string,
    @Query('folderId') folderId?: string,
    @Query('includeSystemInfo') includeSystemInfo?: string,
    @Query('query') query?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return await this.groups.listGroupFiles(scopeId, {
      folderId,
      includeSystemInfo: includeSystemInfo === '1' || includeSystemInfo === 'true',
      query,
      cursor,
      limit: limit === undefined ? undefined : Number(limit),
    });
  }

  @Get(':scopeId/files/:fileId/download')
  async downloadGroupFile(
    @Param('scopeId') scopeId: string,
    @Param('fileId') fileId: string,
    @Res() response: Response,
    @Query('busid') busid?: string,
    @Query('name') name?: string,
  ) {
    const parsedBusid = busid !== undefined && busid !== '' ? Number(busid) : undefined;
    const downloaded = await this.groups.downloadGroupFile(scopeId, fileId, {
      busid: parsedBusid !== undefined && Number.isSafeInteger(parsedBusid) ? parsedBusid : undefined,
      name,
    });
    const asciiFallback = downloaded.fileName.replace(/[^\x20-\x7e]+/gu, '_').replace(/["\\]/gu, '_') || 'group-file.bin';
    response.setHeader('Content-Type', downloaded.mimeType);
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(downloaded.fileName)}`,
    );
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.send(downloaded.bytes);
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
