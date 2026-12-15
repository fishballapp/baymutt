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
  // `env`. A request reaches this Worker for /api/*, or for a path no file in dist/ answers: known
  // dashboard routes draw from the shell (wrangler.jsonc), while unknown paths fall through to
  // ASSETS for a real 404 instead of a soft-404.
  fetch: (request, env) => {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/')) return handler(request);
    if (isDashboardPath(pathname)) {
      return env.ASSETS.fetch(new Request(new URL('/_shell', request.url), request));
    }
    return env.ASSETS.fetch(request);
  },
  // The daily Cron Trigger (wrangler.jsonc): what has been in the bin for 30 days goes for good, a
  // key whose time is up is revoked, an ask's step nobody answered is marked expired, and an ask
  // closed a week ago goes.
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
