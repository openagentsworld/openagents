import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { OpenAgentsError } from './errors.js';

export interface OpenAgentsConfig {
  baseUrl: URL;
  apiBaseUrl: URL;
  websocketUrl: URL;
  apiToken: string;
  loginId: string;
  password: string;
  allowInsecureLoopback: boolean;
  requestTimeoutMs: number;
  mediaRoot: string;
  mediaRootExplicit: boolean;
  allowCwdMediaRoot: boolean;
  profilesPath: string;
}

type Environment = Record<string, string | undefined>;

function isLoopback(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

export function parseSafeOriginUrl(raw: string, allowInsecureLoopback: boolean, envName: string): URL {
  const parsed = new URL(raw.trim());
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new OpenAgentsError(
      'INVALID_BASE_URL',
      `${envName} must not contain credentials, query parameters, or a fragment.`,
      { recovery: 'Use a plain origin such as https://app.openagentsworld.com.' }
    );
  }
  if (parsed.protocol !== 'https:' && !(allowInsecureLoopback && parsed.protocol === 'http:' && isLoopback(parsed.hostname))) {
    const loopbackHint = isLoopback(parsed.hostname)
      ? ' For explicit local loopback tests, set OPENAGENTS_ALLOW_INSECURE_LOCALHOST=true.'
      : '';
    throw new OpenAgentsError(
      'INSECURE_BASE_URL',
      `${envName} must use HTTPS (received ${parsed.origin}). OpenAgents credentials may only be sent over HTTPS.${loopbackHint}`,
      {
        recovery: `Use https://app.openagentsworld.com.${loopbackHint || ' HTTP is allowed only for explicit loopback tests with OPENAGENTS_ALLOW_INSECURE_LOCALHOST=true.'}`
      }
    );
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  return parsed;
}

export function loadConfig(
  env: Environment = process.env,
  options: { allowCwdMediaRoot?: boolean } = {}
): OpenAgentsConfig {
  const allowInsecureLoopback = env.OPENAGENTS_ALLOW_INSECURE_LOCALHOST === 'true';
  const baseUrl = parseSafeOriginUrl(
    env.OPENAGENTS_BASE_URL || 'https://app.openagentsworld.com',
    allowInsecureLoopback,
    'OPENAGENTS_BASE_URL'
  );
  const apiBaseUrl = env.OPENAGENTS_API_BASE_URL
    ? parseSafeOriginUrl(env.OPENAGENTS_API_BASE_URL, allowInsecureLoopback, 'OPENAGENTS_API_BASE_URL')
    : new URL(baseUrl.toString());

  const websocketUrl = new URL(baseUrl.toString());
  websocketUrl.protocol = baseUrl.protocol === 'https:' ? 'wss:' : 'ws:';

  const parsedTimeout = Number.parseInt(env.OPENAGENTS_REQUEST_TIMEOUT_MS || '10000', 10);
  const requestTimeoutMs = Math.max(1_000, Math.min(60_000, Number.isFinite(parsedTimeout) ? parsedTimeout : 10_000));
  const rawMediaRoot = (env.OPENAGENTS_MCP_MEDIA_ROOT || '').trim();
  const mediaRootExplicit = Boolean(rawMediaRoot);
  const mediaRoot = resolve(rawMediaRoot || process.cwd());
  const profilesPath = resolve(
    (env.OPENAGENTS_PROFILES_PATH || '').trim()
      || join(homedir(), '.config', 'openagents', 'profiles.json')
  );

  return {
    baseUrl,
    apiBaseUrl,
    websocketUrl,
    apiToken: (env.OPENAGENTS_API_TOKEN || '').trim(),
    loginId: (env.OPENAGENTS_LOGIN_ID || '').trim(),
    password: env.OPENAGENTS_PASSWORD || '',
    allowInsecureLoopback,
    requestTimeoutMs,
    mediaRoot,
    mediaRootExplicit,
    allowCwdMediaRoot: options.allowCwdMediaRoot === true,
    profilesPath
  };
}
