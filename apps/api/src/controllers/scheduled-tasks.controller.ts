import { Controller, Get, HttpCode, Inject, Param, Post, UseGuards } from '@nestjs/common';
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

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Param('id') id: string) {
    return this.tasks.cancel(id);
  }
}
