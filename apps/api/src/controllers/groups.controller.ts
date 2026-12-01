import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { SusuroRuntimeService } from '../runtime/susuro-runtime.service.js';

@UseGuards(ConsoleTokenGuard)
@Controller('api/groups')
export class GroupsController {
  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {}

  @Get()
  async listGroups() {
    return await this.runtime.listGroups();
  }

  @Get(':scopeId')
  async getGroup(@Param('scopeId') scopeId: string, @Query('limit') limit?: string) {
    const raw = limit ? Number(limit) : 80;
    const clamped = Number.isFinite(raw) ? Math.max(10, Math.min(200, Math.floor(raw))) : 80;
    return await this.runtime.getGroupDetail(scopeId, clamped);
  }

  @Post(':scopeId/refresh-roster')
  @HttpCode(200)
  async refreshRoster(@Param('scopeId') scopeId: string) {
    return await this.runtime.refreshGroupRoster(scopeId);
  }

  @Post(':scopeId/test-message')
  @HttpCode(200)
  async sendTestMessage(@Param('scopeId') scopeId: string, @Body() body: { text: string }) {
    return await this.runtime.sendTestMessage(scopeId, body?.text);
  }
}
