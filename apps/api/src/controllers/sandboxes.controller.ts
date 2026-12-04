import {
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { SandboxAuditService } from '../runtime/sandbox-audit.service.js';

@UseGuards(ConsoleTokenGuard)
@Controller('api/sandboxes')
export class SandboxesController {
  constructor(
    @Inject(SandboxAuditService)
    private readonly sandboxAudit: SandboxAuditService,
  ) {}

  @Get()
  async listSandboxes() {
    return await this.sandboxAudit.listSandboxes();
  }

  @Post(':scopeId/cleanup-tmp')
  @HttpCode(200)
  async cleanupTmp(@Param('scopeId') scopeId: string) {
    return await this.sandboxAudit.cleanupSandboxTmp(scopeId);
  }
}
