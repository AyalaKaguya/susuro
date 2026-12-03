import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import type {
  TokenUsageGranularity,
  TokenUsageRange,
  TokenUsageSource,
} from '@susuro/contracts';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { TokenUsageService } from '../runtime/token-usage.service.js';

function parseRange(value?: string): TokenUsageRange {
  if (value === '24h' || value === '7d' || value === '30d' || value === 'all') {
    return value;
  }
  return '7d';
}

function parseGranularity(value?: string): TokenUsageGranularity | 'auto' {
  if (value === 'hour' || value === 'day' || value === 'auto') {
    return value;
  }
  return 'auto';
}

function parseSource(value?: string): TokenUsageSource | 'all' {
  if (value === 'acp' || value === 'memory' || value === 'embedding' || value === 'vision' || value === 'all') {
    return value;
  }
  return 'all';
}

function parseTzOffsetMin(value?: string): number | undefined {
  if (!value || !value.trim()) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.max(-840, Math.min(840, Math.trunc(parsed)));
}

@UseGuards(ConsoleTokenGuard)
@Controller('api/tokens')
export class TokensController {
  constructor(
    @Inject(TokenUsageService)
    private readonly tokenUsage: TokenUsageService,
  ) {}

  @Get('usage')
  getUsage(
    @Query('range') range?: string,
    @Query('granularity') granularity?: string,
    @Query('source') source?: string,
    @Query('model') model?: string,
    @Query('tzOffsetMin') tzOffsetMin?: string,
  ) {
    return this.tokenUsage.getUsage({
      range: parseRange(range),
      granularity: parseGranularity(granularity),
      source: parseSource(source),
      model: model?.trim() || 'all',
      tzOffsetMin: parseTzOffsetMin(tzOffsetMin),
    });
  }
}
