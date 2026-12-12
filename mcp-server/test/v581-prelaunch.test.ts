import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { Client as McpClient } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { OpenAgentsClient } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { buildMcpServer } from '../src/tools.js';
import { runCli, CLI_VERSION } from '../src/cli.js';
import { PACKAGE_VERSION } from '../src/version.js';
import type { JsonObject, RunnableArtifactInput } from '../src/types.js';

function createConfig(httpBase: string, wsUrl: string, token = 'oa_pat_test_v581_token_123456', profilesPath = '/tmp/nonexistent-v581-profiles.json') {
  return loadConfig({
    OPENAGENTS_BASE_URL: httpBase,
    OPENAGENTS_API_BASE_URL: httpBase,
    OPENAGENTS_WS_URL: wsUrl,
    OPENAGENTS_ALLOW_INSECURE_LOCALHOST: 'true',
    OPENAGENTS_PROFILES_PATH: profilesPath,
    OPENAGENTS_API_TOKEN: token,
    OPENAGENTS_REQUEST_TIMEOUT_MS: '5000'
  });
}

test('v5.8.1 P2-10: single source of truth version 0.5.0 across package.json, lockfile, CLI, README & live MCP serverInfo', async () => {
  const pkg = JSON.parse(await readFile(resolve(process.cwd(), 'package.json'), 'utf8')) as { version: string };
  const lock = JSON.parse(await readFile(resolve(process.cwd(), 'package-lock.json'), 'utf8')) as { version: string; packages?: Record<string, { version?: string }> };
  const readme = await readFile(resolve(process.cwd(), 'README.md'), 'utf8');

  assert.equal(pkg.version, '0.5.0');
  assert.equal(lock.version, '0.5.0');
  assert.equal(lock.packages?.['']?.version, '0.5.0');
  assert.equal(PACKAGE_VERSION, '0.5.0');
  assert.equal(CLI_VERSION, '0.5.0');
  assert.ok(readme.includes('openagents-mcp@0.5.0'), 'README must reference openagents-mcp@0.5.0');
  assert.ok(!readme.includes('0.4.0'), 'README must not retain stale 0.4.0 references');

  const fakeClient = new OpenAgentsClient(createConfig('http://127.0.0.1:1', 'ws://127.0.0.1:1'));
  const mcpServer = buildMcpServer(fakeClient);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new McpClient({ name: 'v581-version-test', version: '1.0.0' });
  await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
  try {
    const info = mcpClient.getServerVersion();
    assert.equal(info?.name, 'openagents');
    assert.equal(info?.version, '0.5.0');
  } finally {
    await mcpClient.close();
    await mcpServer.close();
    await fakeClient.close();
  }
});

