import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { AppError } from '../core/errors.js';

export interface SafetyPolicy {
  allowPrivate: boolean;
  maxTimeoutMs: number;
  maxResponseBytes: number;
  maxRedirects: number;
  allowedSchemes: string[];
}

export const DEFAULT_SAFETY_POLICY: SafetyPolicy = {
  allowPrivate: false,
  maxTimeoutMs: 30_000,
  maxResponseBytes: 10 * 1024 * 1024,
  maxRedirects: 5,
  allowedSchemes: ['http:', 'https:'],
};

// Cloud metadata endpoints are blocked unconditionally: load tests never need instance metadata.
export const HARD_BLOCKED_IPS: ReadonlySet<string> = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'fd00:ec2::254',
]);

export class SafetyRefusalError extends Error {
  readonly httpErrorKind = 'safety_blocked' as const;
  readonly code = 'SAFETY_REFUSED';
  constructor(message: string) {
    super(message);
    this.name = 'SafetyRefusalError';
  }
}

export function parseHttpUrl(rawUrl: string): URL {
  if (rawUrl.length > 8_192) throw new SafetyRefusalError('URL exceeds maximum length (8192 chars).');
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AppError('VALIDATION_ERROR', `Invalid URL: "${rawUrl}". Expected http:// or https:// URL.`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new SafetyRefusalError(
      `Unsupported URL scheme "${url.protocol}". Only http and https are allowed.`,
    );
  }
  if (url.username || url.password) {
    throw new SafetyRefusalError(
      'Embedded credentials in URL are not allowed. Use --bearer or --auth-basic instead.',
    );
  }
  return url;
}

export function isPrivateOrLocalIp(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice(7);
    if (isIP(mapped) === 4) return isPrivateOrLocalIp(mapped);
  }
  if (isIP(normalized) === 4) {
    const parts = normalized.split('.').map(Number);
    const [a, b] = parts as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local + metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT shared space
    if (a === 192 && b === 0) return true; // IETF protocol assignments
    if (a >= 224) return true; // multicast + reserved/broadcast
    return false;
  }
  if (isIP(normalized) === 6) {
    if (normalized === '::' || normalized === '::1') return true;
    if (
      normalized.startsWith('fe8') ||
      normalized.startsWith('fe9') ||
      normalized.startsWith('fea') ||
      normalized.startsWith('feb')
    ) {
      return true; // link-local fe80::/10
    }
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // unique local fc00::/7
    if (normalized.startsWith('ff')) return true; // multicast
    if (normalized.startsWith('2001:db8:')) return true; // documentation prefix (non-routable in practice)
    return false;
  }
  return false;
}

export function isHardBlockedIp(ip: string): boolean {
  return HARD_BLOCKED_IPS.has(ip.toLowerCase());
}

export async function resolveAndValidateHost(
  rawUrl: string,
  policy: SafetyPolicy,
): Promise<{ url: URL; addresses: Array<{ address: string; family: number }> }> {
  const url = parseHttpUrl(rawUrl);
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw new SafetyRefusalError('URL host is empty.');

  if (isIP(host)) {
    const addresses = [{ address: host, family: isIP(host) }];
    validateAddresses(url, addresses, policy);
    return { url, addresses };
  }

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    if (!policy.allowPrivate) {
      throw new SafetyRefusalError(
        `Target "${host}" resolves to a local/private network and private targets are blocked by default. ` +
          'For targets you own or are authorized to test, pass --allow-private (or set safety.allow_private in scenario).',
      );
    }
  }

  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = (await dnsLookup(host, { all: true, verbatim: true })).map((r) => ({
      address: r.address,
      family: r.family,
    }));
  } catch (err) {
    const msg = (err as NodeJS.ErrnoException).code ?? (err as Error).message;
    const error = new Error(`DNS lookup failed for ${host}: ${msg}`) as Error & {
      code?: string;
      cause?: unknown;
    };
    error.code = (err as NodeJS.ErrnoException).code ?? 'ENOTFOUND';
    error.cause = err;
    throw error;
  }
  if (resolved.length === 0) {
    const error = new Error(`DNS lookup returned no addresses for ${host}`) as Error & { code?: string };
    error.code = 'ENOTFOUND';
    throw error;
  }
  validateAddresses(url, addressesOrEmpty(resolved), policy);
  return { url, addresses: resolved };
}

function addressesOrEmpty(
  a: Array<{ address: string; family: number }>,
): Array<{ address: string; family: number }> {
  return a;
}

function validateAddresses(
  url: URL,
  addresses: Array<{ address: string; family: number }>,
  policy: SafetyPolicy,
): void {
  for (const { address } of addresses) {
    if (isHardBlockedIp(address)) {
      throw new SafetyRefusalError(
        `Target ${url.hostname} resolves to ${address}, which is a protected cloud metadata address and is always blocked.`,
      );
    }
    if (!policy.allowPrivate && isPrivateOrLocalIp(address)) {
      throw new SafetyRefusalError(
        `Target ${url.hostname} resolves to private/local IP ${address}. Private-network load testing is disabled by default. ` +
          'Re-run with --allow-private only if you own this target or have explicit authorization.',
      );
    }
  }
}

/**
 * Builds a Node-compatible DNS lookup function enforcing IP safety on EVERY socket connection
 * (prevents DNS-rebinding / TOCTOU bypasses even after initial URL validation).
 */
export function createGuardedLookup(policy: SafetyPolicy) {
  let lastDnsDurationMs: number | null = null;
  let totalDnsDurationMs = 0;
  let dnsCount = 0;

  const lookup = (
    hostname: string,
    options: { all?: boolean; family?: number },
    callback: (
      err: NodeJS.ErrnoException | null,
      addressOrAddresses: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void,
  ): void => {
    const cleanHost = hostname.replace(/^\[|\]$/g, '');
    if (isIP(cleanHost)) {
      const family = isIP(cleanHost);
      const familyNum = typeof family === 'number' ? family : 4;
      const list = [{ address: cleanHost, family: familyNum }];
      try {
        validateAddresses(new URL(`http://${cleanHost}`), list, policy);
        if (options.all) callback(null, list);
        else callback(null, list[0].address, familyNum);
      } catch (err) {
        callback(err as NodeJS.ErrnoException, '', 0);
      }
      return;
    }

    const start = performance.now();
    dnsLookup(cleanHost, { all: true, verbatim: true })
      .then((rows) => {
        lastDnsDurationMs = performance.now() - start;
        totalDnsDurationMs += lastDnsDurationMs;
        dnsCount += 1;
        const list = rows.map((r) => ({ address: r.address, family: r.family }));
        validateAddresses(new URL(`http://${cleanHost}`), list, policy);
        if (list.length === 0) {
          const err = new Error(`No addresses for ${hostname}`) as NodeJS.ErrnoException;
          err.code = 'ENOTFOUND';
          callback(err, options.all ? [] : '');
          return;
        }
        if (options.all) {
          callback(null, list);
        } else {
          callback(null, list[0].address, list[0].family);
        }
      })
      .catch((err: unknown) => {
        lastDnsDurationMs = performance.now() - start;
        const e = err as NodeJS.ErrnoException;
        callback(e, options.all ? [] : '');
      });
  };

  return {
    lookup,
    consumeDnsMs: (): number | null => {
      const v = lastDnsDurationMs;
      lastDnsDurationMs = null;
      return v;
    },
    stats: () => ({ avgDnsMs: dnsCount > 0 ? totalDnsDurationMs / dnsCount : null, dnsCount }),
  };
}
