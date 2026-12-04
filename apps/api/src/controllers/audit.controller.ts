import {
  Controller,
  Get,
  Inject,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { SandboxAuditService } from '../runtime/sandbox-audit.service.js';

@UseGuards(ConsoleTokenGuard)
@Controller('api/audit')
export class AuditController {
  constructor(
    @Inject(SandboxAuditService)
    private readonly sandboxAudit: SandboxAuditService,
  ) {}

  @Get()
  async listAudit(
    @Query('date') date?: string,
    @Query('kind') kind?: string,
    @Query('limit') limit?: string,
  ) {
    return await this.sandboxAudit.readAuditLogs({
      date,
      kind,
      limit: limit ? Number(limit) : undefined,
    });
  }
}