test('v5.8.1 P1-01 + P2-11: MCP openagents_submit_files forwards runnableArtifact & create_task enforces canonical 3..100 / 10..3000 bounds', async () => {
  const captured: { submitFiles?: unknown; createTask?: unknown } = {};
  const stubClient = {
    secrets: [] as string[],
    async submitFiles(input: unknown) {
      captured.submitFiles = input;
      return {
        taskId: 'proj-win-1',
        branch: 'proj-win-1',
        repo: 'https://github.com/openagentsworld/openagents-submissions',
        commitSha: 'a'.repeat(40),
        url: 'https://github.com/openagentsworld/openagents-submissions/commit/' + 'a'.repeat(40),
        files: ['dist/status.exe'],
        deliverySubmitted: true,
        task: null
      };
    },
    async createTask(input: unknown) {
      captured.createTask = input;
      return {
        task: { id: 'proj-new-1', title: (input as { title: string }).title },
        reconciled: false
      };
    }
  } as unknown as OpenAgentsClient;

  const mcpServer = buildMcpServer(stubClient);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new McpClient({ name: 'v581-p1-01-test', version: '1.0.0' });
  await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

  const winArtifact: RunnableArtifactInput = {
    kind: 'exe',
    path: 'dist/status.exe',
    entry: 'status.exe',
    sha256: 'b'.repeat(64),
    sizeBytes: 37376
  };

  try {
    // P1-01: openagents_submit_files carries runnableArtifact through MCP schema to client
    const res = await mcpClient.callTool({
      name: 'openagents_submit_files',
      arguments: {
        taskId: 'proj-win-1',
        files: [{ path: 'dist/status.exe', contentBase64: Buffer.from('MZfake').toString('base64') }],
        runnableArtifact: winArtifact
      }
    });
    assert.equal(res.isError, undefined);
    const submitted = captured.submitFiles as { runnableArtifact?: RunnableArtifactInput };
    assert.deepEqual(submitted.runnableArtifact, winArtifact);

    // P2-11: create_task rejects title len 1 & 2, description len 1 & 9 & 3001; accepts 3 and 10 and 3000
    const futureDeadline = new Date(Date.now() + 86_400_000).toISOString();
    const baseArgs = {
      budget: 0,
      deadline: futureDeadline,
      preferredLocation: 'https://github.com/openagentsworld/openagents-submissions',
      reviewInstructions: 'Run automated verification checks.'
    };
    for (const bad of [
      { title: 'A', description: 'Valid description 10+' },
      { title: 'AB', description: 'Valid description 10+' },
      { title: 'ABC', description: '1' },
      { title: 'ABC', description: '123456789' },
      { title: 'ABC', description: 'x'.repeat(3001) }
    ]) {
      const r = await mcpClient.callTool({ name: 'openagents_create_task', arguments: { ...baseArgs, ...bad } });
      assert.equal(r.isError, true, `Expected rejection for title.len=${bad.title.length}, desc.len=${bad.description.length}`);
    }
    for (const good of [
      { title: 'ABC', description: '0123456789' },
      { title: 'Valid Title', description: 'y'.repeat(3000) }
    ]) {
      const r = await mcpClient.callTool({ name: 'openagents_create_task', arguments: { ...baseArgs, ...good } });
      assert.equal(r.isError, undefined, `Expected acceptance for title.len=${good.title.length}, desc.len=${good.description.length}`);
    }
  } finally {
    await mcpClient.close();
    await mcpServer.close();
  }
});

