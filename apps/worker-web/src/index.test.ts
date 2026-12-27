import { describe, expect, it, vi } from 'vitest';

const apiHandlerMock = vi.hoisted(() => vi.fn(async () => new Response('api-ok')));

vi.mock('./runtime.ts', () => ({
  runtime: { memoMap: undefined, runPromise: vi.fn() },
  WorkerLive: {},
}));

vi.mock('effect/http/HttpRouter', async importOriginal => {
  const actual = await importOriginal<typeof import('effect/http/HttpRouter')>();
  return {
    ...actual,
    toWebHandler: () => ({ handler: apiHandlerMock }),
  };
});

vi.mock('./http/app.ts', () => ({
  HttpApp: { pipe: () => ({}) },
}));

import worker from './index.ts';

type FetchFn = (request: Request | URL | string, init?: RequestInit) => Promise<Response>;

const createMockEnv = (fetchAssets: ReturnType<typeof vi.fn<FetchFn>>) =>
  ({
    ASSETS: { fetch: fetchAssets },
  }) as unknown as Env;

describe('worker fetch routing', () => {
  it('fetches fixed /404 with GET and returns 404 headers for unknown /orgs/* GET paths', async () => {
    const assetHeaders = {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'self'",
      'X-Content-Type-Options': 'nosniff',
    };
    const fetchAssets = vi.fn<FetchFn>(
      async () => new Response('<h1>No page here</h1>', { status: 200, headers: assetHeaders }),
    );
    const env = createMockEnv(fetchAssets);

    for (const url of [
      'https://baymutt.fsh.ba/orgs/fishball/typo',
      'https://baymutt.fsh.ba/orgs/.env?probe=1',
    ]) {
      const response = await worker.fetch(
        new Request(url, { headers: { 'X-Probe': 'ignored' } }),
        env,
      );

      expect(response.status).toBe(404);
      expect(response.statusText).toBe('Not Found');
      expect(response.headers.get('Content-Security-Policy')).toBe("default-src 'self'");
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(await response.text()).toBe('<h1>No page here</h1>');
    }

    expect(fetchAssets).toHaveBeenCalledTimes(2);
    for (const [fetchedRequest] of fetchAssets.mock.calls) {
      expect(fetchedRequest).toBeInstanceOf(Request);
      if (fetchedRequest instanceof Request) {
        expect(fetchedRequest.url).toBe('https://baymutt.fsh.ba/404');
        expect(fetchedRequest.method).toBe('GET');
        expect(fetchedRequest.headers.get('X-Probe')).toBeNull();
      }
    }
  });

  it('fetches fixed /404 with HEAD and returns 404 with empty body for unknown /orgs/* HEAD paths', async () => {
    const fetchAssets = vi.fn<FetchFn>(
      async () =>
        new Response(null, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        }),
    );
    const env = createMockEnv(fetchAssets);

    const response = await worker.fetch(
      new Request('https://baymutt.fsh.ba/orgs/fishball/typo', { method: 'HEAD' }),
      env,
    );

    expect(response.status).toBe(404);
    expect(response.statusText).toBe('Not Found');
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(response.body).toBeNull();
    expect(fetchAssets).toHaveBeenCalledTimes(1);
    const fetchedRequest = fetchAssets.mock.calls[0]?.[0];
    expect(fetchedRequest).toBeInstanceOf(Request);
    if (fetchedRequest instanceof Request) {
      expect(fetchedRequest.url).toBe('https://baymutt.fsh.ba/404');
      expect(fetchedRequest.method).toBe('HEAD');
    }
  });

  it('returns 405 without calling ASSETS.fetch for non-GET/HEAD unknown /orgs/* requests', async () => {
    const fetchAssets = vi.fn<FetchFn>();
    const env = createMockEnv(fetchAssets);

    const response = await worker.fetch(
      new Request('https://baymutt.fsh.ba/orgs/.env', { method: 'POST' }),
      env,
    );

    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, HEAD');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(fetchAssets).not.toHaveBeenCalled();
  });
});
