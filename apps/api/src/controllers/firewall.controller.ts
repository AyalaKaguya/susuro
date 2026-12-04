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
import { FirewallConsoleService } from '../runtime/firewall-console.service.js';

@UseGuards(ConsoleTokenGuard)
@Controller('api/firewall')
export class FirewallController {
  constructor(
    @Inject(FirewallConsoleService)
    private readonly firewallConsole: FirewallConsoleService,
  ) {}

  @Get()
  getFirewall() {
    return this.firewallConsole.getFirewallOverview();
  }

  @Get('scopes/:scopeId')
  getScopePipeline(@Param('scopeId') scopeId: string) {
    return this.firewallConsole.getFirewallScopePipeline(scopeId);
  }

  @Put('scopes/:scopeId')
  async updateScopeFirewall(
    @Param('scopeId') scopeId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return await this.firewallConsole.updateFirewallScope(scopeId, body);
  }

  @Delete('scopes/:scopeId/override')
  async resetScopeOverride(@Param('scopeId') scopeId: string) {
    return await this.firewallConsole.resetFirewallScopeOverride(scopeId);
  }

  @Post('simulate-pipeline')
  @HttpCode(200)
  simulatePipeline(@Body() body: FirewallPipelineSimulationRequest) {
    return this.firewallConsole.simulateFirewallPipeline(body);
  }
}
