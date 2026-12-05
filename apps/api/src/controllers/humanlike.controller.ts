import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { HumanlikeConsoleService } from '../runtime/humanlike-console.service.js';

@UseGuards(ConsoleTokenGuard)
@Controller('api/humanlike')
export class HumanlikeController {
  constructor(
    @Inject(HumanlikeConsoleService)
    private readonly humanlikeConsole: HumanlikeConsoleService,
  ) {}

  @Get('status')
  getStatus() {
    return this.humanlikeConsole.getStatus();
  }

  @Get('decisions')
  getDecisions(
    @Query('date') date?: string,
    @Query('scopeId') scopeId?: string,
    @Query('bypass') bypass?: string,
    @Query('effort') effort?: string,
    @Query('limit') limit?: string,
  ) {
    return this.humanlikeConsole.readDecisions({
      date,
      scopeId,
      bypass,
      effort,
      limit: limit ? Number(limit) : undefined,
    });
  }
}
