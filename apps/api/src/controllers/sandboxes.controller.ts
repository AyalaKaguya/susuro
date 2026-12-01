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
import { SusuroRuntimeService } from '../runtime/susuro-runtime.service.js';

@UseGuards(ConsoleTokenGuard)
@Controller('api/sandboxes')
export class SandboxesController {
  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {}

  @Get()
  async listSandboxes() {
    return await this.runtime.listSandboxes();
  }

  @Post(':scopeId/cleanup-tmp')
  @HttpCode(200)
  async cleanupTmp(@Param('scopeId') scopeId: string) {
    return await this.runtime.cleanupSandboxTmp(scopeId);
  }
}
