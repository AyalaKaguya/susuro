import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Sse,
  UseGuards,
} from '@nestjs/common';
import type { Observable } from 'rxjs';
import type {
  AgentSessionKind,
  CreateAgentSessionRequest,
  ForkAgentSessionRequest,
  PromptAgentSessionRequest,
  UpdateAgentSessionConfigRequest,
} from '@susuro/contracts';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { AgentWorkbenchService } from '../runtime/agent-workbench.service.js';

@UseGuards(ConsoleTokenGuard)
@Controller('api/agent')
export class AgentController {
  constructor(
    @Inject(AgentWorkbenchService)
    private readonly workbench: AgentWorkbenchService,
  ) {}

  @Get('overview')
  async getOverview() {
    return await this.workbench.getOverview();
  }

  @Get('sessions')
  async listSessions(
    @Query('scopeId') scopeId?: string,
    @Query('kind') kind?: AgentSessionKind,
    @Query('limit') limit?: string,
    @Query('includeAcp') includeAcp?: string,
  ) {
    const parsedLimit = typeof limit === 'string' && limit.trim() ? Number(limit) : 60;
    return await this.workbench.listSessions({
      ...(scopeId ? { scopeId } : {}),
      ...(kind ? { kind } : {}),
      limit: Number.isFinite(parsedLimit) ? parsedLimit : 60,
      includeAcp: includeAcp !== '0' && includeAcp !== 'false',
    });
  }

  @Get('sessions/:sessionId/history')
  async getSessionHistory(@Param('sessionId') sessionId: string) {
    return await this.workbench.getSessionHistory(sessionId);
  }

  @Post('sessions')
  async createSession(@Body() body: CreateAgentSessionRequest) {
    return await this.workbench.createConsoleSession(body);
  }

  @Post('sessions/:sessionId/fork')
  async forkSession(
    @Param('sessionId') sessionId: string,
    @Body() body: ForkAgentSessionRequest,
  ) {
    return await this.workbench.forkSession(sessionId, body ?? {});
  }

  @Post('sessions/:sessionId/prompt')
  @HttpCode(200)
  async promptSession(
    @Param('sessionId') sessionId: string,
    @Body() body: PromptAgentSessionRequest,
  ) {
    return await this.workbench.promptSession(sessionId, body);
  }

  @Patch('sessions/:sessionId/config')
  async updateSessionConfig(
    @Param('sessionId') sessionId: string,
    @Body() body: UpdateAgentSessionConfigRequest,
  ) {
    return await this.workbench.updateSessionConfig(sessionId, body ?? {});
  }

  @Post('sessions/:sessionId/cancel')
  @HttpCode(200)
  async cancelSession(@Param('sessionId') sessionId: string) {
    return await this.workbench.cancelSession(sessionId);
  }

  @Post('sessions/:sessionId/close')
  @HttpCode(200)
  async closeSession(@Param('sessionId') sessionId: string) {
    return await this.workbench.closeSession(sessionId);
  }

  @Get('scopes/:scopeId/runtime')
  getScopeRuntime(@Param('scopeId') scopeId: string) {
    return this.workbench.getScopeRuntime(scopeId);
  }

  @Post('scopes/:scopeId/cancel')
  @HttpCode(200)
  async cancelScopeTurn(@Param('scopeId') scopeId: string) {
    return await this.workbench.cancelScopeTurn(scopeId);
  }

  @Post('scopes/:scopeId/reset')
  @HttpCode(200)
  async resetScopePrimary(@Param('scopeId') scopeId: string) {
    return await this.workbench.resetScopePrimary(scopeId);
  }

  @Sse('stream')
  streamEvents(
    @Query('scopeId') scopeId?: string,
    @Query('sessionId') sessionId?: string,
    @Headers('last-event-id') lastEventId?: string,
  ): Observable<{ data: unknown; id?: string; type?: string }> {
    const afterSeq = typeof lastEventId === 'string' && lastEventId.trim() ? Number(lastEventId) : NaN;
    return this.workbench.streamEvents({
      ...(scopeId ? { scopeId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(Number.isInteger(afterSeq) ? { afterSeq } : {}),
    });
  }
}
