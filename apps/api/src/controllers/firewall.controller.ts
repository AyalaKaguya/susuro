import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import type { FirewallPipelineSimulationRequest } from '@susuro/contracts';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { SusuroRuntimeService } from '../runtime/susuro-runtime.service.js';

@UseGuards(ConsoleTokenGuard)
@Controller('api/firewall')
export class FirewallController {
  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {}

  @Get()
  getFirewall() {
    return this.runtime.getFirewallOverview();
  }

  @Get('scopes/:scopeId')
  getScopePipeline(@Param('scopeId') scopeId: string) {
    return this.runtime.getFirewallScopePipeline(scopeId);
  }

  @Put('scopes/:scopeId')
  async updateScopeFirewall(
    @Param('scopeId') scopeId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return await this.runtime.updateFirewallScope(scopeId, body);
  }

  @Delete('scopes/:scopeId/override')
  async resetScopeOverride(@Param('scopeId') scopeId: string) {
    return await this.runtime.resetFirewallScopeOverride(scopeId);
  }

  @Post('simulate-pipeline')
  @HttpCode(200)
  simulatePipeline(@Body() body: FirewallPipelineSimulationRequest) {
    return this.runtime.simulateFirewallPipeline(body);
  }
}
