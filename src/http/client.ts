import { Agent, request, type Dispatcher } from 'undici';
import { AppError } from '../core/errors.js';
import { applyAuth } from './auth.js';
import { buildBody } from './body.js';
import { classifyError, type HttpErrorKind } from './classify.js';
import { isIP } from 'node:net';
import {
  createGuardedLookup,
  isPrivateOrLocalIp,
  parseHttpUrl,
  resolveAndValidateHost,
  SafetyRefusalError,
  type SafetyPolicy,
} from './safety-guard.js';
import type { HttpRequestSpec, HttpResponseInfo, HttpResult } from './types.js';

export interface HttpClientOptions extends Partial<SafetyPolicy> {
  keepAlive?: boolean;
  maxKeepAliveConnections?: number;
  connectTimeoutMs?: number;
  timeoutMs?: number;
}

const MAX_KEEPALIVE_POOL = 512;

export class HttpClient {
  private readonly policy: SafetyPolicy;
  private readonly agent: Agent;
  private readonly nonKeepAliveAgents = new Map<string, Agent>();
  private readonly guardedLookup: ReturnType<typeof createGuardedLookup>;
  private closed = false;

  constructor(options: HttpClientOptions = {}) {
    this.policy = {
      allowPrivate: options.allowPrivate ?? false,
      maxTimeoutMs: options.maxTimeoutMs ?? options.timeoutMs ?? 30_000,
      maxResponseBytes: options.maxResponseBytes ?? 10 * 1024 * 1024,
      maxRedirects: options.maxRedirects ?? 5,
      allowedSchemes: options.allowedSchemes ?? ['http:', 'https:'],
    };
    this.guardedLookup = createGuardedLookup(this.policy);
    const maxConns = Math.min(options.maxKeepAliveConnections ?? 128, MAX_KEEPALIVE_POOL);
    this.agent = new Agent({
      connections: maxConns,
      keepAliveTimeout: 30_000,
      keepAliveMaxTimeout: 60_000,
      pipelining: 1,
      connect: {
        timeout: options.connectTimeoutMs ?? 10_000,
        lookup: this.guardedLookup.lookup as never,
      },
    });
  }

  get dnsStats(): { avgDnsMs: number | null; dnsCount: number } {
    return this.guardedLookup.stats();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.allSettled([
      this.agent.close(),
      ...[...this.nonKeepAliveAgents.values()].map((a) => a.close()),
    ]);
    this.nonKeepAliveAgents.clear();
  }

  private dispatcherFor(keepAlive: boolean): Dispatcher {
    if (keepAlive) return this.agent;
    const key = 'no-keepalive';
    let agent = this.nonKeepAliveAgents.get(key);
    if (!agent) {
      agent = new Agent({
        connections: 256,
        keepAliveTimeout: 1,
        keepAliveMaxTimeout: 1,
        pipelining: 1,
        connect: { timeout: this.policy.maxTimeoutMs, lookup: this.guardedLookup.lookup as never },
      });
      this.nonKeepAliveAgents.set(key, agent);
    }
    return agent;
  }

