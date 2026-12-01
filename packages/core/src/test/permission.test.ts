import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mergePermissionToolCall } from '../acp/client.js';
import { ConfigService } from '../infra/config/service.js';
import { PermissionEngine } from '../infra/permission/engine.js';

test('PermissionEngine resolves 6-tier roles, enforces rate limits, and writes redacted audit logs', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-perm-'));
  try {
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    const auditDir = path.join(tmpDir, 'audit');
    await writeFile(
      tomlPath,
      `
[permissions]
audit_enabled = true
audit_dir = ${JSON.stringify(auditDir)}

[permissions.rate_limit]
user_per_minute = 2
group_per_minute = 5
superadmin_exempt = true

[permissions.roles.trusted]
allowed_tools = ["read"]
sandbox_level = "workspace-ro"

[permissions.roles.member]
allowed_tools = []
sandbox_level = "none"

[permissions.user_roles]
"10001" = "trusted"
"10002" = "blocked"
`,
      'utf8',
    );

    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        HIGH_PRIV_QQ_SET: '100000004',
      },
    });
    const engine = new PermissionEngine(cfgSvc);

    assert.equal(engine.resolveRole({ scopeId: '100000001', userId: 100000004, qqRole: 'member' }), 'superadmin');
    assert.equal(engine.resolveRole({ scopeId: '100000001', userId: 20001, qqRole: 'owner' }), 'group_owner');
    assert.equal(engine.resolveRole({ scopeId: '100000001', userId: 20002, qqRole: 'admin' }), 'group_admin');
    assert.equal(engine.resolveRole({ scopeId: '100000001', userId: 10001, qqRole: 'member' }), 'trusted');
    assert.equal(engine.resolveRole({ scopeId: '100000001', userId: 10002, qqRole: 'owner' }), 'blocked');
    assert.equal(engine.resolveRole({ scopeId: '100000001', userId: 20003 }), 'member');

    // Blocked user denied
    const blockedRes = engine.checkTrigger({ scopeId: '100000001', userId: 10002 }, 'explicit', 1000);
    assert.equal(blockedRes.allowed, false);
    assert.equal(blockedRes.reason, 'role_cannot_trigger');

    // Normal member hits userPerMinute=2
    assert.equal(engine.checkTrigger({ scopeId: '100000001', userId: 20003 }, 'explicit', 1000).allowed, true);
    assert.equal(engine.checkTrigger({ scopeId: '100000001', userId: 20003 }, 'explicit', 2000).allowed, true);
    const rateLimited = engine.checkTrigger({ scopeId: '100000001', userId: 20003 }, 'explicit', 3000);
    assert.equal(rateLimited.allowed, false);
    assert.equal(rateLimited.reason, 'user_rate_limited');

    // Superadmin exempt
    for (let i = 0; i < 5; i++) {
      assert.equal(engine.checkTrigger({ scopeId: '100000001', userId: 100000004 }, 'explicit', 4000 + i).allowed, true);
    }

    // Dynamic ACP tool permission: trusted has ["read"], member has []
    const readReq = {
      sessionId: 's1',
      toolCall: { toolCallId: 'tc1', kind: 'read' as const, title: 'Read file' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
      ],
    };
    assert.equal(
      engine.evaluateToolPermission({ scopeId: '100000001', actor: { scopeId: '100000001', userId: 10001 } }, readReq).allowed,
      true,
    );
    assert.equal(
      engine.evaluateToolPermission({ scopeId: '100000001', actor: { scopeId: '100000001', userId: 20003 } }, readReq).allowed,
      false,
    );

    await engine.audit.flush();
    const files = await readdir(auditDir);
    assert.equal(files.length, 1);
    const content = await readFile(path.join(auditDir, files[0]!), 'utf8');
    assert.ok(content.includes('"kind":"rate_limit"'));
    assert.ok(content.includes('"kind":"tool_permission"'));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('PermissionEngine allows full read-only suite and workspace-rw for default members while keeping blocked/edit/execute denied', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-perm-member-'));
  try {
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(
      tomlPath,
      `
[permissions.user_roles]
"10002" = "blocked"
`,
      'utf8',
    );

    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
      },
    });
    const engine = new PermissionEngine(cfgSvc);
    const opts = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
    ];

    const memberActor = { scopeId: '100000001', userId: 20003, qqRole: 'member' as const };
    const blockedActor = { scopeId: '100000001', userId: 10002, qqRole: 'member' as const };

    assert.equal(engine.resolvePermissions(memberActor).sandboxLevel, 'workspace-rw');
    assert.equal(engine.resolvePermissions(blockedActor).sandboxLevel, 'none');

    const allowedReadOnlyReqs = [
      {
        toolCallId: 'tc-read',
        kind: 'read' as const,
        title: "Read file 'outbox/notes.md'",
      },
      {
        toolCallId: 'tc-view-img',
        kind: 'read' as const,
        name: 'view_image',
        title: 'View Image inbox/a1.png',
      },
      {
        toolCallId: 'tc-search',
        kind: 'search' as const,
        title: "Search for 'TODO'",
      },
      {
        toolCallId: 'tc-fetch',
        kind: 'fetch' as const,
        title: 'Open page: https://example.com',
      },
      {
        toolCallId: 'tc-ws',
        kind: 'search' as const,
        title: 'Web search: weather',
        rawInput: { type: 'webSearch' },
      },
      {
        toolCallId: 'tc-sub',
        kind: 'other' as const,
        title: 'spawnAgent',
        rawInput: { type: 'collabAgentToolCall' },
      },
    ];

    for (const tc of allowedReadOnlyReqs) {
      const req = { sessionId: 's1', toolCall: tc, options: opts };
      assert.equal(
        engine.evaluateToolPermission({ scopeId: '100000001', actor: memberActor }, req).allowed,
        true,
        `Expected member to be allowed ${tc.toolCallId}`,
      );
      assert.equal(
        engine.evaluateToolPermission({ scopeId: '100000001', actor: blockedActor }, req).allowed,
        false,
        `Expected blocked user to be denied ${tc.toolCallId}`,
      );
    }

    for (const deniedKind of ['edit', 'execute'] as const) {
      const deniedReq = {
        sessionId: 's1',
        toolCall: { toolCallId: `tc-${deniedKind}`, kind: deniedKind, title: `${deniedKind} tool` },
        options: opts,
      };
      assert.equal(
        engine.evaluateToolPermission({ scopeId: '100000001', actor: memberActor }, deniedReq).allowed,
        false,
      );
    }

    await engine.audit.flush();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('PermissionEngine allows correlated susuro_chat MCP calls while denying plain shell execute', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-perm-mcp-corr-'));
  try {
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(
      tomlPath,
      `
[permissions]
audit_enabled = false

[permissions.user_roles]
"10002" = "blocked"
`,
      'utf8',
    );

    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        HIGH_PRIV_QQ_SET: '100000004',
      },
    });
    const engine = new PermissionEngine(cfgSvc);
    const opts = [
      { optionId: 'mcp_allow_once', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'mcp_cancel', name: 'Cancel', kind: 'reject_once' as const },
    ];

    // Simulated codex-acp sequence:
    // 1. session/update(tool_call) has title "mcp.susuro_chat.get_chat_message" + rawInput.server = "susuro_chat"
    // 2. session/request_permission arrives sparse with only { toolCallId: "exec-abc", kind: "execute" }
    const sparsePermReq = {
      sessionId: 'sess-1',
      toolCall: {
        toolCallId: 'exec-abc',
        kind: 'execute' as const,
        status: 'pending' as const,
      },
      options: opts,
    };
    const correlated = mergePermissionToolCall(sparsePermReq, {
      title: 'mcp.susuro_chat.get_chat_message',
      kind: 'execute',
      rawInput: { server: 'susuro_chat', tool: 'get_chat_message', arguments: { msg_ref: 'm4' } },
    });

    const memberActor = { scopeId: '100000001', userId: 20003, qqRole: 'member' as const };
    const superadminActor = { scopeId: '100000001', userId: 100000004, qqRole: 'admin' as const };
    const blockedActor = { scopeId: '100000001', userId: 10002, qqRole: 'member' as const };

    assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: memberActor }, correlated).allowed, true);
    assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: superadminActor }, correlated).allowed, true);
    assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: blockedActor }, correlated).allowed, false);

    // Standalone MCP elicitation with serverName: "susuro_chat"
    const elicitationReq = {
      sessionId: 'sess-1',
      toolCall: {
        toolCallId: 'elicitation:sess-1:susuro_chat:1',
        kind: 'execute' as const,
        title: 'MCP tool call approval',
        rawInput: { serverName: 'susuro_chat', description: 'Approve read' },
      },
      options: opts,
    };
    assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: memberActor }, elicitationReq).allowed, true);
    assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: blockedActor }, elicitationReq).allowed, false);

    // Uncorrelated shell execute remains denied for both member and superadmin
    const plainShellReq = {
      sessionId: 'sess-1',
      toolCall: {
        toolCallId: 'cmd-1',
        kind: 'execute' as const,
        title: 'Run powershell',
        rawInput: { command: 'whoami' },
      },
      options: opts,
    };
    assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: memberActor }, plainShellReq).allowed, false);
    assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: superadminActor }, plainShellReq).allowed, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
