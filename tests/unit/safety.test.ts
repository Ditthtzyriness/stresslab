import { describe, expect, it } from 'vitest';
import { isHardBlockedIp, isPrivateOrLocalIp, parseHttpUrl } from '../../src/http/safety-guard.js';
import { redactHeaders, redactSecretsInText, redactUrlForDisplay } from '../../src/config/redaction.js';
import { validateScenario } from '../../src/scenarios/loader.js';

const ctx = { allowPrivate: false, allowedPrivateHosts: [] as string[] };

describe('safety guard and redaction', () => {
  it('blocks credentials in URL and non-http schemes', () => {
    expect(() => parseHttpUrl('http://user:pass@example.com/')).toThrow();
    expect(() => parseHttpUrl('file:///etc/passwd')).toThrow();
  });

  it('classifies private and hard-blocked IPs', () => {
    expect(isPrivateOrLocalIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrLocalIp('10.1.2.3')).toBe(true);
    expect(isPrivateOrLocalIp('192.168.0.1')).toBe(true);
    expect(isPrivateOrLocalIp('100.64.1.1')).toBe(true);
    expect(isHardBlockedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrLocalIp('8.8.8.8')).toBe(false);
  });

  it('redacts sensitive headers, query params, and known secret values', () => {
    const h = redactHeaders({ Authorization: 'Bearer secret-token-xyz', 'X-Api-Key': 'key-abcdef', 'Content-Type': 'application/json' });
    expect(h.Authorization).toBe('[REDACTED]');
    expect(h['X-Api-Key']).toBe('[REDACTED]');
    expect(h['Content-Type']).toBe('application/json');

    const u = redactUrlForDisplay('https://api.example.com/v1?api_key=abc123&ok=1');
    expect(u).not.toContain('abc123');
    expect(u).toContain('ok=1');

    const s = redactSecretsInText('token is secret-token-xyz and other', ['secret-token-xyz']);
    expect(s).toBe('token is [REDACTED] and other');
  });

  it('rejects arbitrary code or unsupported assertion types in scenarios', () => {
    expect(() =>
      validateScenario({ name: 'x', target: 'http://127.0.0.1:8080', requests: [{ method: 'GET', path: '/', run: 'process.exit(1)' }] }, ctx),
    ).toThrow();
  });
});
