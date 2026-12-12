import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function resolvePackageVersion(): string {
  const candidates = [
    new URL('../../package.json', import.meta.url),
    new URL('../package.json', import.meta.url)
  ];
  for (const candidate of candidates) {
    const filePath = fileURLToPath(candidate);
    if (!existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // fall through to next candidate
    }
  }
  return '0.5.0';
}

export const PACKAGE_VERSION: string = resolvePackageVersion();
