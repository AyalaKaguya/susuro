import {
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Post,
  Sse,
  UseGuards,
} from '@nestjs/common';
import type { Observable } from 'rxjs';
import { ConsoleTokenGuard, isConsoleAuthRequired } from '../auth/console-token.guard.js';
import { ConsoleEventBusService } from '../runtime/console-event-bus.service.js';
import { SusuroRuntimeService } from '../runtime/susuro-runtime.service.js';

@Controller('api')
export class OverviewController {
  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
    @Inject(ConsoleEventBusService)
    private readonly events: ConsoleEventBusService,
  ) {}

  @Get('health')
  getHealth() {
    return {
      ok: true,
      service: 'susuro-console-api',
      authRequired: isConsoleAuthRequired(),
    };
  }

  @UseGuards(ConsoleTokenGuard)
  @Get('overview')
  getOverview() {
    return this.runtime.getOverview();
  }

  @UseGuards(ConsoleTokenGuard)
  @Get('overview/traffic')
  getMessageTraffic() {
    return this.runtime.getMessageTraffic();
  }

  @UseGuards(ConsoleTokenGuard)
  @Sse('events')
  streamEvents(
    @Headers('last-event-id') lastEventId?: string,
  ): Observable<{ data: unknown; id?: string; type?: string }> {
    return this.events.streamEvents(lastEventId);
  }

  @UseGuards(ConsoleTokenGuard)
  @Post('runtime/onebot/connect')
  @HttpCode(200)
  connectOneBot() {
    return this.runtime.connectOneBot();
  }

  @UseGuards(ConsoleTokenGuard)
  @Post('runtime/onebot/disconnect')
  @HttpCode(200)
  async disconnectOneBot() {
    return await this.runtime.disconnectOneBot();
  }
}
