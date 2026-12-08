#!/usr/bin/env node

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { OpenAgentsClient } from './client.js';
import { loadConfig, type OpenAgentsConfig } from './config.js';
import { OpenAgentsError, redactSensitiveText } from './errors.js';
import { buildMcpServer } from './tools.js';

export function startMcpStdioServer(): void {
  let startupConfig: OpenAgentsConfig;
  try {
    startupConfig = loadConfig();
  } catch (error) {
    const details = error instanceof OpenAgentsError
      ? `${error.code}: ${error.message}${error.recovery ? ` ${error.recovery}` : ''}`
      : redactSensitiveText(error, []);
    console.error(`[openagents-mcp] Startup configuration error — ${details}`);
    process.exit(1);
  }

  const clients = new Set<OpenAgentsClient>();

  const handle = serveStdio(() => {
    const client = new OpenAgentsClient(startupConfig);
    clients.add(client);
    return buildMcpServer(client);
  }, {
    legacy: 'serve',
    onerror: (error) => console.error(
      `[openagents-mcp] ${redactSensitiveText(error, [...clients].flatMap((client) => client.secrets))}`
    )
  });

  let closing = false;
  async function shutdown(): Promise<void> {
    if (closing) return;
    closing = true;
    await Promise.allSettled([...clients].map((client) => client.close()));
    await handle.close();
  }

  process.once('SIGINT', () => { void shutdown(); });
  process.once('SIGTERM', () => { void shutdown(); });

  console.error('[openagents-mcp] stdio server ready');
}

function isDirectExecution(): boolean {
  try {
    const scriptPath = process.argv[1];
    if (!scriptPath) return false;
    return realpathSync(scriptPath) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  startMcpStdioServer();
}
