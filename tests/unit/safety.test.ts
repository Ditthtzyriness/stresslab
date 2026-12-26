import { describe, expect, it } from 'vitest';
import {
  isPrivateOrLocalIp,
  isHardBlockedIp,
  parseHttpUrl,
  resolveAndValidateHost,
  DEFAULT_SAFETY_POLICY,
  SafetyRefusalError,
} from '../../src/http/safety-guard.js';
import { resolveSafetyLimits } from '../../src/engine/safety-limits.js';
import { parseScenarioObject } from '../../src/scenarios/loader.js';
import { DEFAULT_CONFIG } from '../../src/config/schema.js';
import { redactHeaders, redactSecretsInText } from '../../src/config/redaction.js';

describe('URL and IP safety guard', () => {
  it('classifies private, loopback, link-local, CGNAT, and IPv6 local ranges', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.10.1',
      '100.64.0.5',
      '0.0.0.0',
      '::1',
      'fd12:3456::1',
      'fe80::1',
    ]) {
      expect(isPrivateOrLocalIp(ip), ip).toBe(true);
    }
    for (const ip of [
      '8.8.8.8',
      '1.1.1.1',
      '172.32.0.1',
      '192.169.0.1',
      '203.0.113.10',
      '2606:4700:4700::1111',
    ]) {
      expect(isPrivateOrLocalIp(ip), ip).toBe(false);
    }
  });

  it('blocks private targets by default and always blocks cloud metadata IPs', async () => {
    await expect(
      resolveAndValidateHost('http://127.0.0.1:8080/', DEFAULT_SAFETY_POLICY),
    ).rejects.toBeInstanceOf(SafetyRefusalError);
    await expect(
      resolveAndValidateHost('http://localhost:8080/', DEFAULT_SAFETY_POLICY),
    ).rejects.toBeInstanceOf(SafetyRefusalError);
    await expect(
      resolveAndValidateHost('http://169.254.169.254/latest/meta-data', {
        ...DEFAULT_SAFETY_POLICY,
        allowPrivate: true,
      }),
    ).rejects.toThrow(/metadata/);
    expect(isHardBlockedIp('169.254.169.254')).toBe(true);

    const allowed = await resolveAndValidateHost('http://127.0.0.1:8080/', {
      ...DEFAULT_SAFETY_POLICY,
      allowPrivate: true,
    });
    expect(allowed.url.port).toBe('8080');
  });

  it('rejects non-http schemes and embedded credentials', () => {
    expect(() => parseHttpUrl('file:///etc/passwd')).toThrow(/scheme/);
    expect(() => parseHttpUrl('http://admin:secret@example.com/')).toThrow(/Embedded credentials/);
  });

  it('enforces safety caps on VUs, RPS, and duration', () => {
    const spec = parseScenarioObject({
      name: 'x',
      target: 'https://example.com',
      scenario: { duration: '60s', users: { start: 1, target: 5000 } },
      requests: [{ path: '/' }],
    });
    expect(() => resolveSafetyLimits(spec, DEFAULT_CONFIG)).toThrow(/exceeds configured safety cap/);

    const okSpec = parseScenarioObject({
      name: 'x',
      target: 'https://example.com',
      scenario: { duration: '60s', users: { start: 1, target: 50 } },
      requests: [{ path: '/' }],
    });
    expect(resolveSafetyLimits(okSpec, DEFAULT_CONFIG).maxUsers).toBe(1000);
  });

  it('redacts secrets in headers and text', () => {
    const h = redactHeaders({ Authorization: 'Bearer abc123', 'Content-Type': 'application/json' });
    expect(h['Authorization']).toBe('[REDACTED]');
    expect(h['Content-Type']).toBe('application/json');
    expect(redactSecretsInText('auth: Bearer supersecrettoken12345 ok')).toContain('[REDACTED]');
  });
});
