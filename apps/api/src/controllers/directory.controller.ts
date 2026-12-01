import { Controller, Get, HttpCode, Inject, Post, Query, UseGuards } from '@nestjs/common';
import type { DirectoryQueryOptions } from '@susuro/core';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { SusuroRuntimeService } from '../runtime/susuro-runtime.service.js';

function parseQueryOptions(
  q?: string,
  groupPage?: string,
  userPage?: string,
  pageSize?: string,
): DirectoryQueryOptions {
  const gp = groupPage !== undefined ? Number(groupPage) : undefined;
  const up = userPage !== undefined ? Number(userPage) : undefined;
  const ps = pageSize !== undefined ? Number(pageSize) : undefined;
  return {
    q: q ?? '',
    groupPage: gp !== undefined && Number.isFinite(gp) ? gp : undefined,
    userPage: up !== undefined && Number.isFinite(up) ? up : undefined,
    pageSize: ps !== undefined && Number.isFinite(ps) ? ps : undefined,
  };
}

@UseGuards(ConsoleTokenGuard)
@Controller('api/directory')
export class DirectoryController {
  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {}

  @Get()
  getOverview(
    @Query('q') q?: string,
    @Query('groupPage') groupPage?: string,
    @Query('userPage') userPage?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.runtime.getDirectoryOverview(parseQueryOptions(q, groupPage, userPage, pageSize));
  }

  @Get('search')
  search(
    @Query('q') q = '',
    @Query('type') type: 'all' | 'group' | 'user' = 'all',
    @Query('limit') limit = '30',
  ) {
    const safeType = type === 'group' || type === 'user' ? type : 'all';
    const parsedLimit = Number(limit);
    return this.runtime.searchDirectory(
      q,
      safeType,
      Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 30,
    );
  }

  @Post('sync')
  @HttpCode(200)
  async sync(
    @Query('q') q?: string,
    @Query('groupPage') groupPage?: string,
    @Query('userPage') userPage?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return await this.runtime.syncDirectory(parseQueryOptions(q, groupPage, userPage, pageSize));
  }
}
