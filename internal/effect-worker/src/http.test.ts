import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServer from 'effect/http/HttpServer';
import * as HttpServerError from 'effect/http/HttpServerError';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as Layer from 'effect/Layer';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  ErrorContract,
  jsonBodies,
  requestPathname,
  requestSearchParams,
  sessionMaySign,
} from './http';
import { captureLogs, json } from './testing';

const makeHandler = (
  routes: Layer.Layer<never, never, HttpRouter.HttpRouter | Layer.Success<typeof ErrorContract>>,
) => {
  const { logs, layer: logLayer } = captureLogs();
  const app = routes.pipe(
    Layer.provide(jsonBodies(path => path.startsWith('/api/'))),
    Layer.provide(ErrorContract),
    Layer.provide(HttpServer.layerServices),
    Layer.provideMerge(logLayer),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(app, { disableLogger: true });
  onTestFinished(() => dispose());
  return { handler, logs };
};

describe('ErrorContract', () => {
  it('returns 404 JSON for unmatched routes and 500 JSON for defects', async () => {
    const { handler, logs } = makeHandler(
      HttpRouter.add('GET', '/api/crash', Effect.die(new Error('unexpected failure'))),
    );

    expect(await json(await handler(new Request('https://example.com/nope')))).toEqual({
      status: 404,
      body: {
        code: 'NotFound',
        message:
          'No endpoint matches this method and path. The endpoints are listed at /reference.',
      },
    });
    expect(await json(await handler(new Request('https://example.com/api/crash')))).toEqual({
      status: 500,
      body: {
        code: 'InternalServerError',
        message: 'An unexpected error occurred on the server — try again shortly.',
      },
    });
    expect(logs).toEqual([
      {
        level: 'Error',
        message: 'unhandled',
        annotations: {},
        cause: expect.stringContaining('unexpected failure'),
      },
    ]);
  });

  it('logs only the pathname on HttpServerError so query secrets never reach logs', async () => {
    const { handler, logs } = makeHandler(
      HttpRouter.add(
        'GET',
        '/api/auth/verify',
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          return yield* new HttpServerError.HttpServerError({
            reason: new HttpServerError.RequestParseError({
              request,
              cause: new Error('bad request'),
            }),
          });
        }),
      ),
    );

    const response = await handler(
      new Request('https://example.com/api/auth/verify?token=secret-magic-link'),
    );
    expect(await json(response)).toEqual({
      status: 500,
      body: {
        code: 'InternalServerError',
        message: 'An unexpected error occurred on the server — try again shortly.',
      },
    });
    expect(logs).toEqual([
      {
        level: 'Error',
        message: 'unhandled',
        annotations: { reason: 'RequestParseError', path: '/api/auth/verify' },
        cause: expect.stringContaining('bad request'),
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain('secret-magic-link');
  });

  it('returns 404 without throwing on protocol-relative paths like GET // and GET //example.com/foo', async () => {
    const { handler, logs } = makeHandler(
      HttpRouter.add('GET', '/api/ok', HttpServerResponse.empty({ status: 200 })),
    );

    for (const path of ['//', '//example.com/foo', '//example.com/foo?token=secret']) {
      expect(await json(await handler(new Request(`https://example.com${path}`)))).toEqual({
        status: 404,
        body: {
          code: 'NotFound',
          message:
            'No endpoint matches this method and path. The endpoints are listed at /reference.',
        },
      });
    }
    expect(logs).toEqual([]);
  });

  it('logs the protocol-relative pathname without leaking query secrets on HttpServerError', async () => {
    const { handler, logs } = makeHandler(
      HttpRouter.add(
        '*',
        '*',
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          return yield* new HttpServerError.HttpServerError({
            reason: new HttpServerError.RequestParseError({
              request,
              cause: new Error('malformed'),
            }),
          });
        }),
      ),
    );

    const response = await handler(
      new Request('https://example.com//example.com/foo?token=secret'),
    );
    expect(response.status).toBe(500);
    expect(logs).toEqual([
      {
        level: 'Error',
        message: 'unhandled',
        annotations: { reason: 'RequestParseError', path: '//example.com/foo' },
        cause: expect.stringContaining('malformed'),
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain('secret');
  });
});

describe('requestPathname & requestSearchParams', () => {
  it('parses relative, protocol-relative, and absolute URLs without treating // as an authority', () => {
    expect(requestPathname('//')).toBe('//');
    expect(requestPathname('//example.com/foo?a=1#hash')).toBe('//example.com/foo');
    expect(requestPathname('/api/auth/verify?token=secret')).toBe('/api/auth/verify');
    expect(requestPathname('https://api.example.com//example.com/foo?a=1')).toBe(
      '//example.com/foo',
    );
    expect(requestPathname('http://')).toBe('/http://');

    expect(requestSearchParams('//').toString()).toBe('');
    expect(
      requestSearchParams('//example.com/foo?download=clip.mp4&a=1#frag').get('download'),
    ).toBe('clip.mp4');
    expect(requestSearchParams('https://api.example.com/items?brandId=br_1').get('brandId')).toBe(
      'br_1',
    );
  });
});

describe('jsonBodies', () => {
  const echoContentType = (path: `/${string}`) =>
    HttpRouter.add(
      'POST',
      path,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        return HttpServerResponse.jsonUnsafe({
          contentType: request.headers['content-type'] ?? null,
        });
      }),
    );

  it('rewrites non-JSON content types on API paths and leaves raw, JSON, and headerless requests alone', async () => {
    const { handler } = makeHandler(
      Layer.mergeAll(echoContentType('/api/items'), echoContentType('/webhooks/raw')),
    );
    const post = async (path: string, contentType?: string) =>
      json(
        await handler(
          new Request(`https://example.com${path}`, {
            method: 'POST',
            ...(contentType !== undefined && { headers: { 'content-type': contentType } }),
            body: '{}',
          }),
        ),
      );

    expect(await post('/api/items', 'text/plain')).toEqual({
      status: 200,
      body: { contentType: 'application/json' },
    });
    expect(await post('/api/items', 'application/x-www-form-urlencoded')).toEqual({
      status: 200,
      body: { contentType: 'application/json' },
    });
    expect(await post('/api/items', 'application/merge-patch+json')).toEqual({
      status: 200,
      body: { contentType: 'application/merge-patch+json' },
    });
    expect(
      await json(await handler(new Request('https://example.com/api/items', { method: 'POST' }))),
    ).toEqual({
      status: 200,
      body: { contentType: null },
    });
    expect(await post('/webhooks/raw', 'text/plain')).toEqual({
      status: 200,
      body: { contentType: 'text/plain' },
    });
  });
});

describe('sessionMaySign', () => {
  const allowedOrigins = new Set(['https://app.example.com']);
  const requestFor = (method: string, origin?: string) =>
    HttpServerRequest.fromWeb(
      new Request('https://api.example.com/items', {
        method,
        ...(origin !== undefined && { headers: { origin } }),
      }),
    );

  it.each([
    ['GET', 'https://uploads.example.com', true],
    ['HEAD', 'https://uploads.example.com', true],
    ['OPTIONS', 'https://uploads.example.com', true],
    ['POST', undefined, true],
    ['POST', 'https://app.example.com', true],
    ['POST', 'https://uploads.example.com', false],
    ['PUT', 'https://evil.example', false],
    ['PATCH', 'https://evil.example', false],
    ['DELETE', 'https://uploads.example.com', false],
  ])('%s from %s -> %s', (method, origin, expected) => {
    expect(sessionMaySign(requestFor(method, origin), allowedOrigins)).toBe(expected);
  });
});
