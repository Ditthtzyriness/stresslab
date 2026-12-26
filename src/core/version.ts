import { readFileSync } from 'node:fs';

export const APP_NAME = 'STRESSLAB';
export const APP_TAGLINE = 'Test Your Limits. Understand Your Performance.';

export function getAppVersion(): string {
  try {
    // Both tsup bundles (dist/cli.js) and tsc output (dist/cli.js) live one level below package.json.
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
    const pkg = JSON.parse(raw) as { version?: unknown };
    if (typeof pkg.version === 'string') return pkg.version;
  } catch {
    // Fall back below when executed from a bundled single-file path.
  }
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const pkg = JSON.parse(raw) as { version?: unknown };
    if (typeof pkg.version === 'string') return pkg.version;
  } catch {
    // Fall through to static package version constant.
  }
  return '0.1.0';
}