  async send(spec: HttpRequestSpec, externalSignal?: AbortSignal): Promise<HttpResult> {
    if (this.closed) throw new AppError('INTERNAL_ERROR', 'HttpClient has been closed.');
    const start = performance.now();
    const timeoutMs = Math.min(Math.max(spec.timeoutMs ?? this.policy.maxTimeoutMs, 10), 120_000);
    const maxRedirects = Math.min(spec.maxRedirects ?? this.policy.maxRedirects, 20);
    const maxBytes = this.policy.maxResponseBytes;
    const keepAlive = spec.keepAlive ?? true;

    try {
      // Fast synchronous URL policy check; socket connections enforce DNS/IP policy via guarded lookup.
      const initialUrl = parseHttpUrl(spec.url);
      const literalHost = initialUrl.hostname.replace(/^\[|\]$/g, '');
      if (isIP(literalHost) && !this.policy.allowPrivate && isPrivateOrLocalIp(literalHost)) {
        throw new SafetyRefusalError(
          `Target ${literalHost} is a private/local IP and private testing is disabled by default (pass --allow-private for authorized targets).`,
        );
      }
      if (externalSignal?.aborted) {
        return {
          ok: false,
          error: { kind: 'cancelled', code: 'ABORTED', message: 'Request cancelled before dispatch' },
          totalMs: elapsed(start),
          dnsMs: null,
        };
      }

      let currentUrl = initialUrl;
      let method = spec.method.toUpperCase();
      let bodySpec = spec.body;
      const baseHeaders: Record<string, string> = { ...(spec.headers ?? {}) };
      const baseQuery: Record<string, string | string[]> = { ...(spec.query ?? {}) };
      applyAuth(spec.auth, baseHeaders, baseQuery);

      let redirectCount = 0;
      let totalDnsMs: number | null = null;

      while (true) {
        const urlWithQuery = buildUrlWithQuery(currentUrl, baseQuery);
        const built = buildBody(bodySpec, baseHeaders);
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const combinedSignal = externalSignal
          ? combineSignals([externalSignal, timeoutSignal])
          : timeoutSignal;

        const dispatcher = this.dispatcherFor(keepAlive);
        const dispatchStart = performance.now();
        let res: Awaited<ReturnType<typeof request>>;
        try {
          res = await request(urlWithQuery, {
            method: method as Dispatcher.HttpMethod,
            headers: baseHeaders,
            body: built.body as never,
            dispatcher,
            signal: combinedSignal,
            headersTimeout: timeoutMs,
            bodyTimeout: timeoutMs,
            maxRedirections: 0,
          });
        } catch (err) {
          const mapped = mapAbortCause(err, externalSignal, timeoutSignal);
          const cls = mapped ? classifyError(mapped) : classifyError(err);
          if (!mapped && err instanceof SafetyRefusalError) {
            return {
              ok: false,
              error: { kind: 'safety_blocked', code: 'SAFETY_REFUSED', message: err.message },
              totalMs: elapsed(start),
              dnsMs: this.guardedLookup.consumeDnsMs(),
            };
          }
          return {
            ok: false,
            error: cls,
            totalMs: elapsed(start),
            dnsMs: this.guardedLookup.consumeDnsMs() ?? totalDnsMs,
          };
        }

        const dnsThisHop = this.guardedLookup.consumeDnsMs();
        if (dnsThisHop !== null) totalDnsMs = (totalDnsMs ?? 0) + dnsThisHop;
        const ttfbMs = elapsed(dispatchStart);
        const status = res.statusCode;
        const headers = normalizeHeaders(res.headers);

        if (
          [301, 302, 303, 307, 308].includes(status) &&
          headers['location'] &&
          redirectCount < maxRedirects
        ) {
          await res.body.dump();
          const location = headers['location'];
          let nextUrl: URL;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            return {
              ok: false,
              error: {
                kind: 'redirect_blocked',
                code: 'BAD_REDIRECT',
                message: `Invalid redirect Location: ${location}`,
              },
              totalMs: elapsed(start),
              dnsMs: totalDnsMs,
            };
          }
          // Re-validate redirect destination (prevents redirect-to-private SSRF bypass).
          const validatedNext = parseHttpUrl(nextUrl.toString());
          if (!policySchemeAllowed(validatedNext, this.policy)) {
            return {
              ok: false,
              error: {
                kind: 'redirect_blocked',
                code: 'SCHEME_BLOCKED',
                message: `Redirect scheme blocked: ${validatedNext.protocol}`,
              },
              totalMs: elapsed(start),
              dnsMs: totalDnsMs,
            };
          }
          // Prevent credential leakage across origins.
          if (validatedNext.origin !== currentUrl.origin) {
            for (const key of Object.keys(baseHeaders)) {
              if (['authorization', 'cookie', 'proxy-authorization'].includes(key.toLowerCase())) {
                delete baseHeaders[key];
              }
            }
          }
          try {
            await resolveAndValidateHost(validatedNext.toString(), this.policy);
          } catch (err) {
            return {
              ok: false,
              error: {
                kind: 'redirect_blocked',
                code: 'REDIRECT_SAFETY_BLOCKED',
                message: `Redirect target blocked by safety policy: ${(err as Error).message}`,
              },
              totalMs: elapsed(start),
              dnsMs: totalDnsMs,
            };
          }
          // Per RFC/standard browser semantics for 303 (and legacy 301/302 POST) convert to GET.
          if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
            method = 'GET';
            bodySpec = { kind: 'none' };
            for (const key of Object.keys(baseHeaders)) {
              if (key.toLowerCase() === 'content-type' || key.toLowerCase() === 'content-length') {
                delete baseHeaders[key];
              }
            }
          }
          currentUrl = validatedNext;
          redirectCount += 1;
          continue;
        }

        // Read body with bounded memory.
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let truncated = false;
        try {
          for await (const chunk of res.body as AsyncIterable<unknown>) {
            const buf: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            totalBytes += buf.length;
            if (totalBytes > maxBytes) {
              truncated = true;
              // Keep only enough bytes to represent maxBytes; do not retain unbounded data.
              const remaining = maxBytes - chunks.reduce((acc, c) => acc + c.length, 0);
              if (remaining > 0) chunks.push(buf.subarray(0, remaining));
              res.body.destroy();
              break;
            }
            chunks.push(buf);
          }
        } catch (err) {
          if (truncated) {
            // Expected destroy after size limit exceeded.
          } else {
            const cls = classifyError(err);
            return { ok: false, error: cls, totalMs: elapsed(start), ttfbMs, dnsMs: totalDnsMs };
          }
        }

        const totalMs = elapsed(start);
        const bodyBuf = Buffer.concat(chunks);
        const response: HttpResponseInfo = {
          status,
          headers,
          bodyText: method === 'HEAD' ? '' : bodyBuf.toString('utf8'),
          bodyBytes: totalBytes,
          bodyTruncated: truncated,
          url: currentUrl.toString(),
          redirectCount,
        };
        return { ok: true, response, ttfbMs, totalMs, dnsMs: totalDnsMs };
      }
    } catch (err) {
      const cls: { kind: HttpErrorKind; code: string; message: string } =
        err instanceof SafetyRefusalError
          ? { kind: 'safety_blocked', code: 'SAFETY_REFUSED', message: err.message }
          : err instanceof AppError
            ? { kind: 'safety_blocked', code: err.code, message: err.message }
            : classifyError(err);
      return { ok: false, error: cls, totalMs: elapsed(start), dnsMs: null };
    }
  }
}

