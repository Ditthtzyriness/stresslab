import { FormData } from 'undici';
import { File } from 'node:buffer';
import { AppError } from '../core/errors.js';
import type { BodySpec } from './types.js';

export interface BuiltBody {
  body: string | Uint8Array | FormData | undefined;
  contentType: string | undefined;
}

export function buildBody(spec: BodySpec | undefined, headers: Record<string, string>): BuiltBody {
  if (!spec || spec.kind === 'none') return { body: undefined, contentType: undefined };
  if (spec.kind === 'json') {
    if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/json';
    return { body: JSON.stringify(spec.data), contentType: headers['Content-Type'] };
  }
  if (spec.kind === 'text') {
    const ct = spec.contentType ?? headers['Content-Type'] ?? 'text/plain; charset=utf-8';
    if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = ct;
    return { body: spec.text, contentType: ct };
  }
  if (spec.kind === 'form') {
    const params = new URLSearchParams();
    for (const f of spec.fields) params.append(f.name, f.value);
    if (!hasHeader(headers, 'content-type')) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    return { body: params.toString(), contentType: 'application/x-www-form-urlencoded' };
  }
  if (spec.kind === 'multipart') {
    const fd = new FormData();
    for (const field of spec.fields) {
      if (field.filename) {
        const file = new File(
          [Buffer.from(field.value, field.encoding === 'base64' ? 'base64' : 'utf8')],
          field.filename,
          {
            type: field.contentType ?? 'application/octet-stream',
          },
        );
        fd.append(field.name, file);
      } else {
        fd.append(field.name, field.value);
      }
    }
    // Undici FormData sets its own multipart boundary header; do not manually set Content-Type.
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-type') delete headers[key];
    }
    return { body: fd, contentType: undefined };
  }
  throw new AppError('VALIDATION_ERROR', 'Unsupported request body specification');
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}
