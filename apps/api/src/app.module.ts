import { Module } from '@nestjs/common';
import { ConsoleTokenGuard } from './auth/console-token.guard.js';
import { ModelConfigGuard } from './auth/model-config.guard.js';
import { AuditController } from './controllers/audit.controller.js';
import { ConfigController } from './controllers/config.controller.js';
import { DirectoryController } from './controllers/directory.controller.js';
import { FirewallController } from './controllers/firewall.controller.js';
import { GroupsController } from './controllers/groups.controller.js';
import { MemoryController } from './controllers/memory.controller.js';
import { ModelsController } from './controllers/models.controller.js';
import { OverviewController } from './controllers/overview.controller.js';
import { PermissionsController } from './controllers/permissions.controller.js';
import { SandboxesController } from './controllers/sandboxes.controller.js';
import { TokensController } from './controllers/tokens.controller.js';
import { MemoryLabService } from './runtime/memory-lab.service.js';
import { SusuroRuntimeService } from './runtime/susuro-runtime.service.js';
import { TokenUsageService } from './runtime/token-usage.service.js';

@Module({
  controllers: [
    OverviewController,
    ConfigController,
    ModelsController,
    MemoryController,
    DirectoryController,
    GroupsController,
    FirewallController,
    PermissionsController,
    SandboxesController,
    AuditController,
    TokensController,
  ],
  providers: [
    SusuroRuntimeService,
    MemoryLabService,
    TokenUsageService,
    ConsoleTokenGuard,
    ModelConfigGuard,
  ],
})
export class AppModule {}
