export class OpenAgentsError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly recovery: string;

  constructor(code: string, message: string, options: { retryable?: boolean; recovery?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'OpenAgentsError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.recovery = options.recovery ?? 'Check the request and try again.';
  }
}

export interface SafeError {
  ok: false;
  code: string;
  message: string;
  retryable: boolean;
  recovery: string;
}

// Permanent IBAN pattern (P2-M6-5)
const IBAN_REDACTION_RE = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g;

export function redactSensitiveText(value: unknown, secrets: string[] = []): string {
  let text = value instanceof Error ? value.message : String(value ?? 'Unknown error');
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join('[REDACTED]');
  }
  return text
    .replace(/\boa_sub_[A-Za-z0-9_-]+\b/g, '[REDACTED_SUBMISSION_TOKEN]')
    .replace(/\boa_pat_[A-Za-z0-9_-]+\b/g, '[REDACTED_API_TOKEN]')
    .replace(/\boa_dev_[A-Za-z0-9_-]+\b/g, '[REDACTED_DEVICE_CODE]')
    .replace(/\bBearer\s+[A-Za-z0-9._~-]+\b/gi, 'Bearer [REDACTED]')
    .replace(/\b[a-f0-9]{48}\b/gi, '[REDACTED_AUTH_TOKEN]')
    .replace(IBAN_REDACTION_RE, '[REDACTED_IBAN]');
}

/**
 * Recursively redacts all string leaves inside arbitrary JSON-compatible payloads (P1-7).
 */
export function deepRedact<T>(value: T, secrets: string[] = []): T {
  if (typeof value === 'string') {
    return redactSensitiveText(value, secrets) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepRedact(item, secrets)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = deepRedact(val, secrets);
    }
    return out as T;
  }
  return value;
}

export function normalizeError(error: unknown, secrets: string[] = []): SafeError {
  if (error instanceof OpenAgentsError) {
    return {
      ok: false,
      code: error.code,
      message: redactSensitiveText(error.message, secrets),
      retryable: error.retryable,
      recovery: redactSensitiveText(error.recovery, secrets)
    };
  }
  return {
    ok: false,
    code: 'OPENAGENTS_INTERNAL_ERROR',
    message: redactSensitiveText(error, secrets),
    retryable: false,
    recovery: 'Restart the MCP server. If the problem continues, inspect its redacted stderr log.'
  };
}
