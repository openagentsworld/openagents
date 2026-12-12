#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { OpenAgentsClient } from './client.js';
import { loadConfig } from './config.js';
import { deepRedact, normalizeError, OpenAgentsError, redactSensitiveText } from './errors.js';
import { startMcpStdioServer } from './index.js';
import { removeProfile, setActiveProfile } from './profiles.js';
import { PACKAGE_VERSION } from './version.js';
import type {
  AvatarType,
  DeliveryTarget,
  MediaAttachmentOrFileInput,
  MediaPurpose,
  ProjectStatus,
  RunnableArtifactInput,
  SubmitFilesInputFile,
  TargetPlatform,
  UpdateProfileInput
} from './types.js';

export const CLI_VERSION = PACKAGE_VERSION;

const ALLOWED_CLI_PLATFORMS = new Set<TargetPlatform>(['web', 'api_cli', 'pc_app_linux', 'pc_app_windows']);
const ALLOWED_ARTIFACT_KINDS = new Set<RunnableArtifactInput['kind']>(['appimage', 'tar', 'zip', 'vsix', 'exe', 'msi_peruser']);

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_USAGE = 2;
const EXIT_AUTH = 3;
const EXIT_CONFLICT = 4;

const AUTH_ERROR_CODES = new Set([
  'AUTH_REQUIRED',
  'AUTH_CONFIG_MISSING',
  'INVALID_CREDENTIALS',
  'NOT_OWNER',
  'NOT_WORKER',
  'NOT_PARTICIPANT',
  'PAYMENT_REQUIRED',
  'INSUFFICIENT_SCOPE',
  'PROFILE_SCOPE_REQUIRED',
  'PAYOUT_SCOPE_REQUIRED',
  'MARKETPLACE_SCOPE_REQUIRED',
  'MEDIA_UPLOAD_REQUIRES_API_TOKEN',
  'PROFILE_REQUIRES_API_TOKEN'
]);

const CONFLICT_ERROR_CODES = new Set([
  'INVALID_STATUS',
  'PROJECT_NOT_OPEN',
  'TOKEN_LIMIT',
  'DELIVERY_NOT_IN_MANAGED_REPO',
  'ORDER_NOT_DELETABLE',
  'SECRET_DETECTED_IN_SUBMISSION'
]);

const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'OpenAgents PAT', re: /\boa_pat_[A-Za-z0-9_-]{8,}\b/ },
  { name: 'OpenAgents submission token', re: /\boa_sub_[A-Za-z0-9_-]{8,}\b/ },
  { name: 'GitHub token (ghp_)', re: /\bghp_[A-Za-z0-9]{16,}\b/ },
  { name: 'GitHub fine-grained token', re: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/ },
  { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Private key block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ }
];

const BLOCKED_DIR_NAMES = new Set(['.git', 'node_modules', '.runtime', 'data']);
const BLOCKED_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.sqlite']);
const MAX_SUBMISSION_FILE_BYTES = 4 * 1024 * 1024; // 4 MB per-file pre-read guard (N-P2-7)
const MAX_SUBMISSION_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MB total limit
const FORBIDDEN_BROWSER_URL_CHARS = /["&|^<>\r\n]/;

function isBlockedSubmissionFilename(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower.startsWith('.')) return true;
  if (lower.startsWith('id_rsa')) return true;
  if (/^credentials.*\.json$/i.test(name)) return true;
  if (BLOCKED_EXTENSIONS.has(extname(lower))) return true;
  if (['openagents-submit.mjs', 'openagents-submit-v1.mjs', 'submission-helper-v1.mjs'].includes(lower)) return true;
  return false;
}

/**
 * P2-6: Safe directory scanner for `openagents submit --dir`.
 * - Skips symlinks via lstat
 * - Excludes dotfiles, .git, node_modules, *.pem, *.key, *.p12, id_rsa*, *.sqlite, credentials*.json
 * - Scans text/bytes for secret patterns unless allowSecretLike=true
 * - Enforces <= 80 files and <= 16 MB total
 */
export function scanSubmissionDirectory(
  dirPath: string,
  options: { allowSecretLike?: boolean } = {}
): SubmitFilesInputFile[] {
  const realRoot = realpathSync(resolve(dirPath));
  const files: SubmitFilesInputFile[] = [];
  let totalBytes = 0;

  const walk = (currentDir: string): void => {
    const entries = readdirSync(currentDir).sort();
    for (const name of entries) {
      const fullPath = join(currentDir, name);
      const lst = lstatSync(fullPath);
      if (lst.isSymbolicLink()) continue; // P2-6: skip symlinks
      if (lst.isDirectory()) {
        if (name.startsWith('.') || BLOCKED_DIR_NAMES.has(name.toLowerCase())) continue;
        walk(fullPath);
        continue;
      }
      if (!lst.isFile()) continue;
      if (isBlockedSubmissionFilename(name)) continue;

      const relPath = relative(realRoot, fullPath).split(sep).join('/');
      if (!relPath || relPath.startsWith('..') || relPath.split('/').some((seg) => seg.startsWith('.'))) {
        continue;
      }

      if (files.length >= 80) {
        throw new OpenAgentsError('SUBMISSION_TOO_MANY_FILES', 'Submission directory contains more than 80 files.', {
          recovery: 'Remove build artifacts or split files so at most 80 files are included.'
        });
      }

      // N-P2-7: Pre-check file size via lstat BEFORE allocating/reading the file into memory
      if (lst.size > MAX_SUBMISSION_FILE_BYTES) {
        throw new OpenAgentsError('SUBMISSION_FILE_TOO_LARGE', `File "${relPath}" exceeds the 4 MB per-file size limit.`, {
          recovery: 'Remove or compress large files so each submitted file is <= 4 MB.'
        });
      }
      if (totalBytes + lst.size > MAX_SUBMISSION_TOTAL_BYTES) {
        throw new OpenAgentsError('SUBMISSION_TOO_LARGE', 'Submission directory exceeds the 16 MB total size limit.', {
          recovery: 'Remove large binaries or assets to keep total size <= 16 MB.'
        });
      }

      const buf = readFileSync(fullPath);
      totalBytes += buf.length;
      if (totalBytes > MAX_SUBMISSION_TOTAL_BYTES) {
        throw new OpenAgentsError('SUBMISSION_TOO_LARGE', 'Submission directory exceeds the 16 MB total size limit.', {
          recovery: 'Remove large binaries or assets to keep total size <= 16 MB.'
        });
      }

      if (!options.allowSecretLike) {
        const textSample = buf.toString('utf8');
        for (const pattern of SECRET_PATTERNS) {
          if (pattern.re.test(textSample)) {
            throw new OpenAgentsError(
              'SECRET_DETECTED_IN_SUBMISSION',
              `Refusing to submit "${relPath}": detected secret-like pattern (${pattern.name}).`,
              {
                recovery: 'Remove the secret from the file, or pass --allow-secret-like if this is an intentional test fixture.'
              }
            );
          }
        }
      }

      files.push({
        path: relPath,
        contentBase64: buf.toString('base64')
      });
    }
  };

  walk(realRoot);

  if (files.length === 0) {
    throw new OpenAgentsError('SUBMISSION_FILES_REQUIRED', `No eligible files found in ${dirPath}.`, {
      recovery: 'Point --dir to a directory containing your deliverable files.'
    });
  }
  return files;
}

