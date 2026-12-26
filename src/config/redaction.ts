export const REDACTED = '[REDACTED]';

const SECRET_KEY_RE =
  /(?:^|[-_.\s])(password|passwd|token|secret|authorization|cookie|set-cookie|api[-_]?key|private[-_]?key|bearer|credential|client[-_]?secret)(?:$|[-_.\s])/i;
const EXACT_SECRET_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-access-token',
  'x-csrf-token',
  'x-xsrf-token',
  'x-session-token',
]);

export function isSecretKey(name: string): boolean {
  const lower = name.toLowerCase();
  return EXACT_SECRET_HEADERS.has(lower) || SECRET_KEY_RE.test(name);
}

export function redactHeaders(headers: Record<string, string | string[]>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = isSecretKey(key) ? REDACTED : value;
  }
  return out;
}

export function redactSecretsInText(text: string, extraSecrets: Iterable<string> = []): string {
  let result = text;
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 3) {
      result = result.split(secret).join(REDACTED);
    }
  }
  // Bearer tokens in free text
  result = result.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`);
  return result;
}

export function redactUnknown(value: unknown, extraSecrets: Iterable<string> = [], keyHint = ''): unknown {
  if (keyHint && isSecretKey(keyHint)) return REDACTED;
  if (typeof value === 'string') return redactSecretsInText(value, extraSecrets);
  if (Array.isArray(value)) return value.map((v) => redactUnknown(v, extraSecrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactUnknown(v, extraSecrets, k);
    }
    return out;
  }
  return value;
}

export function collectSecretValues(vars: Record<string, { value: string; secret?: boolean }>): string[] {
  const values: string[] = [];
  for (const [key, entry] of Object.entries(vars)) {
    if (entry.secret || isSecretKey(key)) {
      if (entry.value && entry.value.length >= 3) values.push(entry.value);
    }
  }
  return values;
}

export function redactUrlForDisplay(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.username = '';
    u.password = '';
    for (const key of [...u.searchParams.keys()]) {
      if (isSecretKey(key)) u.searchParams.set(key, REDACTED);
    }
    return u.toString();
  } catch {
    return redactSecretsInText(rawUrl);
  }
}
