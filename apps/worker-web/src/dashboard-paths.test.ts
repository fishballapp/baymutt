import { readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import cloudflareConfig from '../cloudflare.config.ts';
import { DASHBOARD_ROUTE_PATTERNS, isDashboardPath } from './dashboard-paths.ts';

const WEB_ROUTES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../web/src/routes');

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Matches Cloudflare Workers Static Assets `runWorkerFirst` glob semantics (case-sensitive). */
const toRunWorkerFirstMatcher = (rule: string): RegExp =>
  new RegExp(`^${rule.split('*').map(escapeRegex).join('.*')}$`);

const readAssetsConfig = async () => {
  const resolved =
    typeof cloudflareConfig === 'function'
      ? await cloudflareConfig({ isPreview: false, mode: 'production' })
      : cloudflareConfig;
  const assets = resolved.worker?.assets;
  if (assets === undefined) {
    throw new Error('cloudflare.config.ts must define worker.assets');
  }
  return assets;
};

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

describe('cloudflare.config.ts assets.runWorkerFirst', () => {
  it('enables 404-page handling and matches every lowercase dashboard route (bare and trailing slash)', async () => {
    const assets = await readAssetsConfig();
    expect(assets.notFoundHandling).toBe('404-page');
    const matchers = (assets.runWorkerFirst ?? []).map(toRunWorkerFirstMatcher);

    for (const pattern of DASHBOARD_ROUTE_PATTERNS) {
      const bare = pattern.replaceAll('*', 'sample');
      const withTrailingSlash = `${bare}/`;
      expect(
        matchers.some(matcher => matcher.test(bare)),
        bare,
      ).toBe(true);
      expect(
        matchers.some(matcher => matcher.test(withTrailingSlash)),
        withTrailingSlash,
      ).toBe(true);
    }
  });

  it('matches /api/* and Better Auth routes in runWorkerFirst', async () => {
    const assets = await readAssetsConfig();
    const matchers = (assets.runWorkerFirst ?? []).map(toRunWorkerFirstMatcher);

    for (const pathname of ['/api/health', '/api/auth/magic-link/verify', '/api/v1/orgs']) {
      expect(
        matchers.some(matcher => matcher.test(pathname)),
        pathname,
      ).toBe(true);
    }
  });

  it('does not match unknown root paths so Static Assets answers them directly', async () => {
    const assets = await readAssetsConfig();
    const matchers = (assets.runWorkerFirst ?? []).map(toRunWorkerFirstMatcher);

    for (const pathname of ['/.env', '/wp-config-sample.php', '/actuator/env', '/nope']) {
      expect(
        matchers.some(matcher => matcher.test(pathname)),
        pathname,
      ).toBe(false);
    }
  });
});
