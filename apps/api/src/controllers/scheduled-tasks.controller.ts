import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, UseGuards } from '@nestjs/common';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { ScheduledTaskService } from '../runtime/scheduled-task.service.js';

@UseGuards(ConsoleTokenGuard)
@Controller('api/scheduled-tasks')
export class ScheduledTasksController {
  constructor(@Inject(ScheduledTaskService) private readonly tasks: ScheduledTaskService) {}

  @Get()
  list() {
    return this.tasks.list();
  }

  @Get('settings')
  getSettings() {
    return this.tasks.getSettings();
  }

  @Put('settings')
  async updateSettings(@Body() body: unknown) {
    return await this.tasks.updateSettings(body);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Param('id') id: string) {
    return this.tasks.cancel(id);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.tasks.remove(id);
  }
}