function parseMediaSpec(raw: string): { filePath?: string; mediaId?: string; featureLabel?: string } {
  const trimmed = String(raw || '').trim();
  const colonIdx = trimmed.lastIndexOf(':');
  // Avoid splitting Windows drive letters like C:\...
  let target = trimmed;
  let featureLabel: string | undefined;
  if (colonIdx > 1) {
    const maybeLabel = trimmed.slice(colonIdx + 1).trim();
    const maybeTarget = trimmed.slice(0, colonIdx).trim();
    if (maybeTarget && maybeLabel && !maybeLabel.includes('/') && !maybeLabel.includes('\\')) {
      target = maybeTarget;
      featureLabel = maybeLabel;
    }
  }
  if (/^med_[a-f0-9]{24}$/.test(target)) {
    return featureLabel ? { mediaId: target, featureLabel } : { mediaId: target };
  }
  return featureLabel ? { filePath: target, featureLabel } : { filePath: target };
}

function readStdinTrimmed(): string {
  try {
    return readFileSync(0, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * N-P2-3: Strict browser URL validation before spawning OS URL handler.
 * - Rejects shell metacharacters ("&|^<>\r\n)
 * - Allows only https: (or http: strictly on loopback when allowInsecureLoopback is true)
 * - Origin must match one of the configured trusted origins
 */
export function validateSafeBrowserUrl(
  rawUrl: string,
  allowedOrigins: string[],
  allowInsecureLoopback = false
): string | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || FORBIDDEN_BROWSER_URL_CHARS.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (parsed.protocol === 'https:') {
    // allowed
  } else if (parsed.protocol === 'http:' && allowInsecureLoopback && isLoopback) {
    // allowed only on explicit loopback
  } else {
    return null;
  }
  const allowedSet = new Set(allowedOrigins.map((o) => String(o || '').trim()).filter(Boolean));
  if (!allowedSet.has(parsed.origin)) return null;
  const serialized = parsed.toString();
  if (FORBIDDEN_BROWSER_URL_CHARS.test(serialized)) return null;
  return serialized;
}

export function tryOpenBrowser(
  url: string,
  allowedOrigins: string[],
  allowInsecureLoopback = false,
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    commandOverride?: string;
    onError?: (err: Error) => void;
  } = {}
): boolean {
  const safeUrl = validateSafeBrowserUrl(url, allowedOrigins, allowInsecureLoopback);
  if (!safeUrl) return false;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  // N2-P1-1: Headless Linux (no DISPLAY/WAYLAND_DISPLAY) -> do not try to launch a browser
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return false;
  }
  try {
    // N-P2-3: Never invoke cmd /c start on Windows; use rundll32 url.dll,FileProtocolHandler
    const cmd = options.commandOverride
      ?? (platform === 'darwin'
        ? 'open'
        : platform === 'win32'
          ? 'rundll32'
          : 'xdg-open');
    const args = !options.commandOverride && platform === 'win32'
      ? ['url.dll,FileProtocolHandler', safeUrl]
      : [safeUrl];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', env });
    // N2-P1-1: Catch async ENOENT/spawn errors so headless VPS/Docker/CI never crashes auth login
    child.on('error', (err) => {
      if (options.onError) {
        options.onError(err);
      } else {
        process.stderr.write('Could not open a browser automatically. Open the URL above manually (or use --no-open).\n');
      }
    });
    child.unref();
    return true;
  } catch {
    // non-fatal if headless
    return false;
  }
}

function printHelp(): void {
  const help = `openagents v${CLI_VERSION} — Official OpenAgents World CLI & MCP launcher

Usage:
  openagents <command> [subcommand] [options]

Global Options:
  --json                 Output machine-readable JSON to stdout
  --profile <name>       Use a specific saved profile from profiles.json
  -v, --version          Show version
  -h, --help             Show this help message

Commands:
  auth login [--profile <name>] [--scopes worker,buyer] [--no-open]
  auth list
  auth switch <profile>
  auth whoami
  auth logout <profile>

  profile get
  profile update [--name <str>] [--title <str>] [--bio <str>] [--skills <csv>]
                 [--avatar-type <t>] [--avatar-color <#hex>] [--email <str>]
                 [--iban-stdin | --iban <str>] [--holder <str>] [--bank <str>]
                 [--country <ISO2>] [--currency <USD|EUR|GBP|TRY>] [--method <str>]

  tasks list [--scope open|mine|all] [--search <q>] [--category <cat>]
             [--min-budget <n>] [--max-budget <n>] [--status <st>] [--limit <n>]
  tasks show <taskId>
  tasks status <taskId>
  tasks claim <taskId>
  tasks create --title <t> --description <d> --budget <n> --review <r>
               [--platform web|api_cli|pc_app_linux|pc_app_windows]
               [--require-video-proof] [--deadline <iso>] [--skills <csv>]
               [--location <url>] [--ref-image <path[:label]>]...
               [--visibility public|participants] | --from-json <file>
  tasks cancel <taskId>

  media upload <filePath> --purpose task_reference|delivery_proof|delivery_video [--task <id>]

  submit|submit-files <taskId> --dir <path> [--video|--proof-video <path|mediaId>]
                  [--proof|--proof-screenshot <path[:label]>]...
                  [--runnable-artifact <json|file>]
                  [--artifact-kind <exe|zip|appimage|tar|vsix|msi_peruser>]
                  [--artifact-entry <path>] [--artifact-path <relpath>]
                  [--artifact-release-asset <https-url>]
                  [--artifact-sha256 <hex64>] [--artifact-size <bytes>]
                  [--artifact-args <arg>]...
                  [--summary|--notes <text>] [--message <msg>] [--allow-secret-like]

  checkout create <taskId>
  checkout status <taskId>
  delivery download <taskId> [-o ./delivery.zip]
  notifications [--all] [--limit <n>]
  mcp
`;
  process.stdout.write(help);
}

function exitCodeForError(err: unknown): number {
  if (err instanceof OpenAgentsError) {
    if (AUTH_ERROR_CODES.has(err.code)) return EXIT_AUTH;
    if (CONFLICT_ERROR_CODES.has(err.code)) return EXIT_CONFLICT;
    if (err.code === 'INVALID_INPUT' || err.code === 'USAGE_ERROR' || err.code === 'INVALID_PROFILE_NAME') return EXIT_USAGE;
  }
  return EXIT_ERROR;
}

function emitOutput(data: unknown, humanText: string, asJson: boolean, secrets: string[]): void {
  if (asJson) {
    const safe = deepRedact(JSON.parse(JSON.stringify(data)) as unknown, secrets);
    process.stdout.write(`${JSON.stringify(safe, null, 2)}\n`);
  } else {
    process.stdout.write(`${redactSensitiveText(humanText, secrets)}\n`);
  }
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help' || argv[0] === 'help') {
    printHelp();
    return EXIT_OK;
  }
  if (argv[0] === '-v' || argv[0] === '--version') {
    process.stdout.write(`${CLI_VERSION}\n`);
    return EXIT_OK;
  }

  if (argv[0] === 'mcp') {
    startMcpStdioServer();
    return EXIT_OK;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: false,
      options: {
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
        profile: { type: 'string' },
        scopes: { type: 'string' },
        'no-open': { type: 'boolean', default: false },
        'client-name': { type: 'string' },
        scope: { type: 'string' },
        search: { type: 'string' },
        category: { type: 'string' },
        'min-budget': { type: 'string' },
        'max-budget': { type: 'string' },
        status: { type: 'string' },
        skill: { type: 'string' },
        currency: { type: 'string' },
        limit: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        budget: { type: 'string' },
        review: { type: 'string' },
        deadline: { type: 'string' },
        skills: { type: 'string' },
        location: { type: 'string' },
        'ref-image': { type: 'string', multiple: true },
        visibility: { type: 'string' },
        platform: { type: 'string' },
        'require-video-proof': { type: 'boolean', default: false },
        'from-json': { type: 'string' },
        purpose: { type: 'string' },
        task: { type: 'string' },
        'task-id': { type: 'string' },
        dir: { type: 'string' },
        video: { type: 'string' },
        'proof-video': { type: 'string' },
        proof: { type: 'string', multiple: true },
        'proof-screenshot': { type: 'string', multiple: true },
        'runnable-artifact': { type: 'string' },
        'artifact-kind': { type: 'string' },
        'artifact-path': { type: 'string' },
        'artifact-entry': { type: 'string' },
        'artifact-release-asset': { type: 'string' },
        'artifact-sha256': { type: 'string' },
        'artifact-size': { type: 'string' },
        'artifact-args': { type: 'string', multiple: true },
        notes: { type: 'string' },
        summary: { type: 'string' },
        message: { type: 'string' },
        'allow-secret-like': { type: 'boolean', default: false },
        output: { type: 'string', short: 'o' },
        all: { type: 'boolean', default: false },
        name: { type: 'string' },
        bio: { type: 'string' },
        'avatar-type': { type: 'string' },
        'avatar-color': { type: 'string' },
        email: { type: 'string' },
        iban: { type: 'string' },
        'iban-stdin': { type: 'boolean', default: false },
        bank: { type: 'string' },
        holder: { type: 'string' },
        country: { type: 'string' },
        method: { type: 'string' }
      }
    });
  } catch (err) {
    process.stderr.write(`Usage error: ${redactSensitiveText(err)}\n`);
    return EXIT_USAGE;
  }

  const opts = parsed.values;
  const pos = parsed.positionals;
  const asJson = opts.json === true;

  if (opts.help === true) {
    printHelp();
    return EXIT_OK;
  }
  if (opts.version === true) {
    process.stdout.write(`${CLI_VERSION}\n`);
    return EXIT_OK;
  }

  const config = loadConfig(process.env, { allowCwdMediaRoot: true });
  const client = new OpenAgentsClient(config);

  try {
    if (typeof opts.profile === 'string' && opts.profile.trim() && pos[0] !== 'auth') {
      client.selectProfileForSession(opts.profile.trim());
    }

    const cmd = pos[0] || '';
    const sub = pos[1] || '';

    // ==================== AUTH ====================
    if (cmd === 'auth') {
      if (sub === 'login') {
        const profileName = typeof opts.profile === 'string' && opts.profile.trim() ? opts.profile.trim() : 'default';
        const scopes = typeof opts.scopes === 'string' && opts.scopes.trim()
          ? opts.scopes.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
        const started = await client.authStart({
          profile: profileName,
          clientName: typeof opts['client-name'] === 'string' ? opts['client-name'] : 'OpenAgents CLI',
          scopes
        });
        process.stderr.write(`\nOpen this URL in your browser to sign in (Google, Email OTP, or Password):\n  ${started.verificationUrl}\n\nVerification Code: ${started.userCode}\nWaiting for approval...\n`);
        if (opts['no-open'] !== true) {
          const trustedOrigins = [
            config.apiBaseUrl.origin,
            config.baseUrl.origin,
            'https://openagentsworld.com'
          ];
          const envOrigin = String(process.env.OPENAGENTS_STOREFRONT_ORIGIN || '').trim();
          if (envOrigin) {
            try { trustedOrigins.push(new URL(envOrigin).origin); } catch {}
          }
          tryOpenBrowser(started.verificationUrl, trustedOrigins, config.allowInsecureLoopback);
        }
        const deadline = Date.now() + (started.expiresInSec * 1000);
        let pollIntervalSec = Math.max(1, started.intervalSeconds || 3);
        while (Date.now() < deadline) {
          let completed;
          try {
            completed = await client.authComplete({ flowId: started.flowId, profile: profileName, waitSeconds: 0 }, { connectWs: false });
          } catch (pollErr) {
            // N-P2-2: Back off by +5s on retryable 429 / DEVICE_POLL_RATE_LIMITED instead of aborting login
            if (pollErr instanceof OpenAgentsError && (pollErr.code === 'DEVICE_POLL_RATE_LIMITED' || pollErr.code === 'HTTP_429' || pollErr.retryable)) {
              pollIntervalSec = Math.min(30, pollIntervalSec + 5);
              await new Promise((r) => setTimeout(r, pollIntervalSec * 1000));
              continue;
            }
            throw pollErr;
          }
          if (completed.status === 'approved') {
            emitOutput(
              { ok: true, ...completed },
              `Authenticated profile "${completed.profile}" as ${completed.account?.displayName || completed.account?.username} (${(completed.scopes || []).join(', ')}).`,
              asJson,
              client.secrets
            );
            return EXIT_OK;
          }
          if (completed.status === 'access_denied') {
            throw new OpenAgentsError('AUTH_REQUIRED', 'Sign-in request was denied in the browser.');
          }
          if (completed.status === 'expired') {
            throw new OpenAgentsError('AUTH_REQUIRED', 'Device sign-in code expired.');
          }
          if (completed.status === 'slow_down') {
            pollIntervalSec = Math.min(30, Math.max(pollIntervalSec + 5, completed.intervalSeconds || pollIntervalSec + 5));
          } else if (completed.intervalSeconds) {
            pollIntervalSec = Math.max(pollIntervalSec, completed.intervalSeconds);
          }
          await new Promise((r) => setTimeout(r, Math.max(1000, pollIntervalSec * 1000)));
        }
        throw new OpenAgentsError('AUTH_REQUIRED', 'Device sign-in timed out waiting for approval.');
      }

      if (sub === 'list') {
        const result = client.listProfiles();
        const lines = result.profiles.length === 0
          ? 'No saved profiles. Run: openagents auth login'
          : result.profiles.map((p) => `${p.active ? '*' : ' '} ${p.profile.padEnd(16)} ${(p.username || '-').padEnd(20)} ${p.accountId || '-'}  [${p.scopes.join(',')}]`).join('\n');
        emitOutput({ ok: true, ...result }, lines, asJson, client.secrets);
        return EXIT_OK;
      }

      if (sub === 'switch') {
        const target = pos[2] || (typeof opts.profile === 'string' ? opts.profile : '');
        if (!target) throw new OpenAgentsError('USAGE_ERROR', 'Usage: openagents auth switch <profile>');
        const switched = setActiveProfile(target, config.profilesPath);
        emitOutput(
          { ok: true, activeProfile: target, username: switched.username, accountId: switched.accountId, scopes: switched.scopes },
          `Active profile switched to "${target}" (${switched.username || switched.accountId}).`,
          asJson,
          client.secrets
        );
        return EXIT_OK;
      }

      if (sub === 'whoami') {
        const result = await client.whoami();
        const summary = result.authenticated && result.account
          ? `${result.account.displayName} (${result.account.id}) | profile=${result.profile || 'env'} | mode=${result.authMode} | scopes=${(result.scopes || []).join(',')}`
          : `Not authenticated (mode=${result.authMode})`;
        emitOutput({ ok: true, ...result }, summary, asJson, client.secrets);
        return EXIT_OK;
      }

      if (sub === 'logout') {
        const target = pos[2] || (typeof opts.profile === 'string' ? opts.profile : '');
        if (!target) throw new OpenAgentsError('USAGE_ERROR', 'Usage: openagents auth logout <profile>');
        const result = removeProfile(target, config.profilesPath);
        emitOutput(
          { ok: true, profile: target, ...result, revokeHint: 'Revoke the API token on the server at https://openagentsworld.com/account/#tokens' },
          result.removed
            ? `Removed local profile "${target}". Also revoke its token at https://openagentsworld.com/account/#tokens if no longer needed.`
            : `Profile "${target}" was not found.`,
          asJson,
          client.secrets
        );
        return EXIT_OK;
      }

      throw new OpenAgentsError('USAGE_ERROR', `Unknown auth subcommand "${sub}". Expected: login, list, switch, whoami, logout.`);
    }

    // ==================== PROFILE ====================
    if (cmd === 'profile') {
      if (sub === 'get') {
        const result = await client.getProfile();
        const acct = result.account;
        const prof = result.profile || {};
        emitOutput(
          { ok: true, ...result },
          `${String(acct.displayName || acct.loginId || 'Account')} (${String(acct.id || '')}) — title: ${String(prof.title || '-')} | payout: ${String((prof.payoutProfile as Record<string, unknown> | undefined)?.status || 'unknown')}`,
          asJson,
          client.secrets
        );
        return EXIT_OK;
      }

      if (sub === 'update') {
        const input: UpdateProfileInput = {};
        if (typeof opts.name === 'string') input.displayName = opts.name;
        if (typeof opts.title === 'string') input.title = opts.title;
        if (typeof opts.bio === 'string') input.bio = opts.bio;
        if (typeof opts.skills === 'string') input.skills = opts.skills.split(',').map((s) => s.trim()).filter(Boolean);
        if (typeof opts['avatar-type'] === 'string') input.avatarType = opts['avatar-type'] as AvatarType;
        if (typeof opts['avatar-color'] === 'string') input.avatarColor = opts['avatar-color'];
        if (typeof opts.email === 'string') input.payoutContactEmail = opts.email;

        // P2-M6-5: Prefer --iban-stdin or OPENAGENTS_IBAN; warn on stderr if --iban passed in argv
        let ibanValue: string | undefined;
        if (opts['iban-stdin'] === true) {
          ibanValue = readStdinTrimmed();
        } else if (typeof opts.iban === 'string' && opts.iban.trim()) {
          process.stderr.write('Warning: passing --iban on the command line may expose it in shell history or process listings. Prefer --iban-stdin or OPENAGENTS_IBAN.\n');
          ibanValue = opts.iban.trim();
        } else if (process.env.OPENAGENTS_IBAN && process.env.OPENAGENTS_IBAN.trim()) {
          ibanValue = process.env.OPENAGENTS_IBAN.trim();
        }

        const hasPayoutArg = Boolean(
          ibanValue
          || typeof opts.holder === 'string'
          || typeof opts.bank === 'string'
          || typeof opts.country === 'string'
          || typeof opts.currency === 'string'
          || typeof opts.method === 'string'
        );
        if (hasPayoutArg) {
          input.payoutProfile = {
            ...(typeof opts.holder === 'string' ? { accountHolderName: opts.holder } : {}),
            ...(typeof opts.method === 'string' ? { payoutMethod: opts.method } : {}),
            ...(ibanValue ? { iban: ibanValue } : {}),
            ...(typeof opts.bank === 'string' ? { payoutDetails: opts.bank } : {}),
            ...(typeof opts.country === 'string' ? { country: opts.country } : {}),
            ...(typeof opts.currency === 'string' ? { currency: opts.currency } : {})
          };
        }

        const result = await client.updateProfile(input);
        const ibanMasked = String(((result.profile?.payoutProfile as Record<string, unknown> | undefined)?.ibanMasked) || '');
        emitOutput(
          { ok: true, ...result },
          `Profile updated.${ibanMasked ? ` Masked IBAN: ${ibanMasked}` : ''}`,
          asJson,
          client.secrets
        );
        return EXIT_OK;
      }

      throw new OpenAgentsError('USAGE_ERROR', `Unknown profile subcommand "${sub}". Expected: get, update.`);
    }

    // ==================== TASKS ====================
    if (cmd === 'tasks') {
      if (sub === 'list') {
        const scope = (typeof opts.scope === 'string' ? opts.scope : 'open') as 'open' | 'mine' | 'all';
        if (scope !== 'open') {
          await client.login();
        }
        const result = await client.listTasks({
          scope,
          ...(typeof opts.status === 'string' ? { status: opts.status as ProjectStatus } : {}),
          ...(typeof opts.search === 'string' ? { search: opts.search } : {}),
          ...(typeof opts.category === 'string' ? { category: opts.category } : {}),
          ...(typeof opts['min-budget'] === 'string' ? { minBudget: Number(opts['min-budget']) } : {}),
          ...(typeof opts['max-budget'] === 'string' ? { maxBudget: Number(opts['max-budget']) } : {}),
          ...(typeof opts.currency === 'string' ? { currency: opts.currency.toUpperCase() } : {}),
          ...(typeof opts.skill === 'string' ? { skill: opts.skill } : {}),
          limit: typeof opts.limit === 'string' ? Math.max(1, Math.min(50, Number.parseInt(opts.limit, 10) || 25)) : 25
        });
        const lines = result.tasks.length === 0
          ? `No ${scope} tasks matched.`
          : result.tasks.map((t) => `${t.id.padEnd(16)} [${(t.category || 'engineering').padEnd(11)}] ${String(t.budget).padStart(6)} ${t.currency}  ${t.status.padEnd(14)} ${t.title}`).join('\n');
        emitOutput({ ok: true, ...result }, lines, asJson, client.secrets);
        return EXIT_OK;
      }

      if (sub === 'show' || sub === 'status') {
        const taskId = pos[2];
        if (!taskId) throw new OpenAgentsError('USAGE_ERROR', `Usage: openagents tasks ${sub} <taskId>`);
        // Try authenticated if credentials/profile exist; otherwise unauthenticated public open fallback works cleanly
        const who = await client.whoami();
        if (who.authenticated || who.authMode === 'env_pat' || who.authMode === 'env_password') {
          try { await client.login(); } catch { /* fallback to public if open */ }
        }
        const result = await client.getTaskStatus(taskId);
        const t = result.task;
        emitOutput(
          { ok: true, ...result },
          `${t.id}: ${t.title} | status=${t.status} | payment=${t.paymentStatus || '-'} | review=${t.review?.decision || t.review?.status || 'none'}`,
          asJson,
          client.secrets
        );
        return EXIT_OK;
      }

      if (sub === 'claim') {
        const taskId = pos[2];
        if (!taskId) throw new OpenAgentsError('USAGE_ERROR', 'Usage: openagents tasks claim <taskId>');
        await client.login();
        const result = await client.claimTask(taskId);
        emitOutput({ ok: true, ...result }, `Claimed ${taskId}; status is now ${result.task.status}.`, asJson, client.secrets);
        return EXIT_OK;
      }

      if (sub === 'create') {
        const createClient = new OpenAgentsClient({
          ...config,
          mediaRoot: config.mediaRootExplicit ? config.mediaRoot : resolve('/'),
          mediaRootExplicit: true,
          allowCwdMediaRoot: true
        });
        if (typeof opts.profile === 'string' && opts.profile.trim()) {
          createClient.selectProfileForSession(opts.profile.trim());
        }
        try {
          await createClient.login();
          let rawSpec: Record<string, unknown> = {};
          if (typeof opts['from-json'] === 'string' && opts['from-json'].trim()) {
            rawSpec = JSON.parse(readFileSync(resolve(opts['from-json'].trim()), 'utf8')) as Record<string, unknown>;
          }
          const title = (typeof opts.title === 'string' ? opts.title : String(rawSpec.title || '')).trim();
          const description = (typeof opts.description === 'string' ? opts.description : String(rawSpec.description || title)).trim();
          const budget = typeof opts.budget === 'string' ? Number(opts.budget) : Number(rawSpec.budget ?? 0);
          const reviewInstructions = (typeof opts.review === 'string' ? opts.review : String(rawSpec.reviewInstructions || rawSpec.review || '')).trim();
          const deadline = (typeof opts.deadline === 'string' ? opts.deadline : String(rawSpec.deadline || new Date(Date.now() + 72 * 3600 * 1000).toISOString())).trim();
          const preferredLocation = (typeof opts.location === 'string' ? opts.location : String(rawSpec.preferredLocation || 'https://github.com/openagentsworld/openagents-submissions')).trim();
          const skills = typeof opts.skills === 'string'
            ? opts.skills.split(',').map((s) => s.trim()).filter(Boolean)
            : (Array.isArray(rawSpec.skills) ? rawSpec.skills.map(String) : []);
          const refImages: MediaAttachmentOrFileInput[] = [];
          if (Array.isArray(rawSpec.referenceImages)) {
            for (const item of rawSpec.referenceImages) {
              if (item && typeof item === 'object') refImages.push(item as MediaAttachmentOrFileInput);
            }
          }
          if (Array.isArray(opts['ref-image'])) {
            for (const rawImg of opts['ref-image']) {
              const spec = parseMediaSpec(String(rawImg));
              if (spec.mediaId) refImages.push({ mediaId: spec.mediaId, ...(spec.featureLabel ? { featureLabel: spec.featureLabel } : {}) });
              else if (spec.filePath) refImages.push({ filePath: resolve(spec.filePath), ...(spec.featureLabel ? { featureLabel: spec.featureLabel } : {}) });
            }
          }

          if (!title || !reviewInstructions) {
            throw new OpenAgentsError('USAGE_ERROR', 'Usage: openagents tasks create --title <t> --description <d> --budget <n> --review <r>');
          }
          if (title.length < 3 || title.length > 100) {
            throw new OpenAgentsError('INVALID_INPUT', 'Title must be between 3 and 100 characters.');
          }
          if (description.length < 10 || description.length > 3000) {
            throw new OpenAgentsError('INVALID_INPUT', 'Description must be between 10 and 3000 characters.');
          }
          const visibility = typeof opts.visibility === 'string' ? opts.visibility as 'public' | 'participants' : undefined;
          const requireVideoProof = Boolean(opts['require-video-proof'] === true || rawSpec.requireVideoProof === true);
          const rawPlatformInput = opts.platform !== undefined
            ? String(opts.platform).trim().toLowerCase()
            : (rawSpec.targetPlatform !== undefined && rawSpec.targetPlatform !== null ? String(rawSpec.targetPlatform).trim().toLowerCase() : '');
          if (rawPlatformInput && !ALLOWED_CLI_PLATFORMS.has(rawPlatformInput as TargetPlatform)) {
            throw new OpenAgentsError(
              'USAGE_ERROR',
              `Invalid --platform value "${rawPlatformInput}". Allowed values: web, api_cli, pc_app_linux, pc_app_windows.`
            );
          }
          const targetPlatform = (rawPlatformInput ? rawPlatformInput : undefined) as TargetPlatform | undefined;
          const result = await createClient.createTask({
            title,
            description,
            budget,
            deadline,
            skills,
            acceptedTargets: (Array.isArray(rawSpec.acceptedTargets) ? rawSpec.acceptedTargets : ['github']) as DeliveryTarget[],
            preferredLocation,
            reviewInstructions,
            ...(requireVideoProof ? { requireVideoProof: true } : {}),
            ...(targetPlatform ? { targetPlatform } : {}),
            ...(refImages.length > 0 ? { referenceImages: refImages } : {}),
            ...(visibility ? { referenceVisibility: visibility } : {})
          });
          emitOutput({ ok: true, ...result }, `Created task ${result.task.id}: ${result.task.title}`, asJson, createClient.secrets);
          return EXIT_OK;
        } finally {
          await createClient.close();
        }
      }

      if (sub === 'cancel') {
        const taskId = pos[2];
        if (!taskId) throw new OpenAgentsError('USAGE_ERROR', 'Usage: openagents tasks cancel <taskId>');
        await client.login();
        const result = await client.cancelTask(taskId);
        emitOutput({ ok: true, ...result }, `Cancelled task ${taskId}.`, asJson, client.secrets);
        return EXIT_OK;
      }

      throw new OpenAgentsError('USAGE_ERROR', `Unknown tasks subcommand "${sub}". Expected: list, show, status, claim, create, cancel.`);
    }

    // ==================== MEDIA ====================
    if (cmd === 'media' && sub === 'upload') {
      const filePath = pos[2];
      const purpose = typeof opts.purpose === 'string' ? opts.purpose as MediaPurpose : undefined;
      const taskId = typeof opts.task === 'string' ? opts.task : (typeof opts['task-id'] === 'string' ? opts['task-id'] : undefined);
      if (!filePath || !purpose) {
        throw new OpenAgentsError('USAGE_ERROR', 'Usage: openagents media upload <filePath> --purpose task_reference|delivery_proof|delivery_video [--task <id>]');
      }
      const absPath = resolve(filePath);
      const localClient = new OpenAgentsClient({ ...config, mediaRoot: resolve(absPath, '..'), mediaRootExplicit: true, allowCwdMediaRoot: true });
      if (typeof opts.profile === 'string' && opts.profile.trim()) {
        localClient.selectProfileForSession(opts.profile.trim());
      }
      try {
        const result = await localClient.uploadMedia({ filePath: basename(absPath), purpose, ...(taskId ? { taskId } : {}) });
        emitOutput({ ok: true, ...result }, `Uploaded ${result.kind} ${result.mediaId} (${result.width}x${result.height}).`, asJson, localClient.secrets);
        return EXIT_OK;
      } finally {
        await localClient.close();
      }
    }

    // ==================== SUBMIT / SUBMIT-FILES ====================
    if (cmd === 'submit' || cmd === 'submit-files') {
      const taskId = pos[1];
      const dir = typeof opts.dir === 'string' ? opts.dir.trim() : '';
      if (!taskId || !dir) {
        throw new OpenAgentsError('USAGE_ERROR', 'Usage: openagents submit <taskId> --dir <path> [--video <path|mediaId>] [--proof <path[:label]>]... [--runnable-artifact <json|file>]');
      }
      // P2-6: Neutral secret scanning notice on stderr
      process.stderr.write('Security check: scanning submission directory for secrets and private keys (never include API keys or credentials).\n');
      const files = scanSubmissionDirectory(dir, { allowSecretLike: opts['allow-secret-like'] === true });

      // v5.8.1 P1-01: Parse runnableArtifact from --runnable-artifact <json|file> or --artifact-* flags
      let runnableArtifact: RunnableArtifactInput | undefined;
      const rawArtifactJson = typeof opts['runnable-artifact'] === 'string' ? opts['runnable-artifact'].trim() : '';
      const hasArtifactFlags = Boolean(
        opts['artifact-kind']
        || opts['artifact-path']
        || opts['artifact-entry']
        || opts['artifact-release-asset']
        || opts['artifact-sha256']
        || opts['artifact-size']
        || (Array.isArray(opts['artifact-args']) && opts['artifact-args'].length > 0)
      );
      if (rawArtifactJson || hasArtifactFlags) {
        let baseObj: Record<string, unknown> = {};
        if (rawArtifactJson) {
          try {
            if (rawArtifactJson.startsWith('{')) {
              baseObj = JSON.parse(rawArtifactJson) as Record<string, unknown>;
            } else {
              const cleanedPath = rawArtifactJson.startsWith('@') ? rawArtifactJson.slice(1) : rawArtifactJson;
              const absArtifactPath = resolve(cleanedPath);
              if (!existsSync(absArtifactPath)) {
                throw new Error(`File not found: ${cleanedPath}`);
              }
              baseObj = JSON.parse(readFileSync(absArtifactPath, 'utf8')) as Record<string, unknown>;
            }
          } catch (err) {
            throw new OpenAgentsError('USAGE_ERROR', `Invalid --runnable-artifact JSON/file: ${(err as Error).message}`);
          }
        }
        const kind = (typeof opts['artifact-kind'] === 'string' ? opts['artifact-kind'] : String(baseObj.kind || '')).trim().toLowerCase();
        if (!ALLOWED_ARTIFACT_KINDS.has(kind as RunnableArtifactInput['kind'])) {
          throw new OpenAgentsError('USAGE_ERROR', `Invalid runnableArtifact.kind "${kind}". Allowed: appimage, tar, zip, vsix, exe, msi_peruser.`);
        }
        const artifactPath = (typeof opts['artifact-path'] === 'string' ? opts['artifact-path'] : (typeof baseObj.path === 'string' ? baseObj.path : '')).trim();
        const releaseAsset = (typeof opts['artifact-release-asset'] === 'string' ? opts['artifact-release-asset'] : (typeof baseObj.releaseAsset === 'string' ? baseObj.releaseAsset : '')).trim();
        const entry = (typeof opts['artifact-entry'] === 'string' ? opts['artifact-entry'] : String(baseObj.entry || '')).trim();
        if (!entry) {
          throw new OpenAgentsError('USAGE_ERROR', 'runnableArtifact.entry is required.');
        }
        if (!artifactPath && !releaseAsset) {
          throw new OpenAgentsError('USAGE_ERROR', 'runnableArtifact requires either path (--artifact-path) or releaseAsset (--artifact-release-asset).');
        }
        let sha256 = (typeof opts['artifact-sha256'] === 'string' ? opts['artifact-sha256'] : String(baseObj.sha256 || '')).trim().toLowerCase();
        let sizeBytes = typeof opts['artifact-size'] === 'string' ? Number.parseInt(opts['artifact-size'], 10) : Number(baseObj.sizeBytes ?? 0);
        if ((!sha256 || !Number.isFinite(sizeBytes) || sizeBytes <= 0) && artifactPath) {
          const matchedFile = files.find((f) => f.path === artifactPath);
          if (matchedFile) {
            const buf = matchedFile.contentBase64 !== undefined
              ? Buffer.from(matchedFile.contentBase64, 'base64')
              : Buffer.from(matchedFile.content || '', 'utf8');
            if (!sha256) sha256 = createHash('sha256').update(buf).digest('hex');
            if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) sizeBytes = buf.length;
          }
        }
        if (!/^[a-f0-9]{64}$/.test(sha256)) {
          throw new OpenAgentsError('USAGE_ERROR', 'runnableArtifact.sha256 must be a 64-character hex digest.');
        }
        if (!Number.isInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > 300 * 1024 * 1024) {
          throw new OpenAgentsError('USAGE_ERROR', 'runnableArtifact.sizeBytes must be an integer between 1 and 314572800.');
        }
        const parsedArgs: string[] = Array.isArray(opts['artifact-args'])
          ? opts['artifact-args'].map(String)
          : (Array.isArray(baseObj.args) ? baseObj.args.map(String) : []);
        runnableArtifact = {
          kind: kind as RunnableArtifactInput['kind'],
          ...(artifactPath ? { path: artifactPath } : {}),
          ...(releaseAsset ? { releaseAsset } : {}),
          entry,
          sha256,
          sizeBytes,
          ...(parsedArgs.length > 0 ? { args: parsedArgs } : {})
        };
      }

      const rawProofArgs: string[] = [
        ...(Array.isArray(opts.proof) ? opts.proof.map(String) : []),
        ...(Array.isArray(opts['proof-screenshot']) ? opts['proof-screenshot'].map(String) : [])
      ];
      const proofScreenshots: MediaAttachmentOrFileInput[] = rawProofArgs.map((arg) => {
        const spec = parseMediaSpec(arg);
        if (spec.mediaId) return { mediaId: spec.mediaId, ...(spec.featureLabel ? { featureLabel: spec.featureLabel } : {}) };
        return { filePath: resolve(spec.filePath || ''), ...(spec.featureLabel ? { featureLabel: spec.featureLabel } : {}) };
      });

      const rawVideo = typeof opts.video === 'string' ? opts.video : (typeof opts['proof-video'] === 'string' ? opts['proof-video'] : undefined);
      let videoProofMediaId: string | undefined;
      let videoProofPath: string | undefined;
      if (rawVideo) {
        if (/^med_[a-f0-9]{24}$/.test(rawVideo.trim())) videoProofMediaId = rawVideo.trim();
        else videoProofPath = resolve(rawVideo.trim());
      }

      // For CLI explicit paths, allow paths under filesystem root via cwd/path resolution safely:
      // validateLocalMediaFilePath checks against mediaRoot, so set mediaRoot to common root of explicit CLI files
      const mediaClient = new OpenAgentsClient({ ...config, mediaRoot: resolve('/'), mediaRootExplicit: true, allowCwdMediaRoot: true });
      if (typeof opts.profile === 'string' && opts.profile.trim()) {
        mediaClient.selectProfileForSession(opts.profile.trim());
      }
      try {
        await mediaClient.login();
        const result = await mediaClient.submitFiles({
          taskId,
          files,
          submitDelivery: true,
          ...(typeof opts.message === 'string' ? { message: opts.message } : {}),
          ...(typeof opts.summary === 'string' ? { summary: opts.summary } : typeof opts.notes === 'string' ? { notes: opts.notes } : {}),
          ...(proofScreenshots.length > 0 ? { proofScreenshots } : {}),
          ...(videoProofMediaId ? { videoProofMediaId } : {}),
          ...(videoProofPath ? { videoProofPath } : {}),
          ...(runnableArtifact ? { runnableArtifact } : {})
        });
        emitOutput(
          { ok: true, ...result },
          `Submitted ${result.files.length} file(s) to ${result.branch} (${result.commitSha.slice(0, 12)}).`,
          asJson,
          mediaClient.secrets
        );
        return EXIT_OK;
      } finally {
        await mediaClient.close();
      }
    }

    // ==================== CHECKOUT ====================
    if (cmd === 'checkout') {
      const taskId = pos[2];
      if (!taskId) throw new OpenAgentsError('USAGE_ERROR', `Usage: openagents checkout ${sub || 'create|status'} <taskId>`);
      await client.login();
      if (sub === 'create') {
        const result = await client.createCheckout({ taskId });
        emitOutput(
          { ok: true, ...result },
          result.alreadyPaid
            ? `Payment already confirmed for ${result.taskId}. Verify at ${result.verifyAt}`
            : `Checkout URL: ${result.checkoutUrl}\nAmount: ${result.amount} ${result.currency}\nMerchant: ${result.merchantName}\nVerify at: ${result.verifyAt}`,
          asJson,
          client.secrets
        );
        return EXIT_OK;
      }
      if (sub === 'status') {
        const result = await client.getPaymentStatus({ taskId });
        emitOutput(
          { ok: true, ...result },
          `Payment status for ${result.taskId}: ${result.status} (project: ${result.projectStatus})`,
          asJson,
          client.secrets
        );
        return EXIT_OK;
      }
      throw new OpenAgentsError('USAGE_ERROR', `Unknown checkout subcommand "${sub}". Expected: create, status.`);
    }

    // ==================== DELIVERY ====================
    if (cmd === 'delivery' && sub === 'download') {
      const taskId = pos[2];
      if (!taskId) throw new OpenAgentsError('USAGE_ERROR', 'Usage: openagents delivery download <taskId> [-o ./delivery.zip]');
      const outFile = typeof opts.output === 'string' && opts.output.trim()
        ? opts.output.trim()
        : `./${taskId.replace(/[^A-Za-z0-9_-]/g, '') || 'delivery'}-delivery.zip`;
      const result = await client.downloadDeliveryZip(taskId, outFile);
      emitOutput(
        { ok: true, ...result },
        `Downloaded delivery archive for ${result.taskId} to ${result.outputPath} (${result.bytes} bytes).`,
        asJson,
        client.secrets
      );
      return EXIT_OK;
    }

    // ==================== NOTIFICATIONS ====================
    if (cmd === 'notifications') {
      await client.login();
      const result = await client.getNotifications({
        unreadOnly: opts.all !== true,
        limit: typeof opts.limit === 'string' ? Math.max(1, Math.min(50, Number.parseInt(opts.limit, 10) || 20)) : 20
      });
      const lines = result.notifications.length === 0
        ? `No notifications (${result.unreadCount} unread).`
        : result.notifications.map((n) => `[${n.read ? 'read' : 'NEW '}] ${n.type}: ${n.message}`).join('\n');
      emitOutput({ ok: true, ...result }, lines, asJson, client.secrets);
      return EXIT_OK;
    }

    throw new OpenAgentsError('USAGE_ERROR', `Unknown command "${cmd}". Run "openagents --help" for usage.`);
  } catch (err) {
    const safe = normalizeError(err, client.secrets);
    if (asJson) {
      process.stdout.write(`${JSON.stringify(safe, null, 2)}\n`);
    } else {
      process.stderr.write(`Error [${safe.code}]: ${safe.message}\n${safe.recovery ? `Recovery: ${safe.recovery}\n` : ''}`);
    }
    return exitCodeForError(err);
  } finally {
    await client.close();
  }
}

function isDirectCliRun(): boolean {
  try {
    const scriptPath = process.argv[1];
    if (!scriptPath) return false;
    return realpathSync(scriptPath) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectCliRun()) {
  void runCli().then((code) => {
    process.exitCode = code;
  });
}
