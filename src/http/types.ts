import type { HttpErrorKind } from './classify.js';

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export type AuthSpec =
  | { type: 'none' }
  | { type: 'basic'; username: string; password: string }
  | { type: 'bearer'; token: string }
  | { type: 'apiKey'; key: string; value: string; in: 'header' | 'query' };

export type BodySpec =
  | { kind: 'none' }
  | { kind: 'json'; data: unknown }
  | { kind: 'text'; text: string; contentType?: string }
  | { kind: 'form'; fields: Array<{ name: string; value: string }> }
  | {
      kind: 'multipart';
      fields: Array<{
        name: string;
        value: string;
        filename?: string;
        contentType?: string;
        encoding?: 'base64';
      }>;
    };

export interface HttpRequestSpec {
  method: HttpMethod;
  url: string;
  headers?: Record<string, string>;
  query?: Record<string, string | string[]>;
  auth?: AuthSpec;
  body?: BodySpec;
  timeoutMs?: number;
  maxRedirects?: number;
  keepAlive?: boolean;
}

export interface HttpResponseInfo {
  status: number;
  statusText?: string;
  headers: Record<string, string>;
  bodyText: string;
  bodyBytes: number;
  bodyTruncated: boolean;
  url: string;
  redirectCount: number;
}

export interface HttpSuccessResult {
  ok: true;
  response: HttpResponseInfo;
  ttfbMs: number;
  totalMs: number;
  dnsMs: number | null;
}

export interface HttpFailureResult {
  ok: false;
  error: { kind: HttpErrorKind; code: string; message: string };
  totalMs: number;
  ttfbMs?: number;
  dnsMs: number | null;
  partialResponse?: Partial<HttpResponseInfo>;
}

export type HttpResult = HttpSuccessResult | HttpFailureResult;

export const HTTP_METHOD_SCHEMA_VALUES = HTTP_METHODS;
