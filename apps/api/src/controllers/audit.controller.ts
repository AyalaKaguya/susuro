import {
  Controller,
  Get,
  Inject,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { SusuroRuntimeService } from '../runtime/susuro-runtime.service.js';

@UseGuards(ConsoleTokenGuard)
@Controller('api/audit')
export class AuditController {
  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {}

  @Get()
  async listAudit(
    @Query('date') date?: string,
    @Query('kind') kind?: string,
    @Query('limit') limit?: string,
  ) {
    return await this.runtime.readAuditLogs({
      date,
      kind,
      limit: limit ? Number(limit) : undefined,
    });
  }
}
