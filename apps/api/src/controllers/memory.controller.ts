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
import type {
  MemoryRecallTestRequest,
  MemoryScopeConsolidateRequest,
} from '@susuro/contracts';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { MemoryLabService } from '../runtime/memory-lab.service.js';

@UseGuards(ConsoleTokenGuard)
@Controller('api/memory')
export class MemoryController {
  constructor(
    @Inject(MemoryLabService)
    private readonly memoryLab: MemoryLabService,
  ) {}

  @Get('scopes')
  listScopes() {
    return this.memoryLab.listScopes();
  }

  @Get('scopes/:scopeId')
  getScope(@Param('scopeId') scopeId: string) {
    return this.memoryLab.getScopeDetail(scopeId);
  }

  @Post('scopes/:scopeId/sync')
  @HttpCode(200)
  syncScope(@Param('scopeId') scopeId: string) {
    return this.memoryLab.syncScope(scopeId);
  }

  @Post('scopes/:scopeId/consolidate')
  @HttpCode(200)
  consolidateScope(@Param('scopeId') scopeId: string, @Body() body: MemoryScopeConsolidateRequest) {
    return this.memoryLab.consolidateScope(scopeId, body);
  }

  @Post('scopes/:scopeId/cancel')
  @HttpCode(200)
  cancelScope(@Param('scopeId') scopeId: string) {
    return this.memoryLab.cancelScope(scopeId);
  }

  @Post('scopes/:scopeId/reset')
  @HttpCode(200)
  resetScope(@Param('scopeId') scopeId: string) {
    return this.memoryLab.resetScope(scopeId);
  }

  @Get('scopes/:scopeId/messages')
  getMessages(@Param('scopeId') scopeId: string, @Query('batchId') batchId?: string) {
    return this.memoryLab.getScopeMessages(scopeId, batchId);
  }

  @Get('scopes/:scopeId/audio')
  getAudio(@Param('scopeId') scopeId: string, @Query('q') query = '') {
    return this.memoryLab.listScopeAudio(scopeId, query);
  }

  @Get('scopes/:scopeId/images')
  getImages(@Param('scopeId') scopeId: string, @Query('q') query = '') {
    return this.memoryLab.listScopeImages(scopeId, query);
  }

  @Get('scopes/:scopeId/episodes')
  getEpisodes(@Param('scopeId') scopeId: string, @Query('batchId') batchId?: string) {
    return this.memoryLab.getScopeEpisodes(scopeId, batchId);
  }

  @Get('scopes/:scopeId/graph')
  getGraph(
    @Param('scopeId') scopeId: string,
    @Query('q') q?: string,
    @Query('entityType') entityType?: string,
    @Query('minConfidence') minConfidence?: string,
    @Query('upToBatchId') upToBatchId?: string,
  ) {
    const minConf = minConfidence !== undefined && minConfidence !== '' ? Number(minConfidence) : undefined;
    return this.memoryLab.getScopeGraph(scopeId, {
      q,
      entityType,
      minConfidence: Number.isFinite(minConf) ? minConf : undefined,
      upToBatchId,
    });
  }

  @Get('scopes/:scopeId/social')
  getSocial(@Param('scopeId') scopeId: string, @Query('batchId') batchId?: string) {
    return this.memoryLab.getScopeSocial(scopeId, batchId);
  }

  @Get('scopes/:scopeId/traces')
  listTraces(@Param('scopeId') scopeId: string, @Query('batchId') batchId?: string) {
    return this.memoryLab.listScopeTraces(scopeId, batchId);
  }

  @Get('scopes/:scopeId/traces/:traceId')
  getTraceDetail(@Param('scopeId') scopeId: string, @Param('traceId') traceId: string) {
    return this.memoryLab.getScopeTraceDetail(scopeId, traceId);
  }

  @Post('scopes/:scopeId/recall-test')
  @HttpCode(200)
  recallTest(@Param('scopeId') scopeId: string, @Body() body: MemoryRecallTestRequest) {
    return this.memoryLab.recallTestScope(scopeId, body);
  }
}
