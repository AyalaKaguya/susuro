import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { ModelConfigGuard, requireProtectedCredentialTransport } from '../auth/model-config.guard.js';
import { SusuroRuntimeService } from '../runtime/susuro-runtime.service.js';

@UseGuards(ConsoleTokenGuard)
@Controller('api/config')
export class ConfigController {
  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {}

  @Get()
  async getConfig() {
    return await this.runtime.readRawToml();
  }

  @Put()
  @UseGuards(ModelConfigGuard)
  async updateConfig(
    @Body() body: { rawToml?: string; config?: Record<string, unknown>; preserveGatewayModels?: boolean; removedGroup?: string },
  ) {
    if (body?.config !== undefined) {
      return await this.runtime.writeAndReloadStructured(body.config, body.preserveGatewayModels === true, body.removedGroup);
    }
    return await this.runtime.writeAndReloadToml(body?.rawToml ?? '');
  }

  @Get('acp')
  @UseGuards(ModelConfigGuard)
  getAcpConfig() {
    return this.runtime.getAcpConfigStatus();
  }

  @Put('acp')
  @UseGuards(ModelConfigGuard)
  updateAcpConfig(@Body() body: unknown) {
    return this.runtime.updateAcpNativeModelSettings(body);
  }

  @Put('acp/credential')
  @UseGuards(ModelConfigGuard)
  updateAcpCredential(@Req() request: Request, @Body() body: unknown) {
    requireProtectedCredentialTransport(request);
    return this.runtime.updateAcpCredential(body);
  }

  @Get('acp/skills')
  getAcpSkills() {
    return this.runtime.getAcpSkills();
  }

  @Put('acp/skills')
  @UseGuards(ModelConfigGuard)
  updateAcpSkills(@Body() body: unknown) {
    return this.runtime.updateAcpSkills(body);
  }

  @Post('acp/reload')
  @HttpCode(200)
  @UseGuards(ModelConfigGuard)
  reloadAcp() {
    return this.runtime.reloadAcpNativeConfig();
  }

  @Post('reload')
  @HttpCode(200)
  @UseGuards(ModelConfigGuard)
  reloadConfig() {
    return this.runtime.reloadToml();
  }
}
