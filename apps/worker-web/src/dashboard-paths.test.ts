import { readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DASHBOARD_ROUTE_PATTERNS, isDashboardPath } from './dashboard-paths.ts';

const WEB_ROUTES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../web/src/routes');

/** Derives every normalized SPA route pattern declared under `apps/web/src/routes/`. */
const routePatternsFromFiles = (): string[] => {
  const patterns = new Set<string>();
  for (const filename of readdirSync(WEB_ROUTES_DIR)) {
    if (!filename.endsWith('.tsx')) continue;
    const segments = filename
      .replace(/\.tsx$/, '')
      .split('.')
      .filter(segment => !segment.startsWith('_') && segment !== 'index')
      .map(segment => (segment.startsWith('$') ? '*' : segment.toLowerCase()));
    if (segments.length === 0) continue;
    patterns.add(`/${segments.join('/')}`);
  }
  return [...patterns].toSorted();
};

describe('isDashboardPath', () => {
  it('stays in sync with every route file in apps/web/src/routes', () => {
    const routePatterns = routePatternsFromFiles();
    expect([...DASHBOARD_ROUTE_PATTERNS].toSorted()).toEqual(routePatterns);
    for (const pattern of routePatterns) {
      const samplePath = pattern.replaceAll('*', 'sample');
      expect(isDashboardPath(samplePath), samplePath).toBe(true);
    }
  });

  it('matches dashboard routes, trailing slashes, and mixed-case static segments', () => {
    for (const pathname of [
      '/account',
      '/Account/',
      '/orgs',
      '/orgs/',
      '/orgs/fishball',
      '/orgs/fishball/',
      '/orgs/fishball/activity',
      '/orgs/fishball/asks',
      '/Orgs/fishball/Asks/',
      '/orgs/fishball/ask/01JXYZ',
      '/orgs/fishball/bin',
      '/orgs/fishball/keys',
      '/orgs/fishball/environments',
      '/orgs/fishball/environments/01JENV',
      '/pair',
      '/signin',
      '/SignIn',
      '/signin/',
      '/recover',
      '/signup',
    ]) {
      expect(isDashboardPath(pathname), pathname).toBe(true);
    }
  });

  it('rejects unknown paths, invalid subpaths, and asset-like file paths so they 404', () => {
    for (const pathname of [
      '/',
      '/nope',
      '/unknown/page',
      '/signin-extra',
      '/signup/typo',
      '/org',
      '/orgs-other',
      '/orgs/fishball/nonexistent',
      '/orgs/fishball/ask',
      '/orgs/fishball/ask/01JXYZ/extra',
      '/orgs/fishball/chunk.js',
      '//signin',
      '/favicon.ico',
      '/robots.txt',
    ]) {
      expect(isDashboardPath(pathname), pathname).toBe(false);
    }
  });
});
