import type { AuthSpec } from './types.js';

export function applyAuth(
  auth: AuthSpec | undefined,
  headers: Record<string, string>,
  query: Record<string, string | string[]>,
): void {
  if (!auth || auth.type === 'none') return;
  if (auth.type === 'basic') {
    const encoded = Buffer.from(`${auth.username}:${auth.password}`, 'utf8').toString('base64');
    headers['Authorization'] = `Basic ${encoded}`;
    return;
  }
  if (auth.type === 'bearer') {
    headers['Authorization'] = `Bearer ${auth.token}`;
    return;
  }
  if (auth.type === 'apiKey') {
    if (auth.in === 'query') {
      query[auth.key] = auth.value;
    } else {
      headers[auth.key] = auth.value;
    }
  }
}
