import { BadRequestException, Body, Controller, Get, HttpCode, Inject, NotFoundException, Post, Put, UseGuards } from '@nestjs/common';
import { BrowserTomlSchema } from '@susuro/core';
import type { BrowserSettings } from '@susuro/contracts';
import { ModelConfigGuard } from '../auth/model-config.guard.js';
import { SusuroRuntimeService } from '../runtime/susuro-runtime.service.js';

@UseGuards(ModelConfigGuard)
@Controller('api/browser')
export class BrowserController {
  constructor(@Inject(SusuroRuntimeService) private readonly runtime: SusuroRuntimeService) {}

  @Get()
  list() {
    return {
      config: this.runtime.configService.get().browser,
      available: this.runtime.bridge.browser?.available ?? false,
      scopes: this.runtime.webScopes(),
    };
  }

  @Put('config')
  async update(@Body() body: unknown): Promise<BrowserSettings> {
    const input = BrowserTomlSchema.safeParse(body);
    if (!input.success) throw new BadRequestException('浏览器设置或会话范围无效');
    await this.runtime.mutateToml(current => ({ ...current, browser: input.data }));
    return this.runtime.configService.get().browser;
  }

  @Post('clear')
  @HttpCode(200)
  async clear(@Body() body: { scope?: unknown }) {
    const scope = body?.scope;
    if (typeof scope !== 'string' || !this.runtime.webScopes().some(item => item.id === scope)) {
      throw new NotFoundException('会话不存在或未启用');
    }
    await this.runtime.bridge.browser!.clear(scope);
    return { ok: true };
  }
}