function buildUrlWithQuery(url: URL, query: Record<string, string | string[]>): string {
  const u = new URL(url.toString());
  for (const [key, value] of Object.entries(query)) {
    u.searchParams.delete(key);
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) u.searchParams.append(key, v);
  }
  return u.toString();
}

function normalizeHeaders(raw: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  }
  return out;
}

function policySchemeAllowed(url: URL, policy: SafetyPolicy): boolean {
  return policy.allowedSchemes.includes(url.protocol);
}

function combineSignals(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);
  const controller = new AbortController();
  for (const s of signals) {
    if (s.aborted) {
      controller.abort(s.reason);
      break;
    }
    s.addEventListener('abort', () => controller.abort(s.reason), { once: true });
  }
  return controller.signal;
}

function mapAbortCause(err: unknown, externalSignal?: AbortSignal, timeoutSignal?: AbortSignal): unknown {
  if (externalSignal?.aborted) {
    const e = new Error('Request cancelled') as Error & { name: string; httpErrorKind: HttpErrorKind };
    e.name = 'AbortError';
    e.httpErrorKind = 'cancelled';
    return e;
  }
  if (
    timeoutSignal?.aborted ||
    (err instanceof Error &&
      /timeout|aborted due to timeout/i.test(err.message) &&
      err.name === 'TimeoutError')
  ) {
    const e = new Error(`Request timed out`) as Error & { code: string };
    e.code = 'ETIMEDOUT';
    return e;
  }
  return null;
}

function elapsed(start: number): number {
  return Math.max(0, performance.now() - start);
}
