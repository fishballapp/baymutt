import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as Layer from 'effect/Layer';
import { isDashboardPath } from './dashboard-paths.ts';
import { HttpApp } from './http/app.ts';
import { runtime, WorkerLive } from './runtime.ts';
import { Access } from './services/access.ts';
import { Bin } from './services/bin.ts';

// Built once per isolate, at module load: `toWebHandler` builds the app layer (and, through the
// runtime's memo map, the services) right away, so no layer may do I/O while it builds.
const { handler } = HttpRouter.toWebHandler(HttpApp.pipe(Layer.provideMerge(WorkerLive)), {
  memoMap: runtime.memoMap,
  disableLogger: true,
});

export default {
  // Not `fetch: handler`: the handler's 2nd parameter is an Effect `Context`, not the Workers
  // `env`. Only /api/* and top-level dashboard route prefixes invoke this Worker first
  // (cloudflare.config.ts); known dashboard routes draw from _shell.html, while unknown subpaths
  // under those prefixes fetch the fixed /404 page (never forwarding the probe URL) or answer 405.
  fetch: async (request, env) => {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/')) return handler(request);
    if (isDashboardPath(pathname)) {
      return env.ASSETS.fetch(new Request(new URL('/_shell', request.url), request));
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, {
        status: 405,
        headers: { Allow: 'GET, HEAD', 'X-Content-Type-Options': 'nosniff' },
      });
    }
    const notFoundResponse = await env.ASSETS.fetch(
      new Request(new URL('/404', request.url), { method: request.method }),
    );
    // /404 matches /404.html directly with 200, so override the status to 404.
    return new Response(notFoundResponse.body, {
      status: 404,
      statusText: 'Not Found',
      headers: notFoundResponse.headers,
    });
  },
  // The daily Cron Trigger (cloudflare.config.ts): what has been in the bin for 30 days goes for
  // good, a key whose time is up is revoked, an ask's step nobody answered is marked expired, and
  // an ask closed a week ago goes.
  scheduled: async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* (yield* Bin).sweep;
        const access = yield* Access;
        yield* access.sweepEndedKeys;
        yield* access.sweepAsks;
      }),
    );
  },
} satisfies ExportedHandler<Env>;
