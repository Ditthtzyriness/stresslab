export type HttpErrorKind =
  | 'timeout'
  | 'dns'
  | 'tls'
  | 'connection_refused'
  | 'connection_reset'
  | 'connection'
  | 'body_too_large'
  | 'redirect_blocked'
  | 'cancelled'
  | 'safety_blocked'
  | 'unknown';

export interface ClassifiedError {
  kind: HttpErrorKind;
  code: string;
  message: string;
}

export function classifyError(err: unknown): ClassifiedError {
  if (err instanceof Error && 'httpErrorKind' in err) {
    const e = err as Error & { httpErrorKind: HttpErrorKind; code?: string };
    return { kind: e.httpErrorKind, code: e.code ?? e.httpErrorKind, message: e.message };
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return { kind: 'cancelled', code: 'ABORT_ERR', message: err.message || 'Request cancelled' };
  }
  const chain = collectChain(err);
  if (
    chain.some(
      (e) => 'httpErrorKind' in e && (e as { httpErrorKind?: string }).httpErrorKind === 'safety_blocked',
    ) ||
    codesFor(chain).includes('SAFETY_REFUSED')
  ) {
    return {
      kind: 'safety_blocked',
      code: 'SAFETY_REFUSED',
      message: chain[0]?.message ?? 'Blocked by safety policy',
    };
  }
  const codes = chain
    .map((e) => {
      const c: unknown = (e as { code?: unknown }).code;
      return typeof c === 'string' ? c : '';
    })
    .filter(Boolean);
  const message =
    chain
      .map((e) => (e as Error).message)
      .filter(Boolean)
      .join(' | ') || String(err);

  if (
    codes.some((c) =>
      [
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_HEADERS_TIMEOUT',
        'UND_ERR_BODY_TIMEOUT',
        'ETIMEDOUT',
        'ESOCKETTIMEDOUT',
      ].includes(c),
    ) ||
    /timed?\s*out|timeout/i.test(message)
  ) {
    return { kind: 'timeout', code: codes[0] ?? 'TIMEOUT', message };
  }
  if (codes.some((c) => ['ENOTFOUND', 'EAI_AGAIN', 'ENODATA', 'EAI_NONAME'].includes(c))) {
    return { kind: 'dns', code: codes.find((c) => c.startsWith('E')) ?? 'DNS', message };
  }
  if (
    codes.some(
      (c) =>
        /CERT|TLS|SSL/i.test(c) ||
        [
          'DEPTH_ZERO_SELF_SIGNED_CERT',
          'SELF_SIGNED_CERT_IN_CHAIN',
          'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
        ].includes(c),
    )
  ) {
    return { kind: 'tls', code: codes[0] ?? 'TLS_ERROR', message };
  }
  if (codes.includes('ECONNREFUSED')) {
    return { kind: 'connection_refused', code: 'ECONNREFUSED', message };
  }
  if (codes.includes('ECONNRESET') || codes.includes('EPIPE') || codes.includes('UND_ERR_SOCKET')) {
    return { kind: 'connection_reset', code: codes[0] ?? 'ECONNRESET', message };
  }
  if (codes.some((c) => ['EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL'].includes(c))) {
    return { kind: 'connection', code: codes[0], message };
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return { kind: 'cancelled', code: 'ABORT_ERR', message };
  }
  return { kind: 'unknown', code: codes[0] ?? 'UNKNOWN', message: message.slice(0, 400) };
}

function codesFor(chain: Array<Error & { code?: unknown }>): string[] {
  return chain.map((e) => (typeof e.code === 'string' ? e.code : '')).filter(Boolean);
}

function collectChain(err: unknown): Array<Error & { code?: unknown }> {
  const out: Array<Error & { code?: unknown }> = [];
  let current: unknown = err;
  const seen = new Set<unknown>();
  while (current && !seen.has(current) && out.length < 8) {
    seen.add(current);
    if (current instanceof Error) {
      out.push(current);
      current = current.cause;
    } else {
      break;
    }
  }
  return out;
}
