import { Module } from '@nestjs/common';
import { ConsoleTokenGuard } from './auth/console-token.guard.js';
import { ModelConfigGuard } from './auth/model-config.guard.js';
import { AgentController } from './controllers/agent.controller.js';
import { AuditController } from './controllers/audit.controller.js';
import { ConfigController } from './controllers/config.controller.js';
import { DirectoryController } from './controllers/directory.controller.js';
import { FirewallController } from './controllers/firewall.controller.js';
import { GroupsController } from './controllers/groups.controller.js';
import { StickersController } from './controllers/stickers.controller.js';
import { HumanlikeController } from './controllers/humanlike.controller.js';
import { MemoryController } from './controllers/memory.controller.js';
import { ModelsController } from './controllers/models.controller.js';
import { OverviewController } from './controllers/overview.controller.js';
import { PermissionsController } from './controllers/permissions.controller.js';
import { PersonasController } from './controllers/personas.controller.js';
import { SandboxesController } from './controllers/sandboxes.controller.js';
import { TokensController } from './controllers/tokens.controller.js';
import { BrowserController } from './controllers/browser.controller.js';
import { SocialMediaController } from './controllers/social-media.controller.js';
import { ScheduledTasksController } from './controllers/scheduled-tasks.controller.js';
import { ConsoleEventBusService } from './runtime/console-event-bus.service.js';
import { FirewallConsoleService } from './runtime/firewall-console.service.js';
import { GroupConsoleService } from './runtime/group-console.service.js';
import { GroupMessageMediaService } from './runtime/group-message-media.js';
import { HumanlikeConsoleService } from './runtime/humanlike-console.service.js';
import { MemoryLabService } from './runtime/memory-lab.service.js';
import { PersonaConsoleService } from './runtime/persona-console.service.js';
import { SandboxAuditService } from './runtime/sandbox-audit.service.js';
import { ScheduledTaskService } from './runtime/scheduled-task.service.js';
import { SusuroRuntimeService } from './runtime/susuro-runtime.service.js';
import { TokenUsageService } from './runtime/token-usage.service.js';
import { AgentWorkbenchService } from './runtime/agent-workbench.service.js';

@Module({
  controllers: [
    OverviewController,
    AgentController,
    ConfigController,
    ModelsController,
    MemoryController,
    ScheduledTasksController,
    BrowserController,
    SocialMediaController,
    DirectoryController,
    GroupsController,
    HumanlikeController,
    StickersController,
    FirewallController,
    PermissionsController,
    PersonasController,
    SandboxesController,
    AuditController,
    TokensController,
  ],
  providers: [
    ConsoleEventBusService,
    SusuroRuntimeService,
    GroupMessageMediaService,
    GroupConsoleService,
    HumanlikeConsoleService,
    FirewallConsoleService,
    SandboxAuditService,
    ScheduledTaskService,
    MemoryLabService,
    PersonaConsoleService,
    TokenUsageService,
    AgentWorkbenchService,
    ConsoleTokenGuard,
    ModelConfigGuard,
  ],
})
export class AppModule {}
