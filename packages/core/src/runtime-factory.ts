import { BrowserService } from './browser/service.js';
import path from 'node:path';
import { StdioAcpClient } from './acp/client.js';
import { collectRuntimeAllowedMcpServers, collectRuntimeAllowedTools } from './acp/codex-home.js';
import { AcpBridge } from './bridge/bridge.js';
import { AwarenessEngine } from './infra/awareness/engine.js';
import { ConfigService } from './infra/config/service.js';
import { ContactDirectory } from './infra/directory/directory.js';
import { DomainEventBus } from './infra/events/domain-event-bus.js';
import { FirewallEngine, type FirewallMessageBlock } from './infra/firewall/engine.js';
import { HumanlikeEngine } from './infra/humanlike/engine.js';
import { PermissionEngine } from './infra/permission/engine.js';
import { MemberPersonaStore } from './infra/personas/store.js';
import { SandboxManager } from './infra/sandbox/manager.js';
import { SocialService } from './social/service.js';
import { OneBotClient } from './onebot/client.js';

export interface CoreRuntimeOptions {
  readonly baseDir: string;
  readonly awarenessStorageDir?: string;
  readonly directoryStorageDir?: string;
  readonly personaStorageDir?: string;
  readonly onFirewallBlock?: (event: FirewallMessageBlock) => void;
  readonly onAcpRuntimeStateChange?: (status: {
    readonly state: 'idle' | 'starting' | 'ready' | 'error';
    readonly pendingRestart: boolean;
    readonly activeTurns: number;
  }) => void;
}

export interface CoreRuntimeBundle {
  readonly rootDir: string;
  readonly eventBus: DomainEventBus;
  readonly configService: ConfigService;
  readonly onebot: OneBotClient;
  readonly permission: PermissionEngine;
  readonly firewall: FirewallEngine;
  readonly awareness: AwarenessEngine;
  readonly humanlike: HumanlikeEngine;
  readonly directory: ContactDirectory;
  readonly personas: MemberPersonaStore;
  readonly sandbox: SandboxManager;
  readonly acp: StdioAcpClient;
  readonly bridge: AcpBridge;
}

/**
 * Shared authoritative factory for assembling the Susuro core runtime.
 * Used by both `@susuro/bot` and `@susuro/api` so core wiring never drifts.
 */
export function createCoreRuntime(options: CoreRuntimeOptions): CoreRuntimeBundle {
  const rootDir = path.resolve(options.baseDir);
  const eventBus = new DomainEventBus();
  const configService = new ConfigService({ baseDir: rootDir });
  const initial = configService.get();

  const onebot = new OneBotClient(initial.qq);
  const permission = new PermissionEngine(configService);
  const firewall = new FirewallEngine(
    configService,
    permission.audit,
    undefined,
    options.onFirewallBlock,
  );
  const awareness = new AwarenessEngine(configService, onebot, {
    storageDir: options.awarenessStorageDir ?? path.join(rootDir, '.run', 'awareness'),
  });
  const humanlike = new HumanlikeEngine({
    stateDir: path.join(rootDir, '.run', 'humanlike'),
    auditDir: initial.permissions.auditEnabled ? initial.permissions.auditDir : undefined,
    awareness,
  });
  const directory = new ContactDirectory({
    storageDir: options.directoryStorageDir ?? path.join(rootDir, '.run', 'directory'),
    botId: initial.qq.botId,
  });
  directory.seedFromConfig(initial);
  const personas = new MemberPersonaStore(options.personaStorageDir ?? path.join(rootDir, '.run', 'personas'));
  permission.setMembershipResolver((userId, managedGroupIds) =>
    directory.isUserInGroups(userId, managedGroupIds)
    || awareness.roster.hasMemberInGroups(userId, managedGroupIds),
  );

  const sandbox = new SandboxManager(
    scopeId => scopeId === undefined ? configService.get().sandbox : configService.getEffectiveGroupConfig(scopeId).sandbox,
    permission.audit,
  );
  const acp = new StdioAcpClient(
    initial.acp,
    (ctx, req) => permission.evaluateToolPermission(ctx, req),
    {
      getFeatureAllowedTools: () => collectRuntimeAllowedTools(configService.get()),
      getFeatureAllowedMcpServers: () => collectRuntimeAllowedMcpServers(configService.get()),
      canReadWorkspace: ctx => !ctx.actor || permission.resolvePermissions(ctx.actor).sandboxLevel !== 'none',
      ...(options.onAcpRuntimeStateChange ? { onRuntimeStateChange: options.onAcpRuntimeStateChange } : {}),
    },
  );
  const bridge = new AcpBridge(
    configService,
    onebot,
    acp,
    awareness,
    permission,
    sandbox,
    firewall,
    undefined,
    humanlike,
    personas,
    new SocialService(path.join(rootDir, '.run', 'social'), configService, undefined,
      (scope, text) => firewall.filterDerivedText(scope, text)),
    new BrowserService(path.join(rootDir, '.run'), () => configService.get()),
  );

  return {
    rootDir,
    eventBus,
    configService,
    onebot,
    permission,
    firewall,
    awareness,
    humanlike,
    directory,
    personas,
    sandbox,
    acp,
    bridge,
  };
}
