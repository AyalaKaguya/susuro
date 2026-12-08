import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mergePermissionToolCall } from '../acp/client.js';
import { collectRuntimeAllowedMcpServers } from '../acp/codex-home.js';
import { ConfigService } from '../infra/config/service.js';
import { ContactDirectory } from '../infra/directory/directory.js';
import { GroupRosterCache } from '../infra/awareness/roster.js';
import { PermissionEngine } from '../infra/permission/engine.js';

test('PermissionEngine resolves 3-tier roles (stranger / member / admin), migrates legacy TOML, enforces rate limits & MCP allowlists', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-perm-3tier-'));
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
group_per_minute = 8
superadmin_exempt = true

[permissions.roles.superadmin]
allowed_tools = ["read", "edit", "execute"]
allowed_mcp_servers = ["github"]

[permissions.roles.member]
allowed_tools = ["read"]
allowed_mcp_servers = []
sandbox_level = "workspace-ro"

[permissions.user_roles]
"10001" = "trusted"
"10002" = "blocked"
"10003" = "stranger"
`,
      'utf8',
    );

    const cfgSvc = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001',
        HIGH_PRIV_QQ_SET: '100000004',
        ACP_ALLOWED_TOOLS: 'read,web_search',
      },
    });
    const directory = new ContactDirectory();
    const roster = new GroupRosterCache();
    // 20001 is observed in group 100000001 roster; 30001 is recorded in directory for group 100000001.
    roster.observeSender('100000001', 20001, { nickname: 'RosterMember', role: 'owner' }, 1000);
    directory.observeContact({
      kind: 'group',
      groupId: 100000001,
      userId: 30001,
      nickname: 'DirMember',
      text: 'hi',
      ts: 1000,
    });

    const engine = new PermissionEngine(cfgSvc, undefined, (userId, managedGroupIds) =>
      directory.isUserInGroups(userId, managedGroupIds)
      || roster.hasMemberInGroups(userId, managedGroupIds),
    );

    // Group scope unifies owner/admin/trusted/member into 'member'; highPriv -> 'admin'
    assert.equal(engine.resolveRole({ scopeId: '100000001', userId: 100000004, qqRole: 'member' }), 'admin');
    assert.equal(engine.resolveRole({ scopeId: '100000001', userId: 20001, qqRole: 'owner' }), 'member');
    assert.equal(engine.resolveRole({ scopeId: '100000001', userId: 20002, qqRole: 'admin' }), 'member');
    assert.equal(engine.resolveRole({ scopeId: '100000001', userId: 10001, qqRole: 'member' }), 'member');
    assert.equal(engine.resolveRole({ scopeId: '100000001', userId: 20003 }), 'member');

    // Private scope resolves group members (via roster, directory, or group temp chat) -> 'member', unknowns -> 'stranger'
    assert.equal(engine.resolveRole({ scopeId: 'private:20001', userId: 20001, privateSubType: 'friend' }), 'member');
    assert.equal(engine.resolveRole({ scopeId: 'private:30001', userId: 30001, privateSubType: 'friend' }), 'member');
    assert.equal(
      engine.resolveRole({ scopeId: 'private:40001', userId: 40001, privateSubType: 'group', sourceGroupId: 100000001 }),
      'member',
    );
    assert.equal(engine.resolveRole({ scopeId: 'private:99901', userId: 99901, privateSubType: 'friend' }), 'stranger');
    assert.equal(engine.resolveRole({ scopeId: 'private:100000004', userId: 100000004, privateSubType: 'friend' }), 'admin');

    // Legacy "blocked" mapped to isBlocked=true -> trigger denied
    assert.equal(engine.isBlocked({ scopeId: '100000001', userId: 10002 }), true);
    const blockedRes = engine.checkTrigger({ scopeId: '100000001', userId: 10002 }, 'explicit', 1000);
    assert.equal(blockedRes.allowed, false);
    assert.equal(blockedRes.reason, 'legacy_blocked');

    // Explicit stranger override honored and isolated from global ACP_ALLOWED_TOOLS
    assert.equal(engine.resolveRole({ scopeId: '100000001', userId: 10003 }), 'stranger');
    const strangerPerms = engine.resolvePermissions({ scopeId: 'private:99901', userId: 99901 });
    assert.equal(strangerPerms.sandboxLevel, 'none');
    assert.deepEqual(strangerPerms.allowedTools, []);
    assert.equal(strangerPerms.chatCapabilities.richOutbound, false);
    assert.equal(strangerPerms.chatCapabilities.memoryAccess, false);
    assert.equal(strangerPerms.chatCapabilities.adminActions, false);

    // Rate limit for member=2 vs admin exempt
    assert.equal(engine.checkTrigger({ scopeId: '100000001', userId: 20003 }, 'explicit', 1000).allowed, true);
    assert.equal(engine.checkTrigger({ scopeId: '100000001', userId: 20003 }, 'explicit', 2000).allowed, true);
    const rateLimited = engine.checkTrigger({ scopeId: '100000001', userId: 20003 }, 'explicit', 3000);
    assert.equal(rateLimited.allowed, false);
    assert.equal(rateLimited.reason, 'user_rate_limited');
    for (let i = 0; i < 5; i++) {
      assert.equal(engine.checkTrigger({ scopeId: '100000001', userId: 100000004 }, 'explicit', 4000 + i).allowed, true);
    }

    // Dynamic ACP tool permission: member has read+web_search, stranger has [], admin has edit/execute & github MCP
    const opts = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
    ];
    const readReq = { sessionId: 's1', toolCall: { toolCallId: 'tc1', kind: 'read' as const, title: 'Read file' }, options: opts };
    const githubMcpReq = {
      sessionId: 's1',
      toolCall: { toolCallId: 'tc-mcp-gh', kind: 'other' as const, title: 'mcp.github.list_issues', rawInput: { server: 'github' } },
      options: opts,
    };

    assert.equal(
      engine.evaluateToolPermission({ scopeId: '100000001', actor: { scopeId: '100000001', userId: 10001 } }, readReq).allowed,
      true,
    );
    assert.equal(
      engine.evaluateToolPermission({ scopeId: 'private:99901', actor: { scopeId: 'private:99901', userId: 99901 } }, readReq).allowed,
      false,
    );
    assert.equal(
      engine.evaluateToolPermission({ scopeId: '100000001', actor: { scopeId: '100000001', userId: 100000004 } }, githubMcpReq).allowed,
      true,
    );
    assert.equal(
      engine.evaluateToolPermission({ scopeId: '100000001', actor: { scopeId: '100000001', userId: 20003 } }, githubMcpReq).allowed,
      false,
    );
    assert.ok(collectRuntimeAllowedMcpServers(cfgSvc.get()).includes('github'));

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

test('PermissionEngine allows default read-only suite + workspace-rw for members and full exec-sandboxed + MCP for admin', async () => {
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
        HIGH_PRIV_QQ_SET: '100000004',
      },
    });
    const engine = new PermissionEngine(cfgSvc);
    const opts = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
    ];

    const adminActor = { scopeId: '100000001', userId: 100000004 };
    const memberActor = { scopeId: '100000001', userId: 20003 };
    const strangerActor = { scopeId: 'private:99901', userId: 99901 };
    const blockedActor = { scopeId: '100000001', userId: 10002 };

    assert.equal(engine.resolvePermissions(adminActor).sandboxLevel, 'exec-sandboxed');
    assert.equal(engine.resolvePermissions(memberActor).sandboxLevel, 'workspace-rw');
    assert.equal(engine.resolvePermissions(strangerActor).sandboxLevel, 'none');
    assert.equal(engine.resolvePermissions(blockedActor).sandboxLevel, 'none');

    const allowedReadOnlyReqs = [
      { toolCallId: 'tc-read', kind: 'read' as const, title: "Read file 'outbox/notes.md'" },
      { toolCallId: 'tc-view-img', kind: 'read' as const, name: 'view_image', title: 'View Image inbox/a1.png' },
      { toolCallId: 'tc-search', kind: 'search' as const, title: "Search for 'TODO'" },
      { toolCallId: 'tc-fetch', kind: 'fetch' as const, title: 'Open page: https://example.com' },
      { toolCallId: 'tc-ws', kind: 'search' as const, title: 'Web search: weather', rawInput: { type: 'webSearch' } },
      { toolCallId: 'tc-sub', kind: 'other' as const, title: 'spawnAgent', rawInput: { type: 'collabAgentToolCall' } },
    ];

    for (const tc of allowedReadOnlyReqs) {
      const req = { sessionId: 's1', toolCall: tc, options: opts };
      assert.equal(
        engine.evaluateToolPermission({ scopeId: '100000001', actor: memberActor }, req).allowed,
        true,
        `Expected member to be allowed ${tc.toolCallId}`,
      );
      assert.equal(
        engine.evaluateToolPermission({ scopeId: 'private:99901', actor: strangerActor }, req).allowed,
        false,
        `Expected stranger to be denied ${tc.toolCallId}`,
      );
      assert.equal(
        engine.evaluateToolPermission({ scopeId: '100000001', actor: blockedActor }, req).allowed,
        false,
        `Expected blocked user to be denied ${tc.toolCallId}`,
      );
    }

    for (const kind of ['edit', 'execute'] as const) {
      const req = {
        sessionId: 's1',
        toolCall: { toolCallId: `tc-${kind}`, kind, title: `${kind} tool` },
        options: opts,
      };
      assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: memberActor }, req).allowed, false);
      assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: adminActor }, req).allowed, true);
    }

    await engine.audit.flush();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('PermissionEngine correlates susuro_chat MCP calls and restricts external MCP servers by role', async () => {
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

    const sparsePermReq = {
      sessionId: 'sess-1',
      toolCall: { toolCallId: 'exec-abc', kind: 'execute' as const, status: 'pending' as const },
      options: opts,
    };
    const correlated = mergePermissionToolCall(sparsePermReq, {
      title: 'mcp.susuro_chat.get_chat_message',
      kind: 'execute',
      rawInput: { server: 'susuro_chat', tool: 'get_chat_message', arguments: { msg_ref: 'm4' } },
    });

    const memberActor = { scopeId: '100000001', userId: 20003 };
    const adminActor = { scopeId: '100000001', userId: 100000004 };
    const blockedActor = { scopeId: '100000001', userId: 10002 };

    assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: memberActor }, correlated).allowed, true);
    assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: adminActor }, correlated).allowed, true);
    assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: blockedActor }, correlated).allowed, false);

    // Uncorrelated shell execute is allowed only for admin (default policy), denied for member/blocked
    const plainShellReq = {
      sessionId: 'sess-1',
      toolCall: { toolCallId: 'cmd-1', kind: 'execute' as const, title: 'Run powershell', rawInput: { command: 'whoami' } },
      options: opts,
    };
    assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: memberActor }, plainShellReq).allowed, false);
    assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: adminActor }, plainShellReq).allowed, true);
    assert.equal(engine.evaluateToolPermission({ scopeId: '100000001', actor: blockedActor }, plainShellReq).allowed, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
