export {
  AcpGroupModelTomlSchema,
  AcpModelTomlSchema,
  GatewayModelTomlSchema,
  DEFAULT_ROLE_POLICIES,
  DEFAULT_SYSTEM_PROMPT,
  LegacyRoleNameSchema,
  RoleNameSchema,
  SandboxExecutorTypeSchema,
  SandboxLevelSchema,
  TomlConfigSchema,
  toPlainObject,
  type AcpConfig,
  type AcpModelProvider,
  type AcpPreset,
  type AppConfig,
  type AsyncMode,
  type AwarenessConfig,
  type BridgeConfig,
  type ChatCapabilities,
  type CodexSandboxMode,
  type DlpAction,
  type EffectiveGroupConfig,
  type FirewallConfig,
  type GatewayModelConfig,
  type GroupOverrideConfig,
  type HumanlikeConfig,
  type InboundKind,
  type InboundOversizeAction,
  type LegacyRoleName,
  type PersonaWakeWord,
  type PermissionsConfig,
  type PromptInjectionAction,
  type SemanticAction,
  type QQConfig,
  type RateLimitConfig,
  type ReasoningEffort,
  type RoleName,
  type RolePolicy,
  type RolePolicyPatch,
  type SandboxConfig,
  type SandboxExecutorType,
  type SandboxLevel,
  type SusuroConfig,
} from './infra/config/schema.js';
export { ConfigService, buildSusuroConfig, withAcpModelSettings, type ConfigServiceOptions } from './infra/config/service.js';

import type { SusuroConfig } from './infra/config/schema.js';
import { buildSusuroConfig } from './infra/config/service.js';

/**
 * Convenience helper to synchronously parse Susuro configuration from env + optional TOML file.
 */
export function readAppConfig(env: NodeJS.ProcessEnv = process.env, configPath?: string): SusuroConfig {
  return buildSusuroConfig({ env, configPath });
}
