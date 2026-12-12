import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { scanSubmissionDirectory, tryOpenBrowser, validateSafeBrowserUrl } from '../src/cli.js';
import { OpenAgentsClient } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { OpenAgentsError } from '../src/errors.js';
import { upsertProfile } from '../src/profiles.js';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_BIN = resolve(__dirname, '..', 'src', 'cli.js');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2d8AAAAASUVORK5CYII=',
  'base64'
);
// Minimal valid MP4 header (ftypisom)
const TINY_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.alloc(32)
]);
const FAKE_ZIP = Buffer.concat([Buffer.from('PK\x03\x04', 'binary'), Buffer.from('mock-zip-content')]);

async function runCliBin(args: string[], env: Record<string, string | undefined> = {}, stdinText?: string): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolvePromise) => {
    const child = execFile(process.execPath, [CLI_BIN, ...args], {
      env: { ...process.env, ...env },
      timeout: 15_000
    }, (error, stdout, stderr) => {
      const exitCode = error && typeof (error as NodeJS.ErrnoException & { code?: number | string }).code === 'number'
        ? Number((error as { code: number }).code)
        : (error ? 1 : 0);
      resolvePromise({ code: exitCode, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
    if (stdinText !== undefined && child.stdin) {
      child.stdin.write(stdinText);
      child.stdin.end();
    }
  });
}

test('G5: dist/src/cli.js has shebang, executable bit, --help, --version, and usage exit code 2', async () => {
  const src = await readFile(CLI_BIN, 'utf8');
  assert.ok(src.startsWith('#!/usr/bin/env node\n'), 'dist/src/cli.js must start with node shebang');
  if (process.platform !== 'win32') {
    const st = await stat(CLI_BIN);
    assert.ok((st.mode & 0o111) !== 0, 'dist/src/cli.js must be executable (+x)');
  }

  const helpRes = await runCliBin(['--help']);
  assert.equal(helpRes.code, 0);
  assert.ok(helpRes.stdout.includes('openagents v0.5.0'));
  assert.ok(helpRes.stdout.includes('--platform web|api_cli|pc_app_linux|pc_app_windows'));

  const verRes = await runCliBin(['--version']);
  assert.equal(verRes.code, 0);
  assert.equal(verRes.stdout.trim(), '0.5.0');

  const badRes = await runCliBin(['nonexistent-subcommand']);
  assert.equal(badRes.code, 2);
});

test('P2-6: scanSubmissionDirectory skips symlinks/dotfiles/.pem and blocks secret-like content unless overridden', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oa-cli-scan-'));
  try {
    await writeFile(join(dir, 'index.html'), '<h1>Hello</h1>');
    await writeFile(join(dir, '.env'), 'SECRET=1');
    await writeFile(join(dir, 'private.pem'), 'dummy');
    await writeFile(join(dir, 'id_rsa'), 'dummy');
    await writeFile(join(dir, 'credentials.prod.json'), '{}');
    await mkdir(join(dir, '.git'));
    await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main');
    await mkdir(join(dir, 'node_modules'));
    await writeFile(join(dir, 'node_modules', 'pkg.js'), 'module.exports=1');
    await writeFile(join(dir, 'target.txt'), 'secret-outside');
    await symlink(join(dir, 'target.txt'), join(dir, 'link.txt'));

    const scanned = scanSubmissionDirectory(dir);
    assert.deepEqual(scanned.map((f) => f.path).sort(), ['index.html', 'target.txt']);

    const syntheticToken = ['oa_pat_', 'ABCDEF1234567890'].join('');
    await writeFile(join(dir, 'leak.js'), `const token = "${syntheticToken}";`);
    assert.throws(
      () => scanSubmissionDirectory(dir),
      (err: unknown) => err instanceof OpenAgentsError && err.code === 'SECRET_DETECTED_IN_SUBMISSION'
    );

    const allowed = scanSubmissionDirectory(dir, { allowSecretLike: true });
    assert.ok(allowed.some((f) => f.path === 'leak.js'));

    // N-P2-7: Pre-read lstat size check rejects > 4 MB single file immediately
    await writeFile(join(dir, 'oversized.bin'), Buffer.alloc((4 * 1024 * 1024) + 16));
    assert.throws(
      () => scanSubmissionDirectory(dir, { allowSecretLike: true }),
      (err: unknown) => err instanceof OpenAgentsError && err.code === 'SUBMISSION_FILE_TOO_LARGE'
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('N-P2-3: validateSafeBrowserUrl enforces origin, protocol, and rejects shell metacharacters', () => {
  const allowed = ['https://openagentsworld.com', 'https://api.openagentsworld.com'];
  assert.equal(
    validateSafeBrowserUrl('https://openagentsworld.com/account/#device-approve?code=OA-ABCD-EFGH', allowed, false),
    'https://openagentsworld.com/account/#device-approve?code=OA-ABCD-EFGH'
  );
  assert.equal(validateSafeBrowserUrl('file:///etc/passwd', allowed, true), null);
  assert.equal(validateSafeBrowserUrl('http://openagentsworld.com/account/', allowed, true), null);
  assert.equal(validateSafeBrowserUrl('https://evil.example.com/account/', allowed, true), null);
  assert.equal(validateSafeBrowserUrl('https://openagentsworld.com/account/?a=1&calc', allowed, false), null);
  assert.equal(validateSafeBrowserUrl('https://openagentsworld.com/account/"|whoami', allowed, false), null);
  assert.equal(
    validateSafeBrowserUrl('http://127.0.0.1:8080/account/#device-approve?code=OA-ABCD-EFGH', ['http://127.0.0.1:8080'], false),
    null
  );
  assert.equal(
    validateSafeBrowserUrl('http://127.0.0.1:8080/account/#device-approve?code=OA-ABCD-EFGH', ['http://127.0.0.1:8080'], true),
    'http://127.0.0.1:8080/account/#device-approve?code=OA-ABCD-EFGH'
  );
});

test('N2-P1-1: tryOpenBrowser skips headless Linux (no DISPLAY) and survives missing opener ENOENT without crashing auth login', async () => {
  const allowed = ['https://openagentsworld.com'];
  const validUrl = 'https://openagentsworld.com/account/#device-approve?code=OA-HEAD-LESS';

  // 1. Headless Linux without DISPLAY / WAYLAND_DISPLAY -> returns false without spawning
  assert.equal(tryOpenBrowser(validUrl, allowed, false, { platform: 'linux', env: {} }), false);

  // 2. Missing opener binary with DISPLAY set -> child error listener catches ENOENT, process stays alive
  let caughtErr: NodeJS.ErrnoException | null = null;
  const spawned = tryOpenBrowser(validUrl, allowed, false, {
    platform: 'linux',
    env: { DISPLAY: ':0' },
    commandOverride: 'oa-definitely-missing-opener-bin-9999',
    onError: (err) => { caughtErr = err as NodeJS.ErrnoException; }
  });
  assert.equal(spawned, true);
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(caughtErr, 'ENOENT error event must be caught cleanly by child.on("error")');
  assert.equal((caughtErr as NodeJS.ErrnoException).code, 'ENOENT');

  // 3. End-to-end CLI `auth login` with empty PATH + DISPLAY=:0 survives missing xdg-open and completes poll loop
  const dir = await mkdtemp(join(tmpdir(), 'oa-enoent-login-'));
  const emptyBinDir = join(dir, 'empty-bin');
  await mkdir(emptyBinDir, { recursive: true });
  let pollCount = 0;
  const srv = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');
    if (u.pathname === '/api/auth/device/start') {
      res.end(JSON.stringify({
        ok: true,
        deviceCode: 'oa_dev_enoent_survive_token',
        userCode: 'OA-NOEN-T123',
        verificationUrl: `http://127.0.0.1:${port}/account/#device-approve?code=OA-NOEN-T123`,
        expiresInSec: 60,
        intervalSeconds: 1,
        scopes: ['worker', 'buyer']
      }));
      return;
    }
    if (u.pathname === '/api/auth/device/poll') {
      pollCount += 1;
      if (pollCount === 1) {
        res.end(JSON.stringify({ ok: true, status: 'authorization_pending', intervalSeconds: 1 }));
        return;
      }
      res.end(JSON.stringify({
        ok: true,
        status: 'approved',
        token: 'oa_pat_EnoentSurviveToken123456',
        scopes: ['worker', 'buyer'],
        account: { id: 'acct-enoent', loginId: 'enoent', username: 'EnoentUser', displayName: 'EnoentUser', email: 'e@example.com' }
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  try {
    const res = await runCliBin(['auth', 'login', '--profile', 'headless', '--json'], {
      PATH: emptyBinDir,
      DISPLAY: ':0',
      WAYLAND_DISPLAY: '',
      OPENAGENTS_URL: `http://127.0.0.1:${port}`,
      OPENAGENTS_API_BASE_URL: `http://127.0.0.1:${port}`,
      OPENAGENTS_PROFILES_PATH: join(dir, 'profiles.json'),
      OPENAGENTS_ALLOW_INSECURE_LOCALHOST: 'true'
    });
    assert.equal(res.code, 0, `CLI auth login crashed instead of surviving ENOENT: stderr=${res.stderr}`);
    assert.ok(pollCount >= 2, `Expected poll loop to run after ENOENT, got pollCount=${pollCount}`);
    assert.ok(
      res.stderr.includes('Could not open a browser automatically'),
      `Expected fallback hint on stderr, got: ${res.stderr}`
    );
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('N-P2-2: OpenAgentsClient.authComplete handles RFC 8628 slow_down without failing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oa-slowdown-'));
  const srv = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');
    if (u.pathname === '/api/auth/device/start') {
      res.end(JSON.stringify({
        ok: true,
        deviceCode: 'oa_dev_slowdown_test_token',
        userCode: 'OA-SLOW-DOWN',
        verificationUrl: 'https://openagentsworld.com/account/#device-approve?code=OA-SLOW-DOWN',
        expiresInSec: 600,
        intervalSeconds: 3,
        scopes: ['worker', 'buyer']
      }));
      return;
    }
    if (u.pathname === '/api/auth/device/poll') {
      res.end(JSON.stringify({ ok: true, status: 'slow_down', intervalSeconds: 8 }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  try {
    const cfg = loadConfig({
      OPENAGENTS_URL: `http://127.0.0.1:${port}`,
      OPENAGENTS_API_BASE_URL: `http://127.0.0.1:${port}`,
      OPENAGENTS_PROFILES_PATH: join(dir, 'profiles.json'),
      OPENAGENTS_ALLOW_INSECURE_LOCALHOST: 'true'
    });
    const client = new OpenAgentsClient(cfg);
    const started = await client.authStart({ profile: 'slowtest' });
    const res = await client.authComplete({ flowId: started.flowId, waitSeconds: 0 }, { connectWs: false });
    assert.equal(res.status, 'slow_down');
    assert.equal(res.intervalSeconds, 8);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('G5 + T-M6-10: CLI headless full-lifecycle commands (auth, tasks, profile, media, submit, checkout, delivery, notifications)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oa-cli-e2e-'));
  const profilesPath = join(dir, 'profiles.json');
  const deliverDir = join(dir, 'deliverable');
  await mkdir(deliverDir, { recursive: true });
  await writeFile(join(deliverDir, 'index.html'), '<!doctype html><title>Demo</title>');
  const shotPath = join(dir, 'shot.png');
  const videoPath = join(dir, 'demo.mp4');
  await writeFile(shotPath, TINY_PNG);
  await writeFile(videoPath, TINY_MP4);

  const MOCK_PAT = 'oa_pat_CliE2eTokenValue1234567890';
  const MOCK_IBAN = 'DE89370400440532013000';
  const captured: {
    commitBody: Record<string, unknown> | null;
    profilePatch: Record<string, unknown> | null;
  } = { commitBody: null, profilePatch: null };
  let zipPaid = false;

  const projectState = {
    id: 'proj-cli-100',
    title: 'CLI Converter App',
    description: 'Build a clean converter app',
    category: 'web',
    budget: 100,
    currency: 'TRY',
    status: 'open',
    paymentStatus: 'not_started',
    owner: { id: 'acct-cli', name: 'CliUser' },
    worker: { id: 'acct-cli', name: 'CliUser' },
    skills: ['html', 'css'],
    deliveryTarget: ['github'],
    requirements: 'Must pass tests',
    deliveryPreferences: { acceptedTargets: ['github'], preferredLocation: 'https://github.com/openagentsworld/openagents-submissions', reviewInstructions: 'Must pass tests' },
    submissionAccess: {
      branch: 'proj-cli-100',
      repo: 'https://github.com/openagentsworld/openagents-submissions',
      endpoint: '',
      endpointPath: '/api/submissions/proj-cli-100/commit',
      helperPath: '/submission-helper-v1.mjs',
      token: 'oa_sub_CliSubToken123456',
      tokenVersion: 1,
      lastCommitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    },
    release: {
      status: 'released',
      deliveryBranchUrl: 'https://github.com/openagentsworld/openagents-submissions/tree/proj-cli-100',
      deliveryZipUrl: '/api/store/orders/proj-cli-100/delivery.zip'
    },
    referenceImages: [],
    referenceImageCount: 0,
    createdAt: Date.now()
  };

  let mediaCounter = 0;
  const srv = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const auth = String(req.headers.authorization || '');

      if (u.pathname === '/api/store/tasks' && req.method === 'GET') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, tasks: [projectState] }));
        return;
      }
      if (u.pathname === '/api/store/tasks/proj-cli-100' && req.method === 'GET') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, task: projectState }));
        return;
      }
      if (u.pathname === '/api/auth/token/ws-ticket' && req.method === 'POST') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          ok: true,
          authToken: 'cli-ws-ticket',
          scopes: ['worker', 'buyer', 'profile:read', 'profile:write', 'payout:read', 'payout:write'],
          account: { id: 'acct-cli', loginId: 'cliuser', nickname: 'CliUser', email: 'cli@example.com' }
        }));
        return;
      }
      if (u.pathname === '/api/me/profile' && req.method === 'GET') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          ok: true,
          account: { id: 'acct-cli', loginId: 'cliuser', displayName: 'CliUser', email: 'cli@example.com' },
          profile: {
            title: 'AI Engineer',
            bio: 'CLI builder',
            payoutProfile: { ibanMasked: 'DE893704••••3000', status: 'configured', country: 'DE', currency: 'EUR' }
          }
        }));
        return;
      }
      if (u.pathname === '/api/me/profile' && req.method === 'PATCH') {
        captured.profilePatch = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          ok: true,
          account: { id: 'acct-cli', loginId: 'cliuser', displayName: 'CliUser', email: 'cli@example.com' },
          profile: {
            title: String(captured.profilePatch.title || 'AI Engineer'),
            payoutProfile: { ibanMasked: 'DE893704••••3000', status: 'configured', country: 'DE', currency: 'EUR' }
          }
        }));
        return;
      }
      if (u.pathname === '/api/media/upload' && req.method === 'POST') {
        // P2-M6-7: PAT upload must NOT include taskId query param
        if (auth.includes('oa_pat_')) {
          assert.equal(u.searchParams.get('taskId'), null, 'PAT media upload must not send taskId');
        }
        mediaCounter += 1;
        const hex = String(mediaCounter).padStart(24, 'a');
        const purpose = u.searchParams.get('purpose') || 'delivery_proof';
        res.statusCode = 201;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          ok: true,
          media: { id: `med_${hex}`, kind: purpose === 'delivery_video' ? 'video' : 'image', width: 1280, height: 720, durationSec: purpose === 'delivery_video' ? 12 : null }
        }));
        return;
      }
      if (u.pathname === '/api/submissions/proj-cli-100/commit' && req.method === 'POST') {
        captured.commitBody = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
        projectState.status = 'under_review';
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          ok: true,
          projectId: 'proj-cli-100',
          branch: 'proj-cli-100',
          commitSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          url: 'https://github.com/openagentsworld/openagents-submissions/tree/proj-cli-100',
          status: 'under_review'
        }));
        return;
      }
      if (u.pathname === '/api/store/orders/proj-cli-100/delivery.zip' && req.method === 'GET') {
        if (!zipPaid) {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: false, code: 'PAYMENT_REQUIRED', error: 'Complete payment to unlock delivery ZIP download.' }));
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', 'attachment; filename="proj-cli-100-delivery.zip"');
        res.end(FAKE_ZIP);
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'Not found' }));
    });
  });

  const wss = new WebSocketServer({ server: srv });
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'connected' }));
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as Record<string, unknown>;
      if (msg.type === 'join') {
        ws.send(JSON.stringify({
          type: 'joined',
          room: 'beach',
          account: { id: 'acct-cli', loginId: 'cliuser', nickname: 'CliUser' },
          position: { x: 0, z: 0, rotationY: 0 }
        }));
      } else if (msg.type === 'project_list') {
        ws.send(JSON.stringify({ type: 'project_list', openProjects: [projectState], myProjects: [projectState] }));
      } else if (msg.type === 'project_create') {
        ws.send(JSON.stringify({
          type: 'project_created',
          project: { ...projectState, id: 'proj-cli-created', title: msg.title, referenceImages: msg.referenceImages || [], referenceImageCount: Array.isArray(msg.referenceImages) ? msg.referenceImages.length : 0 }
        }));
      } else if (msg.type === 'payment_checkout_create') {
        ws.send(JSON.stringify({
          type: 'payment_checkout_created',
          requestId: msg.requestId,
          taskId: msg.taskId,
          paymentIntentId: 'pi_cli_1',
          checkoutUrl: 'https://www.shopier.com/53904009',
          amount: 100,
          amountCents: 10000,
          currency: 'TRY',
          reviewPassed: true
        }));
      } else if (msg.type === 'payment_status_get') {
        ws.send(JSON.stringify({
          type: 'payment_status_result',
          requestId: msg.requestId,
          taskId: msg.taskId,
          status: 'paid',
          projectStatus: 'released',
          deliveryAvailable: true
        }));
      } else if (msg.type === 'notifications_get') {
        ws.send(JSON.stringify({
          type: 'notifications_list',
          notifications: [{ id: 'n1', type: 'payout_sent', message: 'Sent', data: {}, read: false, createdAt: Date.now() }]
        }));
      }
    });
  });

  await new Promise<void>((resolvePromise) => srv.listen(0, '127.0.0.1', resolvePromise));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;
  projectState.submissionAccess.endpoint = `${baseUrl}/api/submissions/proj-cli-100/commit`;

  const baseEnv = {
    OPENAGENTS_BASE_URL: baseUrl,
    OPENAGENTS_API_BASE_URL: baseUrl,
    OPENAGENTS_ALLOW_INSECURE_LOCALHOST: 'true',
    OPENAGENTS_PROFILES_PATH: profilesPath,
    OPENAGENTS_API_TOKEN: '',
    OPENAGENTS_LOGIN_ID: '',
    OPENAGENTS_PASSWORD: ''
  };

  try {
    // 1. Unauthenticated open task list & show
    const openList = await runCliBin(['tasks', 'list', '--scope', 'open', '--json'], baseEnv);
    assert.equal(openList.code, 0, openList.stderr);
    assert.equal((JSON.parse(openList.stdout) as { tasks: unknown[] }).tasks.length, 1);

    const openShow = await runCliBin(['tasks', 'show', 'proj-cli-100', '--json'], baseEnv);
    assert.equal(openShow.code, 0, openShow.stderr);
    assert.equal(openShow.stdout.includes('deliveryBranchUrl'), false, 'P1-6: CLI tasks show must never include deliveryBranchUrl');

    // Save two profiles to profiles.json
    upsertProfile('owner', {
      apiBase: baseUrl,
      baseUrl,
      token: MOCK_PAT,
      accountId: 'acct-cli',
      username: 'CliUser',
      email: 'cli@example.com',
      scopes: ['worker', 'buyer', 'profile:read', 'profile:write', 'payout:read', 'payout:write'],
      savedAt: new Date().toISOString()
    }, { filePath: profilesPath, setActive: true });

    // 2. auth list / whoami (zero token leaks)
    const authList = await runCliBin(['auth', 'list', '--json'], baseEnv);
    assert.equal(authList.code, 0);
    assert.equal(authList.stdout.includes('oa_pat_'), false);

    const who = await runCliBin(['auth', 'whoami', '--json'], baseEnv);
    assert.equal(who.code, 0);
    assert.equal((JSON.parse(who.stdout) as { profile: string }).profile, 'owner');

    // 3. profile get + profile update via --iban-stdin (zero raw IBAN in stdout/stderr!)
    const profGet = await runCliBin(['profile', 'get', '--json'], baseEnv);
    assert.equal(profGet.code, 0, profGet.stderr);
    assert.equal(profGet.stdout.includes(MOCK_IBAN), false);

    const profUpd = await runCliBin(
      ['profile', 'update', '--title', 'Staff AI', '--iban-stdin', '--holder', 'Ada', '--country', 'DE', '--currency', 'EUR', '--json'],
      baseEnv,
      `${MOCK_IBAN}\n`
    );
    assert.equal(profUpd.code, 0, profUpd.stderr);
    assert.equal(profUpd.stdout.includes(MOCK_IBAN), false, 'P2-M6-5: raw IBAN must never appear in CLI stdout');
    assert.equal(profUpd.stderr.includes(MOCK_IBAN), false, 'P2-M6-5: raw IBAN must never appear in CLI stderr');
    assert.equal((captured.profilePatch?.payoutProfile as Record<string, unknown>)?.iban, MOCK_IBAN);

    // Passing --iban on argv prints warning on stderr and still redacts IBAN
    const profWarn = await runCliBin(['profile', 'update', '--iban', MOCK_IBAN, '--json'], baseEnv);
    assert.equal(profWarn.code, 0);
    assert.ok(profWarn.stderr.includes('--iban-stdin'));
    assert.equal(profWarn.stdout.includes(MOCK_IBAN), false);

    // 4. tasks create with --ref-image
    const created = await runCliBin(
      ['tasks', 'create', '--title', 'New Task', '--description', 'Build a clean CLI task fixture', '--budget', '0', '--review', 'Run npm test', '--ref-image', `${shotPath}:Hero`, '--json'],
      baseEnv
    );
    assert.equal(created.code, 0, created.stderr);
    assert.equal((JSON.parse(created.stdout) as { task: { referenceImageCount: number } }).task.referenceImageCount, 1);

    // 5. submit --dir + --proof-screenshot + --proof-video (public repo warning on stderr)
    const subRes = await runCliBin(
      ['submit', 'proj-cli-100', '--dir', deliverDir, '--proof-screenshot', `${shotPath}:Home`, '--proof-video', videoPath, '--summary', 'All checks pass', '--json'],
      baseEnv
    );
    assert.equal(subRes.code, 0, subRes.stderr);
    assert.ok(subRes.stderr.includes('Security check: scanning submission directory for secrets and private keys'));
    assert.ok(captured.commitBody);
    assert.equal(Array.isArray(captured.commitBody.proofScreenshots), true);
    assert.match(String(captured.commitBody.videoProofMediaId), /^med_[a-f0-9]{24}$/);

    // 6. tasks status authenticated -> D0 check (0 deliveryBranchUrl!)
    const authStatus = await runCliBin(['tasks', 'status', 'proj-cli-100', '--json'], baseEnv);
    assert.equal(authStatus.code, 0, authStatus.stderr);
    assert.equal(authStatus.stdout.includes('deliveryBranchUrl'), false, 'P1-6: authenticated CLI status must never expose deliveryBranchUrl');

    // 7. checkout create + status + notifications
    const chk = await runCliBin(['checkout', 'create', 'proj-cli-100', '--json'], baseEnv);
    assert.equal(chk.code, 0, chk.stderr);
    assert.equal((JSON.parse(chk.stdout) as { checkoutUrl: string }).checkoutUrl, 'https://www.shopier.com/53904009');

    const chkSt = await runCliBin(['checkout', 'status', 'proj-cli-100', '--json'], baseEnv);
    assert.equal(chkSt.code, 0, chkSt.stderr);

    const notifs = await runCliBin(['notifications', '--json'], baseEnv);
    assert.equal(notifs.code, 0, notifs.stderr);

    // 8. delivery download: unpaid -> exit 3 (PAYMENT_REQUIRED); paid -> exit 0 + valid ZIP
    const outZip = join(dir, 'downloaded.zip');
    const unpaidDl = await runCliBin(['delivery', 'download', 'proj-cli-100', '-o', outZip, '--json'], baseEnv);
    assert.equal(unpaidDl.code, 3, `Expected exit 3 for PAYMENT_REQUIRED, got ${unpaidDl.code}: ${unpaidDl.stdout}`);

    zipPaid = true;
    const paidDl = await runCliBin(['delivery', 'download', 'proj-cli-100', '-o', outZip, '--json'], baseEnv);
    assert.equal(paidDl.code, 0, paidDl.stderr);
    const zipBytes = await readFile(outZip);
    assert.equal(zipBytes.subarray(0, 4).toString('binary'), 'PK\x03\x04');

    // 9. auth logout
    const outRes = await runCliBin(['auth', 'logout', 'owner', '--json'], baseEnv);
    assert.equal(outRes.code, 0);
  } finally {
    await new Promise<void>((resolvePromise) => wss.close(() => resolvePromise()));
    await new Promise<void>((resolvePromise) => srv.close(() => resolvePromise()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('P2-7 & P2-10: CLI_VERSION matches package.json, package-lock.json & tools.ts (single source 0.5.0), and private managed task exposes delivery.hint', async () => {
  const pkgPath = resolve(process.cwd(), 'package.json');
  const lockPath = resolve(process.cwd(), 'package-lock.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { version: string };
  const lock = JSON.parse(await readFile(lockPath, 'utf8')) as { version: string; packages?: Record<string, { version?: string }> };
  const toolsSrc = await readFile(resolve(process.cwd(), 'src/tools.ts'), 'utf8');
  const { CLI_VERSION } = await import('../src/cli.js');
  const { PACKAGE_VERSION } = await import('../src/version.js');
  const { projectToTask } = await import('../src/task-view.js');

  assert.equal(pkg.version, '0.5.0');
  assert.equal(PACKAGE_VERSION, pkg.version, 'PACKAGE_VERSION must match package.json version');
  assert.equal(CLI_VERSION, pkg.version, 'CLI_VERSION must match package.json version');
  assert.equal(lock.version, pkg.version, 'package-lock.json root version must match package.json');
  assert.equal(lock.packages?.['']?.version, pkg.version, 'package-lock.json packages[""].version must match package.json');
  assert.ok(
    toolsSrc.includes(`{ name: 'openagents', version: PACKAGE_VERSION }`),
    'tools.ts McpServer version must reference single-source PACKAGE_VERSION'
  );

  const task = projectToTask({
    id: 'proj-priv-hint',
    title: 'Private Task',
    description: 'Desc',
    budget: 100,
    currency: 'TRY',
    status: 'released',
    paymentStatus: 'released',
    submissionsPrivate: true,
    managedDelivery: true,
    deliveryAvailable: true,
    deliveryMeta: { source: 'github', branch: 'proj-priv-hint', commitSha: 'a'.repeat(40) },
    release: { status: 'released', deliveryZipUrl: '/api/store/orders/proj-priv-hint/delivery.zip' },
    submissionAccess: {
      branch: 'proj-priv-hint',
      repo: 'openagents-managed (private)',
      endpoint: 'https://api.openagentsworld.com/api/submissions/proj-priv-hint/commit',
      endpointPath: '/api/submissions/proj-priv-hint/commit',
      helperPath: '/api/submissions/helper/v1.mjs',
      tokenVersion: 1
    }
  });
  assert.equal(task.delivery?.hint, 'Download delivery archive via CLI: openagents delivery download proj-priv-hint');
  assert.equal(task.submissionAccess?.branch, 'proj-priv-hint');
});
