import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpClient } from '../../src/http/client.js';
import { startFixtureServer, type FixtureServer } from '../fixtures/http-server.js';

let server: FixtureServer;
beforeAll(async () => {
  server = await startFixtureServer();
});
afterAll(async () => {
  await server.close();
});

describe('HttpClient against local fixture', () => {
  it('blocks private targets by default and allows them only with explicit opt-in', async () => {
    const blocked = new HttpClient({ allowPrivate: false });
    const resBlocked = await blocked.send({ method: 'GET', url: `${server.baseUrl}/ok` });
    expect(resBlocked.ok).toBe(false);
    if (!resBlocked.ok) expect(resBlocked.error.kind).toBe('safety_blocked');
    await blocked.close();

    const allowed = new HttpClient({ allowPrivate: true });
    const resOk = await allowed.send({ method: 'GET', url: `${server.baseUrl}/ok` });
    expect(resOk.ok).toBe(true);
    if (resOk.ok) {
      expect(resOk.response.status).toBe(200);
      expect((JSON.parse(resOk.response.bodyText) as { ok: boolean }).ok).toBe(true);
      expect(resOk.totalMs).toBeGreaterThan(0);
      expect(resOk.ttfbMs).toBeGreaterThanOrEqual(0);
      expect(resOk.response.bodyBytes).toBeGreaterThan(0);
    }
    await allowed.close();
  });

  it('supports custom headers, query params, JSON, form, and multipart bodies', async () => {
    const client = new HttpClient({ allowPrivate: true });

    const jsonRes = await client.send({
      method: 'POST',
      url: `${server.baseUrl}/echo`,
      headers: { 'x-custom': 'hello' },
      query: { a: '1', tag: ['x', 'y'] },
      body: { kind: 'json', data: { name: 'stress', n: 5 } },
    });
    expect(jsonRes.ok).toBe(true);
    if (jsonRes.ok) {
      const body = JSON.parse(jsonRes.response.bodyText) as {
        method: string;
        body: string;
        headers: Record<string, string>;
        url: string;
      };
      expect(body.method).toBe('POST');
      expect(JSON.parse(body.body)).toEqual({ name: 'stress', n: 5 });
      expect(body.headers['x-custom']).toBe('hello');
      expect(body.url).toContain('tag=x');
    }

    const formRes = await client.send({
      method: 'PUT',
      url: `${server.baseUrl}/echo`,
      body: {
        kind: 'form',
        fields: [
          { name: 'user', value: 'bob' },
          { name: 'role', value: 'dev' },
        ],
      },
    });
    if (formRes.ok) {
      const parsed = JSON.parse(formRes.response.bodyText) as {
        method: string;
        body: string;
        headers: Record<string, string>;
      };
      expect(parsed.method).toBe('PUT');
      expect(parsed.body).toBe('user=bob&role=dev');
      expect(parsed.headers['content-type']).toBe('application/x-www-form-urlencoded');
    }

    const mpRes = await client.send({
      method: 'POST',
      url: `${server.baseUrl}/echo`,
      body: {
        kind: 'multipart',
        fields: [
          { name: 'note', value: 'ok' },
          { name: 'file', value: 'abc', filename: 'a.txt', contentType: 'text/plain' },
        ],
      },
    });
    if (mpRes.ok) {
      const parsed = JSON.parse(mpRes.response.bodyText) as { headers: Record<string, string>; body: string };
      expect(parsed.headers['content-type']).toContain('multipart/form-data; boundary=');
      expect(parsed.body).toContain('filename="a.txt"');
    }
    await client.close();
  });

  it('handles Basic and Bearer authentication and HEAD/OPTIONS/DELETE/PATCH', async () => {
    const client = new HttpClient({ allowPrivate: true });
    const basic = await client.send({
      method: 'GET',
      url: `${server.baseUrl}/echo`,
      auth: { type: 'basic', username: 'alice', password: 'pw123' },
    });
    if (basic.ok) {
      const parsed = JSON.parse(basic.response.bodyText) as { headers: Record<string, string> };
      expect(parsed.headers['authorization']).toBe(`Basic ${Buffer.from('alice:pw123').toString('base64')}`);
    }
    const bearer = await client.send({
      method: 'DELETE',
      url: `${server.baseUrl}/echo`,
      auth: { type: 'bearer', token: 'tok-live' },
    });
    if (bearer.ok) {
      expect(
        (JSON.parse(bearer.response.bodyText) as { headers: Record<string, string> }).headers[
          'authorization'
        ],
      ).toBe('Bearer tok-live');
    }
    for (const method of ['HEAD', 'PATCH', 'OPTIONS'] as const) {
      const r = await client.send({ method, url: `${server.baseUrl}/echo` });
      expect(r.ok).toBe(true);
    }
    await client.close();
  });

  it('handles timeouts, cancellation, redirect following, and metadata redirect blocking', async () => {
    const client = new HttpClient({ allowPrivate: true, maxTimeoutMs: 30_000 });
    const slow = await client.send({ method: 'GET', url: `${server.baseUrl}/slow?ms=1000`, timeoutMs: 80 });
    expect(slow.ok).toBe(false);
    if (!slow.ok) expect(slow.error.kind).toBe('timeout');

    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('cancel-me')), 50);
    const cancelled = await client.send(
      { method: 'GET', url: `${server.baseUrl}/slow?ms=1500`, timeoutMs: 5000 },
      ac.signal,
    );
    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok) expect(cancelled.error.kind).toBe('cancelled');

    const redir = await client.send({ method: 'GET', url: `${server.baseUrl}/redirect`, maxRedirects: 5 });
    expect(redir.ok).toBe(true);
    if (redir.ok) {
      expect(redir.response.redirectCount).toBe(1);
      expect(redir.response.status).toBe(200);
    }

    const meta = await client.send({ method: 'GET', url: `${server.baseUrl}/redirect-metadata` });
    expect(meta.ok).toBe(false);
    if (!meta.ok) expect(['safety_blocked', 'redirect_blocked']).toContain(meta.error.kind);
    await client.close();
  });
});
