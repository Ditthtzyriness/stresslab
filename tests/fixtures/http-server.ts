import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FixtureServer {
  baseUrl: string;
  port: number;
  state: {
    totalHits: number;
    activeRequests: number;
    maxConcurrentActive: number;
    paths: Record<string, number>;
    lastBody: string;
    lastHeaders: Record<string, string | string[] | undefined>;
  };
  close: () => Promise<void>;
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const state = {
    totalHits: 0,
    activeRequests: 0,
    maxConcurrentActive: 0,
    paths: {} as Record<string, number>,
    lastBody: '',
    lastHeaders: {} as Record<string, string | string[] | undefined>,
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const p = url.pathname;
    state.totalHits += 1;
    state.activeRequests += 1;
    state.maxConcurrentActive = Math.max(state.maxConcurrentActive, state.activeRequests);
    state.paths[p] = (state.paths[p] ?? 0) + 1;

    let bodyRaw = '';
    req.on('data', (chunk: Buffer) => {
      bodyRaw += chunk.toString('utf8');
      if (bodyRaw.length > 2_000_000) req.destroy();
    });
    req.on('end', () => {
      state.lastBody = bodyRaw;
      state.lastHeaders = { ...req.headers };

      const finish = (
        status: number,
        contentType: string,
        body: string,
        extraHeaders: Record<string, string> = {},
      ): void => {
        state.activeRequests -= 1;
        res.writeHead(status, { 'content-type': contentType, ...extraHeaders });
        res.end(body);
      };

      if (p === '/ok') {
        finish(200, 'application/json', JSON.stringify({ ok: true, serverTime: Date.now() }));
      } else if (p === '/login') {
        finish(
          200,
          'application/json',
          JSON.stringify({ token: `tok-${state.totalHits}-${Math.floor(Math.random() * 1e6)}` }),
        );
      } else if (p === '/me') {
        const auth = req.headers['authorization'] ?? '';
        if (typeof auth === 'string' && auth.startsWith('Bearer tok-')) {
          finish(200, 'application/json', JSON.stringify({ authenticated: true, token: auth.slice(7) }));
        } else {
          finish(401, 'application/json', JSON.stringify({ authenticated: false }));
        }
      } else if (p === '/slow') {
        const delay = Number(url.searchParams.get('ms') ?? 150);
        setTimeout(
          () => {
            finish(200, 'application/json', JSON.stringify({ slow: true }));
          },
          Math.max(1, Math.min(delay, 10_000)),
        );
      } else if (p === '/error') {
        finish(500, 'application/json', JSON.stringify({ error: 'internal failure' }));
      } else if (p === '/echo') {
        const payload = JSON.stringify({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: bodyRaw.slice(0, 100_000),
        });
        if (req.method === 'HEAD') {
          state.activeRequests -= 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end();
        } else {
          finish(200, 'application/json', payload);
        }
      } else if (p === '/redirect') {
        finish(302, 'text/plain', 'redirecting', { location: '/ok' });
      } else if (p === '/redirect-metadata') {
        finish(302, 'text/plain', 'redirecting', { location: 'http://169.254.169.254/latest/meta-data' });
      } else if (p === '/options') {
        finish(204, 'text/plain', '', { allow: 'GET,POST,OPTIONS' });
      } else {
        finish(404, 'application/json', JSON.stringify({ error: 'not found' }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    state,
    close: async () => {
      // Destroy lingering keep-alive sockets so close() never hangs.
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
