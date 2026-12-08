import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { SusuroRuntimeService } from '../runtime/susuro-runtime.service.js';

@UseGuards(ConsoleTokenGuard)
@Controller('api/permissions')
export class PermissionsController {
  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {}

  @Get()
  getPermissions() {
    return this.runtime.getPermissionsOverview();
  }

  @Post('check')
  @HttpCode(200)
  checkPermissions(
    @Body()
    body: {
      scopeId?: string;
      userId: number;
      qqRole?: 'owner' | 'admin' | 'member';
      privateSubType?: 'friend' | 'group' | 'other';
      sourceGroupId?: number;
      triggerMode?: 'explicit' | 'name_mention' | 'follow_up' | 'ambient';
      toolKind?: 'read' | 'search' | 'view_image' | 'edit' | 'execute' | 'fetch' | 'web_search' | 'subagent';
      mcpServer?: string;
      toolTitle?: string;
    },
  ) {
    return this.runtime.simulatePermissionCheck(body);
  }
}