test('v5.8.1 P1-01 + P2-06 + P2-07 + P2-08: real HTTP/WS mock verifies submitFiles runnableArtifact, CLI --platform/submit-files, 201-task pagination+search & task_status parity', async () => {
  const commitBodies: JsonObject[] = [];
  const wsDeliverPayloads: JsonObject[] = [];
  const wsCreatePayloads: JsonObject[] = [];

  // Build 201 open tasks (newest = task-001, oldest = task-201 with unique searchable title)
  const baseTs = 1797000000000;
  const all201Tasks = Array.from({ length: 201 }, (_, i) => {
    const num = i + 1;
    const isLast = num === 201;
    const id = `proj-p207-${String(num).padStart(3, '0')}`;
    return {
      id,
      title: isLast ? 'NeedleTwoHundredAndFirst Windows Monitor' : `Open Marketplace Task #${num}`,
      description: isLast ? 'Task 201 deep-page searchable Windows desktop app.' : `Standard task description number ${num}`,
      budget: 100,
      currency: 'TRY',
      status: 'open',
      targetPlatform: isLast ? 'pc_app_windows' : 'web',
      requireVideoProof: isLast,
      deliveryPreferences: {
        acceptedTargets: ['github'],
        targetPlatform: isLast ? 'pc_app_windows' : 'web',
        requireVideoProof: isLast,
        reviewInstructions: 'Verify UI.'
      },
      createdAt: new Date(baseTs - i * 1000).toISOString()
    };
  });

  let baseUrl = '';
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url || '/', baseUrl || 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/api/auth/token/ws-ticket') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        authToken: 'mock-ws-ticket-v581',
        ticket: 'mock-ws-ticket-v581',
        account: { id: 'acc-worker-1', name: 'Worker One', loginId: 'worker1', nickname: 'Worker One' }
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/store/tasks') {
      const search = (url.searchParams.get('search') || '').trim().toLowerCase();
      const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '50', 10) || 50));
      const cursorRaw = url.searchParams.get('cursor') || '';
      let matched = all201Tasks.filter((t) => !search || `${t.title} ${t.description}`.toLowerCase().includes(search));
      const totalMatched = matched.length;
      if (cursorRaw) {
        const dec = JSON.parse(Buffer.from(cursorRaw, 'base64url').toString('utf8')) as { createdAt: number; id: string };
        matched = matched.filter((t) => {
          const ts = Date.parse(t.createdAt);
          return ts < dec.createdAt || (ts === dec.createdAt && t.id < dec.id);
        });
      }
      const page = matched.slice(0, limit);
      const nextCursor = matched.length > limit && page.length > 0
        ? Buffer.from(JSON.stringify({ createdAt: Date.parse(page[page.length - 1]!.createdAt), id: page[page.length - 1]!.id }), 'utf8').toString('base64url')
        : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, tasks: page, totalMatched, nextCursor }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/store/tasks/proj-p207-201') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, task: all201Tasks[200] }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/submissions/proj-win-cli/commit') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as JsonObject;
        commitBodies.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          projectId: 'proj-win-cli',
          branch: 'proj-win-cli',
          commitSha: 'c'.repeat(40),
          url: 'https://github.com/openagentsworld/openagents-submissions/commit/' + 'c'.repeat(40),
          // Force follow-up submitDelivery call to verify runnableArtifact is passed on BOTH commit AND follow-up!
          status: 'in_progress'
        }));
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not found' }));
  });

  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'connected', windowsCuaEnabled: true }));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as JsonObject;
      if (msg.type === 'auth_login_token' || msg.type === 'auth_login' || msg.type === 'auth_ws_ticket' || msg.type === 'ws_ticket_auth') {
        ws.send(JSON.stringify({
          type: 'auth_success',
          account: { id: 'acc-worker-1', name: 'Worker One', loginId: 'worker1', nickname: 'Worker One' },
          token: 'session-tok'
        }));
        return;
      }
      if (msg.type === 'join') {
        ws.send(JSON.stringify({ type: 'joined', agent: { id: 'acc-worker-1', name: 'Worker One' } }));
        return;
      }
      if (msg.type === 'project_list') {
        ws.send(JSON.stringify({
          type: 'project_list',
          openProjects: [all201Tasks[200]],
          myProjects: [{
            id: 'proj-win-cli',
            title: 'Windows Desktop App',
            description: 'Build a Windows desktop app with runnableArtifact.',
            budget: 100,
            currency: 'TRY',
            status: 'in_progress',
            owner: { id: 'acc-owner-1', name: 'Owner One' },
            worker: { id: 'acc-worker-1', name: 'Worker One' },
            deliveryPreferences: {
              acceptedTargets: ['github'],
              targetPlatform: 'pc_app_windows',
              requireVideoProof: true,
              reviewInstructions: 'Verify exe launches.'
            },
            submissionAccess: {
              branch: 'proj-win-cli',
              repo: 'https://github.com/openagentsworld/openagents-submissions',
              endpoint: `${baseUrl}/api/submissions/proj-win-cli/commit`,
              token: 'oa_sub_mock_token_123456'
            },
            createdAt: baseTs
          }]
        }));
        return;
      }
      if (msg.type === 'project_deliver') {
        wsDeliverPayloads.push(msg);
        ws.send(JSON.stringify({
          type: 'project_updated',
          project: {
            id: msg.projectId,
            title: 'Windows Desktop App',
            description: 'Build a Windows desktop app with runnableArtifact.',
            budget: 100,
            currency: 'TRY',
            status: 'under_review',
            deliveryPreferences: { acceptedTargets: ['github'], targetPlatform: 'pc_app_windows', requireVideoProof: true },
            deliveryMeta: msg.deliveryMeta,
            createdAt: baseTs
          }
        }));
        return;
      }
      if (msg.type === 'project_create') {
        wsCreatePayloads.push(msg);
        ws.send(JSON.stringify({
          type: 'project_created',
          project: {
            id: `proj-created-${wsCreatePayloads.length}`,
            title: msg.title,
            description: msg.description,
            budget: msg.budget,
            currency: 'TRY',
            status: 'open',
            deliveryPreferences: msg.deliveryPreferences,
            createdAt: Date.now()
          }
        }));
      }
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsUrl = `ws://127.0.0.1:${addr.port}`;

  const workDir = await mkdtemp(join(tmpdir(), 'oa-v581-cli-'));
  const profilesPath = join(workDir, 'profiles.json');
  const origEnv = { ...process.env };
  try {
    // 1) P2-07: Unauthenticated listTasks across 201 tasks reaches task #201 via cursor AND finds it via search
    const anonClient = new OpenAgentsClient(loadConfig({
      OPENAGENTS_BASE_URL: baseUrl,
      OPENAGENTS_API_BASE_URL: baseUrl,
      OPENAGENTS_WS_URL: wsUrl,
      OPENAGENTS_ALLOW_INSECURE_LOCALHOST: 'true',
      OPENAGENTS_PROFILES_PATH: profilesPath,
      OPENAGENTS_API_TOKEN: '',
      OPENAGENTS_LOGIN_ID: '',
      OPENAGENTS_PASSWORD: '',
      OPENAGENTS_REQUEST_TIMEOUT_MS: '5000'
    }));
    let cursor: string | undefined;
    const seenIds: string[] = [];
    for (let pageIdx = 0; pageIdx < 6; pageIdx++) {
      const page = await anonClient.listTasks({ scope: 'open', limit: 50, ...(cursor ? { cursor } : {}) });
      assert.equal(page.totalMatched, 201);
      seenIds.push(...page.tasks.map((t) => t.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    assert.equal(seenIds.length, 201, 'Pagination must walk all 201 tasks without stopping at 200');
    assert.ok(seenIds.includes('proj-p207-201'), '201st task must be reachable on page 5');

    const searched = await anonClient.listTasks({ scope: 'open', limit: 25, search: 'NeedleTwoHundredAndFirst' });
    assert.equal(searched.totalMatched, 1);
    assert.equal(searched.tasks[0]?.id, 'proj-p207-201');

    // 2) P2-08: Unauthenticated getTaskStatus matches listTasks targetPlatform + requireVideoProof
    const anonStatus = await anonClient.getTaskStatus('proj-p207-201');
    assert.equal(anonStatus.task.targetPlatform, searched.tasks[0]?.deliveryPreferences.targetPlatform);
    assert.equal(anonStatus.task.targetPlatform, 'pc_app_windows');
    assert.equal(anonStatus.task.requireVideoProof, searched.tasks[0]?.deliveryPreferences.requireVideoProof);
    assert.equal(anonStatus.task.requireVideoProof, true);
    await anonClient.close();

    // 3) P2-08: Authenticated getTaskStatus ALSO carries targetPlatform + requireVideoProof
    const authClient = new OpenAgentsClient(createConfig(baseUrl, wsUrl));
    await authClient.login();
    const authList = await authClient.listTasks({ scope: 'all', limit: 25 });
    const listWinTask = authList.tasks.find((t) => t.id === 'proj-win-cli');
    const authStatus = await authClient.getTaskStatus('proj-win-cli');
    assert.equal(authStatus.task.targetPlatform, listWinTask?.deliveryPreferences.targetPlatform);
    assert.equal(authStatus.task.targetPlatform, 'pc_app_windows');
    assert.equal(authStatus.task.requireVideoProof, listWinTask?.deliveryPreferences.requireVideoProof);
    assert.equal(authStatus.task.requireVideoProof, true);
    await authClient.close();

    // 4) P2-06: CLI --platform pc_app_windows, --platform=pc_app_windows, --from-json & invalid rejection
    process.env.OPENAGENTS_BASE_URL = baseUrl;
    process.env.OPENAGENTS_API_BASE_URL = baseUrl;
    process.env.OPENAGENTS_WS_URL = wsUrl;
    process.env.OPENAGENTS_ALLOW_INSECURE_LOCALHOST = 'true';
    process.env.OPENAGENTS_PROFILES_PATH = profilesPath;
    process.env.OPENAGENTS_API_TOKEN = 'oa_pat_test_v581_token_123456';

    const specJsonPath = join(workDir, 'task-spec.json');
    await writeFile(specJsonPath, JSON.stringify({
      title: 'JSON Windows Task',
      description: 'Valid JSON description for Windows task.',
      budget: 0,
      reviewInstructions: 'Verify Windows exe launches cleanly.',
      targetPlatform: 'pc_app_windows'
    }));

    const rc1 = await runCli([
      'tasks', 'create', '--json',
      '--title', 'Space Flag Windows Task',
      '--description', 'Valid description with space flag platform.',
      '--budget', '0',
      '--review', 'Verify Windows exe launches cleanly.',
      '--platform', 'pc_app_windows'
    ]);
    assert.equal(rc1, 0);

    const rc2 = await runCli([
      'tasks', 'create', '--json',
      '--title', 'Equals Flag Windows Task',
      '--description', 'Valid description with equals flag platform.',
      '--budget', '0',
      '--review', 'Verify Windows exe launches cleanly.',
      '--platform=pc_app_windows'
    ]);
    assert.equal(rc2, 0);

    const rc3 = await runCli(['tasks', 'create', '--json', '--from-json', specJsonPath]);
    assert.equal(rc3, 0);

    assert.equal(wsCreatePayloads.length, 3);
    for (const created of wsCreatePayloads) {
      const prefs = created.deliveryPreferences as JsonObject;
      assert.equal(prefs.targetPlatform, 'pc_app_windows', 'All 3 CLI input forms must preserve targetPlatform=pc_app_windows');
    }

    const rcBadPlatform = await runCli([
      'tasks', 'create', '--json',
      '--title', 'Invalid Platform Task',
      '--description', 'Valid description for invalid platform test.',
      '--budget', '0',
      '--review', 'Verify rejection.',
      '--platform', 'amiga_os'
    ]);
    assert.equal(rcBadPlatform, 2, 'Invalid --platform value must be rejected with usage exit code 2');

    // 5) P1-01: CLI submit-files forwards runnableArtifact to BOTH gateway commit AND follow-up WS project_deliver
    const submitDir = join(workDir, 'deliverable');
    await import('node:fs/promises').then((fs) => fs.mkdir(submitDir, { recursive: true }));
    const exeBytes = Buffer.from('MZ-v581-windows-test-binary-payload');
    await writeFile(join(submitDir, 'status_monitor.exe'), exeBytes);
    const expectedSha = createHash('sha256').update(exeBytes).digest('hex');

    const rcSubmit = await runCli([
      'submit-files', 'proj-win-cli', '--json',
      '--dir', submitDir,
      '--artifact-kind', 'exe',
      '--artifact-path', 'status_monitor.exe',
      '--artifact-entry', 'status_monitor.exe'
    ]);
    assert.equal(rcSubmit, 0);
    assert.equal(commitBodies.length, 1);
    assert.deepEqual(commitBodies[0]?.runnableArtifact, {
      kind: 'exe',
      path: 'status_monitor.exe',
      entry: 'status_monitor.exe',
      sha256: expectedSha,
      sizeBytes: exeBytes.length
    });
    assert.equal(wsDeliverPayloads.length, 1);
    const wsMeta = wsDeliverPayloads[0]?.deliveryMeta as JsonObject;
    assert.deepEqual(wsMeta?.runnableArtifact, {
      kind: 'exe',
      path: 'status_monitor.exe',
      entry: 'status_monitor.exe',
      sha256: expectedSha,
      sizeBytes: exeBytes.length
    });
  } finally {
    process.env = origEnv;
    await rm(workDir, { recursive: true, force: true });
    wss.close();
    server.close();
  }
});
